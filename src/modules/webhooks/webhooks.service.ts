import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Lead, LeadDocument, LeadStatus } from '../leads/schemas/lead.schema';
import {
  Timeline,
  TimelineAction,
  TimelineDocument,
  TimelineType,
} from '../timeline/schemas/timeline.schemas';
import { User, UserDocument } from '../users/schemas/user.schema';
import { WebhookRoutingStore } from './webhook-routing.store';

@Injectable()
export class WebhooksService {
  constructor(
    @InjectModel(Lead.name) private readonly leadModel: Model<LeadDocument>,
    @InjectModel(Timeline.name)
    private readonly timelineModel: Model<TimelineDocument>,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    private readonly routingStore: WebhookRoutingStore,
  ) {}

  private normalizePhone10(raw?: string | null): string {
    const digits = String(raw || '').replace(/\D/g, '');
    if (digits.length < 10) return '';
    return digits.slice(-10);
  }

  private extractLeadFields(payload: any, defaultSource: string) {
    const body = payload && typeof payload === 'object' ? payload : {};

    // Support Meta Lead Ads field_data array
    const metaFields: Record<string, string> = {};
    const fieldData =
      body.field_data ||
      body?.entry?.[0]?.changes?.[0]?.value?.field_data ||
      body?.value?.field_data;
    if (Array.isArray(fieldData)) {
      for (const f of fieldData) {
        if (f?.name && Array.isArray(f?.values) && f.values[0]) {
          metaFields[String(f.name).toLowerCase()] = String(f.values[0]).trim();
        }
      }
    }

    // Support Google Ads user_column_data
    const googleFields: Record<string, string> = {};
    if (Array.isArray(body.user_column_data)) {
      for (const col of body.user_column_data) {
        const key = String(col?.column_id || col?.column_name || '').toLowerCase();
        if (key && col?.string_value) {
          googleFields[key] = String(col.string_value).trim();
        }
      }
    }

    const pick = (...vals: any[]): string => {
      for (const v of vals) {
        if (v !== undefined && v !== null && String(v).trim() !== '') {
          return String(v).trim();
        }
      }
      return '';
    };

    const fullName =
      pick(
        body.fullName,
        body.full_name,
        body.name,
        body.customerName,
        body.customer_name,
        metaFields.full_name,
        metaFields.name,
        googleFields.full_name,
        googleFields.first_name,
      ) || 'Webhook Lead';

    const rawPhone = pick(
      body.phone,
      body.mobile,
      body.phoneNumber,
      body.phone_number,
      body.contact,
      metaFields.phone_number,
      metaFields.phone,
      googleFields.phone_number,
    );

    const email = pick(
      body.email,
      metaFields.email,
      googleFields.email,
    );

    const city = pick(
      body.city,
      body.location,
      metaFields.city,
      googleFields.city,
    );

    const loanType =
      pick(
        body.loanType,
        body.loan_type,
        body.product,
        metaFields.loan_type,
        metaFields.product,
      ) || 'Personal Loan';

    const amtRaw = pick(
      body.loanAmount,
      body.loan_amount,
      body.amount,
      metaFields.loan_amount,
    );
    const loanAmount = Number(amtRaw.replace(/[^\d.]/g, '')) || 0;

    const leadSource =
      pick(body.source, body.leadSource, body.utm_source) || defaultSource;

    return {
      fullName,
      rawPhone,
      phone10: this.normalizePhone10(rawPhone),
      email,
      city,
      loanType,
      loanAmount,
      leadSource,
    };
  }

  private async pickRoundRobinAgent(
    sourceId: number,
    roundRobinEnabled: boolean,
    eligibleUserIds: string[],
  ): Promise<{ id: string; name: string } | null> {
    if (!roundRobinEnabled) return null;

    let pool: any[] = [];
    const validObjIds = eligibleUserIds
      .filter((id) => Types.ObjectId.isValid(id))
      .map((id) => new Types.ObjectId(id));

    if (validObjIds.length > 0) {
      pool = await this.userModel
        .find({ _id: { $in: validObjIds }, isActive: { $ne: false } })
        .select('_id firstName lastName email')
        .sort({ firstName: 1 })
        .lean()
        .exec();
    }

    if (pool.length === 0) {
      pool = await this.userModel
        .find({
          role: { $in: ['EMPLOYEE', 'TEAM_LEADER'] },
          isActive: { $ne: false },
        })
        .select('_id firstName lastName email')
        .sort({ _id: 1 })
        .limit(100)
        .lean()
        .exec();
    }

    if (pool.length === 0) return null;

    const idx = this.routingStore.advanceRoundRobinIndex(sourceId, pool.length);
    const chosen = pool[idx >= 0 ? idx : 0];
    return {
      id: chosen._id.toString(),
      name:
        `${chosen.firstName || ''} ${chosen.lastName || ''}`.trim() ||
        chosen.email ||
        'Agent',
    };
  }

