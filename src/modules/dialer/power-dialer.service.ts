import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  Lead,
  LeadDocument,
  LeadStatus,
} from '../leads/schemas/lead.schema';
import {
  FollowUp,
  FollowUpDocument,
  FollowUpMode,
  FollowUpPriority,
  FollowUpStatus,
} from '../follow-ups/schemas/follow-up.schema';
import { User, UserDocument } from '../users/schemas/user.schema';
import { Team, TeamDocument } from '../teams/schemas/team.schema';
import {
  ClickToCallDto,
  PowerQueueQueryDto,
  SubmitPowerDispositionDto,
} from './dto/power-dial.dto';
import {
  PowerDialDispositionRecord,
  PowerDialStore,
  PowerDispositionCode,
} from './power-dial.store';
import {
  DispositionAutomationResult,
  WhatsappService,
} from '../whatsapp/whatsapp.service';

export interface PowerQueueItem {
  queueKey: string;
  source: 'leads' | 'followups';
  leadMongoId?: string;
  leadId?: string;
  followUpMongoId?: string;
  followUpId?: string;
  customerName: string;
  phone: string;
  city?: string;
  loanType?: string;
  loanAmount?: number;
  status: string;
  omsTicketId?: number | null;
  omsTicketStatus?: string;
  leadSource?: string;
  assignedToId?: string;
  assignedToName?: string;
  followUpDate?: string;
  followUpTime?: string;
  lastDisposition?: PowerDialDispositionRecord | null;
}

@Injectable()
export class PowerDialerService {
  private readonly logger = new Logger(PowerDialerService.name);

  constructor(
    @InjectModel(Lead.name)
    private readonly leadModel: Model<LeadDocument>,
    @InjectModel(FollowUp.name)
    private readonly followUpModel: Model<FollowUpDocument>,
    @InjectModel(User.name)
    private readonly userModel: Model<UserDocument>,
    @InjectModel(Team.name)
    private readonly teamModel: Model<TeamDocument>,
    private readonly powerDialStore: PowerDialStore,
    private readonly whatsappService: WhatsappService,
  ) { }

  private extractUserId(user?: any): string {
    return String(user?.userId || user?._id || user?.id || user?.sub || '');
  }

  private extractUserName(user?: any): string {
    const full = `${user?.firstName || ''} ${user?.lastName || ''}`.trim();
    return full || user?.name || user?.email || 'Agent';
  }

  private isAdminUser(user?: any): boolean {
    const role = String(user?.role || '').toUpperCase().replace(/[\s-]+/g, '_');
    return role === 'SUPER_ADMIN' || role === 'ADMIN' || role === 'SUB_ADMIN';
  }

  private async resolveScopedOwnerValues(user?: any): Promise<any[] | null> {
    if (!user || this.isAdminUser(user)) return null;
    const role = String(user?.role || '').toUpperCase().replace(/[\s-]+/g, '_');
    const rawId = this.extractUserId(user).trim();
    if (!rawId) return ['__none__'];

    const idSet = new Set<string>([rawId]);

    if (role === 'MANAGER') {
      const objId = Types.ObjectId.isValid(rawId) ? new Types.ObjectId(rawId) : null;
      const teamIdStr = user?.teamId ? String(user.teamId) : '';
      const teamObjId = Types.ObjectId.isValid(teamIdStr) ? new Types.ObjectId(teamIdStr) : null;
      const teams = await this.teamModel
        .find({
          isActive: { $ne: false },
          $or: [
            ...(objId ? [{ managerId: objId }, { members: objId }] : []),
            ...(teamObjId ? [{ _id: teamObjId }] : []),
          ],
        })
        .select('_id members')
        .lean();
      const teamIds = teams.map((t: any) => t._id);
      teams.forEach((t: any) => {
        if (Array.isArray(t.members)) {
          t.members.forEach((m: any) => m && idSet.add(m.toString()));
        }
      });
      if (teamIds.length > 0) {
        const teamUsers = await this.userModel
          .find({ teamId: { $in: teamIds } })
          .select('_id')
          .lean();
        teamUsers.forEach((u: any) => u?._id && idSet.add(u._id.toString()));
      }
    } else if (['TEAM_LEADER', 'TL', 'LEADER'].includes(role)) {
      const objId = Types.ObjectId.isValid(rawId) ? new Types.ObjectId(rawId) : null;
      const reports = await this.userModel
        .find({ reportsTo: { $in: [rawId, ...(objId ? [objId] : [])] } })
        .select('_id')
        .lean();
      reports.forEach((u: any) => u?._id && idSet.add(u._id.toString()));
    }

    const out: any[] = [];
    for (const id of idSet) {
      out.push(id);
      if (Types.ObjectId.isValid(id)) {
        out.push(new Types.ObjectId(id));
      }
    }
    return out;
  }

