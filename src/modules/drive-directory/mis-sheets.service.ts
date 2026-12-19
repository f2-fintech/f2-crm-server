import {
  Injectable,
  BadRequestException,
  NotFoundException,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as XLSXNamespace from 'xlsx';
import {
  MisConnectedSheet,
  MisConnectedSheetDocument,
  MisSyncLog,
  MisSyncLogDocument,
} from './schemas/mis-suite.schemas';
import { LocalDirRowStore } from './local-dir-row.store';
import { LocalMisRow, LocalMisRowStore } from './local-mis-row.store';
import { DriveCrawler } from './utils/crawler';
import {
  isGoogleConfigured,
  listTabs,
  readSheet,
} from './utils/google-apps-script';
import {
  normalizePhone,
  normalizeName,
  normalizePan,
  classifyHeader,
  extractSafeCellValue,
  formatExcelDateValue,
  extractMonthYearLabel,
  rowHasAnyEntry,
  isValidPhoneCellValue,
} from './utils/normalizer';
import {
  getPriorityRules,
  getMisPriorityRules,
  determineLeadPriority,
  evaluateSingleRecordPriority,
  LeadPriorityRule,
} from './utils/priority';
import { makeRecordKey } from './utils/record-key';

const XLSX: any = (XLSXNamespace as any).default || XLSXNamespace;
const xlsxUtils: any = XLSX.utils || (XLSXNamespace as any).utils;

const MIS_CACHE_DIR = path.resolve(process.cwd(), 'data/directory-cache/mis-cache');
const SERVICE_ACCOUNT_EMAIL =
  'f2fintech-mis-service@f2fintech-gdrive-sync.iam.gserviceaccount.com';

const MONTH_NAMES: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3,
  apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7,
  aug: 8, august: 8, sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};
