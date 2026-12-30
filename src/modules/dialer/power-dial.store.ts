import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import Database from 'better-sqlite3';

export type PowerDispositionCode =
  | 'INTERESTED'
  | 'CALLBACK'
  | 'RNR'
  | 'BUSY'
  | 'DOCS_PENDING'
  | 'NOT_INTERESTED'
  | 'WRONG_NUMBER';

export interface PowerDialDispositionRecord {
  id?: number;
  phone: string;
  leadMongoId?: string;
  leadId?: string;
  customerName?: string;
  disposition: PowerDispositionCode;
  remarks?: string;
  nextFollowUpDate?: string;
  nextFollowUpTime?: string;
  source?: string;
  dialMode?: string;
  agentId?: string;
  agentName?: string;
  createdAt: string;
}

export interface FollowUpStateOverride {
  externalId: string;
  status?: string;
  followUpDate?: string;
  followUpTime?: string;
  remarks?: string;
  isDeleted?: number;
  updatedAt: string;
}

@Injectable()
export class PowerDialStore implements OnModuleDestroy {
  private readonly logger = new Logger(PowerDialStore.name);
  private db: Database.Database | null = null;
  private stmtInsert!: Database.Statement;
  private stmtByPhone!: Database.Statement;
  private stmtByPhoneAndAgent!: Database.Statement;
  private stmtRecent!: Database.Statement;
  private stmtRecentByAgent!: Database.Statement;
  private stmtLatestForPhone!: Database.Statement;
  private stmtUpsertOverride!: Database.Statement;
  private stmtGetAllOverrides!: Database.Statement;
  private stmtRecentFollowUps!: Database.Statement;

  private getDbPath(): string {
    const dir = path.resolve(process.cwd(), 'data', 'directory-cache');
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    return path.join(dir, 'power_dialer.db');
  }

  private ensureDb(): Database.Database {
    if (this.db) return this.db;
    const dbPath = this.getDbPath();
    const db = new Database(dbPath);

    // Keep RAM tiny on EC2 Small (2 MB SQLite cache cap) & zero Atlas storage used
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('cache_size = -2000');
    db.pragma('mmap_size = 0');

    db.exec(`
      CREATE TABLE IF NOT EXISTS power_dial_dispositions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        phone TEXT NOT NULL,
        leadMongoId TEXT DEFAULT '',
        leadId TEXT DEFAULT '',
        customerName TEXT DEFAULT '',
        disposition TEXT NOT NULL,
        remarks TEXT DEFAULT '',
        nextFollowUpDate TEXT DEFAULT '',
        nextFollowUpTime TEXT DEFAULT '',
        source TEXT DEFAULT 'POWER_DIALER',
        dialMode TEXT DEFAULT 'TEL_LINK',
        agentId TEXT DEFAULT '',
        agentName TEXT DEFAULT '',
        createdAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pdd_phone ON power_dial_dispositions(phone);
      CREATE INDEX IF NOT EXISTS idx_pdd_created ON power_dial_dispositions(createdAt);

      CREATE TABLE IF NOT EXISTS followup_state_overrides (
        externalId TEXT PRIMARY KEY,
        status TEXT DEFAULT '',
        followUpDate TEXT DEFAULT '',
        followUpTime TEXT DEFAULT '',
        remarks TEXT DEFAULT '',
        isDeleted INTEGER DEFAULT 0,
        updatedAt TEXT NOT NULL
      );
    `);

    this.stmtUpsertOverride = db.prepare(`
      INSERT INTO followup_state_overrides (
        externalId, status, followUpDate, followUpTime, remarks, isDeleted, updatedAt
      ) VALUES (
        @externalId, @status, @followUpDate, @followUpTime, @remarks, @isDeleted, @updatedAt
      )
      ON CONFLICT(externalId) DO UPDATE SET
        status = CASE WHEN excluded.status != '' THEN excluded.status ELSE followup_state_overrides.status END,
        followUpDate = CASE WHEN excluded.followUpDate != '' THEN excluded.followUpDate ELSE followup_state_overrides.followUpDate END,
        followUpTime = CASE WHEN excluded.followUpTime != '' THEN excluded.followUpTime ELSE followup_state_overrides.followUpTime END,
        remarks = CASE WHEN excluded.remarks != '' THEN excluded.remarks ELSE followup_state_overrides.remarks END,
        isDeleted = CASE WHEN excluded.isDeleted = 1 THEN 1 ELSE followup_state_overrides.isDeleted END,
        updatedAt = excluded.updatedAt
    `);

    this.stmtGetAllOverrides = db.prepare(`
      SELECT * FROM followup_state_overrides
    `);

    this.stmtRecentFollowUps = db.prepare(`
      SELECT * FROM power_dial_dispositions
      WHERE disposition IN ('CALLBACK', 'INTERESTED', 'DOCS_PENDING', 'RNR', 'BUSY')
         OR nextFollowUpDate != ''
      ORDER BY id DESC
      LIMIT ?
    `);

    this.stmtInsert = db.prepare(`
      INSERT INTO power_dial_dispositions (
        phone, leadMongoId, leadId, customerName, disposition,
        remarks, nextFollowUpDate, nextFollowUpTime, source,
        dialMode, agentId, agentName, createdAt
      ) VALUES (
        @phone, @leadMongoId, @leadId, @customerName, @disposition,
        @remarks, @nextFollowUpDate, @nextFollowUpTime, @source,
        @dialMode, @agentId, @agentName, @createdAt
      )
    `);

    this.stmtByPhone = db.prepare(`
      SELECT * FROM power_dial_dispositions
      WHERE phone = ?
      ORDER BY id DESC
      LIMIT ?
    `);

    this.stmtByPhoneAndAgent = db.prepare(`
      SELECT * FROM power_dial_dispositions
      WHERE phone = ? AND agentId = ?
      ORDER BY id DESC
      LIMIT ?
    `);

    this.stmtRecent = db.prepare(`
      SELECT * FROM power_dial_dispositions
      ORDER BY id DESC
      LIMIT ?
    `);

    this.stmtRecentByAgent = db.prepare(`
      SELECT * FROM power_dial_dispositions
      WHERE agentId = ?
      ORDER BY id DESC
      LIMIT ?
    `);

    this.stmtLatestForPhone = db.prepare(`
      SELECT * FROM power_dial_dispositions
      WHERE phone = ?
      ORDER BY id DESC
      LIMIT 1
    `);

    this.db = db;
    return db;
  }