  async getQueue(query: PowerQueueQueryDto, user?: any) {
    const source = query.source || 'leads';
    const limit = Math.min(Math.max(1, Number(query.limit) || 40), 100);
    const search = String(query.search || '').trim();
    const scopedOwners = await this.resolveScopedOwnerValues(user);

    const items: PowerQueueItem[] = [];

    if (source === 'followups') {
      const filter: Record<string, any> = {
        status: FollowUpStatus.PENDING,
      };
      if (scopedOwners) {
        filter.assignedTo = { $in: scopedOwners };
      }

      const fups = await this.followUpModel
        .find(filter)
        .populate(
          'leadId',
          'leadId fullName phone city loanType loanAmount status leadSource omsTicketId omsTicketStatus',
        )
        .populate('assignedTo', 'firstName lastName')
        .sort({ followUpDate: 1 })
        .limit(limit * 2)
        .lean();

      for (const f of fups as any[]) {
        const lead = f.leadId;
        if (!lead || !lead.phone) continue;
        const p10 = this.powerDialStore.normalizePhone10(lead.phone);
        if (!p10 || p10.length < 6) continue;

        if (search) {
          const hay =
            `${lead.fullName || ''} ${p10} ${lead.leadId || ''}`.toLowerCase();
          if (!hay.includes(search.toLowerCase())) continue;
        }

        const assignedName = f.assignedTo
          ? `${f.assignedTo.firstName || ''} ${f.assignedTo.lastName || ''}`.trim()
          : '';

        items.push({
          queueKey: `fup_${f._id}`,
          source: 'followups',
          leadMongoId: lead._id?.toString(),
          leadId: lead.leadId,
          followUpMongoId: f._id?.toString(),
          followUpId: f.followUpId,
          customerName: lead.fullName || 'Unknown Lead',
          phone: p10,
          city: lead.city || '',
          loanType: lead.loanType || '',
          loanAmount: Number(lead.loanAmount || 0),
          status: lead.status || 'NEW',
          omsTicketId: lead.omsTicketId || null,
          omsTicketStatus: lead.omsTicketStatus || '',
          leadSource: lead.leadSource || '',
          assignedToId: f.assignedTo?._id?.toString() || '',
          assignedToName: assignedName,
          followUpDate: f.followUpDate
            ? new Date(f.followUpDate).toISOString().slice(0, 10)
            : '',
          followUpTime: f.followUpTime || '',
        });

        if (items.length >= limit) break;
      }
    } else {
      const filter: Record<string, any> = {
        phone: { $exists: true, $nin: ['', null] },
      };

      const requestedStatus = String(query.status || '').toUpperCase().trim();
      if (requestedStatus && requestedStatus !== 'ALL') {
        filter.status = requestedStatus;
      } else if (!requestedStatus) {
        filter.status = {
          $in: [LeadStatus.NEW, LeadStatus.CONTACTED, LeadStatus.QUALIFIED],
        };
      }

      if (scopedOwners) {
        filter.assignedTo = { $in: scopedOwners };
      }

      if (search) {
        const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        filter.$or = [
          { fullName: { $regex: escaped, $options: 'i' } },
          { phone: { $regex: escaped, $options: 'i' } },
          { leadId: { $regex: escaped, $options: 'i' } },
        ];
      }

      const leads = await this.leadModel
        .find(filter)
        .select(
          'leadId fullName phone city loanType loanAmount status leadSource omsTicketId omsTicketStatus assignedTo updatedAt',
        )
        .populate('assignedTo', 'firstName lastName')
        .sort({ updatedAt: -1 })
        .limit(limit)
        .lean();

      for (const l of leads as any[]) {
        const p10 = this.powerDialStore.normalizePhone10(l.phone);
        if (!p10 || p10.length < 6) continue;

        const assignedName = l.assignedTo
          ? `${l.assignedTo.firstName || ''} ${l.assignedTo.lastName || ''}`.trim()
          : '';

        items.push({
          queueKey: `lead_${l._id}`,
          source: 'leads',
          leadMongoId: l._id?.toString(),
          leadId: l.leadId,
          customerName: l.fullName || 'Unnamed Lead',
          phone: p10,
          city: l.city || '',
          loanType: l.loanType || '',
          loanAmount: Number(l.loanAmount || 0),
          status: l.status || LeadStatus.NEW,
          omsTicketId: l.omsTicketId || null,
          omsTicketStatus: l.omsTicketStatus || '',
          leadSource: l.leadSource || '',
          assignedToId: l.assignedTo?._id?.toString() || '',
          assignedToName: assignedName,
        });
      }
    }

    const latestMap = this.powerDialStore.getLatestByPhones(
      items.map((i) => i.phone),
    );
    const enriched = items.map((item) => ({
      ...item,
      lastDisposition: latestMap[item.phone] || null,
    }));

    return {
      success: true,
      source,
      total: enriched.length,
      items: enriched,
    };
  }

