import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import Database from 'better-sqlite3';

export interface WebhookSourceRecord {
  id: number;
  webhookKey: string;
  name: string;
  provider: string;
  defaultSource: string;
  verifyToken: string;
  isActive: boolean;
  roundRobinEnabled: boolean;
  eligibleUserIds: string[];
  lastAssignedIndex: number;
  receivedCount: number;
  dedupedCount: number;
  lastReceivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WebhookEventLogRecord {
  id: number;
  sourceId: number | null;
  sourceKey: string;
  sourceName: string;
  phone: string;
  customerName: string;
  action: 'CREATED' | 'DEDUPED_UPDATED' | 'REJECTED';
  leadId: string;
  leadMongoId: string;
  assignedToId: string;
  assignedToName: string;
  note: string;
  createdAt: string;
}

@Injectable()
export class WebhookRoutingStore implements OnModuleDestroy {
  private readonly logger = new Logger(WebhookRoutingStore.name);
  private readonly db: Database.Database;

  constructor() {
    const dir = path.join(process.cwd(), 'data');
    fs.mkdirSync(dir, { recursive: true });
    const dbPath = path.join(dir, 'webhooks-routing.sqlite');
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 5000');

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS webhook_sources (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        webhookKey TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'CUSTOM',
        defaultSource TEXT NOT NULL DEFAULT 'WEBHOOK',
        verifyToken TEXT NOT NULL DEFAULT 'f2_verify_token',
        isActive INTEGER NOT NULL DEFAULT 1,
        roundRobinEnabled INTEGER NOT NULL DEFAULT 1,
        eligibleUserIdsJson TEXT NOT NULL DEFAULT '[]',
        lastAssignedIndex INTEGER NOT NULL DEFAULT -1,
        receivedCount INTEGER NOT NULL DEFAULT 0,
        dedupedCount INTEGER NOT NULL DEFAULT 0,
        lastReceivedAt TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS webhook_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sourceId INTEGER,
        sourceKey TEXT NOT NULL,
        sourceName TEXT NOT NULL,
        phone TEXT NOT NULL DEFAULT '',
        customerName TEXT NOT NULL DEFAULT '',
        action TEXT NOT NULL,
        leadId TEXT NOT NULL DEFAULT '',
        leadMongoId TEXT NOT NULL DEFAULT '',
        assignedToId TEXT NOT NULL DEFAULT '',
        assignedToName TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        createdAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_wh_logs_created ON webhook_logs(createdAt DESC);

      CREATE TABLE IF NOT EXISTS mobile_devices (
        userId TEXT NOT NULL,
        deviceToken TEXT NOT NULL,
        platform TEXT NOT NULL DEFAULT 'android',
        appVersion TEXT NOT NULL DEFAULT '1.0.0',
        updatedAt TEXT NOT NULL,
        PRIMARY KEY (userId, deviceToken)
      );
    `);

    try {
      this.db.exec(
        "ALTER TABLE webhook_logs ADD COLUMN leadMongoId TEXT NOT NULL DEFAULT ''",
      );
    } catch {
      // Column already exists
    }

    this.seedDefaults();
  }

  onModuleDestroy() {
    try {
      this.db.close();
    } catch {
      // ignore close errors
    }
  }

  private seedDefaults() {
    const countRow = this.db
      .prepare('SELECT COUNT(*) as cnt FROM webhook_sources')
      .get() as { cnt: number };
    if (countRow && countRow.cnt > 0) return;

    const now = new Date().toISOString();
    const presets = [
      {
        webhookKey: 'meta-lead-ads',
        name: 'Meta Lead Ads (FB & Instagram)',
        provider: 'META_ADS',
        defaultSource: 'Facebook Ads',
      },
      {
        webhookKey: 'google-lead-form',
        name: 'Google Ads Lead Form Extension',
        provider: 'GOOGLE_ADS',
        defaultSource: 'Google Ads',
      },
      {
        webhookKey: 'website-loan-inquiry',
        name: 'F2 Website Inquiry Form',
        provider: 'WEBSITE',
        defaultSource: 'Website',
      },
      {
        webhookKey: 'channel-partner-api',
        name: 'Channel Partner / Justdial API',
        provider: 'PARTNER',
        defaultSource: 'Partner Webhook',
      },
    ];

    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO webhook_sources (
        webhookKey, name, provider, defaultSource, verifyToken,
        isActive, roundRobinEnabled, eligibleUserIdsJson,
        lastAssignedIndex, receivedCount, dedupedCount, createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, 1, 1, '[]', -1, 0, 0, ?, ?)
    `);

    const tx = this.db.transaction(() => {
      for (const p of presets) {
        const token = `f2_${crypto.randomBytes(6).toString('hex')}`;
        insert.run(
          p.webhookKey,
          p.name,
          p.provider,
          p.defaultSource,
          token,
          now,
          now,
        );
      }
    });
    tx();
    this.logger.log('Seeded default webhook lead capture sources into SQLite.');
  }

