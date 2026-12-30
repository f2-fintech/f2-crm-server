import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import Database from 'better-sqlite3';

export type WhatsappDirection = 'OUTBOUND' | 'INBOUND';
export type WhatsappDeliveryMode = 'CLOUD_API' | 'WA_LINK';

export interface WhatsappMessageRecord {
  id?: number;
  phone: string;
  leadMongoId?: string;
  leadId?: string;
  customerName?: string;
  direction: WhatsappDirection;
  templateKey?: string;
  messageText: string;
  mode: WhatsappDeliveryMode;
  status: string;
  waMessageId?: string;
  triggerEvent?: string;
  agentId?: string;
  agentName?: string;
  createdAt: string;
}

export interface WhatsappAutomationRule {
  triggerKey: string;
  label: string;
  enabled: boolean;
  templateText: string;
  sendTrackLoanLink: boolean;
  updatedAt: string;
}

const DEFAULT_RULES: Array<Omit<WhatsappAutomationRule, 'updatedAt'>> = [
  {
    triggerKey: 'RNR',
    label: 'RNR (Ring No Response)',
    enabled: true,
    templateText:
      'Namaste {{name}}, F2 Fintech se call kiya tha aapki {{loanType}} enquiry ke liye par connect nahi ho paya. Kripya apna suitable callback time share karein.',
    sendTrackLoanLink: true,
  },
  {
    triggerKey: 'BUSY',
    label: 'Busy / Call Cut',
    enabled: true,
    templateText:
      'Hi {{name}}, F2 Fintech se connect karne ki koshish ki thi. Jab aap free hon tab batayein, hum aapka loan eligibility check complete kar denge.',
    sendTrackLoanLink: false,
  },
  {
    triggerKey: 'DOCS_PENDING',
    label: 'Documents Pending Checklist',
    enabled: true,
    templateText:
      'Hello {{name}}, aapki {{loanType}} process aage badhane ke liye kripya yeh documents share karein: 1) PAN Card 2) Aadhaar Card 3) Last 6 months Bank Statement 4) Income Proof / Salary Slips.',
    sendTrackLoanLink: true,
  },
  {
    triggerKey: 'CALLBACK',
    label: 'Callback Confirmation',
    enabled: true,
    templateText:
      'Hi {{name}}, F2 Fintech me aapka callback scheduled hai. Koi bhi document ya query ho toh yahan reply kar sakte hain.',
    sendTrackLoanLink: true,
  },
  {
    triggerKey: 'INTERESTED',
    label: 'Interested / Login Welcome',
    enabled: true,
    templateText:
      'Thank you {{name}} for speaking with F2 Fintech! Aapki {{loanType}} file ke liye hum best bank/NBFC offers share kar rahe hain.',
    sendTrackLoanLink: true,
  },
];

@Injectable()
export class WhatsappStore implements OnModuleDestroy {
  private readonly logger = new Logger(WhatsappStore.name);
  private db: Database.Database | null = null;
  private stmtInsertMsg!: Database.Statement;
  private stmtMsgsByPhone!: Database.Statement;
  private stmtMsgsRecent!: Database.Statement;
  private stmtMsgsRecentByAgent!: Database.Statement;
  private stmtGetRules!: Database.Statement;
  private stmtGetRuleByKey!: Database.Statement;
  private stmtUpsertRule!: Database.Statement;

  private getDbPath(): string {
    const dir = path.resolve(process.cwd(), 'data', 'directory-cache');
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    return path.join(dir, 'whatsapp_logs.db');
  }