  async triggerClickToCall(dto: ClickToCallDto, user?: any) {
    const p10 = this.powerDialStore.normalizePhone10(dto.phone);
    if (!p10 || p10.length < 6) {
      throw new BadRequestException('Valid phone number is required.');
    }

    const clickUrl = process.env.DIALER_CLICK_TO_CALL_URL?.trim();
    const telUri = p10.length === 10 ? `tel:+91${p10}` : `tel:${p10}`;

    if (clickUrl) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      try {
        const res = await fetch(clickUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(process.env.DIALER_AUTH_TOKEN
              ? { Authorization: process.env.DIALER_AUTH_TOKEN }
              : {}),
          },
          body: JSON.stringify({
            phone_number: p10,
            phone: p10,
            process_id: process.env.DIALER_PROCESS_ID || '',
            agent_id: this.extractUserId(user),
            agent_name: this.extractUserName(user),
            customer_name: dto.customerName || '',
            lead_id: dto.leadId || '',
            source: dto.source || 'CRM_POWER_DIALER',
          }),
          signal: controller.signal,
        });
        const text = await res.text();
        if (res.ok) {
          return {
            success: true,
            mode: 'DIALER_API',
            phone: p10,
            telUri,
            providerResponse: text.slice(0, 300),
          };
        }
        this.logger.warn(
          `Dialer Click-to-Call API returned ${res.status}; falling back to tel: URI`,
        );
      } catch (err: any) {
        this.logger.warn(
          `Dialer Click-to-Call API failed (${err?.message || err}); falling back to tel: URI`,
        );
      } finally {
        clearTimeout(timer);
      }
    }

    return {
      success: true,
      mode: 'TEL_LINK',
      phone: p10,
      telUri,
      message:
        'Ready to dial via device/softphone (configure DIALER_CLICK_TO_CALL_URL in .env for server-side bridge).',
    };
  }

  private mapDispositionToLeadStatus(
    disposition: PowerDispositionCode,
    currentStatus?: string,
  ): LeadStatus | null {
    const curr = String(currentStatus || '').toUpperCase();
    if (curr === LeadStatus.CONVERTED) return null;

    switch (disposition) {
      case 'INTERESTED':
      case 'DOCS_PENDING':
        return curr === LeadStatus.QUALIFIED ? null : LeadStatus.QUALIFIED;
      case 'RNR':
      case 'BUSY':
      case 'CALLBACK':
        return curr === LeadStatus.NEW ? LeadStatus.CONTACTED : null;
      case 'NOT_INTERESTED':
      case 'WRONG_NUMBER':
        return curr === LeadStatus.LOST ? null : LeadStatus.LOST;
      default:
        return null;
    }
  }

  private async generateNextFollowUpId(): Promise<string> {
    const latest = await this.followUpModel
      .findOne()
      .sort({ createdAt: -1 })
      .select('followUpId')
      .lean();
    if (!latest?.followUpId) return 'FUP000001';
    const num = parseInt(String(latest.followUpId).replace('FUP', ''), 10);
    if (!Number.isFinite(num)) return `FUP${Date.now().toString().slice(-6)}`;
    return `FUP${String(num + 1).padStart(6, '0')}`;
  }

  async submitDisposition(dto: SubmitPowerDispositionDto, user?: any) {
    const p10 = this.powerDialStore.normalizePhone10(dto.phone);
    if (!p10 || p10.length < 6) {
      throw new BadRequestException('Valid phone number is required.');
    }

    const agentId = this.extractUserId(user);
    const agentName = this.extractUserName(user);

    // 1. Resolve matching CRM Lead if present
    let leadDoc: LeadDocument | null = null;
    if (dto.leadMongoId && Types.ObjectId.isValid(dto.leadMongoId)) {
      leadDoc = await this.leadModel.findById(dto.leadMongoId);
    } else if (dto.leadId) {
      leadDoc = await this.leadModel.findOne({ leadId: dto.leadId });
    } else {
      const escaped = p10.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      leadDoc = await this.leadModel
        .findOne({ phone: { $regex: `${escaped}$` } })
        .sort({ updatedAt: -1 });
    }

    // 2. Save in local SQLite store (0 MB MongoDB Atlas)
    const savedRecord = this.powerDialStore.saveDisposition({
      phone: p10,
      leadMongoId: leadDoc?._id?.toString() || dto.leadMongoId || '',
      leadId: leadDoc?.leadId || dto.leadId || '',
      customerName:
        dto.customerName || leadDoc?.fullName || '',
      disposition: dto.disposition,
      remarks: dto.remarks || '',
      nextFollowUpDate: dto.followUpDate || '',
      nextFollowUpTime: dto.followUpTime || '',
      source: dto.source || 'POWER_DIALER',
      dialMode: dto.dialMode || 'TEL_LINK',
      agentId,
      agentName,
      createdAt: new Date().toISOString(),
    });

    // 3. Optionally sync CRM Lead status safely
    let leadUpdated = false;
    let newLeadStatus: string | null = leadDoc?.status || null;
    if (leadDoc && dto.updateLeadStatus !== false) {
      const nextStatus = this.mapDispositionToLeadStatus(
        dto.disposition,
        leadDoc.status,
      );
      if (nextStatus) {
        leadDoc.status = nextStatus;
        await leadDoc.save();
        leadUpdated = true;
        newLeadStatus = nextStatus;
      }
    }

    // 4. Create FollowUp if followUpDate provided & Lead exists
    let followUpCreated = false;
    let followUpId: string | null = null;
    if (leadDoc && dto.followUpDate && dto.followUpDate.trim()) {
      const parsedDate = new Date(dto.followUpDate);
      const assigneeRaw =
        (leadDoc.assignedTo && String(leadDoc.assignedTo)) || agentId;

      if (
        !Number.isNaN(parsedDate.getTime()) &&
        assigneeRaw &&
        Types.ObjectId.isValid(assigneeRaw)
      ) {
        const followUpTime = (dto.followUpTime || '11:00 AM').trim();
        const duplicate = await this.followUpModel
          .findOne({
            leadId: leadDoc._id,
            followUpDate: parsedDate,
            followUpTime,
          })
          .lean();

        if (!duplicate) {
          followUpId = await this.generateNextFollowUpId();
          const priority =
            dto.disposition === 'INTERESTED' ||
              dto.disposition === 'DOCS_PENDING'
              ? FollowUpPriority.HIGH
              : FollowUpPriority.MEDIUM;

          await this.followUpModel.create({
            followUpId,
            leadId: leadDoc._id,
            assignedTo: new Types.ObjectId(assigneeRaw),
            followUpDate: parsedDate,
            followUpTime,
            mode: FollowUpMode.CALL,
            priority,
            status: FollowUpStatus.PENDING,
            remarks: `[Power Dial: ${dto.disposition}] ${dto.remarks || ''}`.trim(),
          });
          followUpCreated = true;
        }
      }
    }

    // 5. Phase 3 Auto-WhatsApp Disposition Trigger (non-blocking)
    let whatsappAutomation: DispositionAutomationResult | null = null;
    try {
      whatsappAutomation =
        await this.whatsappService.triggerDispositionAutomation(
          dto.disposition,
          {
            phone: p10,
            customerName: dto.customerName || leadDoc?.fullName,
            leadMongoId: leadDoc?._id?.toString() || dto.leadMongoId,
            leadId: leadDoc?.leadId || dto.leadId,
            loanType: leadDoc?.loanType,
          },
          user,
        );
    } catch (waErr: any) {
      this.logger.warn(
        `WhatsApp automation skipped for ${p10}: ${waErr?.message || waErr}`,
      );
    }

    return {
      success: true,
      record: savedRecord,
      leadMatched: Boolean(leadDoc),
      leadUpdated,
      newLeadStatus,
      followUpCreated,
      followUpId,
      whatsappAutomation,
    };
  }

  getHistory(phone?: string, limit = 25, user?: any) {
    const agentId =
      user && !this.isAdminUser(user) ? this.extractUserId(user) : null;
    return {
      success: true,
      items: this.powerDialStore.getHistory(phone, limit, agentId),
    };
  }
}