  normalizePhone10(raw?: string | null): string {
    const digits = String(raw || '').replace(/\D/g, '');
    return digits.length >= 10 ? digits.slice(-10) : digits;
  }

  saveDisposition(
    record: Omit<PowerDialDispositionRecord, 'id'>,
  ): PowerDialDispositionRecord {
    const db = this.ensureDb();
    const p10 = this.normalizePhone10(record.phone);
    const createdAt = record.createdAt || new Date().toISOString();

    const payload = {
      phone: p10,
      leadMongoId: String(record.leadMongoId || ''),
      leadId: String(record.leadId || ''),
      customerName: String(record.customerName || ''),
      disposition: record.disposition,
      remarks: String(record.remarks || ''),
      nextFollowUpDate: String(record.nextFollowUpDate || ''),
      nextFollowUpTime: String(record.nextFollowUpTime || ''),
      source: String(record.source || 'POWER_DIALER'),
      dialMode: String(record.dialMode || 'TEL_LINK'),
      agentId: String(record.agentId || ''),
      agentName: String(record.agentName || ''),
      createdAt,
    };

    const res = this.stmtInsert.run(payload);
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

  getLatestByPhones(phones: string[]): Record<string, PowerDialDispositionRecord> {
    this.ensureDb();
    const out: Record<string, PowerDialDispositionRecord> = {};
    const seen = new Set<string>();

    for (const raw of phones || []) {
      const p10 = this.normalizePhone10(raw);
      if (!p10 || seen.has(p10)) continue;
      seen.add(p10);
      const row = this.stmtLatestForPhone.get(p10) as
        | PowerDialDispositionRecord
        | undefined;
      if (row) {
        out[p10] = row;
      }
    }
    return out;
  }

  getHistory(
    phone?: string,
    limit = 25,
    agentId?: string | null,
  ): PowerDialDispositionRecord[] {
    this.ensureDb();
    const safeLimit = Math.min(Math.max(1, Number(limit) || 25), 100);
    const cleanAgent = agentId ? String(agentId).trim() : '';

    if (phone && phone.trim()) {
      const p10 = this.normalizePhone10(phone);
      if (!p10) return [];
      if (cleanAgent) {
        return this.stmtByPhoneAndAgent.all(
          p10,
          cleanAgent,
          safeLimit,
        ) as PowerDialDispositionRecord[];
      }
      return this.stmtByPhone.all(p10, safeLimit) as PowerDialDispositionRecord[];
    }
    if (cleanAgent) {
      return this.stmtRecentByAgent.all(
        cleanAgent,
        safeLimit,
      ) as PowerDialDispositionRecord[];
    }
    return this.stmtRecent.all(safeLimit) as PowerDialDispositionRecord[];
  }

  getFollowUpDispositions(
    allowedAgentIds?: Set<string> | null,
    limit = 150,
  ): PowerDialDispositionRecord[] {
    this.ensureDb();
    const safeLimit = Math.min(Math.max(1, Number(limit) || 150), 300);
    const rows = this.stmtRecentFollowUps.all(
      safeLimit * 2,
    ) as PowerDialDispositionRecord[];

    const latestByPhone = new Map<string, PowerDialDispositionRecord>();
    for (const r of rows) {
      if (
        allowedAgentIds &&
        r.agentId &&
        !allowedAgentIds.has(String(r.agentId))
      ) {
        continue;
      }
      if (allowedAgentIds && !r.agentId) {
        continue;
      }
      if (!latestByPhone.has(r.phone)) {
        latestByPhone.set(r.phone, r);
      }
      if (latestByPhone.size >= safeLimit) break;
    }
    return Array.from(latestByPhone.values());
  }

  upsertFollowUpOverride(
    externalId: string,
    patch: Partial<FollowUpStateOverride>,
  ): FollowUpStateOverride {
    const db = this.ensureDb();
    const payload = {
      externalId: String(externalId),
      status: patch.status ? String(patch.status) : '',
      followUpDate: patch.followUpDate ? String(patch.followUpDate) : '',
      followUpTime: patch.followUpTime ? String(patch.followUpTime) : '',
      remarks: patch.remarks !== undefined ? String(patch.remarks) : '',
      isDeleted: patch.isDeleted ? 1 : 0,
      updatedAt: new Date().toISOString(),
    };
    this.stmtUpsertOverride.run(payload);
    try {
      db.pragma('wal_checkpoint(TRUNCATE)');
    } catch {
      // Ignore checkpoint errors
    }
    return payload;
  }

  getFollowUpOverridesMap(): Map<string, FollowUpStateOverride> {
    this.ensureDb();
    const rows = this.stmtGetAllOverrides.all() as FollowUpStateOverride[];
    const map = new Map<string, FollowUpStateOverride>();
    for (const r of rows) {
      map.set(r.externalId, r);
    }
    return map;
  }

  onModuleDestroy() {
    if (this.db) {
      try {
        this.db.close();
      } catch (e: any) {
        this.logger.warn(`Error closing power_dialer.db: ${e?.message || e}`);
      }
      this.db = null;
    }
  }
}