  private ensureDb(): Database.Database {
    if (this.db) return this.db;
    const db = new Database(this.getDbPath());

    // EC2 Small (2 GB RAM) + Atlas Free Tier safe: 2 MB cache cap, 0 MB Atlas bloat
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('cache_size = -2000');
    db.pragma('mmap_size = 0');

    db.exec(`
      CREATE TABLE IF NOT EXISTS whatsapp_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        phone TEXT NOT NULL,
        leadMongoId TEXT DEFAULT '',
        leadId TEXT DEFAULT '',
        customerName TEXT DEFAULT '',
        direction TEXT NOT NULL,
        templateKey TEXT DEFAULT '',
        messageText TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        waMessageId TEXT DEFAULT '',
        triggerEvent TEXT DEFAULT '',
        agentId TEXT DEFAULT '',
        agentName TEXT DEFAULT '',
        createdAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_wa_phone ON whatsapp_messages(phone);
      CREATE INDEX IF NOT EXISTS idx_wa_created ON whatsapp_messages(createdAt);

      CREATE TABLE IF NOT EXISTS whatsapp_automation_rules (
        triggerKey TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        templateText TEXT NOT NULL,
        sendTrackLoanLink INTEGER NOT NULL DEFAULT 1,
        updatedAt TEXT NOT NULL
      );
    `);

    this.stmtInsertMsg = db.prepare(`
      INSERT INTO whatsapp_messages (
        phone, leadMongoId, leadId, customerName, direction,
        templateKey, messageText, mode, status, waMessageId,
        triggerEvent, agentId, agentName, createdAt
      ) VALUES (
        @phone, @leadMongoId, @leadId, @customerName, @direction,
        @templateKey, @messageText, @mode, @status, @waMessageId,
        @triggerEvent, @agentId, @agentName, @createdAt
      )
    `);

    this.stmtMsgsByPhone = db.prepare(`
      SELECT * FROM whatsapp_messages
      WHERE phone = ?
      ORDER BY id DESC
      LIMIT ?
    `);

    this.stmtMsgsRecent = db.prepare(`
      SELECT * FROM whatsapp_messages
      ORDER BY id DESC
      LIMIT ?
    `);

    this.stmtMsgsRecentByAgent = db.prepare(`
      SELECT * FROM whatsapp_messages
      WHERE agentId = ? OR direction = 'INBOUND'
      ORDER BY id DESC
      LIMIT ?
    `);

    this.stmtGetRules = db.prepare(`
      SELECT * FROM whatsapp_automation_rules
      ORDER BY triggerKey ASC
    `);

    this.stmtGetRuleByKey = db.prepare(`
      SELECT * FROM whatsapp_automation_rules
      WHERE triggerKey = ?
      LIMIT 1
    `);

    this.stmtUpsertRule = db.prepare(`
      INSERT INTO whatsapp_automation_rules (
        triggerKey, label, enabled, templateText, sendTrackLoanLink, updatedAt
      ) VALUES (
        @triggerKey, @label, @enabled, @templateText, @sendTrackLoanLink, @updatedAt
      )
      ON CONFLICT(triggerKey) DO UPDATE SET
        enabled = excluded.enabled,
        templateText = excluded.templateText,
        sendTrackLoanLink = excluded.sendTrackLoanLink,
        updatedAt = excluded.updatedAt
    `);

    // Seed default automation rules on first boot
    const existingCount = (
      db.prepare('SELECT COUNT(*) as c FROM whatsapp_automation_rules').get() as {
        c: number;
      }
    ).c;
    if (existingCount === 0) {
      const now = new Date().toISOString();
      const seedTx = db.transaction(() => {
        for (const rule of DEFAULT_RULES) {
          this.stmtUpsertRule.run({
            triggerKey: rule.triggerKey,
            label: rule.label,
            enabled: rule.enabled ? 1 : 0,
            templateText: rule.templateText,
            sendTrackLoanLink: rule.sendTrackLoanLink ? 1 : 0,
            updatedAt: now,
          });
        }
      });
      seedTx();
    }

    this.db = db;
    return db;
  }

  normalizePhone10(raw?: string | null): string {
    const digits = String(raw || '').replace(/\D/g, '');
    if (digits.length === 12 && digits.startsWith('91')) {
      return digits.slice(2);
    }
    return digits.length >= 10 ? digits.slice(-10) : digits;
  }

  saveMessage(
    msg: Omit<WhatsappMessageRecord, 'id'>,
  ): WhatsappMessageRecord {
    const db = this.ensureDb();
    const p10 = this.normalizePhone10(msg.phone);
    const createdAt = msg.createdAt || new Date().toISOString();
    const payload = {
      phone: p10,
      leadMongoId: String(msg.leadMongoId || ''),
      leadId: String(msg.leadId || ''),
      customerName: String(msg.customerName || ''),
      direction: msg.direction,
      templateKey: String(msg.templateKey || ''),
      messageText: String(msg.messageText || ''),
      mode: msg.mode,
      status: String(msg.status || 'SENT'),
      waMessageId: String(msg.waMessageId || ''),
      triggerEvent: String(msg.triggerEvent || ''),
      agentId: String(msg.agentId || ''),
      agentName: String(msg.agentName || ''),
      createdAt,
    };

    const res = this.stmtInsertMsg.run(payload);
    try {
      db.pragma('wal_checkpoint(TRUNCATE)');
    } catch {
      // Ignore checkpoint errors
    }

    return {
      ...payload,
      id: Number(res.lastInsertRowid),
    };
  }