  private mapSource(row: any): WebhookSourceRecord {
    let eligibleUserIds: string[] = [];
    try {
      const parsed = JSON.parse(row.eligibleUserIdsJson || '[]');
      if (Array.isArray(parsed)) {
        eligibleUserIds = parsed.map((x) => String(x));
      }
    } catch {
      eligibleUserIds = [];
    }
    return {
      id: Number(row.id),
      webhookKey: String(row.webhookKey),
      name: String(row.name),
      provider: String(row.provider || 'CUSTOM'),
      defaultSource: String(row.defaultSource || 'WEBHOOK'),
      verifyToken: String(row.verifyToken || ''),
      isActive: Boolean(row.isActive),
      roundRobinEnabled: Boolean(row.roundRobinEnabled),
      eligibleUserIds,
      lastAssignedIndex: Number(row.lastAssignedIndex ?? -1),
      receivedCount: Number(row.receivedCount || 0),
      dedupedCount: Number(row.dedupedCount || 0),
      lastReceivedAt: row.lastReceivedAt || null,
      createdAt: String(row.createdAt),
      updatedAt: String(row.updatedAt),
    };
  }

  listSources(): WebhookSourceRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM webhook_sources ORDER BY id ASC')
      .all();
    return rows.map((r) => this.mapSource(r));
  }

  getSourceById(id: number): WebhookSourceRecord | null {
    const row = this.db
      .prepare('SELECT * FROM webhook_sources WHERE id = ?')
      .get(id);
    return row ? this.mapSource(row) : null;
  }

  getSourceByKey(webhookKey: string): WebhookSourceRecord | null {
    const row = this.db
      .prepare('SELECT * FROM webhook_sources WHERE webhookKey = ?')
      .get(webhookKey.trim());
    return row ? this.mapSource(row) : null;
  }

  createSource(input: {
    name: string;
    provider?: string;
    defaultSource?: string;
    roundRobinEnabled?: boolean;
    eligibleUserIds?: string[];
  }): WebhookSourceRecord {
    const now = new Date().toISOString();
    const slug = input.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32);
    const webhookKey = `${slug || 'source'}-${crypto.randomBytes(3).toString('hex')}`;
    const verifyToken = `f2_${crypto.randomBytes(6).toString('hex')}`;

    const info = this.db
      .prepare(
        `
        INSERT INTO webhook_sources (
          webhookKey, name, provider, defaultSource, verifyToken,
          isActive, roundRobinEnabled, eligibleUserIdsJson,
          lastAssignedIndex, receivedCount, dedupedCount, createdAt, updatedAt
        ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, -1, 0, 0, ?, ?)
      `,
      )
      .run(
        webhookKey,
        input.name.trim(),
        (input.provider || 'CUSTOM').trim().toUpperCase(),
        (input.defaultSource || input.name).trim(),
        verifyToken,
        input.roundRobinEnabled === false ? 0 : 1,
        JSON.stringify(input.eligibleUserIds || []),
        now,
        now,
      );

