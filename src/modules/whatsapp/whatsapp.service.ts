import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Lead, LeadDocument } from '../leads/schemas/lead.schema';
import { User, UserDocument } from '../users/schemas/user.schema';
import { Team, TeamDocument } from '../teams/schemas/team.schema';
import {
  SendWhatsappDto,
  SimulateInboundWhatsappDto,
  UpdateWhatsappRuleDto,
} from './dto/whatsapp.dto';
import {
  WhatsappDeliveryMode,
  WhatsappMessageRecord,
  WhatsappStore,
} from './whatsapp.store';

export interface DispositionAutomationResult {
  ruleKey: string;
  ruleEnabled: boolean;
  mode?: WhatsappDeliveryMode;
  status?: string;
  waUrl?: string;
  renderedMessage?: string;
}

@Injectable()
export class WhatsappService {
  private readonly logger = new Logger(WhatsappService.name);

  constructor(
    @InjectModel(Lead.name)
    private readonly leadModel: Model<LeadDocument>,
    @InjectModel(User.name)
    private readonly userModel: Model<UserDocument>,
    @InjectModel(Team.name)
    private readonly teamModel: Model<TeamDocument>,
    private readonly whatsappStore: WhatsappStore,
  ) {}

  private extractUserId(user?: any): string {
    return String(user?._id || user?.userId || user?.id || user?.sub || '').trim();
  }

  private extractUserName(user?: any): string {
    const full = `${user?.firstName || ''} ${user?.lastName || ''}`.trim();
    return full || user?.name || user?.email || 'Agent';
  }

  private async resolveHierarchyIds(user?: any): Promise<Set<string> | null> {
    if (!user) return null;
    const role = String(user?.role || '').toUpperCase().replace(/[\s-]+/g, '_');
    if (['SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'].includes(role)) return null;

    const rawId = this.extractUserId(user);
    if (!rawId) return new Set<string>();

    const allUsers = await this.userModel
      .find({ isActive: { $ne: false } })
      .select('_id reportsTo teamId')
      .lean();

    const childrenByManager = new Map<string, string[]>();
    const userById = new Map<string, any>();
    for (const u of allUsers as any[]) {
      const uid = u?._id?.toString();
      if (!uid) continue;
      userById.set(uid, u);
      const mgr = u.reportsTo ? u.reportsTo.toString() : '';
      if (mgr) {
        const list = childrenByManager.get(mgr) || [];
        list.push(uid);
        childrenByManager.set(mgr, list);
      }
    }

    const idSet = new Set<string>([rawId]);
    const queue: string[] = [rawId];
    while (queue.length > 0) {
      const curr = queue.shift()!;
      for (const childId of childrenByManager.get(curr) || []) {
        if (!idSet.has(childId)) {
          idSet.add(childId);
          queue.push(childId);
        }
      }
    }

    const selfUser = userById.get(rawId);
    const selfReportsTo = selfUser?.reportsTo ? selfUser.reportsTo.toString() : '';
    const selfObjId = Types.ObjectId.isValid(rawId) ? new Types.ObjectId(rawId) : null;
    if (selfObjId) {
      const managedTeams = await this.teamModel
        .find({ managerId: selfObjId, isActive: { $ne: false } })
        .select('_id members')
        .lean();
      for (const t of managedTeams as any[]) {
        const tid = t._id?.toString();
        const parentUser = selfReportsTo ? userById.get(selfReportsTo) : null;
        if (parentUser && parentUser.teamId?.toString() === tid) continue;
        if (Array.isArray(t.members)) {
          for (const m of t.members) {
            const mid = m ? m.toString() : '';
            if (mid && !userById.get(mid)?.reportsTo) {
              idSet.add(mid);
            }
          }
        }
      }
    }
    return idSet;
  }

  getCloudConfigStatus() {
    const token = process.env.WHATSAPP_ACCESS_TOKEN?.trim();
    const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID?.trim();
    return {
      configured: Boolean(token && phoneId),
      mode: (token && phoneId ? 'CLOUD_API' : 'WA_LINK') as WhatsappDeliveryMode,
      trackLoanUrl:
        process.env.FRONTEND_PUBLIC_URL?.trim() ||
        'https://f2crm.netlify.app/track-loan',
    };
  }

  private renderTemplateText(
    template: string,
    vars: { name?: string; loanType?: string; sendTrackLoanLink?: boolean },
  ): string {
    const name = vars.name?.trim() || 'Sir/Madam';
    const loanType = vars.loanType?.trim() || 'Loan';
    let text = String(template || '')
      .replace(/\{\{name\}\}/gi, name)
      .replace(/\{\{loanType\}\}/gi, loanType);

    if (vars.sendTrackLoanLink) {
      const trackUrl =
        process.env.FRONTEND_PUBLIC_URL?.trim() ||
        'https://f2crm.netlify.app/track-loan';
      text = `${text}\nTrack your application: ${trackUrl}`;
    }
    return text.trim();
  }

  private buildWaMeUrl(phone10: string, messageText: string): string {
    const target = phone10.length === 10 ? `91${phone10}` : phone10;
    return `https://wa.me/${target}?text=${encodeURIComponent(messageText)}`;
  }

