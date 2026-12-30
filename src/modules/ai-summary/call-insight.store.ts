import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';

export interface CallInsightData {
  logId: string;
  phone: string;
  customerName: string;
  agentName: string;
  duration: string;
  recordingPath: string;
  detectedLanguage: string;
  sentiment: 'HOT' | 'WARM' | 'COLD' | 'NOT_INTERESTED';
  sentimentReason: string;
  qaScore: number;
  qaBreakdown: {
    greeting: number;
    clarity: number;
    discovery: number;
    objectionHandling: number;
    closing: number;
  };
  coachingTip: string;
  summaryBullets: string[];
  nextBestAction: string;
  loanDetailsMentioned: {
    loanType?: string;
    amount?: string;
    lender?: string;
    urgency?: string;
  };
  transcript: string;
  modelUsed: string;
  analyzedAt: string;
}

const CACHE_ROOT = path.resolve('./data/directory-cache');
const INSIGHTS_DB_PATH = path.join(CACHE_ROOT, 'call_insights.db');

@Injectable()
export class CallInsightStore implements OnModuleDestroy {
  private readonly logger = new Logger(CallInsightStore.name);
  private db!: Database.Database;

  constructor() {
    if (!fs.existsSync(CACHE_ROOT)) {
      fs.mkdirSync(CACHE_ROOT, { recursive: true });
    }
    this.initDb();
  }

  private initDb() {
    this.db = new Database(INSIGHTS_DB_PATH);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('cache_size = -2000');
    this.db.pragma('mmap_size = 0');
    this.db.pragma('temp_store = FILE');
    this.db.pragma('busy_timeout = 5000');

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS call_insights (
        logId TEXT PRIMARY KEY,
        normPhone TEXT,
        customerName TEXT,
        agentName TEXT,
        sentiment TEXT,
        qaScore REAL,
        payloadJson TEXT NOT NULL,
        analyzedAt TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_ci_phone ON call_insights(normPhone, analyzedAt);
    `);
  }

  onModuleDestroy() {
    try {
      if (this.db?.open) this.db.close();
    } catch {}
  }

  private norm10(raw?: string): string {
    const d = String(raw || '').replace(/\D/g, '');
    return d.length >= 10 ? d.slice(-10) : d;
  }

  getByLogId(logId: string): CallInsightData | null {
    const row = this.db
      .prepare('SELECT payloadJson FROM call_insights WHERE logId = ? LIMIT 1')
      .get(String(logId || '').trim()) as { payloadJson?: string } | undefined;
    if (!row?.payloadJson) return null;
    try {
      return JSON.parse(row.payloadJson) as CallInsightData;
    } catch {
      return null;
    }
  }

  getBatchSummaries(
    logIds: string[],
  ): Record<
    string,
    {
      sentiment: string;
      qaScore: number;
      headline: string;
      analyzedAt: string;
    }
  > {
    const cleanIds = Array.from(
      new Set((logIds || []).map((x) => String(x || '').trim()).filter(Boolean)),
    ).slice(0, 200);
    if (!cleanIds.length) return {};

    const out: Record<
      string,
      { sentiment: string; qaScore: number; headline: string; analyzedAt: string }
    > = {};
    const ph = cleanIds.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT logId, sentiment, qaScore, payloadJson, analyzedAt
         FROM call_insights
         WHERE logId IN (${ph})`,
      )
      .all(...cleanIds) as Array<{
      logId: string;
      sentiment: string;
      qaScore: number;
      payloadJson: string;
      analyzedAt: string;
    }>;

    for (const r of rows) {
      let headline = '';
      try {
        const parsed = JSON.parse(r.payloadJson);
        headline = parsed?.summaryBullets?.[0] || parsed?.nextBestAction || '';
      } catch {}
      out[r.logId] = {
        sentiment: r.sentiment || 'WARM',
        qaScore: Number(r.qaScore) || 0,
        headline,
        analyzedAt: r.analyzedAt,
      };
    }
    return out;
  }

  getByPhone(rawPhone: string, limit = 10): CallInsightData[] {
    const p10 = this.norm10(rawPhone);
    if (!p10) return [];
    const rows = this.db
      .prepare(
        `SELECT payloadJson FROM call_insights
         WHERE normPhone = ?
         ORDER BY analyzedAt DESC
         LIMIT ?`,
      )
      .all(p10, limit) as Array<{ payloadJson: string }>;

    const out: CallInsightData[] = [];
    for (const r of rows) {
      try {
        out.push(JSON.parse(r.payloadJson) as CallInsightData);
      } catch {}
    }
    return out;
  }

  save(data: CallInsightData) {
    const p10 = this.norm10(data.phone);
    this.db
      .prepare(
        `INSERT INTO call_insights (
           logId, normPhone, customerName, agentName, sentiment, qaScore, payloadJson, analyzedAt
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(logId) DO UPDATE SET
           normPhone = excluded.normPhone,
           customerName = excluded.customerName,
           agentName = excluded.agentName,
           sentiment = excluded.sentiment,
           qaScore = excluded.qaScore,
           payloadJson = excluded.payloadJson,
           analyzedAt = excluded.analyzedAt`,
      )
      .run(
        data.logId,
        p10,
        data.customerName || '',
        data.agentName || '',
        data.sentiment,
        data.qaScore,
        JSON.stringify(data),
        data.analyzedAt,
      );
    try {
      this.db.pragma('wal_checkpoint(TRUNCATE)');
    } catch {}
    this.logger.debug(`Saved AI call insight for logId=${data.logId}`);
  }
}