    return this.getSourceById(Number(info.lastInsertRowid))!;
  }

  updateSource(
    id: number,
    patch: {
      name?: string;
      defaultSource?: string;
      isActive?: boolean;
      roundRobinEnabled?: boolean;
      eligibleUserIds?: string[];
    },
  ): WebhookSourceRecord | null {
    const existing = this.getSourceById(id);
    if (!existing) return null;

    const now = new Date().toISOString();
    this.db
      .prepare(
        `
        UPDATE webhook_sources
        SET name = ?,
            defaultSource = ?,
            isActive = ?,
            roundRobinEnabled = ?,
            eligibleUserIdsJson = ?,
            updatedAt = ?
        WHERE id = ?
      `,
      )
      .run(
        patch.name !== undefined ? patch.name.trim() : existing.name,
        patch.defaultSource !== undefined
          ? patch.defaultSource.trim()
          : existing.defaultSource,
        patch.isActive !== undefined
          ? patch.isActive
            ? 1
            : 0
          : existing.isActive
            ? 1
            : 0,
        patch.roundRobinEnabled !== undefined
          ? patch.roundRobinEnabled
            ? 1
            : 0
          : existing.roundRobinEnabled
            ? 1
            : 0,
        patch.eligibleUserIds !== undefined
          ? JSON.stringify(patch.eligibleUserIds)
          : JSON.stringify(existing.eligibleUserIds),
        now,
        id,
      );

    return this.getSourceById(id);
  }

  deleteSource(id: number): boolean {
    const res = this.db
      .prepare('DELETE FROM webhook_sources WHERE id = ?')
      .run(id);
    return res.changes > 0;
  }

  advanceRoundRobinIndex(sourceId: number, poolSize: number): number {
    if (poolSize <= 0) return -1;
    const tx = this.db.transaction(() => {
      const row = this.db
        .prepare('SELECT lastAssignedIndex FROM webhook_sources WHERE id = ?')
        .get(sourceId) as { lastAssignedIndex?: number } | undefined;
      const prev = Number(row?.lastAssignedIndex ?? -1);
      const next = (prev + 1) % poolSize;
      this.db
        .prepare(
          'UPDATE webhook_sources SET lastAssignedIndex = ?, updatedAt = ? WHERE id = ?',
        )
        .run(next, new Date().toISOString(), sourceId);
      return next;
    });
    return tx();
  }

  recordOutcome(input: {
    sourceId: number | null;
    sourceKey: string;
    sourceName: string;
    phone: string;
    customerName: string;
    action: 'CREATED' | 'DEDUPED_UPDATED' | 'REJECTED';
    leadId?: string;
    leadMongoId?: string;
    assignedToId?: string;
    assignedToName?: string;
    note?: string;
  }): WebhookEventLogRecord {
    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      if (input.sourceId && input.action !== 'REJECTED') {
        this.db
          .prepare(
            `
            UPDATE webhook_sources
            SET receivedCount = receivedCount + 1,
                dedupedCount = dedupedCount + ?,
                lastReceivedAt = ?,
                updatedAt = ?
            WHERE id = ?
          `,
          )
          .run(input.action === 'DEDUPED_UPDATED' ? 1 : 0, now, now, input.sourceId);
      }

      const info = this.db
        .prepare(
          `
          INSERT INTO webhook_logs (
            sourceId, sourceKey, sourceName, phone, customerName,
            action, leadId, leadMongoId, assignedToId, assignedToName, note, createdAt
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        )
        .run(
          input.sourceId,
          input.sourceKey,
          input.sourceName,
          input.phone || '',
          input.customerName || '',
          input.action,
          input.leadId || '',
          input.leadMongoId || '',
          input.assignedToId || '',
          input.assignedToName || '',
          input.note || '',
          now,
        );

      return this.db
        .prepare('SELECT * FROM webhook_logs WHERE id = ?')
        .get(Number(info.lastInsertRowid)) as WebhookEventLogRecord;
    });
    return tx();
  }

  listLogs(limit = 50): WebhookEventLogRecord[] {
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    return this.db
      .prepare('SELECT * FROM webhook_logs ORDER BY id DESC LIMIT ?')
      .all(safeLimit) as WebhookEventLogRecord[];
  }

  registerMobileDevice(input: {
    userId: string;
    deviceToken: string;
    platform?: string;
    appVersion?: string;
  }) {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `
        INSERT INTO mobile_devices (userId, deviceToken, platform, appVersion, updatedAt)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(userId, deviceToken) DO UPDATE SET
          platform = excluded.platform,
          appVersion = excluded.appVersion,
          updatedAt = excluded.updatedAt
      `,
      )
      .run(
        input.userId,
        input.deviceToken.trim(),
        (input.platform || 'android').toLowerCase(),
        input.appVersion || '1.0.0',
        now,
      );
    return {
      success: true,
      userId: input.userId,
      platform: (input.platform || 'android').toLowerCase(),
      updatedAt: now,
    };
  }
}