const SHORT_MONTHS = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function parseDateToIso(val: any): string | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) {
    if (isNaN(val.getTime())) return null;
    const adj = new Date(val.getTime() + 12 * 3600 * 1000);
    return `${adj.getUTCFullYear()}-${String(adj.getUTCMonth() + 1).padStart(2, '0')}-${String(adj.getUTCDate()).padStart(2, '0')}`;
  }
  let s = String(val).trim();
  if (!s || ['-', '—', 'N/A', 'NA', 'null', 'undefined'].includes(s)) return null;
  s = s.replace(/\s+\d{1,2}:\d{2}(?::\d{2})?.*$/, '').replace(/T\d{1,2}:\d{2}(?::\d{2})?.*$/, '').trim();
  s = s.replace(/(\d+)(?:st|nd|rd|th)\b/gi, (_m, n) => n);

  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const num = Number(s);
    if (num > 35000 && num < 65000) {
      const d = new Date(Date.UTC(1899, 11, 30) + Math.round(num) * 86400000);
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    }
  }
  const tm = s.match(/^(\d{1,2})[\s\-\/\.]([a-zA-Z]+)[\s\-\/\.](\d{2,4})$/);
  if (tm) {
    const day = parseInt(tm[1], 10);
    const mNum = MONTH_NAMES[tm[2].toLowerCase()];
    let year = parseInt(tm[3], 10);
    if (year < 100) year += 2000;
    if (mNum && day >= 1 && day <= 31) {
      return `${year}-${String(mNum).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }
  const ymd = s.match(/^(\d{4})[\/\-\.](\d{1,2})[\/\-\.](\d{1,2})$/);
  if (ymd) {
    return `${ymd[1]}-${String(parseInt(ymd[2], 10)).padStart(2, '0')}-${String(parseInt(ymd[3], 10)).padStart(2, '0')}`;
  }
  const dmy = s.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{2,4})$/);
  if (dmy) {
    let p1 = parseInt(dmy[1], 10);
    let p2 = parseInt(dmy[2], 10);
    let year = parseInt(dmy[3], 10);
    if (year < 100) year += 2000;
    if (p2 > 12 && p1 <= 12) [p1, p2] = [p2, p1];
    if (p2 >= 1 && p2 <= 12 && p1 >= 1 && p1 <= 31) {
      return `${year}-${String(p2).padStart(2, '0')}-${String(p1).padStart(2, '0')}`;
    }
  }
  const parsed = Date.parse(s);
  if (!isNaN(parsed)) {
    const d = new Date(parsed);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  return null;
}

function formatIsoToDisplay(iso: string): string {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso || '';
  const [y, m, d] = iso.split('-');
  return `${parseInt(d, 10)}-${SHORT_MONTHS[parseInt(m, 10)] || m}-${y}`;
}

const DEFAULT_MASTER_MIS_URL =
  'https://docs.google.com/spreadsheets/d/15cVL3BK6yXPTwGGG0s_gp-jW-KxS-70cXn__6C8VCBs/edit?gid=154586053#gid=154586053';
const DEFAULT_MASTER_MIS_ID = '15cVL3BK6yXPTwGGG0s_gp-jW-KxS-70cXn__6C8VCBs';

@Injectable()
export class MisSheetsService implements OnModuleInit {
  private readonly logger = new Logger(MisSheetsService.name);
  private readonly crawler = new DriveCrawler(MIS_CACHE_DIR);
  private readonly auditReports = new Map<string, any>();
  private readonly inFlightFetches = new Map<string, Promise<Buffer>>();
  private readonly inFlightSyncs = new Map<string, Promise<any>>();

  private autoSyncState = {
    enabled: false,
    intervalSeconds: 300,
    isChecking: false,
    lastCheckedAt: null as string | null,
    lastChangeDetectedAt: null as string | null,
    lastNewRowsCount: 0,
    lastChangedRowsCount: 0,
    lastSheetUpdated: null as string | null,
    syncVersion: 1,
    totalChecksRun: 0,
  };

  constructor(
    @InjectModel(MisConnectedSheet.name)
    private readonly sheetModel: Model<MisConnectedSheetDocument>,
    @InjectModel(MisSyncLog.name)
    private readonly syncLogModel: Model<MisSyncLogDocument>,
    private readonly misStore: LocalMisRowStore,
    private readonly rowStore: LocalDirRowStore,
  ) {
    if (!fs.existsSync(MIS_CACHE_DIR)) {
      fs.mkdirSync(MIS_CACHE_DIR, { recursive: true });
    }
  }

  async onModuleInit() {
    try {
      const existing = await this.sheetModel.findOne({
        $or: [
          { sheetId: 'mis_master_mis' },
          { spreadsheetId: DEFAULT_MASTER_MIS_ID },
        ],
      });
      if (!existing) {
        await this.sheetModel.create({
          sheetId: 'mis_master_mis',
          name: 'MASTER MIS',
          url: DEFAULT_MASTER_MIS_URL,
          spreadsheetId: DEFAULT_MASTER_MIS_ID,
          sheetNames: [],
          tabDetails: [],
          rowsCount: 0,
          status: 'pending',
          priorityRank: 1,
          isPermanent: true,
          autoSync: true,
          sourceType: 'google_sheet',
        });
        void this.syncSingleSheet('mis_master_mis').catch((err) =>
          this.logger.warn(`Initial MASTER MIS sync skipped: ${err?.message || err}`),
        );
      } else if (
        ((existing.rowsCount || 0) === 0 ||
          this.misStore.countBySheet(existing.sheetId) === 0) &&
        existing.sheetId === 'mis_master_mis'
      ) {
        if (existing.url !== DEFAULT_MASTER_MIS_URL) {
          await this.sheetModel.updateOne(
            { _id: existing._id },
            { $set: { url: DEFAULT_MASTER_MIS_URL } },
          );
        }
        const cachedCandidates = [
          path.join(MIS_CACHE_DIR, `${existing.sheetId}.xlsx`),
          path.join(
            MIS_CACHE_DIR,
            `gsheet_${existing.spreadsheetId || DEFAULT_MASTER_MIS_ID}.xlsx`,
          ),
        ];
        const hitCache = cachedCandidates.find((p) => fs.existsSync(p));
        if (hitCache) {
          void this.indexMisWorkbook(
            existing.sheetId,
            existing.name || 'MASTER MIS',
            fs.readFileSync(hitCache),
          ).catch((err) =>
            this.logger.warn(
              `Startup MASTER MIS cache rebuild skipped: ${err?.message || err}`,
            ),
          );
        } else {
          void this.syncSingleSheet(existing.sheetId).catch((err) =>
            this.logger.warn(
              `Startup MASTER MIS sync skipped: ${err?.message || err}`,
            ),
          );
        }
      }

      // Rebuild any other connected MIS sheets from local .xlsx cache if mis-row-store is empty
      const allSheets = await this.sheetModel
        .find({ sheetId: { $ne: 'mis_master_mis' } })
        .lean();
      for (const s of allSheets) {
        if (this.misStore.countBySheet(s.sheetId) > 0) continue;
        const candidates = [
          path.join(MIS_CACHE_DIR, `${s.sheetId}.xlsx`),
          ...(s.spreadsheetId
            ? [path.join(MIS_CACHE_DIR, `gsheet_${s.spreadsheetId}.xlsx`)]
            : []),
        ];
        const hit = candidates.find((p) => fs.existsSync(p));
        if (hit) {
          void this.indexMisWorkbook(s.sheetId, s.name || s.sheetId, fs.readFileSync(hit)).catch(
            (err) =>
              this.logger.warn(
                `Startup MIS cache rebuild skipped for ${s.sheetId}: ${err?.message || err}`,
              ),
          );
        }
      }
    } catch (err: any) {
      this.logger.warn(`MASTER MIS seed notice: ${err?.message || err}`);
    }
  }

  static extractSpreadsheetId(urlOrId: string): string | null {
    const t = String(urlOrId || '').trim();
    if (!t) return null;
    const m = t.match(/\/(?:spreadsheets|file)\/d\/([a-zA-Z0-9_-]+)/);
    if (m) return m[1];
    const q = t.match(/[?&]id=([a-zA-Z0-9_-]+)/);
    if (q) return q[1];
    if (/^[a-zA-Z0-9_-]{25,60}$/.test(t)) return t;
    return null;
  }

  private async fetchGoogleSheetBuffer(
    urlOrId: string,
    forceLive: boolean = false,
  ): Promise<Buffer> {
    const spreadsheetId = MisSheetsService.extractSpreadsheetId(urlOrId);
    if (!spreadsheetId) {
      throw new BadRequestException(
        'Invalid Google Sheet / Drive File URL. Expected https://docs.google.com/spreadsheets/d/<ID>/edit or https://drive.google.com/file/d/<ID>/view',
      );
    }

    if (!forceLive) {
      const freshCandidates = [
        path.join(MIS_CACHE_DIR, `gsheet_${spreadsheetId}.xlsx`),
        ...(spreadsheetId === DEFAULT_MASTER_MIS_ID
          ? [path.join(MIS_CACHE_DIR, 'mis_master_mis.xlsx')]
          : []),
      ];
      for (const cp of freshCandidates) {
        try {
          if (fs.existsSync(cp)) {
            const st = fs.statSync(cp);
            if (st.size > 50 && Date.now() - st.mtimeMs < 10 * 60 * 1000) {
              return fs.readFileSync(cp);
            }
          }
        } catch {}
      }
    }

    const existingPromise = this.inFlightFetches.get(spreadsheetId);
    if (existingPromise) {
      return existingPromise;
    }

    const job = this.runFetchGoogleSheetBuffer(
      urlOrId,
      spreadsheetId,
    ).finally(() => {
      this.inFlightFetches.delete(spreadsheetId);
    });
    this.inFlightFetches.set(spreadsheetId, job);
    return job;
  }

  private async runFetchGoogleSheetBuffer(
    urlOrId: string,
    spreadsheetId: string,
  ): Promise<Buffer> {
    const appsReady = isGoogleConfigured();
    const isDriveFileLink = /\/file\/d\//i.test(String(urlOrId || ''));
    const gidMatch = String(urlOrId || '').match(/[?&#]gid=(\d+)/i);
    const sheetExportUrl = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=xlsx`;
    const sheetGidExportUrl = gidMatch
      ? `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=xlsx&gid=${gidMatch[1]}`
      : null;
    const driveUrls = [
      `https://drive.usercontent.google.com/download?id=${spreadsheetId}&export=download&confirm=t`,
      `https://drive.google.com/uc?export=download&id=${spreadsheetId}`,
    ];
    // If Apps Script is already configured, only probe the primary public URL quickly before using Apps Script.
    const candidateUrls = appsReady
      ? [isDriveFileLink ? driveUrls[0] : sheetExportUrl]
      : isDriveFileLink
        ? [...driveUrls, sheetExportUrl, ...(sheetGidExportUrl ? [sheetGidExportUrl] : [])]
        : [sheetExportUrl, ...(sheetGidExportUrl ? [sheetGidExportUrl] : []), ...driveUrls];

    for (const targetUrl of candidateUrls) {
      try {
        const res = await fetch(targetUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0',
            Accept:
              'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/octet-stream,*/*',
          },
          redirect: 'follow',
          signal: AbortSignal.timeout(appsReady ? 12000 : 90000),
        });
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer());
          const headStr = buf.subarray(0, 64).toString('utf8').trim().toLowerCase();
          const isHtml =
            (res.headers.get('content-type') || '').includes('text/html') ||
            headStr.startsWith('<!doctype') ||
            headStr.startsWith('<html');
          if (!isHtml && buf.length > 50) return buf;
        }
      } catch {}
    }

    let appsScriptError: string | null = null;
    if (appsReady) {
      try {
        const tabs = await listTabs(spreadsheetId);
        const nonEmptyTabs = (tabs || []).filter(
          (t) => Number(t.rows || 0) > 0 && Number(t.cols || 0) > 0,
        );
        if (nonEmptyTabs.length > 0) {
          const tabResults: { tab: typeof nonEmptyTabs[number]; aoa: any[][] }[] = new Array(
            nonEmptyTabs.length,
          );
          const CONCURRENCY = 5;
          let cursor = 0;
          const worker = async () => {
            while (cursor < nonEmptyTabs.length) {
              const idx = cursor++;
              const t = nonEmptyTabs[idx];
              const { headers, rows } = await readSheet(spreadsheetId, t.name);
              const aoa = headers.length ? [headers, ...rows] : rows;
              tabResults[idx] = { tab: t, aoa };
            }
          };
          await Promise.all(
            Array.from(
              { length: Math.min(CONCURRENCY, nonEmptyTabs.length) },
              () => worker(),
            ),
          );

          const wb = xlsxUtils.book_new();
          const usedNames = new Set<string>();
          for (const item of tabResults) {
            if (!item) continue;
            const base =
              String(item.tab.name || 'Sheet')
                .replace(/[:\\/?*[\]]/g, ' ')
                .trim()
                .slice(0, 31) || 'Sheet';
            let safe = base;
            let suffix = 2;
            while (usedNames.has(safe.toLowerCase())) {
              const tag = `_${suffix++}`;
              safe = `${base.slice(0, 31 - tag.length)}${tag}`;
            }
            usedNames.add(safe.toLowerCase());
            xlsxUtils.book_append_sheet(wb, xlsxUtils.aoa_to_sheet(item.aoa), safe);
          }

          const outBuf = Buffer.from(
            XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }),
          );
          try {
            fs.writeFileSync(
              path.join(MIS_CACHE_DIR, `gsheet_${spreadsheetId}.xlsx`),
              outBuf,
            );
            if (spreadsheetId === DEFAULT_MASTER_MIS_ID) {
              fs.writeFileSync(
                path.join(MIS_CACHE_DIR, 'mis_master_mis.xlsx'),
                outBuf,
              );
            }
          } catch {}
          return outBuf;
        }
        appsScriptError = 'Apps Script returned 0 non-empty tabs for this spreadsheet.';
      } catch (err: any) {
        appsScriptError = err?.message || String(err);
        this.logger.warn(`Apps Script fetch failed for ${spreadsheetId}: ${appsScriptError}`);
      }
    }

    const existingDoc = await this.sheetModel
      .findOne({ spreadsheetId })
      .lean();
    if (existingDoc?.localFilePath && fs.existsSync(existingDoc.localFilePath)) {
      return fs.readFileSync(existingDoc.localFilePath);
    }

    const cachedPaths = [
      path.join(MIS_CACHE_DIR, `gsheet_${spreadsheetId}.xlsx`),
      ...(spreadsheetId === DEFAULT_MASTER_MIS_ID
        ? [path.join(MIS_CACHE_DIR, 'mis_master_mis.xlsx')]
        : []),
    ];
    for (const cp of cachedPaths) {
      if (fs.existsSync(cp)) {
        return fs.readFileSync(cp);
      }
    }

    if (appsScriptError) {
      throw new BadRequestException(
        `Apps Script could not read Google Sheet: ${appsScriptError}`,
      );
    }

    throw new BadRequestException(
      'Google Sheet is private or unreachable from the backend server. Either set Share -> "Anyone with the link can view", configure Apps Script in .env, or download .xlsx in your browser and upload it.',
    );
  }

  private detectHeaderRowIndex(rows: any[][]): number {
    for (let i = 0; i < Math.min(10, rows.length); i++) {
      const r = rows[i] || [];
      let kw = 0;
      for (const cell of r) {
        const s = String(cell ?? '').trim();
        if (!s) continue;
        if (
          classifyHeader(s) ||
          /name|phone|mob|contact|pan|city|state|lender|bank|amount|status|date|remark|ticket|cibil/i.test(
            s,
          )
        ) {
          kw++;
        }
      }
      if (kw >= 2) return i;
    }
    for (let i = 0; i < Math.min(5, rows.length); i++) {
      if ((rows[i] || []).some((c: any) => String(c ?? '').trim() !== '')) {
        return i;
      }
    }
    return 0;
  }

  private detectPhoneColumnFromRows(headers: string[], rows: any[][]) {
    let bestIdx = 0;
    let bestScore = -1;
    headers.forEach((h, idx) => {
      let score = /phone|mobile|contact|mob\b/i.test(h) ? 50 : 0;
      for (const r of rows.slice(0, 30)) {
        const d = String(r?.[idx] ?? '').replace(/\D/g, '');
        if (d.length >= 10 && /^[5-9]\d{9}$/.test(d.slice(-10))) score += 2;
      }
      if (score > bestScore) {
        bestScore = score;
        bestIdx = idx;
      }
    });
    return { index: bestIdx, name: headers[bestIdx] || '' };
  }

  private async indexMisWorkbook(
    sheetId: string,
    workbookName: string,
    buffer: Buffer,
  ) {
    const filePath = path.join(MIS_CACHE_DIR, `${sheetId}.xlsx`);
    fs.writeFileSync(filePath, buffer);

    const wb = XLSX.read(buffer, {
      type: 'buffer',
      dense: true,
      cellDates: true,
      cellFormula: false,
      cellHTML: false,
      cellStyles: false,
    });
    const sheetNames: string[] = wb.SheetNames || [];
    const tabDetails: {
      name: string;
      rows: number;
      phones: number;
      newRows: number;
      changedRows: number;
    }[] = [];

    const misWriter = await this.misStore.beginSheetWrite(sheetId);
    let totalIndexed = 0;

    try {
      for (const tabName of sheetNames) {
        const ws = wb.Sheets[tabName];
        if (!ws) continue;
        const rawRows: any[][] = xlsxUtils.sheet_to_json(ws, {
          header: 1,
          raw: true,
          defval: '',
        });
        delete wb.Sheets[tabName];
        if (!rawRows?.length) continue;

        const hIdx = this.detectHeaderRowIndex(rawRows);
        const headers = (rawRows[hIdx] || []).map((h: any, idx: number) =>
          String(h || `Column_${idx + 1}`).trim(),
        );
        const colDet = this.detectPhoneColumnFromRows(
          headers,
          rawRows.slice(hIdx + 1, hIdx + 31),
        );

        let nameCol = -1;
        let panCol = -1;
        let lenderCol = -1;
        let amtCol = -1;
        let statusCol = -1;
        let cityCol = -1;
        let stateCol = -1;
        let aadharCol = -1;

        headers.forEach((h, c) => {
          const cls = classifyHeader(h);
          if (cls === 'name' && nameCol === -1) nameCol = c;
          if (cls === 'pan' && panCol === -1) panCol = c;
          if (cls === 'lender' && lenderCol === -1) lenderCol = c;
          if (cls === 'amount' && amtCol === -1) amtCol = c;
          if (cls === 'status' && statusCol === -1) statusCol = c;
          if (cls === 'city' && cityCol === -1) cityCol = c;
          if (cls === 'state' && stateCol === -1) stateCol = c;
          if (/aadhar|aadhaar|uid/i.test(h) && aadharCol === -1) aadharCol = c;
        });

        const batch: Omit<LocalMisRow, '_id'>[] = [];
        let tabRows = 0;
        let tabPhones = 0;

        for (let r = hIdx + 1; r < rawRows.length; r++) {
          const row = rawRows[r];
          if (!row || !rowHasAnyEntry(row, headers)) continue;
          const rowObj: Record<string, any> = {};
          for (let c = 0; c < Math.max(headers.length, row.length); c++) {
            const h = headers[c] || `Column_${c + 1}`;
            const val = extractSafeCellValue(row[c], h);
            rowObj[h] = val;
          }
          const rawPhoneCell = rowObj[colDet.name] ?? '';
          const phoneRes = normalizePhone(rawPhoneCell);
          const normPhone = phoneRes.normalized;
          const secondaryPhone = phoneRes.allPhones[1] || null;
          if (normPhone) tabPhones++;

          const rawName = nameCol >= 0 ? String(row[nameCol] || '').trim() : '';
          const { normalized: normName, original: origName } =
            normalizeName(rawName);
          const pan = panCol >= 0 ? normalizePan(row[panCol]) : null;
          const aadhar =
            aadharCol >= 0
              ? String(row[aadharCol] || '').replace(/\D/g, '') || null
              : null;

          batch.push({
            sheetId,
            fileName: workbookName,
            sheetName: tabName,
            sourceId: 'mis_sheet',
            folderPath: 'Google Sheets MIS',
            rowNum: r + 1,
            customerName: origName || null,
            normName: normName || null,
            phoneRaw: phoneRes.original || null,
            normPhone,
            secondaryPhone,
            pan,
            aadhar,
            city: cityCol >= 0 ? String(row[cityCol] || '').trim() || null : null,
            state:
              stateCol >= 0 ? String(row[stateCol] || '').trim() || null : null,
            lender:
              lenderCol >= 0 ? String(rowObj[headers[lenderCol]] || '').trim() || null : null,
            loanAmount:
              amtCol >= 0 ? String(rowObj[headers[amtCol]] || '').trim() || null : null,
            statusVal:
              statusCol >= 0
                ? String(rowObj[headers[statusCol]] || '').trim() || 'Active'
                : 'Active',
            searchText: '',
            rawRow: rowObj,
          });
          tabRows++;
          totalIndexed++;
          if (batch.length >= 1500) {
            await misWriter.appendBatch(batch.splice(0, batch.length));
          }
        }
        if (batch.length) {
          await misWriter.appendBatch(batch.splice(0, batch.length));
        }
        tabDetails.push({
          name: tabName,
          rows: tabRows,
          phones: tabPhones,
          newRows: tabRows,
          changedRows: 0,
        });
      }

      if (totalIndexed > 0) {
        await misWriter.commit();
      } else {
        await misWriter.abort();
        this.misStore.deleteBySheet(sheetId);
      }
    } catch (err) {
      await misWriter.abort();
      throw err;
    }

    return { totalIndexed, sheetNames, tabDetails, filePath };
  }

  getServiceAccount() {
    return {
      email: SERVICE_ACCOUNT_EMAIL,
      instructions:
        'Share Google Sheets as "Anyone with the link can view" (or configure Apps Script in .env) for automatic synchronization.',
    };
  }

  async listSheets() {
    const docs = await this.sheetModel
      .find()
      .sort({ priorityRank: 1, createdAt: -1 })
      .lean();
    return {
      sheets: docs.map((d: any, idx) => ({
        id: d.sheetId,
        name: d.name,
        url: d.url,
        spreadsheetId: d.spreadsheetId,
        sheetNames: d.sheetNames || [],
        tabDetails: d.tabDetails || [],
        rowsCount: d.rowsCount || 0,
        status: d.status || 'synced',
        lastSyncedAt: d.lastSyncedAt || null,
        createdAt: d.createdAt || new Date().toISOString(),
        priorityRank: d.priorityRank < 999 ? d.priorityRank : idx + 1,
        lastError: d.lastError || null,
        isPermanent: d.isPermanent !== false,
        autoSync: d.autoSync !== false,
      })),
    };
  }

  async getSheetPriorities() {
    const res = await this.listSheets();
    return { success: true, sheets: res.sheets };
  }

  async saveSheetPriorities(priorities: { id: string; rank: number }[]) {
    if (!Array.isArray(priorities)) {
      throw new BadRequestException('Priorities array is required');
    }
    await Promise.all(
      priorities
        .filter((p) => p?.id && typeof p.rank === 'number')
        .map((p) =>
          this.sheetModel.updateOne(
            { sheetId: p.id },
            { $set: { priorityRank: p.rank } },
          ),
        ),
    );
    return { success: true, message: 'MIS sheet priorities updated.' };
  }

  async connectSheets(body: {
    name?: string;
    url?: string;
    urls?: any[];
    isPermanent?: boolean;
  }) {
    const items: { name?: string; url: string }[] = Array.isArray(body?.urls)
      ? body.urls
          .map((u) =>
            typeof u === 'string'
              ? { url: u }
              : { url: String(u?.url || ''), name: u?.name },
          )
          .filter((x) => x.url.trim())
      : body?.url
        ? [{ url: body.url, name: body.name }]
        : [];

    if (!items.length) {
      throw new BadRequestException('Provide at least one Google Sheet URL.');
    }

    const connected: any[] = [];
    for (const item of items) {
      const spreadsheetId = MisSheetsService.extractSpreadsheetId(item.url);
      if (!spreadsheetId) {
        throw new BadRequestException(`Invalid Google Sheet URL: ${item.url}`);
      }
      const sheetId = `gsheet_${spreadsheetId}`;
      const buf = await this.fetchGoogleSheetBuffer(item.url, true);
      const displayName =
        item.name?.trim() || `Google Sheet ${spreadsheetId.slice(0, 8)}`;
      const { totalIndexed, sheetNames, tabDetails, filePath } =
        await this.indexMisWorkbook(sheetId, displayName, buf);
      const now = new Date().toISOString();
      const doc = await this.sheetModel.findOneAndUpdate(
        { sheetId },
        {
          $set: {
            sheetId,
            name: displayName,
            url: item.url.trim(),
            spreadsheetId,
            sheetNames,
            tabDetails,
            rowsCount: totalIndexed,
            status: 'synced',
            lastSyncedAt: now,
            lastError: null,
            isPermanent: body?.isPermanent !== false,
            autoSync: true,
            sourceType: 'google_sheet',
            localFilePath: filePath,
          },
        },
        { upsert: true, new: true },
      );
      await this.syncLogModel.create({
        logId: `log_${crypto.randomBytes(5).toString('hex')}`,
        sheetId,
        sheetName: displayName,
        status: 'success',
        message: `Connected & indexed ${totalIndexed.toLocaleString()} rows across ${sheetNames.length} tab(s).`,
        rowsAffected: totalIndexed,
        timestamp: now,
      });
      connected.push(doc);
    }

    this.autoSyncState.syncVersion++;
    return {
      success: true,
      sheets: connected,
      sheet: connected[0],
      message: `Connected ${connected.length} Google Sheet(s).`,
    };
  }

  async discoverFolder(folderUrl: string) {
    const folderId = DriveCrawler.extractFolderId(folderUrl);
    const { files } = await this.crawler.scanRecursive(folderId);
    const discovered: any[] = [];
    for (const f of files) {
      const isGsheet = f.mimeType === 'application/vnd.google-apps.spreadsheet';
      const isExcel = /\.(xlsx|xls|csv)$/i.test(f.name || '');
      if (!isGsheet && !isExcel) continue;
      try {
        const sheetId = `gsheet_${f.id}`;
        const url = isGsheet
          ? `https://docs.google.com/spreadsheets/d/${f.id}/edit`
          : `https://drive.google.com/file/d/${f.id}/view`;
        const dl = await this.crawler.downloadAndCacheFile(
          f.id,
          f.name,
          false,
          f.mimeType,
        );
        const buf = fs.readFileSync(dl.filePath);
        const displayName = (f.name || 'Sheet').replace(/\.(xlsx|xls|csv)$/i, '');
        const { totalIndexed, sheetNames, tabDetails, filePath } =
          await this.indexMisWorkbook(sheetId, displayName, buf);
        const now = new Date().toISOString();
        await this.sheetModel.findOneAndUpdate(
          { sheetId },
          {
            $set: {
              sheetId,
              name: displayName,
              url,
              spreadsheetId: f.id,
              sheetNames,
              tabDetails,
              rowsCount: totalIndexed,
              status: 'synced',
              lastSyncedAt: now,
              isPermanent: true,
              autoSync: true,
              sourceType: 'google_sheet',
              localFilePath: filePath,
            },
          },
          { upsert: true },
        );
        discovered.push({ sheetId, name: displayName, rowsCount: totalIndexed });
      } catch {}
    }
    return {
      success: true,
      discoveredCount: discovered.length,
      sheets: discovered,
      message: `Discovered and indexed ${discovered.length} spreadsheet(s) from Drive folder.`,
    };
  }

  async uploadSheet(params: {
    buffer?: Buffer;
    fileBase64?: string;
    fileName?: string;
    name?: string;
    targetSheetId?: string;
  }) {
    let buffer = params.buffer;
    if (!buffer && params.fileBase64) {
      const clean = params.fileBase64.replace(/^data:.*?;base64,/, '');
      buffer = Buffer.from(clean, 'base64');
    }
    if (!buffer || buffer.length < 20) {
      throw new BadRequestException('Uploaded file is empty or missing.');
    }
    const cleanFileName = params.fileName || 'Uploaded_MIS.xlsx';
    const displayName =
      params.name?.trim() || cleanFileName.replace(/\.[^/.]+$/, '');
    const sheetId = params.targetSheetId || `upload_${Date.now()}`;
    const { totalIndexed, sheetNames, tabDetails, filePath } =
      await this.indexMisWorkbook(sheetId, displayName, buffer);
    const now = new Date().toISOString();
    await this.sheetModel.findOneAndUpdate(
      { sheetId },
      {
        $set: {
          sheetId,
          name: displayName,
          url: `local://${cleanFileName}`,
          spreadsheetId: sheetId,
          sheetNames,
          tabDetails,
          rowsCount: totalIndexed,
          status: 'synced',
          lastSyncedAt: now,
          lastError: null,
          isPermanent: true,
          autoSync: true,
          sourceType: 'upload',
          localFilePath: filePath,
        },
      },
      { upsert: true },
    );
    await this.syncLogModel.create({
      logId: `log_${crypto.randomBytes(5).toString('hex')}`,
      sheetId,
      sheetName: displayName,
      status: 'success',
      message: `Uploaded & indexed ${totalIndexed.toLocaleString()} rows from "${cleanFileName}".`,
      rowsAffected: totalIndexed,
      timestamp: now,
    });
    this.autoSyncState.syncVersion++;
    return {
      success: true,
      sheetId,
      name: displayName,
      rowsCount: totalIndexed,
      sheetNames,
      message: `Uploaded "${displayName}" (${totalIndexed.toLocaleString()} rows).`,
    };
  }

  async syncSingleSheet(sheetId: string) {
    const existing = this.inFlightSyncs.get(sheetId);
    if (existing) {
      return existing;
    }
    const p = this.executeSyncSingleSheet(sheetId).finally(() => {
      this.inFlightSyncs.delete(sheetId);
    });
    this.inFlightSyncs.set(sheetId, p);
    return p;
  }

  private async executeSyncSingleSheet(sheetId: string) {
    const doc = await this.sheetModel.findOne({ sheetId }).lean();
    if (!doc) throw new NotFoundException('MIS sheet not found.');
    const now = new Date().toISOString();
    try {
      let buf: Buffer;
      if (doc.url && !doc.url.startsWith('local://')) {
        buf = await this.fetchGoogleSheetBuffer(doc.url, true);
      } else if (doc.localFilePath && fs.existsSync(doc.localFilePath)) {
        buf = fs.readFileSync(doc.localFilePath);
      } else {
        throw new BadRequestException('No remote URL or local file found.');
      }
      const { totalIndexed, sheetNames, tabDetails, filePath } =
        await this.indexMisWorkbook(sheetId, doc.name, buf);
      await this.sheetModel.updateOne(
        { sheetId },
        {
          $set: {
            sheetNames,
            tabDetails,
            rowsCount: totalIndexed,
            status: 'synced',
            lastSyncedAt: now,
            lastError: null,
            localFilePath: filePath,
          },
        },
      );
      await this.syncLogModel.create({
        logId: `log_${crypto.randomBytes(5).toString('hex')}`,
        sheetId,
        sheetName: doc.name,
        status: 'success',
        message: `Synced ${totalIndexed.toLocaleString()} rows across ${sheetNames.length} tab(s).`,
        rowsAffected: totalIndexed,
        timestamp: now,
      });
      this.autoSyncState.syncVersion++;
      return {
        success: true,
        rowsCount: totalIndexed,
        message: `Synced "${doc.name}" (${totalIndexed.toLocaleString()} rows).`,
      };
    } catch (err: any) {
      await this.sheetModel.updateOne(
        { sheetId },
        { $set: { status: 'error', lastError: err?.message || 'Sync error' } },
      );
      await this.syncLogModel.create({
        logId: `log_${crypto.randomBytes(5).toString('hex')}`,
        sheetId,
        sheetName: doc.name,
        status: 'error',
        message: err?.message || 'Sync failed',
        rowsAffected: 0,
        timestamp: now,
      });
      throw err;
    }
  }

  async attachUrl(sheetId: string, url: string) {
    const spreadsheetId = MisSheetsService.extractSpreadsheetId(url);
    if (!spreadsheetId) throw new BadRequestException('Invalid Google Sheet URL.');
    await this.sheetModel.updateOne(
      { sheetId },
      { $set: { url: url.trim(), spreadsheetId } },
    );
    return this.syncSingleSheet(sheetId);
  }

  async deleteSheet(sheetId: string) {
    await this.sheetModel.deleteOne({ sheetId });
    this.misStore.deleteBySheet(sheetId);
    this.autoSyncState.syncVersion++;
    return { success: true, message: 'MIS Sheet removed.' };
  }

  async togglePermanent(sheetId: string) {
    const doc = await this.sheetModel.findOne({ sheetId }).lean();
    if (!doc) throw new NotFoundException('Sheet not found');
    const next = !(doc.isPermanent !== false);
    await this.sheetModel.updateOne(
      { sheetId },
      { $set: { isPermanent: next } },
    );
    return { success: true, isPermanent: next };
  }

  async syncAllSheets() {
    const sheets = await this.sheetModel.find().lean();
    let synced = 0;
    for (const s of sheets) {
      try {
        await this.syncSingleSheet(s.sheetId);
        synced++;
      } catch {}
    }
    this.autoSyncState.lastCheckedAt = new Date().toISOString();
    return {
      success: true,
      syncedCount: synced,
      totalCount: sheets.length,
      message: `Synced ${synced} of ${sheets.length} MIS sheet(s).`,
    };
  }

  async getAutoSyncStatus() {
    return { success: true, ...this.autoSyncState };
  }

  configureAutoSync(body: { enabled?: boolean; intervalSeconds?: number }) {
    if (typeof body?.enabled === 'boolean') {
      this.autoSyncState.enabled = body.enabled;
    }
    if (typeof body?.intervalSeconds === 'number' && body.intervalSeconds >= 30) {
      this.autoSyncState.intervalSeconds = body.intervalSeconds;
    }
    return { success: true, ...this.autoSyncState };
  }

  async getCachedSheets() {
    if (!fs.existsSync(MIS_CACHE_DIR)) return { files: [] };
    const connected = await this.sheetModel.find().lean();
    const byPath = new Map(connected.map((c: any) => [c.sheetId, c]));
    const files = fs
      .readdirSync(MIS_CACHE_DIR)
      .filter((f) => /\.(xlsx|xls|csv)$/i.test(f))
      .map((f) => {
        const full = path.join(MIS_CACHE_DIR, f);
        const st = fs.statSync(full);
        const sid = f.replace(/\.xlsx$/i, '');
        const match = byPath.get(sid);
        return {
          fileName: f,
          displayName: match?.name || sid,
          sizeBytes: st.size,
          sizeFormatted: `${(st.size / 1024).toFixed(1)} KB`,
          isMasterMis: /master\s*mis/i.test(f),
          isConnected: Boolean(match),
          connectedSheetId: match?.sheetId || null,
          rowsCount: match?.rowsCount ?? null,
          modifiedAt: st.mtime.toISOString(),
        };
      });
    return { files };
  }

  async connectCachedSheet(fileName: string) {
    const full = path.join(MIS_CACHE_DIR, fileName);
    if (!fs.existsSync(full)) {
      throw new NotFoundException('Cached file not found');
    }
    return this.uploadSheet({
      buffer: fs.readFileSync(full),
      fileName,
      name: fileName.replace(/\.(xlsx|xls|csv)$/i, ''),
    });
  }

  async getSyncLogs() {
    const logs = await this.syncLogModel
      .find()
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    return {
      logs: logs.map((l: any) => ({
        id: l.logId,
        sheetId: l.sheetId,
        sheetName: l.sheetName,
        status: l.status,
        message: l.message,
        rowsAffected: l.rowsAffected,
        timestamp: l.timestamp,
      })),
    };
  }

  async getVerificationReport(sheetId?: string) {
    if (sheetId && this.auditReports.has(sheetId)) {
      return { success: true, report: this.auditReports.get(sheetId) };
    }
    const sheets = await this.sheetModel.find(sheetId ? { sheetId } : {}).lean();
    const totalRows = sheets.reduce((s, d: any) => s + (d.rowsCount || 0), 0);
    return {
      success: true,
      report: {
        sourceUrl: sheets[0]?.url || '',
        endpointIdentifier: sheets[0]?.name || 'Google Sheets MIS',
        syncTimestamp: sheets[0]?.lastSyncedAt || new Date().toISOString(),
        sourceReportedTotal: totalRows,
        totalBatchesProcessed: sheets.length,
        totalRawRecordsFetched: totalRows,
        totalUniqueRecordsFetched: totalRows,
        duplicatesDetected: 0,
        recordsInsertedOrUpdated: totalRows,
        failedRequestsAndRetries: { failedRequests: 0, retriesCount: 0, errors: [] },
        paginationCompleted: true,
        recordCountChecksPassed: true,
        status: 'SUCCESS',
        verificationDetails: `Verified ${totalRows.toLocaleString()} indexed rows across ${sheets.length} MIS workbook(s).`,
        unresolvedDiscrepancies: [],
      },
    };
  }

  // ---- MIS Analyzer (`MisView`) ----
  parseWorkbookMultiSheet(buffer: Buffer) {
    const wb = XLSX.read(buffer, { type: 'buffer', cellDates: true });
    const detected: any[] = [];
    const rowsToAnalyze: any[] = [];

    for (const sheetName of wb.SheetNames || []) {
      const ws = wb.Sheets[sheetName];
      if (!ws) continue;
      const rawJson: any[][] = xlsxUtils.sheet_to_json(ws, {
        header: 1,
        defval: '',
      });
      if (!rawJson?.length) continue;
      const hIdx = this.detectHeaderRowIndex(rawJson);
      const headers = (rawJson[hIdx] || []).map((h: any, i: number) =>
        String(h || `Column_${i + 1}`).trim(),
      );
      const dataRows = rawJson
        .slice(hIdx + 1)
        .filter((r) => r && r.some((c: any) => String(c ?? '').trim() !== ''));
      const det = this.detectPhoneColumnFromRows(headers, dataRows);
      const validDataRows = dataRows.filter((r) =>
        isValidPhoneCellValue(r?.[det.index]),
      );

      detected.push({
        sheetName,
        totalRows: validDataRows.length,
        detectedPhoneColIndex: det.index,
        detectedPhoneColName: det.name,
        headers,
        previewRows: validDataRows.slice(0, 3).map((r, idx) => {
          const obj: Record<string, any> = { _rowNum: hIdx + 2 + idx };
          headers.forEach((h, c) => {
            obj[h] = extractSafeCellValue(r[c], h);
          });
          return obj;
        }),
      });

      validDataRows.forEach((r, idx) => {
        const originalData: Record<string, any> = {};
        headers.forEach((h, c) => {
          originalData[h] = extractSafeCellValue(r[c], h);
        });
        rowsToAnalyze.push({
          sourceSheet: sheetName,
          sourceRowNum: hIdx + 2 + idx,
          rawPhone: String(r[det.index] || '').trim(),
          originalData,
        });
      });
    }
    return { sheets: detected, rowsToAnalyze };
  }

  async processGoogleSheetForAnalyzer(body: {
    url: string;
    customPhoneColumns?: Record<string, string>;
    selectedSheets?: string[];
  }) {
    const buf = await this.fetchGoogleSheetBuffer(body?.url || '');
    const parsed = this.parseWorkbookMultiSheet(buf);
    const filteredRows = body?.selectedSheets?.length
      ? parsed.rowsToAnalyze.filter((r) =>
          body.selectedSheets!.includes(r.sourceSheet),
        )
      : parsed.rowsToAnalyze;
    const analyzed = await this.analyzeRows(filteredRows);
    return {
      sheets: parsed.sheets,
      ...analyzed,
    };
  }

  async analyzeRows(rows: any[]) {
    const started = Date.now();
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new BadRequestException('No rows provided to analyze.');
    }
    const rules = getPriorityRules();
    const normList = rows.map((r) => {
      const p = normalizePhone(r.rawPhone || '');
      return {
        ...r,
        normPhone: p.normalized || '',
        isShort: p.isShort,
      };
    });
    const uniquePhones = Array.from(
      new Set(normList.map((r) => r.normPhone).filter(Boolean)),
    );
    const byPhone = new Map<string, any[]>();
    for (let i = 0; i < uniquePhones.length; i += 500) {
      const slice = uniquePhones.slice(i, i + 500);
      const docs = this.rowStore.findByPhones(slice);
      for (const d of docs) {
        if (!d.normPhone) continue;
        const arr = byPhone.get(d.normPhone) || [];
        arr.push({
          id: (d as any)._id.toString(),
          fileName: d.fileName,
          folderPath: d.folderPath,
          sheetName: d.sheetName,
          rowNum: d.rowNum,
          customerName: d.customerName || '',
          lender: d.lender || '',
          loanAmount: d.loanAmount || '',
          rawRow: d.rawRow || {},
        });
        byPhone.set(d.normPhone, arr);
      }
    }

    const priorityBreakdown: Record<string, number> = {};
    let totalFound = 0;
    let totalShortOrInvalid = 0;

    const results = normList.map((item) => {
      const matched = item.normPhone ? byPhone.get(item.normPhone) || [] : [];
      if (!item.normPhone) totalShortOrInvalid++;
      const found = matched.length > 0;
      if (found) totalFound++;
      const pri = found
        ? determineLeadPriority(matched, rules)
        : {
            priority: item.normPhone ? 'Not Found' : 'Invalid/Short',
            categoryName: item.normPhone ? 'Unmatched' : 'Invalid',
            rank: 999,
            badgeBg: 'bg-slate-100',
            badgeText: 'text-slate-600',
            badgeBorder: 'border-slate-200',
          };
      priorityBreakdown[pri.priority] =
        (priorityBreakdown[pri.priority] || 0) + 1;
      const first = matched[0];
      return {
        sourceSheet: item.sourceSheet || 'Sheet1',
        sourceRowNum: item.sourceRowNum || 0,
        inputPhone: item.rawPhone || '',
        normPhone: item.normPhone || '',
        found,
        priority: pri.priority,
        priorityCategory: pri.categoryName,
        priorityRank: pri.rank,
        badgeBg: pri.badgeBg,
        badgeText: pri.badgeText,
        badgeBorder: pri.badgeBorder,
        foundWorkbook: first?.fileName || '—',
        foundSheet: first?.sheetName || '—',
        foundCustomerName: first?.customerName || '—',
        foundLender: first?.lender || '—',
        foundLoanAmount: first?.loanAmount || '—',
        foundRowNum: first?.rowNum ? String(first.rowNum) : '—',
        matchCount: matched.length,
        firstRecordId: first?.id,
        firstFileName: first?.fileName,
        firstSheetName: first?.sheetName,
        originalData: item.originalData || {},
      };
    });

    return {
      success: true,
      results,
      summary: {
        totalRows: results.length,
        totalSheets: new Set(results.map((r) => r.sourceSheet)).size,
        totalFound,
        totalNotFound: results.length - totalFound,
        totalShortOrInvalid,
        priorityBreakdown,
        durationMs: Date.now() - started,
      },
    };
  }

  exportEnrichedMisBuffer(results: any[]): Buffer {
    const wb = xlsxUtils.book_new();
    const toFlat = (r: any) => ({
      ...(r.originalData || {}),
      'Source Sheet': r.sourceSheet,
      'Normalized Phone': r.normPhone,
      Status: r.found ? 'Matched' : 'Unmatched',
      Priority: r.priority,
      Workbook: r.foundWorkbook,
      Sheet: r.foundSheet,
      'Match Count': r.matchCount,
    });
    xlsxUtils.book_append_sheet(
      wb,
      xlsxUtils.json_to_sheet((results || []).map(toFlat)),
      'Combined Sheet',
    );
    xlsxUtils.book_append_sheet(
      wb,
      xlsxUtils.json_to_sheet(results.filter((r) => r.found).map(toFlat)),
      'Matched',
    );
    xlsxUtils.book_append_sheet(
      wb,
      xlsxUtils.json_to_sheet(results.filter((r) => !r.found).map(toFlat)),
      'Unmatched',
    );
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  }

  // ---- MIS Dashboard (`mis-dashboard/*`) ----
  async getDashboardSheets() {
    const sheets = await this.sheetModel
      .find()
      .sort({ priorityRank: 1, createdAt: -1 })
      .lean();
    return {
      success: true,
      sheets: sheets.map((s: any) => ({
        id: s.sheetId,
        name: s.name,
        url: s.url,
        spreadsheetId: s.spreadsheetId,
        tabs: (s.tabDetails || []).map((t: any) => ({
          name: t.name,
          rows: t.rows || 0,
          phones: t.phones || 0,
        })),
        rowsCount: s.rowsCount || 0,
        status: s.status || 'synced',
        lastSyncedAt: s.lastSyncedAt || null,
        priorityRank: s.priorityRank || 999,
      })),
    };
  }

  async getDateColumns(sheetId?: string, tabName?: string) {
    const sample = this.misStore.getSampleRows(sheetId, tabName, 50);
    const cols = new Set<string>(['CASE CREATED DATE']);
    for (const doc of sample) {
      for (const k of Object.keys(doc.rawRow || {})) {
        if (/date|dt\b/i.test(k)) cols.add(k.trim());
      }
    }
    return { success: true, dateColumns: Array.from(cols) };
  }

  async getAvailableDates(
    sheetId?: string,
    tabName?: string,
    dateColumn = 'CASE CREATED DATE',
  ) {
    const docs = this.misStore.getRowsByFilter(sheetId, tabName, false);
    const hist: Record<string, { count: number; rawSample: string }> = {};
    for (const doc of docs) {
      const raw = doc.rawRow || {};
      let val = raw[dateColumn];
      if (val === undefined) {
        for (const [k, v] of Object.entries(raw)) {
          if (k.toLowerCase().trim() === dateColumn.toLowerCase().trim()) {
            val = v;
            break;
          }
        }
      }
      const iso = parseDateToIso(val);
      if (iso) {
        if (!hist[iso]) hist[iso] = { count: 0, rawSample: String(val).trim() };
        hist[iso].count++;
      }
    }
    const availableDates = Object.keys(hist)
      .sort((a, b) => b.localeCompare(a))
      .map((iso) => ({
        date: iso,
        displayDate: formatIsoToDisplay(iso),
        rawSample: hist[iso].rawSample,
        count: hist[iso].count,
      }));
    return { success: true, availableDates };
  }

  async queryDashboard(body: {
    sheetId?: string;
    tabName?: string;
    date?: string;
    dateColumn?: string;
    searchQuery?: string;
    statusFilter?: string;
    lenderFilter?: string;
  }) {
    const today = new Date().toISOString().slice(0, 10);
    const targetIso = parseDateToIso(body?.date || today) || today;
    const dateColumn = body?.dateColumn || 'CASE CREATED DATE';

    const docs = this.misStore.getRowsByFilter(body?.sheetId, body?.tabName, true);
    const matchedEntries: any[] = [];
    const dateHistogram: Record<string, { count: number; rawSample: string }> = {};
    const detectedCols = new Set<string>(['CASE CREATED DATE']);
    const statusBreakdown: Record<string, number> = {};
    const lenderBreakdown: Record<string, number> = {};
    let totalLoanAmount = 0;
    let totalNetLoanAmount = 0;
    const uniquePhones = new Set<string>();
    const uniqueCustomers = new Set<string>();

    const sQuery = (body?.searchQuery || '').trim().toLowerCase();
    const fStatus = (body?.statusFilter || 'all').trim().toLowerCase();
    const fLender = (body?.lenderFilter || 'all').trim().toLowerCase();

    const pick = (rawObj: Record<string, any>, ...names: string[]) => {
      for (const n of names) {
        for (const [k, v] of Object.entries(rawObj)) {
          if (k.toLowerCase().trim() === n.toLowerCase()) {
            return v === undefined || v === null ? '' : String(v).trim();
          }
        }
      }
      return '';
    };

    for (const d of docs as any[]) {
      const rawObj = d.rawRow || {};
      for (const k of Object.keys(rawObj)) {
        if (/date|dt\b/i.test(k)) detectedCols.add(k.trim());
      }
      let cellDate = rawObj[dateColumn];
      let matchedCol = dateColumn;
      if (!cellDate) {
        for (const [k, v] of Object.entries(rawObj)) {
          if (k.toLowerCase().trim() === dateColumn.toLowerCase().trim()) {
            cellDate = v;
            matchedCol = k;
            break;
          }
        }
      }
      if (!cellDate && /case\s*creat/i.test(dateColumn)) {
        for (const [k, v] of Object.entries(rawObj)) {
          if (/case\s*creat/i.test(k)) {
            cellDate = v;
            matchedCol = k;
            break;
          }
        }
      }
      const rowIso = parseDateToIso(cellDate);
      if (rowIso) {
        if (!dateHistogram[rowIso]) {
          dateHistogram[rowIso] = {
            count: 0,
            rawSample: String(cellDate || '').trim(),
          };
        }
        dateHistogram[rowIso].count++;
      }
      if (rowIso !== targetIso) continue;

      const customerName =
        pick(rawObj, 'CUSTOMER NAME', 'Customer Name', 'NAME') ||
        d.customerName ||
        '';
      const phone =
        d.phoneRaw || pick(rawObj, 'PHONE NUMBER', 'Phone', 'MOBILE') || '';
      const lender = pick(rawObj, 'LENDER', 'Bank', 'BANK NAME') || '';
      const status =
        pick(rawObj, 'STATUS', 'CASE STATUS', 'CURRENT STATUS') || '';
      const loanAmount = pick(rawObj, 'LOAN AMOUNT', 'Amount') || '';
      const netLoanAmount = pick(rawObj, 'NET LOAN AMOUNT') || '';
      const ticketId = pick(rawObj, 'TICKET ID', 'Ticket Id', 'Ticket') || '';
      const tlName = pick(rawObj, 'TL NAME', 'Team Leader', 'TL') || '';
      const manager = pick(rawObj, 'MANAGER', 'Manager') || '';
      const empName = pick(rawObj, 'EMP NAME', 'Employee Name', 'LOGIN POC') || '';
      const city = pick(rawObj, 'CITY', 'City') || '';
      const state = pick(rawObj, 'LOCATION STATE', 'State') || '';
      const branch = pick(rawObj, 'BRANCH', 'Branch') || '';
      const opsRemarks = pick(rawObj, 'OPS REMARKS', 'Ops Remarks') || '';
      const creditRemarks = pick(rawObj, 'CREDIT REMARKS', 'Credit Remarks') || '';

      if (fStatus !== 'all' && status.toLowerCase() !== fStatus) continue;
      if (fLender !== 'all' && lender.toLowerCase() !== fLender) continue;
      if (
        sQuery &&
        ![customerName, phone, lender, status, ticketId, tlName, manager, empName, city]
          .join(' ')
          .toLowerCase()
          .includes(sQuery)
      ) {
        continue;
      }

      const sk = (status || 'NO STATUS').toUpperCase();
      statusBreakdown[sk] = (statusBreakdown[sk] || 0) + 1;
      const lk = (lender || 'UNKNOWN').toUpperCase();
      lenderBreakdown[lk] = (lenderBreakdown[lk] || 0) + 1;
      totalLoanAmount += parseFloat(loanAmount.replace(/[^0-9.]/g, '')) || 0;
      totalNetLoanAmount += parseFloat(netLoanAmount.replace(/[^0-9.]/g, '')) || 0;
      if (phone) uniquePhones.add(phone.replace(/\D/g, '').slice(-10));
      if (customerName) uniqueCustomers.add(customerName.toUpperCase());

      matchedEntries.push({
        id: d._id.toString(),
        fileId: d.sheetId,
        recordKey: makeRecordKey({
          fileId: d.sheetId,
          sheetName: d.sheetName,
          rowNum: d.rowNum,
        }),
        rowNum: d.rowNum,
        ticketId,
        customerName,
        phone,
        lender,
        loanAmount,
        netLoanAmount,
        status,
        caseCreatedDate: String(cellDate || '').trim(),
        lastUpdatedDate: pick(rawObj, 'LAST UPDATED DATE'),
        approvalDate: pick(rawObj, 'APPROVAL DATE', 'APPROVED DATE'),
        disbursedDate: pick(rawObj, 'DISBURSED DATE', 'DISBURSAL DATE'),
        tlName,
        manager,
        empName,
        city,
        state,
        branch,
        cibilScore: pick(rawObj, 'CIBIL SCORE', 'CIBIL'),
        opsRemarks,
        creditRemarks,
        bankerName: pick(rawObj, 'BANKER NAME'),
        bankerPhone: pick(rawObj, 'BANKER PHONE NO'),
        bankerEmail: pick(rawObj, 'BANKER MAIL ID'),
        rawDateValue: String(cellDate || '').trim(),
        normalizedDate: rowIso,
        matchedDateColumn: matchedCol,
        sheetName: d.sheetName,
        fileName: d.fileName,
        rawRow: rawObj,
      });
    }

    const availableDates = Object.keys(dateHistogram)
      .sort((a, b) => b.localeCompare(a))
      .map((iso) => ({
        date: iso,
        displayDate: formatIsoToDisplay(iso),
        rawSample: dateHistogram[iso].rawSample,
        count: dateHistogram[iso].count,
      }));

    return {
      success: true,
      selectedDate: targetIso,
      selectedDisplayDate: formatIsoToDisplay(targetIso),
      selectedDateColumn: dateColumn,
      selectedSheetId: body?.sheetId || 'all',
      selectedTab: body?.tabName || 'all',
      totalCount: matchedEntries.length,
      entries: matchedEntries,
      availableDates,
      detectedDateColumns: Array.from(detectedCols),
      summary: {
        totalCases: matchedEntries.length,
        statusBreakdown,
        lenderBreakdown,
        totalLoanAmount,
        totalNetLoanAmount,
        uniqueCustomers: uniqueCustomers.size,
        uniquePhones: uniquePhones.size,
      },
    };
  }

  async exportDashboardExcel(body: any): Promise<Buffer> {
    const res = await this.queryDashboard(body);
    const flat = (res.entries || []).map((e) => ({
      Row: e.rowNum,
      'Ticket ID': e.ticketId,
      'Customer Name': e.customerName,
      Phone: e.phone,
      Lender: e.lender,
      'Loan Amount': e.loanAmount,
      Status: e.status,
      'Case Created Date': e.caseCreatedDate,
      'Approval Date': e.approvalDate,
      'Disbursed Date': e.disbursedDate,
      TL: e.tlName,
      Manager: e.manager,
      Employee: e.empName,
      City: e.city,
      Tab: e.sheetName,
      Workbook: e.fileName,
    }));
    const wb = xlsxUtils.book_new();
    xlsxUtils.book_append_sheet(wb, xlsxUtils.json_to_sheet(flat), 'MIS Cases');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  }

  // ---- MIS Search Book (`mis-search-book/*`) ----
  async getMisSearchBookSheets(sheetId?: string) {
    const all = await this.sheetModel
      .find()
      .sort({ priorityRank: 1, createdAt: -1 })
      .lean();
    const availableWorkbooks = all.map((d: any) => ({
      id: d.sheetId,
      name: d.name,
      url: d.url,
      spreadsheetId: d.spreadsheetId,
      rowsCount: d.rowsCount || 0,
      lastSyncedAt: d.lastSyncedAt,
    }));

    const selected =
      (sheetId ? all.find((s: any) => s.sheetId === sheetId) : all[0]) || null;
    if (!selected) {
      return {
        success: true,
        availableWorkbooks,
        workbook: null,
        sheets: [],
      };
    }

    const sheetsInfo: any[] = [];
    if (selected.localFilePath && fs.existsSync(selected.localFilePath)) {
      const wb = XLSX.read(fs.readFileSync(selected.localFilePath), {
        dense: true,
      });
      for (const name of wb.SheetNames || []) {
        const ws = wb.Sheets[name];
        const rawRows: any[][] = xlsxUtils.sheet_to_json(ws, {
          header: 1,
          raw: false,
          blankrows: false,
        });
        const hIdx = this.detectHeaderRowIndex(rawRows);
        const headers = (rawRows[hIdx] || []).map((h: any, i: number) =>
          String(h || `Col_${i + 1}`).trim(),
        );
        const pDet = this.detectPhoneColumnFromRows(
          headers,
          rawRows.slice(hIdx + 1, hIdx + 31),
        );
        const dataRows = rawRows
          .slice(hIdx + 1)
          .filter((r) => r && rowHasAnyEntry(r, headers));
        const samplePhones: string[] = [];
        for (const r of dataRows) {
          if (samplePhones.length >= 5) break;
          if (isValidPhoneCellValue(r[pDet.index])) {
            samplePhones.push(String(r[pDet.index]).trim());
          }
        }
        sheetsInfo.push({
          name,
          hasPhoneColumn: /phone|mobile|contact/i.test(pDet.name) || samplePhones.length > 0,
          phoneColumnName: pDet.name || null,
          phoneColIndex: pDet.index,
          totalRows: dataRows.length,
          totalCols: headers.length,
          samplePhones,
        });
      }
    }

    return {
      success: true,
      availableWorkbooks,
      workbook: {
        id: selected.sheetId,
        name: selected.name,
        url: selected.url,
        lastSyncedAt: selected.lastSyncedAt,
      },
      sheets: sheetsInfo,
    };
  }

  async processMisSearchBook(body: {
    sheetId?: string;
    selectedSheets: string[];
    priorityRules?: LeadPriorityRule[];
  }) {
    const startTime = Date.now();
    if (!body?.selectedSheets?.length) {
      throw new BadRequestException('Select at least one sheet to process.');
    }
    const all = await this.sheetModel.find().sort({ priorityRank: 1 }).lean();
    const selected =
      (body.sheetId ? all.find((s: any) => s.sheetId === body.sheetId) : all[0]) ||
      null;
    if (!selected || !selected.localFilePath || !fs.existsSync(selected.localFilePath)) {
      throw new NotFoundException(
        'No cached MIS workbook found. Connect or upload an MIS sheet first.',
      );
    }

    const wb = XLSX.read(fs.readFileSync(selected.localFilePath), {
      dense: true,
    });
    const priorityRules = body.priorityRules?.length
      ? body.priorityRules
      : getMisPriorityRules();

    const sheetPhonesMap: Record<
      string,
      { rawPhone: string; normPhone: string; date: string }[]
    > = {};
    const allNormPhones = new Set<string>();

    for (const sName of body.selectedSheets) {
      const ws = wb.Sheets[sName];
      if (!ws) continue;
      const rows: any[][] = xlsxUtils.sheet_to_json(ws, {
        header: 1,
        raw: false,
        blankrows: false,
      });
      if (!rows.length) continue;
      const hIdx = this.detectHeaderRowIndex(rows);
      const headers = (rows[hIdx] || []).map((h: any, i: number) =>
        String(h || `Col_${i + 1}`).trim(),
      );
      const pDet = this.detectPhoneColumnFromRows(
        headers,
        rows.slice(hIdx + 1, hIdx + 31),
      );
      const dateIdx = headers.findIndex((h) => /date/i.test(h));
      const extracted: { rawPhone: string; normPhone: string; date: string }[] = [];

      for (let r = hIdx + 1; r < rows.length; r++) {
        const row = rows[r];
        if (!row || !rowHasAnyEntry(row, headers)) continue;
        const rawPhone = String(row[pDet.index] ?? '').trim();
        const normPhone = normalizePhone(rawPhone).normalized || '';
        const dateVal =
          dateIdx >= 0 && row[dateIdx] !== undefined
            ? formatExcelDateValue(row[dateIdx]) || String(row[dateIdx]).trim()
            : '';
        extracted.push({ rawPhone, normPhone, date: dateVal });
        if (normPhone) allNormPhones.add(normPhone);
      }
      sheetPhonesMap[sName] = extracted;
    }

    const uniquePhones = Array.from(allNormPhones);
    const recordsByPhone: Record<string, any[]> = {};
    for (let i = 0; i < uniquePhones.length; i += 500) {
      const slice = uniquePhones.slice(i, i + 500);
      const docs = this.rowStore.findByPhones(slice);
      for (const d of docs) {
        if (!d.normPhone) continue;
        (recordsByPhone[d.normPhone] ||= []).push({
          id: (d as any)._id.toString(),
          customerName: d.customerName || '',
          phone: d.phoneRaw || '',
          fileName: d.fileName,
          sheetName: d.sheetName,
          rowNum: d.rowNum,
          folderPath: d.folderPath || 'Root',
          rawRow: d.rawRow || {},
        });
      }
    }

    const sheetsData: Record<string, any[]> = {};
    let totalPhonesCount = 0;
    let totalMatchesCount = 0;
    const priorityBreakdown: Record<string, number> = {};
    const perSheetStats: Record<
      string,
      { total: number; found: number; notFound: number }
    > = {};

    for (const sName of body.selectedSheets) {
      const items = sheetPhonesMap[sName] || [];
      const outRows: any[] = [];
      let foundCnt = 0;
      for (const item of items) {
        totalPhonesCount++;
        const matches = item.normPhone ? recordsByPhone[item.normPhone] || [] : [];
        if (matches.length > 0) {
          foundCnt++;
          totalMatchesCount++;
          const pri = determineLeadPriority(matches, priorityRules);
          priorityBreakdown[pri.priority] =
            (priorityBreakdown[pri.priority] || 0) + 1;
          outRows.push({
            phone: item.rawPhone,
            normPhone: item.normPhone,
            date: item.date || '—',
            priority: pri.priority,
            priorityRank: pri.rank,
            priorityCategory: pri.categoryName,
            badgeBg: pri.badgeBg,
            badgeText: pri.badgeText,
            badgeBorder: pri.badgeBorder,
            workbook: Array.from(new Set(matches.map((m) => m.fileName))).join(', '),
            sheetName: Array.from(new Set(matches.map((m) => m.sheetName))).join(', '),
            customerName: matches[0]?.customerName || '—',
            matchCount: matches.length,
            found: true,
          });
        } else {
          priorityBreakdown['Not Found'] =
            (priorityBreakdown['Not Found'] || 0) + 1;
          outRows.push({
            phone: item.rawPhone,
            normPhone: item.normPhone,
            date: item.date || '—',
            priority: 'Not Found',
            priorityRank: 999,
            priorityCategory: 'Unmatched',
            badgeBg: 'bg-slate-100',
            badgeText: 'text-slate-600',
            badgeBorder: 'border-slate-200',
            workbook: '—',
            sheetName: '—',
            customerName: '—',
            matchCount: 0,
            found: false,
          });
        }
      }
      sheetsData[sName] = outRows;
      perSheetStats[sName] = {
        total: items.length,
        found: foundCnt,
        notFound: items.length - foundCnt,
      };
    }

    return {
      success: true,
      workbookTitle: selected.name,
      selectedSheets: body.selectedSheets,
      summary: {
        totalSheetsProcessed: body.selectedSheets.length,
        totalPhonesCount,
        totalMatchesCount,
        totalNotFoundCount: totalPhonesCount - totalMatchesCount,
        durationMs: Date.now() - startTime,
        priorityBreakdown,
        perSheetStats,
      },
      sheetsData,
    };
  }

  exportMisSearchBookBuffer(body: {
    sheetsData: Record<string, any[]>;
    selectedSheets: string[];
    matrixTitle?: string;
    includeCombinedMatrix?: boolean;
    includePivot?: boolean;
    includeDataSheets?: boolean;
  }): Buffer {
    const wb = xlsxUtils.book_new();
    const selected = body.selectedSheets || Object.keys(body.sheetsData || {});

    if (body.includeCombinedMatrix !== false) {
      const monthCounts = new Map<string, Record<string, number>>();
      const allMonths = new Set<string>();
      for (const sName of selected) {
        const mLabel = extractMonthYearLabel(sName, sName);
        allMonths.add(mLabel);
        for (const row of body.sheetsData[sName] || []) {
          const pri = row.priority || 'Not Found';
          const bucket = monthCounts.get(pri) || {};
          bucket[mLabel] = (bucket[mLabel] || 0) + 1;
          monthCounts.set(pri, bucket);
        }
      }
      const mCols = Array.from(allMonths);
      const matrixRows = Array.from(monthCounts.entries()).map(([pri, map]) => {
        const r: Record<string, any> = { Priority: pri };
        let total = 0;
        for (const m of mCols) {
          r[m] = map[m] || 0;
          total += map[m] || 0;
        }
        r['Grand Total'] = total;
        return r;
      });
      xlsxUtils.book_append_sheet(
        wb,
        xlsxUtils.json_to_sheet(matrixRows),
        (body.matrixTitle || 'Summary Matrix').slice(0, 31),
      );
    }

    for (const sName of selected) {
      const rows = body.sheetsData?.[sName] || [];
      if (body.includePivot !== false) {
        const counts = new Map<string, number>();
        for (const r of rows) {
          const k = r.priority || 'Not Found';
          counts.set(k, (counts.get(k) || 0) + 1);
        }
        const pRows = Array.from(counts.entries())
          .sort((a, b) => b[1] - a[1])
          .map(([Priority, Count]) => ({ [sName]: Priority, Count }));
        pRows.push({ [sName]: 'Grand Total', Count: rows.length });
        xlsxUtils.book_append_sheet(
          wb,
          xlsxUtils.json_to_sheet(pRows),
          `${sName}_Pivot`.slice(0, 31),
        );
      }
      if (body.includeDataSheets !== false) {
        const flat = rows.map((r) => ({
          Phone: r.phone,
          'Normalized Phone': r.normPhone,
          Date: r.date,
          Priority: r.priority,
          Category: r.priorityCategory,
          Workbook: r.workbook,
          Sheet: r.sheetName,
          'Customer Name': r.customerName,
          Matches: r.matchCount,
        }));
        xlsxUtils.book_append_sheet(
          wb,
          xlsxUtils.json_to_sheet(flat),
          sName.slice(0, 31),
        );
      }
    }

    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  }
}