  listSources() {
    return {
      success: true,
      data: this.routingStore.listSources(),
    };
  }

  createSource(body: {
    name: string;
    provider?: string;
    defaultSource?: string;
    roundRobinEnabled?: boolean;
    eligibleUserIds?: string[];
  }) {
    if (!body?.name?.trim()) {
      throw new BadRequestException('Source name is required');
    }
    const created = this.routingStore.createSource(body);
    return { success: true, data: created };
  }

  updateSource(
    id: number,
    body: {
      name?: string;
      defaultSource?: string;
      isActive?: boolean;
      roundRobinEnabled?: boolean;
      eligibleUserIds?: string[];
    },
  ) {
    const updated = this.routingStore.updateSource(id, body);
    if (!updated) throw new NotFoundException('Webhook source not found');
    return { success: true, data: updated };
  }

  deleteSource(id: number) {
    const deleted = this.routingStore.deleteSource(id);
    if (!deleted) throw new NotFoundException('Webhook source not found');
    return { success: true };
  }

  listLogs(limit?: number) {
    return {
      success: true,
      data: this.routingStore.listLogs(limit),
    };
  }

  verifyWebhook(webhookKey: string, query: Record<string, any>) {
    const source = this.routingStore.getSourceByKey(webhookKey);
    if (!source || !source.isActive) {
      throw new NotFoundException('Webhook source not found or inactive');
    }
    const mode = query['hub.mode'];
    const token = query['hub.verify_token'];
    const challenge = query['hub.challenge'];
    if (mode === 'subscribe' && token === source.verifyToken) {
      return challenge || 'OK';
    }
    throw new ForbiddenException('Invalid webhook verification token');
  }

