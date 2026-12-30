import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';
import { MisRow, MisRowDocument } from './schemas/mis-suite.schemas';
import { makeRecordKey } from './utils/record-key';

export interface LocalMisRow {
  _id: string;
  sheetId: string;
  fileName: string;
  sheetName: string;
  sourceId: string;
  folderPath: string;
  rowNum: number;
  customerName: string | null;
  normName: string | null;
  phoneRaw: string | null;
  normPhone: string | null;
  secondaryPhone: string | null;
  pan: string | null;
  aadhar: string | null;
  city: string | null;
  state: string | null;
  lender: string | null;
  loanAmount: string | null;
  statusVal: string | null;
  searchText: string;
  rawRow: Record<string, any>;
}

export interface MisWriteSession {
  appendBatch: (rows: Omit<LocalMisRow, '_id'>[]) => Promise<void>;
  commit: () => Promise<void>;
  abort: () => Promise<void>;
}

const CACHE_ROOT = path.resolve('./data/directory-cache');
const MIS_DB_PATH = path.join(CACHE_ROOT, 'mis_rows.db');
const LEGACY_MIS_ROW_DIR = path.join(CACHE_ROOT, 'mis-row-store');
const READ_CHUNK_BYTES = 512 * 1024;

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function escapeLike(val: string): string {
  return val.replace(/[\\%_]/g, '\\$&');
}

function trimTrailingEmpty(vals: any[]): any[] {
  let end = vals.length;
  while (
    end > 0 &&
    (vals[end - 1] === '' || vals[end - 1] === null || vals[end - 1] === undefined)
  ) {
    end--;
  }
  return end === vals.length ? vals : vals.slice(0, end);
}