  getMessages(
    phone?: string,
    limit = 50,
    allowedAgentIds?: Set<string> | null,
  ): WhatsappMessageRecord[] {
    this.ensureDb();
    const safeLimit = Math.min(Math.max(1, Number(limit) || 50), 200);

    if (phone && phone.trim()) {
      const p10 = this.normalizePhone10(phone);
      if (!p10) return [];
      const rows = this.stmtMsgsByPhone.all(
        p10,
        safeLimit,
      ) as WhatsappMessageRecord[];
      return rows.reverse();
    }

    if (allowedAgentIds && allowedAgentIds.size === 1) {
      const singleId = Array.from(allowedAgentIds)[0];
      return this.stmtMsgsRecentByAgent.all(
        singleId,
        safeLimit,
      ) as WhatsappMessageRecord[];
    }

    const rows = this.stmtMsgsRecent.all(
      safeLimit * 2,
    ) as WhatsappMessageRecord[];
    if (!allowedAgentIds) {
      return rows.slice(0, safeLimit);
    }
    return rows
      .filter(
        (r) =>
          r.direction === 'INBOUND' ||
          (r.agentId && allowedAgentIds.has(String(r.agentId))),
      )
      .slice(0, safeLimit);
  }

  getConversations(
    allowedAgentIds?: Set<string> | null,
    limit = 60,
  ): WhatsappMessageRecord[] {
    this.ensureDb();
    const rows = this.stmtMsgsRecent.all(400) as WhatsappMessageRecord[];
    const seenPhones = new Set<string>();
    const conversations: WhatsappMessageRecord[] = [];

    for (const r of rows) {
      if (
        allowedAgentIds &&
        r.direction !== 'INBOUND' &&
        (!r.agentId || !allowedAgentIds.has(String(r.agentId)))
      ) {
        continue;
      }
      if (!r.phone || seenPhones.has(r.phone)) continue;
      seenPhones.add(r.phone);
      conversations.push(r);
      if (conversations.length >= limit) break;
    }
    return conversations;
  }

  getRules(): WhatsappAutomationRule[] {
    this.ensureDb();
    const raw = this.stmtGetRules.all() as Array<any>;
    return raw.map((r) => ({
      triggerKey: r.triggerKey,
      label: r.label,
      enabled: Boolean(r.enabled),
      templateText: r.templateText,
      sendTrackLoanLink: Boolean(r.sendTrackLoanLink),
      updatedAt: r.updatedAt,
    }));
  }

  getRule(triggerKey: string): WhatsappAutomationRule | null {
    this.ensureDb();
    const r = this.stmtGetRuleByKey.get(
      String(triggerKey || '').toUpperCase().trim(),
    ) as any;
    if (!r) return null;
    return {
      triggerKey: r.triggerKey,
      label: r.label,
      enabled: Boolean(r.enabled),
      templateText: r.templateText,
      sendTrackLoanLink: Boolean(r.sendTrackLoanLink),
      updatedAt: r.updatedAt,
    };
  }

  upsertRule(
    triggerKey: string,
    patch: {
      label?: string;
      enabled: boolean;
      templateText: string;
      sendTrackLoanLink?: boolean;
    },
  ): WhatsappAutomationRule {
    const db = this.ensureDb();
    const key = String(triggerKey || '').toUpperCase().trim();
    const existing = this.getRule(key);
    const updatedAt = new Date().toISOString();
    const payload = {
      triggerKey: key,
      label: patch.label || existing?.label || key,
      enabled: patch.enabled ? 1 : 0,
      templateText: patch.templateText,
      sendTrackLoanLink:
        patch.sendTrackLoanLink !== undefined
          ? patch.sendTrackLoanLink
            ? 1
            : 0
          : existing?.sendTrackLoanLink
            ? 1
            : 0,
      updatedAt,
    };
    this.stmtUpsertRule.run(payload);
    try {
      db.pragma('wal_checkpoint(TRUNCATE)');
    } catch {
      // Ignore
    }
    return {
      triggerKey: payload.triggerKey,
      label: payload.label,
      enabled: Boolean(payload.enabled),
      templateText: payload.templateText,
      sendTrackLoanLink: Boolean(payload.sendTrackLoanLink),
      updatedAt,
    };
  }

  onModuleDestroy() {
    if (this.db) {
      try {
        this.db.close();
      } catch (e: any) {
        this.logger.warn(`Error closing whatsapp_logs.db: ${e?.message || e}`);
      }
      this.db = null;
    }
  }
}
