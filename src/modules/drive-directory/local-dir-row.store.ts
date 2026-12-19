import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';
import {
  DriveDirRow,
  DriveDirRowDocument,
} from './schemas/drive-directory.schemas';
import { makeRecordKey, parseRecordKey } from './utils/record-key';
import { normalizeName, normalizePhone } from './utils/normalizer';

export interface LocalDirRow {
  _id: string;
  sourceId: string;
  folderId: string;
  folderPath: string;
  fileId: string;
  fileName: string;
  sheetName: string;
  rowNum: number;
  customerName: string | null;
  normName: string | null;
  phoneRaw: string | null;
  normPhone: string | null;
  secondaryPhone: string | null;
  pan: string | null;
  city: string | null;
  state: string | null;
  lender: string | null;
  loanAmount: string | null;
  statusVal: string | null;
  searchText: string;
  rawRow: Record<string, any>;
}

export interface FileWriteSession {
  appendBatch: (rows: Omit<LocalDirRow, '_id'>[]) => Promise<void>;
  commit: () => Promise<void>;
  abort: () => Promise<void>;
}

const CACHE_ROOT = path.resolve('./data/directory-cache');
const DB_PATH = path.join(CACHE_ROOT, 'drive_dir.db');
const LEGACY_ROW_STORE_DIR = path.join(CACHE_ROOT, 'row-store');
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
export class LocalDirRowStore implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LocalDirRowStore.name);
  private db!: Database.Database;

  constructor(
    @InjectModel(DriveDirRow.name)
    private readonly legacyRowModel: Model<DriveDirRowDocument>,
  ) {
    if (!fs.existsSync(CACHE_ROOT)) {
      fs.mkdirSync(CACHE_ROOT, { recursive: true });
    }
    this.initDb();
  }

  private initDb() {
    this.db = new Database(DB_PATH);
    // Tuned for 1 GB EC2 micro: strict 8 MB SQLite page cache, no mmap RSS bloat, disk temp
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('cache_size = -8000');
    this.db.pragma('mmap_size = 0');
    this.db.pragma('temp_store = FILE');
    this.db.pragma('busy_timeout = 5000');

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS dir_sheet_meta (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sourceId TEXT NOT NULL,
        folderId TEXT NOT NULL,
        folderPath TEXT NOT NULL,
        fileId TEXT NOT NULL,
        fileName TEXT NOT NULL,
        sheetName TEXT NOT NULL,
        headersJson TEXT NOT NULL,
        UNIQUE(fileId, sheetName)
      );

      CREATE TABLE IF NOT EXISTS dir_rows (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        metaId INTEGER NOT NULL,
        fileId TEXT NOT NULL,
        sheetName TEXT NOT NULL,
        rowNum INTEGER NOT NULL,
        customerName TEXT,
        normName TEXT,
        phoneRaw TEXT,
        normPhone TEXT,
        secondaryPhone TEXT,
        pan TEXT,
        city TEXT,
        state TEXT,
        lender TEXT,
        loanAmount TEXT,
        statusVal TEXT,
        valsJson TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_dir_normPhone ON dir_rows(normPhone);
      CREATE INDEX IF NOT EXISTS idx_dir_dup_cover ON dir_rows(normPhone, fileId, sheetName) WHERE length(normPhone) = 10;
      CREATE INDEX IF NOT EXISTS idx_dir_secPhone ON dir_rows(secondaryPhone);
      CREATE INDEX IF NOT EXISTS idx_dir_pan ON dir_rows(pan);
      CREATE INDEX IF NOT EXISTS idx_dir_normName ON dir_rows(normName);
      CREATE INDEX IF NOT EXISTS idx_dir_file_sheet_row ON dir_rows(fileId, sheetName, rowNum);

      DELETE FROM dir_rows WHERE fileId LIKE '!_!_stg!_!_%' ESCAPE '!';
      DELETE FROM dir_sheet_meta WHERE fileId LIKE '!_!_stg!_!_%' ESCAPE '!';
    `);
  }

  async onModuleInit() {
    await this.migrateLegacyRowStoreIfNeeded();

    const total = this.countAll();
    if (total > 0) {
      const memMb = Math.round(process.memoryUsage().rss / 1048576);
      this.logger.log(
        `SQLite Drive index ready: ${total.toLocaleString()} rows on disk (${memMb}MB process RSS, 0MB MongoDB Atlas).`,
      );
    }

    try {
      const cnt = await this.legacyRowModel.estimatedDocumentCount();
      if (cnt > 0) {
        this.logger.warn(
          `Clearing legacy MongoDB drive_dir_rows (${cnt.toLocaleString()} docs) to free Atlas 512MB quota (rows now live in SQLite disk DB)...`,
        );
        try {
          await this.legacyRowModel.collection.drop();
          this.logger.log('Dropped legacy drive_dir_rows collection from MongoDB Atlas.');
        } catch {
          await this.legacyRowModel.deleteMany({});
          this.logger.log('Emptied legacy drive_dir_rows documents from MongoDB Atlas.');
        }
      }
    } catch (err: any) {
      this.logger.warn(
        `Legacy drive_dir_rows cleanup notice: ${err?.message || err}`,
      );
    }
  }

  onModuleDestroy() {
    try {
      if (this.db?.open) this.db.close();
    } catch {}
  }

  private async migrateLegacyRowStoreIfNeeded() {
    if (!fs.existsSync(LEGACY_ROW_STORE_DIR)) return;
    const files = fs
      .readdirSync(LEGACY_ROW_STORE_DIR)
      .filter((f) => (f.endsWith('.jsonl') || f.endsWith('.json')) && !f.endsWith('.tmp'));
    if (!files.length) return;

    for (const file of files) {
      const fileIdFromName = file.replace(/\.(jsonl|json)$/, '');
      const fullPath = path.join(LEGACY_ROW_STORE_DIR, file);
      if (this.countByFile('', fileIdFromName) > 0) {
        try {
          fs.unlinkSync(fullPath);
        } catch {}
        continue;
      }
      try {
        if (file.endsWith('.jsonl')) {
          await this.importLegacyJsonlToSqlite(fullPath);
        } else {
          const raw = await fs.promises.readFile(fullPath, 'utf8');
          const parsed = JSON.parse(raw);
          const rows: LocalDirRow[] = Array.isArray(parsed?.rows) ? parsed.rows : [];
          const fileId = String(parsed?.fileId || fileIdFromName);
          const sourceId = String(parsed?.sourceId || rows[0]?.sourceId || '');
          if (rows.length > 0) {
            await this.replaceFileRows(fileId, sourceId, rows);
          }
        }
        try {
          fs.unlinkSync(fullPath);
        } catch {}
      } catch (err: any) {
        this.logger.warn(`Legacy SQLite migration skipped for ${file}: ${err?.message || err}`);
      }
    }
  }

  private async importLegacyJsonlToSqlite(filePath: string) {
    const localMetas = new Map<
      number,
      {
        sourceId: string;
        folderId: string;
        folderPath: string;
        fileId: string;
        fileName: string;
        sheetName: string;
        headers: string[];
      }
    >();

    let writer: FileWriteSession | null = null;
    let batch: Omit<LocalDirRow, '_id'>[] = [];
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
            sourceId: obj.sourceId || '',
            folderId: obj.folderId || '',
            folderPath: obj.folderPath || 'Root',
            fileId: obj.fileId || '',
            fileName: obj.fileName || '',
            sheetName: obj.sheetName || '',
            headers: Array.isArray(obj.headers) ? obj.headers : [],
          });
          if (!writer && obj.fileId) {
            writer = await this.beginFileWrite(obj.fileId, obj.sourceId || '');
          }
        }
      } else if (first === 91) {
        const arr = JSON.parse(lineStr);
        const meta = localMetas.get(Number(arr[0]));
        if (!meta) return;
        const vals: any[] = Array.isArray(arr[13]) ? arr[13] : [];
        const rawRow: Record<string, any> = {};
        for (let i = 0; i < meta.headers.length; i++) {
          rawRow[meta.headers[i]] = i < vals.length && vals[i] !== undefined ? vals[i] : '';
        }
        for (let i = meta.headers.length; i < vals.length; i++) {
          rawRow[`Column_${i + 1}`] = vals[i];
        }
        batch.push({
          sourceId: meta.sourceId,
          folderId: meta.folderId,
          folderPath: meta.folderPath,
          fileId: meta.fileId,
          fileName: meta.fileName,
          sheetName: meta.sheetName,
          rowNum: Number(arr[1]) || 0,
          customerName: arr[2] ?? null,
          normName: arr[3] ?? null,
          phoneRaw: arr[4] ?? null,
          normPhone: arr[5] ?? null,
          secondaryPhone: arr[6] ?? null,
          pan: arr[7] ?? null,
          city: arr[8] ?? null,
          state: arr[9] ?? null,
          lender: arr[10] ?? null,
          loanAmount: arr[11] ?? null,
          statusVal: arr[12] ?? null,
          searchText: '',
          rawRow,
        });
        if (batch.length >= 3000) {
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
      if (writer) await (writer as FileWriteSession).commit();
    } catch (err) {
      if (writer) await (writer as FileWriteSession).abort();
      throw err;
    } finally {
      await fh.close();
    }
  }

  private hydrateJoinedRow(row: any): LocalDirRow {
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
        fileId: row.fileId,
        sheetName: row.sheetName,
        rowNum: row.rowNum,
      }),
      sourceId: row.sourceId,
      folderId: row.folderId,
      folderPath: row.folderPath,
      fileId: row.fileId,
      fileName: row.fileName,
      sheetName: row.sheetName,
      rowNum: row.rowNum,
      customerName: row.customerName ?? null,
      normName: row.normName ?? null,
      phoneRaw: row.phoneRaw ?? null,
      normPhone: row.normPhone ?? null,
      secondaryPhone: row.secondaryPhone ?? null,
      pan: row.pan ?? null,
      city: row.city ?? null,
      state: row.state ?? null,
      lender: row.lender ?? null,
      loanAmount: row.loanAmount ?? null,
      statusVal: row.statusVal ?? null,
      searchText: '',
      rawRow,
    };
  }

  async beginFileWrite(fileId: string, sourceId: string): Promise<FileWriteSession> {
    void sourceId;
    const stagingFileId = `__stg__${fileId}__${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const delRows = this.db.prepare('DELETE FROM dir_rows WHERE fileId = ?');
    const delMeta = this.db.prepare('DELETE FROM dir_sheet_meta WHERE fileId = ?');

    const upsertMeta = this.db.prepare(`
      INSERT INTO dir_sheet_meta (sourceId, folderId, folderPath, fileId, fileName, sheetName, headersJson)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(fileId, sheetName) DO UPDATE SET
        sourceId = excluded.sourceId,
        folderId = excluded.folderId,
        folderPath = excluded.folderPath,
        fileName = excluded.fileName
      RETURNING id
    `);
    const updateMetaHeaders = this.db.prepare(`
      UPDATE dir_sheet_meta SET headersJson = ? WHERE id = ?
    `);
    const insertRow = this.db.prepare(`
      INSERT INTO dir_rows (
        metaId, fileId, sheetName, rowNum,
        customerName, normName, phoneRaw, normPhone, secondaryPhone,
        pan, city, state, lender, loanAmount, statusVal, valsJson
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const sheetMap = new Map<
      string,
      { metaId: number; headers: string[]; headerIdx: Map<string, number> }
    >();

    const writeBatchTx = this.db.transaction((rowsInput: Omit<LocalDirRow, '_id'>[]) => {
      for (let i = 0; i < rowsInput.length; i++) {
        const r = rowsInput[i];
        const sheetKey = `${r.fileId}\0${r.sheetName}`;
        let entry = sheetMap.get(sheetKey);
        if (!entry) {
          const metaRow = upsertMeta.get(
            r.sourceId,
            r.folderId,
            r.folderPath || 'Root',
            stagingFileId,
            r.fileName,
            r.sheetName,
            '[]',
          ) as { id: number };
          entry = {
            metaId: Number(metaRow.id),
            headers: [],
            headerIdx: new Map<string, number>(),
          };
          sheetMap.set(sheetKey, entry);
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
          stagingFileId,
          r.sheetName,
          r.rowNum,
          r.customerName,
          r.normName,
          r.phoneRaw,
          r.normPhone,
          r.secondaryPhone,
          r.pan,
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
      delRows.run(fileId);
      delMeta.run(fileId);
      this.db.prepare('UPDATE dir_sheet_meta SET fileId = ? WHERE fileId = ?').run(fileId, stagingFileId);
      this.db.prepare('UPDATE dir_rows SET fileId = ? WHERE fileId = ?').run(fileId, stagingFileId);
    });

    return {
      appendBatch: async (rowsInput: Omit<LocalDirRow, '_id'>[]) => {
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
        delRows.run(stagingFileId);
        delMeta.run(stagingFileId);
      },
    };
  }

  async replaceFileRows(
    fileId: string,
    sourceId: string,
    rowsInput: Omit<LocalDirRow, '_id'>[],
  ) {
    const session = await this.beginFileWrite(fileId, sourceId);
    try {
      const CHUNK = 3000;
      for (let i = 0; i < rowsInput.length; i += CHUNK) {
        await session.appendBatch(rowsInput.slice(i, i + CHUNK));
      }
      await session.commit();
    } catch (err) {
      await session.abort();
      throw err;
    }
  }

  deleteByFile(sourceId: string, fileId: string) {
    void sourceId;
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM dir_rows WHERE fileId = ?').run(fileId);
      this.db.prepare('DELETE FROM dir_sheet_meta WHERE fileId = ?').run(fileId);
    });
    tx();
  }

  async updateFileMeta(
    sourceId: string,
    fileId: string,
    fileName: string,
    folderPath: string,
  ) {
    this.db
      .prepare(
        'UPDATE dir_sheet_meta SET fileName = ?, folderPath = ? WHERE fileId = ? AND sourceId = ?',
      )
      .run(fileName, folderPath, fileId, sourceId);
  }

  countAll(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM dir_rows WHERE fileId NOT LIKE '\\_\\_stg\\_\\_%' ESCAPE '\\'")
      .get() as { cnt: number };
    return row?.cnt || 0;
  }

  countByFile(sourceId: string, fileId: string): number {
    if (!sourceId) {
      const row = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM dir_rows WHERE fileId = ?')
        .get(fileId) as { cnt: number };
      return row?.cnt || 0;
    }
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM dir_rows r
         JOIN dir_sheet_meta m ON r.metaId = m.id
         WHERE r.fileId = ? AND m.sourceId = ?`,
      )
      .get(fileId, sourceId) as { cnt: number };
    return row?.cnt || 0;
  }

  getOverviewPhoneAndNameStats(): {
    uniquePhones: number;
    duplicateGroups: number;
    uniqueNames: number;
  } {
    const phoneStats = this.db
      .prepare(
        `SELECT
           COUNT(*) AS uniquePhones,
           SUM(CASE WHEN cnt > 1 THEN 1 ELSE 0 END) AS duplicateGroups
         FROM (
           SELECT COUNT(*) AS cnt
           FROM dir_rows
           WHERE normPhone IS NOT NULL AND normPhone != ''
           GROUP BY normPhone
         )`,
      )
      .get() as { uniquePhones: number; duplicateGroups: number | null };

    const nameRow = this.db
      .prepare(
        `SELECT COUNT(DISTINCT normName) AS uniqueNames
         FROM dir_rows
         WHERE normName IS NOT NULL AND normName != ''`,
      )
      .get() as { uniqueNames: number };

    return {
      uniquePhones: phoneStats?.uniquePhones || 0,
      duplicateGroups: phoneStats?.duplicateGroups || 0,
      uniqueNames: nameRow?.uniqueNames || 0,
    };
  }

  findByIdOrKey(id: string): LocalDirRow | null {
    const loc = parseRecordKey(id);
    if (!loc) return null;
    const row = this.db
      .prepare(
        `SELECT r.*, m.sourceId, m.folderId, m.folderPath, m.fileName, m.headersJson
         FROM dir_rows r
         JOIN dir_sheet_meta m ON r.metaId = m.id
         WHERE r.fileId = ? AND r.sheetName = ? AND r.rowNum = ?
         LIMIT 1`,
      )
      .get(loc.fileId, loc.sheetName, loc.rowNum);
    return row ? this.hydrateJoinedRow(row) : null;
  }

  findByPhones(phones: string[]): LocalDirRow[] {
    if (!phones.length) return [];
    const out: LocalDirRow[] = [];
    const CHUNK = 500;
    for (let i = 0; i < phones.length; i += CHUNK) {
      const slice = phones.slice(i, i + CHUNK);
      const ph = slice.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT r.*, m.sourceId, m.folderId, m.folderPath, m.fileName, m.headersJson
           FROM dir_rows r
           JOIN dir_sheet_meta m ON r.metaId = m.id
           WHERE r.normPhone IN (${ph})`,
        )
        .all(...slice);
      for (const r of rows) {
        out.push(this.hydrateJoinedRow(r));
      }
    }
    return out;
  }

  async searchGlobal(options: {
    query: string;
    searchType: 'phone' | 'name' | 'smart';
    limit: number;
    offset: number;
  }): Promise<{ docs: LocalDirRow[]; totalCount: number }> {
    const query = String(options.query || '').trim();
    const { searchType, limit, offset } = options;

    let whereSql = '';
    let params: any[] = [];

    if (searchType === 'phone') {
      const { normalized } = normalizePhone(query);
      const targetPhone = normalized || query.replace(/\D/g, '');
      if (targetPhone && targetPhone.length === 10 && query.replace(/\D/g, '').length >= 10) {
        whereSql = 'r.normPhone = ?';
        params = [targetPhone];
      } else {
        const pLike = `%${escapeLike(targetPhone || query)}%`;
        const rawLike = `%${escapeLike(query)}%`;
        whereSql = `(r.normPhone LIKE ? ESCAPE '\\' OR r.phoneRaw LIKE ? ESCAPE '\\')`;
        params = [pLike, rawLike];
      }
    } else if (searchType === 'name') {
      const { normalized: normQueryName } = normalizeName(query);
      const nLike = `%${escapeLike(normQueryName || query.toLowerCase())}%`;
      const rawLike = `%${escapeLike(query)}%`;
      whereSql = `(r.normName LIKE ? ESCAPE '\\' OR r.customerName LIKE ? ESCAPE '\\')`;
      params = [nLike, rawLike];
    } else {
      const { normalized: normQueryPhone } = normalizePhone(query);
      const { normalized: normQueryName } = normalizeName(query);
      const targetPhone =
        normQueryPhone || (/\d{5,}/.test(query) ? query.replace(/\D/g, '') : '');
      const panUpper = query.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();

      if (targetPhone && targetPhone.length === 10 && !normQueryName) {
        const exactCount = (
          this.db
            .prepare('SELECT COUNT(*) AS cnt FROM dir_rows WHERE normPhone = ?')
            .get(targetPhone) as { cnt: number }
        ).cnt;
        if (exactCount > 0) {
          const docs = this.db
            .prepare(
              `SELECT r.*, m.sourceId, m.folderId, m.folderPath, m.fileName, m.headersJson
               FROM dir_rows r
               JOIN dir_sheet_meta m ON r.metaId = m.id
               WHERE r.normPhone = ?
               ORDER BY r.rowNum ASC
               LIMIT ? OFFSET ?`,
            )
            .all(targetPhone, limit, offset)
            .map((r) => this.hydrateJoinedRow(r));
          return { totalCount: exactCount, docs };
        }
      }

      if (panUpper.length === 10 && /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(panUpper)) {
        const panCount = (
          this.db
            .prepare('SELECT COUNT(*) AS cnt FROM dir_rows WHERE pan = ?')
            .get(panUpper) as { cnt: number }
        ).cnt;
        if (panCount > 0) {
          const docs = this.db
            .prepare(
              `SELECT r.*, m.sourceId, m.folderId, m.folderPath, m.fileName, m.headersJson
               FROM dir_rows r
               JOIN dir_sheet_meta m ON r.metaId = m.id
               WHERE r.pan = ?
               ORDER BY r.rowNum ASC
               LIMIT ? OFFSET ?`,
            )
            .all(panUpper, limit, offset)
            .map((r) => this.hydrateJoinedRow(r));
          return { totalCount: panCount, docs };
        }
      }

      const rawLike = `%${escapeLike(query)}%`;
      const parts: string[] = [
        `r.valsJson LIKE ? ESCAPE '\\'`,
        `r.customerName LIKE ? ESCAPE '\\'`,
        `r.pan LIKE ? ESCAPE '\\'`,
        `r.city LIKE ? ESCAPE '\\'`,
        `r.state LIKE ? ESCAPE '\\'`,
        `r.lender LIKE ? ESCAPE '\\'`,
      ];
      params = [rawLike, rawLike, rawLike, rawLike, rawLike, rawLike];

      if (normQueryName) {
        parts.push(`r.normName LIKE ? ESCAPE '\\'`);
        params.push(`%${escapeLike(normQueryName)}%`);
      }
      if (targetPhone) {
        parts.push(`r.normPhone LIKE ? ESCAPE '\\'`);
        params.push(`%${escapeLike(targetPhone)}%`);
      }
      whereSql = `(${parts.join(' OR ')})`;
    }

    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM dir_rows r WHERE ${whereSql}`)
      .get(...params) as { cnt: number };

    const docs = this.db
      .prepare(
        `SELECT r.*, m.sourceId, m.folderId, m.folderPath, m.fileName, m.headersJson
         FROM dir_rows r
         JOIN dir_sheet_meta m ON r.metaId = m.id
         WHERE ${whereSql}
         ORDER BY r.rowNum ASC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset)
      .map((r) => this.hydrateJoinedRow(r));

    return {
      totalCount: totalRow?.cnt || 0,
      docs,
    };
  }

  async querySheetPreview(options: {
    fileId: string;
    sheetName: string;
    limit: number;
    offset: number;
    rowNumber?: number | null;
    rowFrom?: number | null;
    rowTo?: number | null;
    search?: string | null;
    columnName?: string | null;
    columnValue?: string | null;
    columnOperator?: string | null;
    sortOrder?: 'asc' | 'desc';
  }): Promise<{ docs: LocalDirRow[]; totalRows: number }> {
    const conds: string[] = ['r.fileId = ?', 'r.sheetName = ?'];
    const params: any[] = [options.fileId, options.sheetName];

    if (
      options.rowNumber !== null &&
      options.rowNumber !== undefined &&
      Number.isFinite(Number(options.rowNumber))
    ) {
      conds.push('r.rowNum = ?');
      params.push(Number(options.rowNumber));
    } else {
      if (
        options.rowFrom !== null &&
        options.rowFrom !== undefined &&
        Number.isFinite(Number(options.rowFrom))
      ) {
        conds.push('r.rowNum >= ?');
        params.push(Number(options.rowFrom));
      }
      if (
        options.rowTo !== null &&
        options.rowTo !== undefined &&
        Number.isFinite(Number(options.rowTo))
      ) {
        conds.push('r.rowNum <= ?');
        params.push(Number(options.rowTo));
      }
    }

    const searchTrim = (options.search || '').trim();
    if (searchTrim) {
      conds.push(`r.valsJson LIKE ? ESCAPE '\\'`);
      params.push(`%${escapeLike(searchTrim)}%`);
    }

    const colName = options.columnName;
    const colVal = (options.columnValue || '').trim();
    if (colName && colVal) {
      const metaRow = this.db
        .prepare('SELECT headersJson FROM dir_sheet_meta WHERE fileId = ? AND sheetName = ? LIMIT 1')
        .get(options.fileId, options.sheetName) as { headersJson?: string } | undefined;
      let colIdx = -1;
      if (metaRow?.headersJson) {
        try {
          const hdrs: string[] = JSON.parse(metaRow.headersJson);
          colIdx = hdrs.indexOf(colName);
        } catch {}
      }
      if (colIdx === -1) {
        return { totalRows: 0, docs: [] };
      }

      const jsonPath = `$[${colIdx}]`;
      const op = options.columnOperator || 'contains';
      const valLower = colVal.toLowerCase();
      const expr = `LOWER(CAST(COALESCE(json_extract(r.valsJson, ?), '') AS TEXT))`;
      params.push(jsonPath);

      if (op === 'equals') {
        conds.push(`${expr} = ?`);
        params.push(valLower);
      } else if (op === 'notEquals') {
        conds.push(`${expr} != ?`);
        params.push(valLower);
      } else if (op === 'startsWith') {
        conds.push(`${expr} LIKE ? ESCAPE '\\'`);
        params.push(`${escapeLike(valLower)}%`);
      } else if (op === 'endsWith') {
        conds.push(`${expr} LIKE ? ESCAPE '\\'`);
        params.push(`%${escapeLike(valLower)}`);
      } else {
        conds.push(`${expr} LIKE ? ESCAPE '\\'`);
        params.push(`%${escapeLike(valLower)}%`);
      }
    }

    const whereSql = conds.join(' AND ');
    const sortDir = options.sortOrder === 'desc' ? 'DESC' : 'ASC';

    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM dir_rows r WHERE ${whereSql}`)
      .get(...params) as { cnt: number };

    const docs = this.db
      .prepare(
        `SELECT r.*, m.sourceId, m.folderId, m.folderPath, m.fileName, m.headersJson
         FROM dir_rows r
         JOIN dir_sheet_meta m ON r.metaId = m.id
         WHERE ${whereSql}
         ORDER BY r.rowNum ${sortDir}
         LIMIT ? OFFSET ?`,
      )
      .all(...params, options.limit, options.offset)
      .map((r) => this.hydrateJoinedRow(r));

    return {
      totalRows: totalRow?.cnt || 0,
      docs,
    };
  }

  queryDuplicates(options: {
    page: number;
    limit: number;
    section: 'cross' | 'within' | 'both';
    countFilter: string;
    search: string;
  }) {
    const fullStats = {
      cross: { total: 0, c2: 0, c3: 0, c4: 0, c5: 0, gt5: 0 },
      within: { total: 0, c2: 0, c3: 0, c4: 0, c5: 0, gt5: 0 },
      both: { total: 0, c2: 0, c3: 0, c4: 0, c5: 0, gt5: 0 },
    };

    const search = (options.search || '').trim();
    const digitsSearch = search.replace(/\D/g, '');
    const searchLower = search.toLowerCase();
    const { section, countFilter, page, limit } = options;
    const skip = (page - 1) * limit;

    // Single covering-index pass over idx_dir_dup_cover (no main table reads, ~3x faster)
    const allDupGroups = this.db
      .prepare(
        `SELECT
           normPhone AS key,
           COUNT(*) AS cnt,
           COUNT(DISTINCT fileId) AS fileCnt,
           CASE WHEN COUNT(DISTINCT fileId) > 1 OR COUNT(DISTINCT sheetName) > 1 THEN 1 ELSE 0 END AS isCross
         FROM dir_rows
         WHERE length(normPhone) = 10
         GROUP BY normPhone
         HAVING COUNT(*) >= 2
         ORDER BY cnt DESC, fileCnt DESC, key ASC`,
      )
      .all() as Array<{ key: string; cnt: number; fileCnt: number; isCross: number }>;

    const matchingGroups: Array<{ key: string; cnt: number; fileCnt: number }> = [];
    for (let i = 0; i < allDupGroups.length; i++) {
      const g = allDupGroups[i];
      if (!/^\d{10}$/.test(g.key)) continue;

      const bucket = g.isCross ? fullStats.cross : fullStats.within;
      bucket.total++;
      if (g.cnt === 2) bucket.c2++;
      else if (g.cnt === 3) bucket.c3++;
      else if (g.cnt === 4) bucket.c4++;
      else if (g.cnt === 5) bucket.c5++;
      else if (g.cnt > 5) bucket.gt5++;

      if (section === 'cross' && !g.isCross) continue;
      if (section === 'within' && g.isCross) continue;
      if (countFilter === '2' && g.cnt !== 2) continue;
      if (countFilter === '3' && g.cnt !== 3) continue;
      if (countFilter === '4' && g.cnt !== 4) continue;
      if (countFilter === '5' && g.cnt !== 5) continue;
      if (countFilter === 'gt5' && g.cnt <= 5) continue;

      if (search && digitsSearch.length >= 4) {
        if (!g.key.includes(digitsSearch)) continue;
      }

      matchingGroups.push({ key: g.key, cnt: g.cnt, fileCnt: g.fileCnt });
    }

    fullStats.both = {
      total: fullStats.cross.total + fullStats.within.total,
      c2: fullStats.cross.c2 + fullStats.within.c2,
      c3: fullStats.cross.c3 + fullStats.within.c3,
      c4: fullStats.cross.c4 + fullStats.within.c4,
      c5: fullStats.cross.c5 + fullStats.within.c5,
      gt5: fullStats.cross.gt5 + fullStats.within.gt5,
    };

    // For non-digit text search (customer name), filter matched groups against matching customer names
    let filteredGroups = matchingGroups;
    if (search && digitsSearch.length < 4 && matchingGroups.length > 0) {
      const sLike = `%${escapeLike(search)}%`;
      const nameHitPhones = new Set(
        (
          this.db
            .prepare(
              `SELECT DISTINCT normPhone
               FROM dir_rows
               WHERE length(normPhone) = 10
                 AND (normPhone LIKE ? ESCAPE '\\' OR normName LIKE ? ESCAPE '\\' OR customerName LIKE ? ESCAPE '\\')`,
            )
            .all(sLike, sLike, sLike) as Array<{ normPhone: string }>
        ).map((r) => r.normPhone),
      );
      filteredGroups = matchingGroups.filter(
        (g) => g.key.toLowerCase().includes(searchLower) || nameHitPhones.has(g.key),
      );
    }

    const totalGroups = filteredGroups.length;
    const totalPages = Math.max(1, Math.ceil(totalGroups / limit));
    const rawGroups = filteredGroups.slice(skip, skip + limit);

    if (rawGroups.length === 0 && search) {
      const clean10 = search.replace(/\D/g, '');
      if (clean10.length === 10) {
        const single = this.db
          .prepare(
            `SELECT r.fileId, r.sheetName, r.rowNum, r.customerName, r.phoneRaw, m.fileName, m.folderPath
             FROM dir_rows r
             JOIN dir_sheet_meta m ON r.metaId = m.id
             WHERE r.normPhone = ?
             LIMIT 1`,
          )
          .get(clean10) as any;
        if (single) {
          return {
            duplicateGroups: [],
            totalGroups: 0,
            page,
            limit,
            totalPages: 1,
            offset: skip,
            searchQuery: search,
            section,
            countFilter,
            stats: fullStats,
            exactSingleOccurrence: true,
            singleOccurrenceRecord: {
              id: makeRecordKey({
                fileId: single.fileId,
                sheetName: single.sheetName,
                rowNum: single.rowNum,
              }),
              customerName: single.customerName || '',
              phone: single.phoneRaw || clean10,
              fileName: single.fileName,
              sheetName: single.sheetName,
              rowNum: single.rowNum,
              folderPath: single.folderPath || 'Root',
            },
          };
        }
      }
    }

    const byKey: Record<string, any[]> = {};
    if (rawGroups.length > 0) {
      const keys = rawGroups.map((g) => g.key);
      const ph = keys.map(() => '?').join(',');
      const details = this.db
        .prepare(
          `SELECT r.normPhone, r.fileId, r.sheetName, r.rowNum, r.customerName, r.phoneRaw, m.fileName, m.folderPath
           FROM dir_rows r
           JOIN dir_sheet_meta m ON r.metaId = m.id
           WHERE r.normPhone IN (${ph})
           ORDER BY m.fileName ASC, r.sheetName ASC, r.rowNum ASC`,
        )
        .all(...keys) as any[];
      for (const d of details) {
        const arr = (byKey[d.normPhone] ||= []);
        if (arr.length < 50) {
          arr.push({
            id: makeRecordKey({
              fileId: d.fileId,
              sheetName: d.sheetName,
              rowNum: d.rowNum,
            }),
            customerName: d.customerName || '',
            phone: d.phoneRaw || d.normPhone,
            fileName: d.fileName,
            sheetName: d.sheetName,
            rowNum: d.rowNum,
            folderPath: d.folderPath || 'Root',
          });
        }
      }
    }

    const duplicateGroups = rawGroups.map((g) => ({
      key: g.key,
      count: g.cnt,
      distinctFilesCount: g.fileCnt || 1,
      records: byKey[g.key] || [],
    }));

    return {
      duplicateGroups,
      totalGroups,
      page,
      limit,
      totalPages,
      offset: skip,
      searchQuery: search,
      section,
      countFilter,
      stats: fullStats,
      exactSingleOccurrence: false,
      singleOccurrenceRecord: null,
    };
  }

  async searchForCustomerLookup(options: {
    field: string;
    query: string;
    cleanDigits: string;
    cleanAlpha: string;
    limit?: number;
  }): Promise<LocalDirRow[]> {
    const cap = options.limit || 40;
    const { field, query, cleanDigits, cleanAlpha } = options;

    if (field === 'phone' && cleanDigits.length >= 6) {
      const target10 = cleanDigits.slice(-10);
      if (target10.length === 10) {
        const exact = this.db
          .prepare(
            `SELECT r.*, m.sourceId, m.folderId, m.folderPath, m.fileName, m.headersJson
             FROM dir_rows r
             JOIN dir_sheet_meta m ON r.metaId = m.id
             WHERE r.normPhone = ? OR r.secondaryPhone = ?
             LIMIT ?`,
          )
          .all(target10, target10, cap)
          .map((r) => this.hydrateJoinedRow(r));
        if (exact.length > 0) return exact;
      }
      const pLike = `%${escapeLike(target10)}%`;
      return this.db
        .prepare(
          `SELECT r.*, m.sourceId, m.folderId, m.folderPath, m.fileName, m.headersJson
           FROM dir_rows r
           JOIN dir_sheet_meta m ON r.metaId = m.id
           WHERE r.normPhone LIKE ? ESCAPE '\\' OR r.secondaryPhone LIKE ? ESCAPE '\\'
           LIMIT ?`,
        )
        .all(pLike, pLike, cap)
        .map((r) => this.hydrateJoinedRow(r));
    }

    if (field === 'pan' && cleanAlpha.length === 10) {
      return this.db
        .prepare(
          `SELECT r.*, m.sourceId, m.folderId, m.folderPath, m.fileName, m.headersJson
           FROM dir_rows r
           JOIN dir_sheet_meta m ON r.metaId = m.id
           WHERE r.pan = ?
           LIMIT ?`,
        )
        .all(cleanAlpha, cap)
        .map((r) => this.hydrateJoinedRow(r));
    }

    if (cleanDigits.length >= 10) {
      const target10 = cleanDigits.slice(-10);
      const exactPhone = this.db
        .prepare(
          `SELECT r.*, m.sourceId, m.folderId, m.folderPath, m.fileName, m.headersJson
           FROM dir_rows r
           JOIN dir_sheet_meta m ON r.metaId = m.id
           WHERE r.normPhone = ?
           LIMIT ?`,
        )
        .all(target10, cap)
        .map((r) => this.hydrateJoinedRow(r));
      if (exactPhone.length > 0) return exactPhone;
    }

    if (cleanAlpha.length === 10 && /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(cleanAlpha)) {
      const exactPan = this.db
        .prepare(
          `SELECT r.*, m.sourceId, m.folderId, m.folderPath, m.fileName, m.headersJson
           FROM dir_rows r
           JOIN dir_sheet_meta m ON r.metaId = m.id
           WHERE r.pan = ?
           LIMIT ?`,
        )
        .all(cleanAlpha, cap)
        .map((r) => this.hydrateJoinedRow(r));
      if (exactPan.length > 0) return exactPan;
    }

    const qLike = `%${escapeLike(query)}%`;
    const panLike = `%${escapeLike(cleanAlpha || query)}%`;
    const conds: string[] = [
      `r.customerName LIKE ? ESCAPE '\\'`,
      `r.pan LIKE ? ESCAPE '\\'`,
      `r.city LIKE ? ESCAPE '\\'`,
      `r.lender LIKE ? ESCAPE '\\'`,
      `r.statusVal LIKE ? ESCAPE '\\'`,
      `r.valsJson LIKE ? ESCAPE '\\'`,
    ];
    const params: any[] = [qLike, panLike, qLike, qLike, qLike, qLike];

    if (cleanDigits.length >= 6) {
      conds.push(`r.normPhone LIKE ? ESCAPE '\\'`);
      params.push(`%${escapeLike(cleanDigits.slice(-10))}%`);
    }

    return this.db
      .prepare(
        `SELECT r.*, m.sourceId, m.folderId, m.folderPath, m.fileName, m.headersJson
         FROM dir_rows r
         JOIN dir_sheet_meta m ON r.metaId = m.id
         WHERE ${conds.join(' OR ')}
         LIMIT ?`,
      )
      .all(...params, cap)
      .map((r) => this.hydrateJoinedRow(r));
  }
}