  private async trySendViaMetaCloud(
    phone10: string,
    messageText: string,
  ): Promise<{ sent: boolean; waMessageId?: string; error?: string }> {
    const token = process.env.WHATSAPP_ACCESS_TOKEN?.trim();
    const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID?.trim();
    if (!token || !phoneId) {
      return { sent: false };
    }

    const to = phone10.length === 10 ? `91${phone10}` : phone10;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetch(
        `https://graph.facebook.com/v20.0/${phoneId}/messages`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            to,
            type: 'text',
            text: { body: messageText },
          }),
          signal: controller.signal,
        },
      );
      const data: any = await res.json().catch(() => ({}));
      if (res.ok && data?.messages?.[0]?.id) {
        return { sent: true, waMessageId: String(data.messages[0].id) };
      }
      const errMsg = data?.error?.message || `HTTP ${res.status}`;
      this.logger.warn(`Meta Cloud API send failed (${to}): ${errMsg}`);
      return { sent: false, error: errMsg };
    } catch (err: any) {
      this.logger.warn(`Meta Cloud API exception: ${err?.message || err}`);
      return { sent: false, error: err?.message || 'Network error' };
    } finally {
      clearTimeout(timer);
    }
  }

  private async resolveLeadContext(
    phone10: string,
    leadMongoId?: string,
    leadId?: string,
  ): Promise<LeadDocument | null> {
    if (leadMongoId && Types.ObjectId.isValid(leadMongoId)) {
      return this.leadModel.findById(leadMongoId);
    }
    if (leadId) {
      return this.leadModel.findOne({ leadId });
    }
    const escaped = phone10.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return this.leadModel
      .findOne({ phone: { $regex: `${escaped}$` }, isDeleted: false })
      .sort({ updatedAt: -1 });
  }

  async sendMessage(dto: SendWhatsappDto, user?: any) {
    const p10 = this.whatsappStore.normalizePhone10(dto.phone);
    if (!p10 || p10.length < 6) {
      throw new BadRequestException('Valid phone number is required.');
    }

    const lead = await this.resolveLeadContext(
      p10,
      dto.leadMongoId,
      dto.leadId,
    );

    const rule = dto.templateKey
      ? this.whatsappStore.getRule(dto.templateKey)
      : null;
    const messageText = dto.message?.trim()
      ? dto.message.trim()
      : rule
        ? this.renderTemplateText(rule.templateText, {
            name: dto.customerName || lead?.fullName,
            loanType: dto.loanType || lead?.loanType,
            sendTrackLoanLink: rule.sendTrackLoanLink,
          })
        : '';

    if (!messageText) {
      throw new BadRequestException(
        'Either message or a valid templateKey is required.',
      );
    }

    const waUrl = this.buildWaMeUrl(p10, messageText);
    const cloudRes = await this.trySendViaMetaCloud(p10, messageText);
    const mode: WhatsappDeliveryMode = cloudRes.sent ? 'CLOUD_API' : 'WA_LINK';
    const status = cloudRes.sent ? 'SENT' : 'READY_WA_LINK';

    const record = this.whatsappStore.saveMessage({
      phone: p10,
      leadMongoId: lead?._id?.toString() || dto.leadMongoId || '',
      leadId: lead?.leadId || dto.leadId || '',
      customerName: dto.customerName || lead?.fullName || '',
      direction: 'OUTBOUND',
      templateKey: dto.templateKey || 'CUSTOM',
      messageText,
      mode,
      status,
      waMessageId: cloudRes.waMessageId || '',
      triggerEvent: dto.triggerEvent || 'MANUAL',
      agentId: this.extractUserId(user),
      agentName: this.extractUserName(user),
      createdAt: new Date().toISOString(),
    });

    return {
      success: true,
      mode,
      status,
      waUrl,
      renderedMessage: messageText,
      record,
    };
  }

  async triggerDispositionAutomation(
    disposition: string,
    context: {
      phone: string;
      customerName?: string;
      leadMongoId?: string;
      leadId?: string;
      loanType?: string;
    },
    user?: any,
  ): Promise<DispositionAutomationResult> {
    const key = String(disposition || '').toUpperCase().trim();
    const rule = this.whatsappStore.getRule(key);
    if (!rule || !rule.enabled) {
      return { ruleKey: key, ruleEnabled: false };
    }

    const p10 = this.whatsappStore.normalizePhone10(context.phone);
    if (!p10 || p10.length < 6) {
      return { ruleKey: key, ruleEnabled: false };
    }

    const renderedMessage = this.renderTemplateText(rule.templateText, {
      name: context.customerName,
      loanType: context.loanType,
      sendTrackLoanLink: rule.sendTrackLoanLink,
    });
    const waUrl = this.buildWaMeUrl(p10, renderedMessage);

    // Only dispatch automatically if Meta Cloud API keys are configured;
    // otherwise return waUrl cleanly without logging unclicked drafts
    const cloudRes = await this.trySendViaMetaCloud(p10, renderedMessage);
    if (cloudRes.sent) {
      this.whatsappStore.saveMessage({
        phone: p10,
        leadMongoId: context.leadMongoId || '',
        leadId: context.leadId || '',
        customerName: context.customerName || '',
        direction: 'OUTBOUND',
        templateKey: key,
        messageText: renderedMessage,
        mode: 'CLOUD_API',
        status: 'SENT',
        waMessageId: cloudRes.waMessageId || '',
        triggerEvent: `AUTO_DISPOSITION_${key}`,
        agentId: this.extractUserId(user),
        agentName: this.extractUserName(user),
        createdAt: new Date().toISOString(),
      });
    }

    return {
      ruleKey: key,
      ruleEnabled: true,
      mode: cloudRes.sent ? 'CLOUD_API' : 'WA_LINK',
      status: cloudRes.sent ? 'SENT' : 'READY_WA_LINK',
      waUrl,
      renderedMessage,
    };
  }

  async getMessages(phone?: string, limit = 50, user?: any) {
    const allowedIds = await this.resolveHierarchyIds(user);
    const items = this.whatsappStore.getMessages(phone, limit, allowedIds);
    return {
      success: true,
      config: this.getCloudConfigStatus(),
      items,
    };
  }

  async getConversations(user?: any, limit = 60) {
    const allowedIds = await this.resolveHierarchyIds(user);
    const items = this.whatsappStore.getConversations(allowedIds, limit);
    return {
      success: true,
      config: this.getCloudConfigStatus(),
      items,
    };
  }

  getRules() {
    return {
      success: true,
      config: this.getCloudConfigStatus(),
      rules: this.whatsappStore.getRules(),
    };
  }

  updateRule(dto: UpdateWhatsappRuleDto, user?: any) {
    const role = String(user?.role || '').toUpperCase().replace(/[\s-]+/g, '_');
    if (user && !['SUPER_ADMIN', 'ADMIN'].includes(role)) {
      throw new BadRequestException(
        'Only Administrators can edit automation templates.',
      );
    }
    const updated = this.whatsappStore.upsertRule(dto.triggerKey, {
      enabled: dto.enabled,
      templateText: dto.templateText,
      sendTrackLoanLink: dto.sendTrackLoanLink,
    });
    return {
      success: true,
      rule: updated,
    };
  }

  async recordInboundMessage(dto: SimulateInboundWhatsappDto) {
    const p10 = this.whatsappStore.normalizePhone10(dto.phone);
    if (!p10 || p10.length < 6) {
      throw new BadRequestException('Valid phone number is required.');
    }
    const lead = await this.resolveLeadContext(p10, dto.leadMongoId);
    const saved = this.whatsappStore.saveMessage({
      phone: p10,
      leadMongoId: lead?._id?.toString() || dto.leadMongoId || '',
      leadId: lead?.leadId || '',
      customerName: dto.customerName || lead?.fullName || `Customer ${p10}`,
      direction: 'INBOUND',
      templateKey: '',
      messageText: dto.message.trim(),
      mode: 'CLOUD_API',
      status: 'RECEIVED',
      triggerEvent: 'INBOUND_REPLY',
      createdAt: new Date().toISOString(),
    });
    return { success: true, record: saved };
  }

  verifyWebhook(mode?: string, token?: string, challenge?: string) {
    const expected = process.env.WHATSAPP_VERIFY_TOKEN?.trim() || 'f2crm_wa_verify';
    if (mode === 'subscribe' && token === expected) {
      return challenge || 'OK';
    }
    throw new BadRequestException('Invalid webhook verification token.');
  }

  async handleWebhookPayload(body: any) {
    const entries = Array.isArray(body?.entry) ? body.entry : [];
    let processed = 0;

    for (const entry of entries) {
      const changes = Array.isArray(entry?.changes) ? entry.changes : [];
      for (const change of changes) {
        const val = change?.value;
        const contacts = Array.isArray(val?.contacts) ? val.contacts : [];
        const contactName = contacts?.[0]?.profile?.name || '';
        const messages = Array.isArray(val?.messages) ? val.messages : [];

        for (const msg of messages) {
          const fromPhone = this.whatsappStore.normalizePhone10(msg?.from);
          const textBody =
            msg?.text?.body ||
            msg?.button?.text ||
            (msg?.type ? `[${String(msg.type).toUpperCase()} Attachment]` : '');
          if (!fromPhone || !textBody) continue;

          const lead = await this.resolveLeadContext(fromPhone);
          this.whatsappStore.saveMessage({
            phone: fromPhone,
            leadMongoId: lead?._id?.toString() || '',
            leadId: lead?.leadId || '',
            customerName: contactName || lead?.fullName || `Customer ${fromPhone}`,
            direction: 'INBOUND',
            templateKey: '',
            messageText: textBody,
            mode: 'CLOUD_API',
            status: 'RECEIVED',
            waMessageId: msg?.id || '',
            triggerEvent: 'META_WEBHOOK',
            createdAt: new Date().toISOString(),
          });
          processed += 1;
        }
      }
    }
    return { success: true, processed };
  }
}