@Injectable()
export class LocalMisRowStore implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LocalMisRowStore.name);
  private db!: Database.Database;

  constructor(
    @InjectModel(MisRow.name)
    private readonly legacyMisRowModel: Model<MisRowDocument>,
  ) {
    if (!fs.existsSync(CACHE_ROOT)) {
      fs.mkdirSync(CACHE_ROOT, { recursive: true });
    }
    this.initDb();
  }

  private initDb() {
    this.db = new Database(MIS_DB_PATH);
    // Capped 4 MB cache, no mmap RSS bloat, temp_store on disk
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('cache_size = -4000');
    this.db.pragma('mmap_size = 0');
    this.db.pragma('temp_store = FILE');
    this.db.pragma('busy_timeout = 5000');

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mis_tab_meta (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sheetId TEXT NOT NULL,
        fileName TEXT NOT NULL,
        sheetName TEXT NOT NULL,
        sourceId TEXT NOT NULL,
        folderPath TEXT NOT NULL,
        headersJson TEXT NOT NULL,
        UNIQUE(sheetId, sheetName)
      );

      CREATE TABLE IF NOT EXISTS mis_rows (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        metaId INTEGER NOT NULL,
        sheetId TEXT NOT NULL,
        sheetName TEXT NOT NULL,
        rowNum INTEGER NOT NULL,
        customerName TEXT,
        normName TEXT,
        phoneRaw TEXT,
        normPhone TEXT,
        secondaryPhone TEXT,
        pan TEXT,
        aadhar TEXT,
        city TEXT,
        state TEXT,
        lender TEXT,
        loanAmount TEXT,
        statusVal TEXT,
        valsJson TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_mis_normPhone ON mis_rows(normPhone);
      CREATE INDEX IF NOT EXISTS idx_mis_secPhone ON mis_rows(secondaryPhone);
      CREATE INDEX IF NOT EXISTS idx_mis_pan ON mis_rows(pan);
      CREATE INDEX IF NOT EXISTS idx_mis_aadhar ON mis_rows(aadhar);
      CREATE INDEX IF NOT EXISTS idx_mis_sheet_tab_row ON mis_rows(sheetId, sheetName, rowNum);

      DELETE FROM mis_rows WHERE sheetId LIKE '!_!_stg!_!_%' ESCAPE '!';
      DELETE FROM mis_tab_meta WHERE sheetId LIKE '!_!_stg!_!_%' ESCAPE '!';
    `);
  }

  async onModuleInit() {
    await this.migrateLegacyMisStoreIfNeeded();

    const total = this.countAll();
    if (total > 0) {
      this.logger.log(
        `SQLite MIS index ready: ${total.toLocaleString()} rows on disk (0MB MongoDB Atlas).`,
      );
    }

    try {
      const cnt = await this.legacyMisRowModel.estimatedDocumentCount();
      if (cnt > 0) {
        this.logger.warn(
          `Clearing legacy MongoDB mis_rows (${cnt.toLocaleString()} docs) to protect Atlas 512MB quota (MIS rows now live in SQLite disk DB)...`,
        );
        try {
          await this.legacyMisRowModel.collection.drop();
          this.logger.log('Dropped legacy mis_rows collection from MongoDB Atlas.');
        } catch {
          await this.legacyMisRowModel.deleteMany({});
          this.logger.log('Emptied legacy mis_rows documents from MongoDB Atlas.');
        }
      }
    } catch (err: any) {
      this.logger.warn(`Legacy mis_rows cleanup notice: ${err?.message || err}`);
    }
  }

  onModuleDestroy() {
    try {
      if (this.db?.open) this.db.close();
    } catch {}
  }

  private async migrateLegacyMisStoreIfNeeded() {
    if (!fs.existsSync(LEGACY_MIS_ROW_DIR)) return;
    const files = fs
      .readdirSync(LEGACY_MIS_ROW_DIR)
      .filter((f) => f.endsWith('.jsonl') && !f.endsWith('.tmp'));
    if (!files.length) return;

    for (const file of files) {
      const sheetIdFromName = file.replace(/\.jsonl$/, '');
      const fullPath = path.join(LEGACY_MIS_ROW_DIR, file);
      if (this.countBySheet(sheetIdFromName) > 0) {
        try {
          fs.unlinkSync(fullPath);
        } catch {}
        continue;
      }
      try {
        await this.importLegacyJsonl(fullPath);
        try {
          fs.unlinkSync(fullPath);
        } catch {}
      } catch (err: any) {
        this.logger.warn(`Legacy MIS SQLite migration skipped for ${file}: ${err?.message || err}`);
      }
    }
  }

  private async importLegacyJsonl(filePath: string) {
    const localMetas = new Map<
      number,
      {
        sheetId: string;
        fileName: string;
        sheetName: string;
        sourceId: string;
        folderPath: string;
        headers: string[];
      }
    >();

    let writer: MisWriteSession | null = null;
    let batch: Omit<LocalMisRow, '_id'>[] = [];
    const fh = await fs.promises.open(filePath, 'r');
    const chunkBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let carry = Buffer.alloc(0);
    let filePos = 0;

    const flushBatch = async () => {
      if (!batch.length || !writer) return;
      await writer.appendBatch(batch.splice(0, batch.length));
    };

    const handleLine = async (lineStr: string) => {
      if (!lineStr) return;
      const first = lineStr.charCodeAt(0);
      if (first === 123) {
        const obj = JSON.parse(lineStr);
        if (obj && obj.t === 'm') {
          localMetas.set(Number(obj.k), {
            sheetId: obj.sheetId || '',
            fileName: obj.fileName || '',
            sheetName: obj.sheetName || '',
            sourceId: obj.sourceId || 'mis_sheet',
            folderPath: obj.folderPath || 'Google Sheets MIS',
            headers: Array.isArray(obj.headers) ? obj.headers : [],
          });
          if (!writer && obj.sheetId) {
            writer = await this.beginSheetWrite(obj.sheetId);
          }
        }
      } else if (first === 91) {
        const arr = JSON.parse(lineStr);
        const meta = localMetas.get(Number(arr[0]));
        if (!meta) return;
        const vals: any[] = Array.isArray(arr[14]) ? arr[14] : [];
        const rawRow: Record<string, any> = {};
        for (let i = 0; i < meta.headers.length; i++) {
          rawRow[meta.headers[i]] = i < vals.length && vals[i] !== undefined ? vals[i] : '';
        }
        for (let i = meta.headers.length; i < vals.length; i++) {
          rawRow[`Column_${i + 1}`] = vals[i];
        }
        batch.push({
          sheetId: meta.sheetId,
          fileName: meta.fileName,
          sheetName: meta.sheetName,
          sourceId: meta.sourceId,
          folderPath: meta.folderPath,
          rowNum: Number(arr[1]) || 0,
          customerName: arr[2] ?? null,
          normName: arr[3] ?? null,
          phoneRaw: arr[4] ?? null,
          normPhone: arr[5] ?? null,
          secondaryPhone: arr[6] ?? null,
          pan: arr[7] ?? null,
          aadhar: arr[8] ?? null,
          city: arr[9] ?? null,
          state: arr[10] ?? null,
          lender: arr[11] ?? null,
          loanAmount: arr[12] ?? null,
          statusVal: arr[13] ?? null,
          searchText: '',
          rawRow,
        });
        if (batch.length >= 2000) {
          await flushBatch();
        }
      }
    };

    try {
      while (true) {
        const { bytesRead } = await fh.read(chunkBuf, 0, READ_CHUNK_BYTES, filePos);
        if (bytesRead <= 0) break;

        const combined = carry.length
          ? Buffer.concat([carry, chunkBuf.subarray(0, bytesRead)])
          : chunkBuf.subarray(0, bytesRead);
        filePos += bytesRead;

        let lineStart = 0;
        let nlIdx = combined.indexOf(10, lineStart);
        while (nlIdx !== -1) {
          let lineEnd = nlIdx;
          if (lineEnd > lineStart && combined[lineEnd - 1] === 13) lineEnd--;
          if (lineEnd > lineStart) {
            await handleLine(combined.subarray(lineStart, lineEnd).toString('utf8'));
          }
          lineStart = nlIdx + 1;
          nlIdx = combined.indexOf(10, lineStart);
        }
        carry =
          lineStart < combined.length
            ? Buffer.from(combined.subarray(lineStart))
            : Buffer.alloc(0);
      }

      if (carry.length > 0) {
        let end = carry.length;
        if (carry[end - 1] === 13) end--;
        if (end > 0) {
          await handleLine(carry.subarray(0, end).toString('utf8'));
        }
      }

      await flushBatch();
      if (writer) await (writer as MisWriteSession).commit();
    } catch (err) {
      if (writer) await (writer as MisWriteSession).abort();
      throw err;
    } finally {
      await fh.close();
    }
  }

  private hydrateJoinedRow(row: any): LocalMisRow {
    let headers: string[] = [];
    let vals: any[] = [];
    try {
      headers = JSON.parse(row.headersJson || '[]');
    } catch {}
    try {
      vals = JSON.parse(row.valsJson || '[]');
    } catch {}

    const rawRow: Record<string, any> = {};
    for (let i = 0; i < headers.length; i++) {
      rawRow[headers[i]] = i < vals.length && vals[i] !== undefined ? vals[i] : '';
    }
    for (let i = headers.length; i < vals.length; i++) {
      rawRow[`Column_${i + 1}`] = vals[i];
    }

    return {
      _id: makeRecordKey({
        fileId: row.sheetId,
        sheetName: row.sheetName,
        rowNum: row.rowNum,
      }),
      sheetId: row.sheetId,
      fileName: row.fileName,
      sheetName: row.sheetName,
      sourceId: row.sourceId,
      folderPath: row.folderPath,
      rowNum: row.rowNum,
      customerName: row.customerName ?? null,
      normName: row.normName ?? null,
      phoneRaw: row.phoneRaw ?? null,
      normPhone: row.normPhone ?? null,
      secondaryPhone: row.secondaryPhone ?? null,
      pan: row.pan ?? null,
      aadhar: row.aadhar ?? null,
      city: row.city ?? null,
      state: row.state ?? null,
      lender: row.lender ?? null,
      loanAmount: row.loanAmount ?? null,
      statusVal: row.statusVal ?? null,
      searchText: '',
      rawRow,
    };
  }

  async beginSheetWrite(sheetId: string): Promise<MisWriteSession> {
    const stagingSheetId = `__stg__${sheetId}__${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const delRows = this.db.prepare('DELETE FROM mis_rows WHERE sheetId = ?');
    const delMeta = this.db.prepare('DELETE FROM mis_tab_meta WHERE sheetId = ?');

    const upsertMeta = this.db.prepare(`
      INSERT INTO mis_tab_meta (sheetId, fileName, sheetName, sourceId, folderPath, headersJson)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(sheetId, sheetName) DO UPDATE SET
        fileName = excluded.fileName,
        sourceId = excluded.sourceId,
        folderPath = excluded.folderPath
      RETURNING id
    `);
    const updateMetaHeaders = this.db.prepare(`
      UPDATE mis_tab_meta SET headersJson = ? WHERE id = ?
    `);
    const insertRow = this.db.prepare(`
      INSERT INTO mis_rows (
        metaId, sheetId, sheetName, rowNum,
        customerName, normName, phoneRaw, normPhone, secondaryPhone,
        pan, aadhar, city, state, lender, loanAmount, statusVal, valsJson
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const tabMap = new Map<
      string,
      { metaId: number; headers: string[]; headerIdx: Map<string, number> }
    >();

    const writeBatchTx = this.db.transaction((rowsInput: Omit<LocalMisRow, '_id'>[]) => {
      for (let i = 0; i < rowsInput.length; i++) {
        const r = rowsInput[i];
        const tabKey = `${r.sheetId}\0${r.sheetName}`;
        let entry = tabMap.get(tabKey);
        if (!entry) {
          const metaRow = upsertMeta.get(
            stagingSheetId,
            r.fileName,
            r.sheetName,
            r.sourceId || 'mis_sheet',
            r.folderPath || 'Google Sheets MIS',
            '[]',
          ) as { id: number };
          entry = {
            metaId: Number(metaRow.id),
            headers: [],
            headerIdx: new Map<string, number>(),
          };
          tabMap.set(tabKey, entry);
        }

        const prevLen = entry.headers.length;
        const raw = r.rawRow || {};
        const rawKeys = Object.keys(raw);
        const vals: any[] = new Array(entry.headers.length).fill('');
        for (let k = 0; k < rawKeys.length; k++) {
          const col = rawKeys[k];
          let pos = entry.headerIdx.get(col);
          if (pos === undefined) {
            pos = entry.headers.length;
            entry.headers.push(col);
            entry.headerIdx.set(col, pos);
          }
          vals[pos] = raw[col];
        }
        if (entry.headers.length > prevLen) {
          updateMetaHeaders.run(JSON.stringify(entry.headers), entry.metaId);
        }

        insertRow.run(
          entry.metaId,
          stagingSheetId,
          r.sheetName,
          r.rowNum,
          r.customerName,
          r.normName,
          r.phoneRaw,
          r.normPhone,
          r.secondaryPhone,
          r.pan,
          r.aadhar,
          r.city,
          r.state,
          r.lender,
          r.loanAmount,
          r.statusVal,
          JSON.stringify(trimTrailingEmpty(vals)),
        );
      }
    });

    const swapCommitTx = this.db.transaction(() => {
      delRows.run(sheetId);
      delMeta.run(sheetId);
      this.db.prepare('UPDATE mis_tab_meta SET sheetId = ? WHERE sheetId = ?').run(sheetId, stagingSheetId);
      this.db.prepare('UPDATE mis_rows SET sheetId = ? WHERE sheetId = ?').run(sheetId, stagingSheetId);
    });

    return {
      appendBatch: async (rowsInput: Omit<LocalMisRow, '_id'>[]) => {
        if (!rowsInput.length) return;
        writeBatchTx(rowsInput);
        await yieldEventLoop();
      },
      commit: async () => {
        swapCommitTx();
        try {
          this.db.pragma('wal_checkpoint(TRUNCATE)');
        } catch {}
      },
      abort: async () => {
        delRows.run(stagingSheetId);
        delMeta.run(stagingSheetId);
      },
    };
  }

  deleteBySheet(sheetId: string) {
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM mis_rows WHERE sheetId = ?').run(sheetId);
      this.db.prepare('DELETE FROM mis_tab_meta WHERE sheetId = ?').run(sheetId);
    });
    tx();
  }

  countAll(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM mis_rows WHERE sheetId NOT LIKE '\\_\\_stg\\_\\_%' ESCAPE '\\'")
      .get() as { cnt: number };
    return row?.cnt || 0;
  }

  countBySheet(sheetId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM mis_rows WHERE sheetId = ?')
      .get(sheetId) as { cnt: number };
    return row?.cnt || 0;
  }

  private buildScopeWhere(sheetId?: string, tabName?: string): { sql: string; params: any[] } {
    const conds: string[] = ["r.sheetId NOT LIKE '\\_\\_stg\\_\\_%' ESCAPE '\\'"];
    const params: any[] = [];
    if (sheetId && sheetId !== 'all') {
      conds.push('r.sheetId = ?');
      params.push(sheetId);
    }
    if (tabName && tabName !== 'all') {
      conds.push('r.sheetName = ?');
      params.push(tabName);
    }
    return { sql: conds.join(' AND '), params };
  }

  getSampleRows(sheetId?: string, tabName?: string, limit = 50): LocalMisRow[] {
    const { sql, params } = this.buildScopeWhere(sheetId, tabName);
    return this.db
      .prepare(
        `SELECT r.*, m.fileName, m.sourceId, m.folderPath, m.headersJson
         FROM mis_rows r
         JOIN mis_tab_meta m ON r.metaId = m.id
         WHERE ${sql}
         LIMIT ?`,
      )
      .all(...params, limit)
      .map((r) => this.hydrateJoinedRow(r));
  }

  getRowsByFilter(
    sheetId?: string,
    tabName?: string,
    sortByRowNum = false,
  ): LocalMisRow[] {
    const { sql, params } = this.buildScopeWhere(sheetId, tabName);
    const orderSql = sortByRowNum ? 'ORDER BY r.rowNum ASC' : '';
    return this.db
      .prepare(
        `SELECT r.*, m.fileName, m.sourceId, m.folderPath, m.headersJson
         FROM mis_rows r
         JOIN mis_tab_meta m ON r.metaId = m.id
         WHERE ${sql}
         ${orderSql}`,
      )
      .all(...params)
      .map((r) => this.hydrateJoinedRow(r));
  }

  findByPhones(phones: string[]): LocalMisRow[] {
    if (!phones.length) return [];
    const seenIds = new Set<number>();
    const out: LocalMisRow[] = [];
    const CHUNK = 400;
    for (let i = 0; i < phones.length; i += CHUNK) {
      const slice = phones.slice(i, i + CHUNK);
      const ph = slice.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT r.*, m.fileName, m.sourceId, m.folderPath, m.headersJson
           FROM mis_rows r
           JOIN mis_tab_meta m ON r.metaId = m.id
           WHERE (r.normPhone IN (${ph}) OR r.secondaryPhone IN (${ph}))`,
        )
        .all(...slice, ...slice) as any[];
      for (const r of rows) {
        if (seenIds.has(r.id)) continue;
        seenIds.add(r.id);
        out.push(this.hydrateJoinedRow(r));
      }
    }
    return out;
  }

  async searchForCustomerLookup(options: {
    field: string;
    query: string;
    cleanDigits: string;
    cleanAlpha: string;
    limit?: number;
  }): Promise<LocalMisRow[]> {
    const cap = options.limit || 50;
    const { field, query, cleanDigits, cleanAlpha } = options;

    if (field === 'phone') {
      const p10 = cleanDigits.length >= 10 ? cleanDigits.slice(-10) : cleanDigits;
      if (p10.length === 10) {
        return this.db
          .prepare(
            `SELECT r.*, m.fileName, m.sourceId, m.folderPath, m.headersJson
             FROM mis_rows r
             JOIN mis_tab_meta m ON r.metaId = m.id
             WHERE r.normPhone = ? OR r.secondaryPhone = ?
             LIMIT ?`,
          )
          .all(p10, p10, cap)
          .map((r) => this.hydrateJoinedRow(r));
      }
      const pLike = `%${escapeLike(p10)}%`;
      return this.db
        .prepare(
          `SELECT r.*, m.fileName, m.sourceId, m.folderPath, m.headersJson
           FROM mis_rows r
           JOIN mis_tab_meta m ON r.metaId = m.id
           WHERE r.normPhone LIKE ? ESCAPE '\\' OR r.phoneRaw LIKE ? ESCAPE '\\'
           LIMIT ?`,
        )
        .all(pLike, pLike, cap)
        .map((r) => this.hydrateJoinedRow(r));
    }

    if (field === 'pan') {
      if (cleanAlpha.length === 10) {
        return this.db
          .prepare(
            `SELECT r.*, m.fileName, m.sourceId, m.folderPath, m.headersJson
             FROM mis_rows r
             JOIN mis_tab_meta m ON r.metaId = m.id
             WHERE r.pan = ?
             LIMIT ?`,
          )
          .all(cleanAlpha, cap)
          .map((r) => this.hydrateJoinedRow(r));
      }
      const panLike = `%${escapeLike(cleanAlpha)}%`;
      return this.db
        .prepare(
          `SELECT r.*, m.fileName, m.sourceId, m.folderPath, m.headersJson
           FROM mis_rows r
           JOIN mis_tab_meta m ON r.metaId = m.id
           WHERE r.pan LIKE ? ESCAPE '\\' OR r.valsJson LIKE ? ESCAPE '\\'
           LIMIT ?`,
        )
        .all(panLike, panLike, cap)
        .map((r) => this.hydrateJoinedRow(r));
    }

    if (field === 'aadhar') {
      const adLike = `%${escapeLike(cleanDigits || query)}%`;
      return this.db
        .prepare(
          `SELECT r.*, m.fileName, m.sourceId, m.folderPath, m.headersJson
           FROM mis_rows r
           JOIN mis_tab_meta m ON r.metaId = m.id
           WHERE r.aadhar LIKE ? ESCAPE '\\' OR r.valsJson LIKE ? ESCAPE '\\'
           LIMIT ?`,
        )
        .all(adLike, adLike, cap)
        .map((r) => this.hydrateJoinedRow(r));
    }

    const edLike = `%${escapeLike(cleanDigits || query)}%`;
    const eaLike = `%${escapeLike(cleanAlpha || query)}%`;
    const qLike = `%${escapeLike(query)}%`;
    return this.db
      .prepare(
        `SELECT r.*, m.fileName, m.sourceId, m.folderPath, m.headersJson
         FROM mis_rows r
         JOIN mis_tab_meta m ON r.metaId = m.id
         WHERE r.normPhone LIKE ? ESCAPE '\\'
            OR r.secondaryPhone LIKE ? ESCAPE '\\'
            OR r.pan LIKE ? ESCAPE '\\'
            OR r.customerName LIKE ? ESCAPE '\\'
            OR r.valsJson LIKE ? ESCAPE '\\'
         LIMIT ?`,
      )
      .all(edLike, edLike, eaLike, qLike, qLike, cap)
      .map((r) => this.hydrateJoinedRow(r));
  }

  findDisbursedRows(limit = 500): LocalMisRow[] {
    if (!this.db) return [];
    const cap = Math.min(Math.max(1, Number(limit) || 500), 2000);
    return this.db
      .prepare(
        `SELECT r.*, m.fileName, m.sourceId, m.folderPath, m.headersJson
         FROM mis_rows r
         JOIN mis_tab_meta m ON r.metaId = m.id
         WHERE LOWER(COALESCE(r.statusVal, '')) LIKE '%disburs%'
         ORDER BY r.id DESC
         LIMIT ?`,
      )
      .all(cap)
      .map((r) => this.hydrateJoinedRow(r));
  }
}