  async ingestByKey(webhookKey: string, payload: any, headerToken?: string) {
    const source = this.routingStore.getSourceByKey(webhookKey);
    if (!source) {
      this.routingStore.recordOutcome({
        sourceId: null,
        sourceKey: webhookKey,
        sourceName: webhookKey,
        phone: '',
        customerName: '',
        action: 'REJECTED',
        note: 'Unknown webhook key',
      });
      throw new NotFoundException(`Unknown webhook key: ${webhookKey}`);
    }

    if (!source.isActive) {
      this.routingStore.recordOutcome({
        sourceId: source.id,
        sourceKey: source.webhookKey,
        sourceName: source.name,
        phone: '',
        customerName: '',
        action: 'REJECTED',
        note: 'Webhook source paused',
      });
      throw new ForbiddenException('Webhook source is currently paused');
    }

    if (headerToken && headerToken.trim() !== source.verifyToken) {
      this.routingStore.recordOutcome({
        sourceId: source.id,
        sourceKey: source.webhookKey,
        sourceName: source.name,
        phone: '',
        customerName: '',
        action: 'REJECTED',
        note: 'Invalid x-webhook-secret header',
      });
      throw new ForbiddenException('Invalid webhook secret token');
    }

    const extracted = this.extractLeadFields(payload, source.defaultSource);
    if (!extracted.phone10) {
      this.routingStore.recordOutcome({
        sourceId: source.id,
        sourceKey: source.webhookKey,
        sourceName: source.name,
        phone: extracted.rawPhone,
        customerName: extracted.fullName,
        action: 'REJECTED',
        note: 'Missing valid 10-digit phone number',
      });
      throw new BadRequestException(
        'Valid 10-digit phone number is required in webhook payload',
      );
    }

    // 1. Deduplication check by normalized last 10 digits
    const existing = await this.leadModel
      .findOne({
        isDeleted: { $ne: true },
        phone: { $regex: `${extracted.phone10}$` },
      })
      .sort({ updatedAt: -1 })
      .exec();

    if (existing) {
      let modified = false;
      if (!existing.email && extracted.email) {
        existing.email = extracted.email;
        modified = true;
      }
      if (!existing.city && extracted.city) {
        existing.city = extracted.city;
        modified = true;
      }
      if (!existing.loanAmount && extracted.loanAmount > 0) {
        existing.loanAmount = extracted.loanAmount;
        modified = true;
      }
      if (modified) {
        await existing.save();
      }

      await this.timelineModel.create({
        timelineId: 'T' + Date.now().toString() + Math.floor(Math.random() * 100),
        entityType: TimelineType.LEAD,
        entityId: existing._id,
        action: TimelineAction.UPDATED,
        title: `Duplicate Lead Re-Inquired (${source.name})`,
        description: `Inbound webhook from ${extracted.leadSource} matched existing lead ${existing.leadId} (${extracted.phone10}). Deduplicated automatically.`,
        metadata: {
          webhookKey: source.webhookKey,
          source: extracted.leadSource,
        },
      });

      let assignedName = 'Existing Owner';
      if (existing.assignedTo && Types.ObjectId.isValid(existing.assignedTo)) {
        const owner = await this.userModel
          .findById(existing.assignedTo)
          .select('firstName lastName')
          .lean()
          .exec();
        if (owner) {
          assignedName =
            `${(owner as any).firstName || ''} ${(owner as any).lastName || ''}`.trim() ||
            'Existing Owner';
        }
      }

      const log = this.routingStore.recordOutcome({
        sourceId: source.id,
        sourceKey: source.webhookKey,
        sourceName: source.name,
        phone: extracted.phone10,
        customerName: existing.fullName || extracted.fullName,
        action: 'DEDUPED_UPDATED',
        leadId: existing.leadId,
        leadMongoId: existing._id.toString(),
        assignedToId: existing.assignedTo ? String(existing.assignedTo) : '',
        assignedToName: assignedName,
        note: 'Merged with existing active lead',
      });

      return {
        success: true,
        action: 'DEDUPED_UPDATED',
        leadId: existing.leadId,
        leadMongoId: existing._id.toString(),
        assignedTo: assignedName,
        log,
      };
    }

    // 2. Round-Robin Agent Assignment for New Lead
    const assignee = await this.pickRoundRobinAgent(
      source.id,
      source.roundRobinEnabled,
      source.eligibleUserIds,
    );

    const newLeadId = `F2L${Date.now().toString().slice(-8)}${Math.floor(Math.random() * 90 + 10)}`;
    const createdLead = new this.leadModel({
      leadId: newLeadId,
      fullName: extracted.fullName,
      phone: extracted.phone10,
      email: extracted.email,
      city: extracted.city,
      loanType: extracted.loanType,
      loanAmount: extracted.loanAmount,
      leadSource: extracted.leadSource,
      status: LeadStatus.NEW,
      ...(assignee?.id ? { assignedTo: assignee.id } : {}),
    });

    const savedLead = await createdLead.save();

    await this.timelineModel.create({
      timelineId: 'T' + Date.now().toString() + Math.floor(Math.random() * 100),
      entityType: TimelineType.LEAD,
      entityId: savedLead._id,
      action: TimelineAction.CREATED,
      title: `Captured via ${source.name}`,
      description: assignee
        ? `Auto-assigned via Round-Robin to ${assignee.name}.`
        : `Captured as unassigned lead (${extracted.leadSource}).`,
      metadata: {
        webhookKey: source.webhookKey,
        source: extracted.leadSource,
        assignedToId: assignee?.id || null,
      },
    });

    const log = this.routingStore.recordOutcome({
      sourceId: source.id,
      sourceKey: source.webhookKey,
      sourceName: source.name,
      phone: extracted.phone10,
      customerName: extracted.fullName,
      action: 'CREATED',
      leadId: savedLead.leadId,
      leadMongoId: savedLead._id.toString(),
      assignedToId: assignee?.id || '',
      assignedToName: assignee?.name || 'Unassigned',
      note: assignee
        ? `Round-robin assigned to ${assignee.name}`
        : 'Created without round-robin agent',
    });

    return {
      success: true,
      action: 'CREATED',
      leadId: savedLead.leadId,
      leadMongoId: savedLead._id.toString(),
      assignedTo: assignee?.name || 'Unassigned',
      log,
    };
  }

  async testIngest(
    id: number,
    body?: {
      fullName?: string;
      phone?: string;
      email?: string;
      city?: string;
      loanType?: string;
      loanAmount?: number;
    },
  ) {
    const source = this.routingStore.getSourceById(id);
    if (!source) throw new NotFoundException('Webhook source not found');
    const samplePhone =
      body?.phone || `9999${Math.floor(100000 + Math.random() * 899999)}`;
    return this.ingestByKey(source.webhookKey, {
      fullName: body?.fullName || `Sample ${source.defaultSource} Lead`,
      phone: samplePhone,
      email: body?.email || '',
      city: body?.city || 'New Delhi',
      loanType: body?.loanType || 'Personal Loan',
      loanAmount: body?.loanAmount ? Number(body.loanAmount) : 500000,
    });
  }
}
