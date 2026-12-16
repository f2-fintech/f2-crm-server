import {
  Injectable,
  BadRequestException,
  ConflictException,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as XLSXNamespace from 'xlsx';
import {
  DriveDirSource,
  DriveDirSourceDocument,
  DriveDirFolder,
  DriveDirFolderDocument,
  DriveDirFile,
  DriveDirFileDocument,
  DriveDirSheet,
  DriveDirSheetDocument,
  DriveDirRow,
  DriveDirRowDocument,
  DriveDirSyncRun,
  DriveDirSyncRunDocument,
  DriveDirSyncError,
  DriveDirSyncErrorDocument,
  DriveDirStatsSummary,
  DriveDirStatsSummaryDocument,
} from './schemas/drive-directory.schemas';
import { DriveCrawler, DiscoveredFile } from './utils/crawler';
import {
  normalizePhone,
  normalizeName,
  normalizePan,
  classifyHeader,
  extractSafeCellValue,
  rowHasAnyEntry,
  analyzeRowSegment,
} from './utils/normalizer';
import {
  DEFAULT_PRIORITY_RULES,
  LeadPriorityRule,
  getPriorityRules as loadDiskPriorityRules,
  savePriorityRules as saveDiskPriorityRules,
  resetPriorityRules as resetDiskPriorityRules,
  evaluateSingleRecordPriority,
  determineLeadPriority,
  syncPriorityRulesWithDirectoriesAndFiles,
} from './utils/priority';
import { parseRecordKey } from './utils/record-key';

const XLSX: any = (XLSXNamespace as any).default || XLSXNamespace;
const xlsxUtils: any = XLSX.utils || (XLSXNamespace as any).utils;

export interface SyncProgressState {
  stage: 'discovering' | 'downloading' | 'indexing' | 'completed' | 'error';
  message: string;
  currentFile?: string;
  currentSheet?: string;
  rowsInSheet?: number;
  rowsProcessedInSheet?: number;
  totalRowsProcessed?: number;
  filesProcessed?: number;
  totalFiles?: number;
}

const DEFAULT_ROOT_FOLDER_ID = '1xFVOGEiQNshKBpA8tQoedy9FfPTP4rjn';
const CACHE_DIR = path.resolve('./data/directory-cache');
const HASH_FILE = path.join(CACHE_DIR, '.file_hashes.json');

@Injectable()
export class DriveDirectoryService {
  private readonly logger = new Logger(DriveDirectoryService.name);
  private readonly crawler = new DriveCrawler(CACHE_DIR);

  private isSyncing = false;
  private progress: SyncProgressState = {
    stage: 'completed',
    message: 'System ready',
  };
  private lastSyncSummary: {
    level: 'ok' | 'warn';
    title: string;
    lines: string[];
  } | null = null;
  private syncRunCounter = 0;

  private cachedScopeCounts: {
    filesCount: number;
    sheetsCount: number;
    recordsCount: number;
    ts: number;
  } | null = null;

  constructor(
    @InjectModel(DriveDirSource.name)
    private readonly sourceModel: Model<DriveDirSourceDocument>,
    @InjectModel(DriveDirFolder.name)
    private readonly folderModel: Model<DriveDirFolderDocument>,
    @InjectModel(DriveDirFile.name)
    private readonly fileModel: Model<DriveDirFileDocument>,
    @InjectModel(DriveDirSheet.name)
    private readonly sheetModel: Model<DriveDirSheetDocument>,
    @InjectModel(DriveDirRow.name)
    private readonly rowModel: Model<DriveDirRowDocument>,
    @InjectModel(DriveDirSyncRun.name)
    private readonly syncRunModel: Model<DriveDirSyncRunDocument>,
    @InjectModel(DriveDirSyncError.name)
    private readonly syncErrorModel: Model<DriveDirSyncErrorDocument>,
    @InjectModel(DriveDirStatsSummary.name)
    private readonly statsSummaryModel: Model<DriveDirStatsSummaryDocument>,
  ) {}

  private escapeRegex(val: string): string {
    return val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  private loadHashes(): Record<string, string> {
    try {
      return JSON.parse(fs.readFileSync(HASH_FILE, 'utf8'));
    } catch {
      return {};
    }
  }

  private saveHash(fileId: string, hash: string): void {
    try {
      if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
      const all = this.loadHashes();
      all[fileId] = hash;
      fs.writeFileSync(HASH_FILE, JSON.stringify(all));
    } catch {}
  }

  private fingerprint(filePath: string): string {
    return crypto.createHash('sha1').update(fs.readFileSync(filePath)).digest('hex');
  }

  private fmtList(a: string[], max = 6): string {
    return a.length <= max
      ? a.join(', ')
      : `${a.slice(0, max).join(', ')} +${a.length - max} more`;
  }

  private getCellValue(cell: any): any {
    if (cell === null || cell === undefined) return '';
    if (typeof cell === 'object' && cell.v !== undefined) return cell.v;
    return cell;
  }

  private async getActiveSource() {
    const src = await this.sourceModel
      .findOne({ isActive: true })
      .sort({ updatedAt: -1 })
      .lean();
    if (!src) return null;
    return {
      id: src.sourceId,
      name: src.name,
      rootUrl: src.rootUrl,
      rootFolderId: src.rootFolderId,
      updatedAt: (src as any).updatedAt || new Date().toISOString(),
    };
  }

  private async ensureActiveSource() {
    const existing = await this.getActiveSource();
    if (existing) return existing;
    const id = `src_${DEFAULT_ROOT_FOLDER_ID}`;
    await this.sourceModel.updateMany({}, { $set: { isActive: false } });
    await this.sourceModel.findOneAndUpdate(
      { sourceId: id },
      {
        $set: {
          sourceId: id,
          name: 'Main MIS Drive Directory',
          rootUrl: `https://drive.google.com/drive/folders/${DEFAULT_ROOT_FOLDER_ID}?usp=sharing`,
          rootFolderId: DEFAULT_ROOT_FOLDER_ID,
          isActive: true,
        },
      },
      { upsert: true, new: true },
    );
    return this.getActiveSource();
  }

  async getStatus() {
    let activeSource = await this.getActiveSource();
    if (!activeSource && (await this.sourceModel.countDocuments()) === 0) {
      activeSource = await this.ensureActiveSource();
    }
    return {
      version: '1.0.0',
      isConnected: Boolean(activeSource),
      activeSource,
      isSyncing: this.isSyncing,
      progress: this.progress,
      syncSummary: this.lastSyncSummary,
      syncRunCounter: this.syncRunCounter,
    };
  }

  async recomputeStatsSummary() {
    const [fileAgg, foldersCount, indexedRows, phoneStats, nameAgg, lastRun] =
      await Promise.all([
        this.fileModel.aggregate([
          { $match: { isSkippedDuplicate: { $ne: 1 } } },
          {
            $group: {
              _id: null,
              filesCount: { $sum: 1 },
              totalSizeBytes: { $sum: { $ifNull: ['$fileSize', 0] } },
              sheetsCount: { $sum: { $ifNull: ['$sheetsCount', 0] } },
              totalRows: { $sum: { $ifNull: ['$totalRows', 0] } },
            },
          },
        ]),
        this.folderModel.countDocuments(),
        this.rowModel.countDocuments(),
        this.rowModel.aggregate([
          { $match: { normPhone: { $nin: [null, ''] } } },
          { $group: { _id: '$normPhone', cnt: { $sum: 1 } } },
          {
            $group: {
              _id: null,
              uniquePhones: { $sum: 1 },
              duplicateGroups: {
                $sum: { $cond: [{ $gt: ['$cnt', 1] }, 1, 0] },
              },
            },
          },
        ]),
        this.rowModel.aggregate([
          { $match: { normName: { $nin: [null, ''] } } },
          { $group: { _id: '$normName' } },
          { $count: 'count' },
        ]),
        this.syncRunModel.findOne().sort({ startedAt: -1 }).lean(),
      ]);

    const fStats = fileAgg?.[0] || {};
    const pStats = phoneStats?.[0] || {};
    const effectiveRows = fStats.totalRows > 0 ? fStats.totalRows : indexedRows;

    const summary = {
      summaryKey: 'global',
      filesCount: fStats.filesCount || 0,
      foldersCount: foldersCount || 0,
      sheetsCount: fStats.sheetsCount || 0,
      totalRows: effectiveRows,
      indexedRows: effectiveRows,
      uniquePhones: pStats.uniquePhones || 0,
      uniqueNames: nameAgg?.[0]?.count || 0,
      duplicateGroups: pStats.duplicateGroups || 0,
      totalSizeBytes: fStats.totalSizeBytes || 0,
      updatedAt: new Date().toISOString(),
    };

    await this.statsSummaryModel.findOneAndUpdate(
      { summaryKey: 'global' },
      { $set: summary },
      { upsert: true },
    );
    this.cachedScopeCounts = null;

    return {
      ...summary,
      errorsCount: await this.syncErrorModel.countDocuments(),
      lastSync: lastRun
        ? {
            startedAt: lastRun.startedAt,
            completedAt: lastRun.completedAt,
            status: lastRun.status,
            durationMs: lastRun.durationMs,
          }
        : null,
    };
  }

  async getDashboard() {
    let activeSource = await this.getActiveSource();
    if (!activeSource && (await this.sourceModel.countDocuments()) === 0) {
      activeSource = await this.ensureActiveSource();
    }
    let stored = await this.statsSummaryModel.findOne({ summaryKey: 'global' }).lean();
    const lastRun = await this.syncRunModel.findOne().sort({ startedAt: -1 }).lean();
    const errorsCount = await this.syncErrorModel.countDocuments();

    if (!stored) {
      const recomputed = await this.recomputeStatsSummary();
      return {
        hasConnectedSource: Boolean(activeSource),
        activeSource,
        stats: recomputed,
      };
    }

    return {
      hasConnectedSource: Boolean(activeSource),
      activeSource,
      stats: {
        foldersCount: stored.foldersCount || 0,
        filesCount: stored.filesCount || 0,
        sheetsCount: stored.sheetsCount || 0,
        totalRows: stored.totalRows || 0,
        indexedRows: stored.indexedRows || 0,
        searchableRecords: stored.indexedRows || 0,
        uniquePhones: stored.uniquePhones || 0,
        uniqueNames: stored.uniqueNames || 0,
        duplicateGroups: stored.duplicateGroups || 0,
        errorsCount,
        totalSizeBytes: stored.totalSizeBytes || 0,
        lastSync: lastRun
          ? {
              startedAt: lastRun.startedAt,
              completedAt: lastRun.completedAt,
              status: lastRun.status,
              durationMs: lastRun.durationMs,
            }
          : null,
      },
    };
  }

  async getDirectory() {
    const [foldersRaw, sheetsRaw, filesRaw] = await Promise.all([
      this.folderModel.find().lean(),
      this.sheetModel.find().sort({ sheetIndex: 1 }).lean(),
      this.fileModel.find({ isSkippedDuplicate: { $ne: 1 } }).lean(),
    ]);

    const sheetsByFile: Record<string, any[]> = {};
    for (const s of sheetsRaw) {
      (sheetsByFile[s.fileId] ||= []).push({
        name: s.sheetName,
        rowsCount: s.rowsCount || 0,
        colsCount: s.colsCount || 0,
        isIndexed: Boolean(s.isIndexed),
        status: s.status || 'indexed',
      });
    }

    return {
      folders: foldersRaw.map((f) => ({
        id: f.folderId,
        name: f.name,
        path: f.path,
        parentId: f.parentId || null,
      })),
      files: filesRaw.map((f) => ({
        id: f.fileId,
        name: f.fileName,
        folderId: f.folderId,
        folderPath: f.folderPath || 'Root',
        size: f.fileSize || 0,
        modifiedTime: f.modifiedTime || null,
        sheetsCount: f.sheetsCount || 0,
        totalRows: f.totalRows || 0,
        status: f.status || 'indexed',
        sheets: sheetsByFile[f.fileId] || [],
      })),
    };
  }

  async getSheets() {
    const [sheetsRaw, filesRaw] = await Promise.all([
      this.sheetModel.find().sort({ fileId: 1, sheetIndex: 1 }).lean(),
      this.fileModel.find().select('fileId fileName folderPath').lean(),
    ]);
    const fileMap = new Map<string, { fileName: string; folderPath: string }>();
    for (const f of filesRaw) {
      fileMap.set(f.fileId, {
        fileName: f.fileName,
        folderPath: f.folderPath || 'Root',
      });
    }
    const sheets = sheetsRaw
      .map((s) => {
        const meta = fileMap.get(s.fileId);
        return {
          id: s._id.toString(),
          fileId: s.fileId,
          fileName: meta?.fileName || '',
          folderPath: meta?.folderPath || '',
          sheetName: s.sheetName,
          rowsCount: s.rowsCount || 0,
          colsCount: s.colsCount || 0,
          headers: Array.isArray(s.headers) ? s.headers : [],
          isIndexed: Boolean(s.isIndexed),
          status: s.status || '',
        };
      })
      .sort((a, b) =>
        `${a.folderPath}/${a.fileName}`.localeCompare(`${b.folderPath}/${b.fileName}`),
      );
    return { sheets };
  }

  async connectSource(rootUrl: string, name?: string) {
    let rootFolderId: string;
    try {
      rootFolderId = DriveCrawler.extractFolderId(String(rootUrl || ''));
    } catch (err: any) {
      throw new BadRequestException(err?.message || 'Invalid Drive URL');
    }

    const id = `src_${rootFolderId}`;
    await this.sourceModel.updateMany({}, { $set: { isActive: false } });
    await this.sourceModel.findOneAndUpdate(
      { sourceId: id },
      {
        $set: {
          sourceId: id,
          name: name?.trim() || 'Google Drive Directory',
          rootUrl: rootUrl.trim(),
          rootFolderId,
          isActive: true,
        },
      },
      { upsert: true, new: true },
    );

    void this.runSync(id, rootFolderId, false, true);
    return { success: true, activeSource: await this.getActiveSource() };
  }

  async triggerSync(fullResync = false) {
    const src = await this.ensureActiveSource();
    if (!src) throw new BadRequestException('No Drive directory connected.');
    if (this.isSyncing) {
      throw new ConflictException(
        'A sync is already running. Please wait until it finishes.',
      );
    }
    void this.runSync(src.id, src.rootFolderId, Boolean(fullResync), true);
    return { success: true };
  }

  async disconnectSource() {
    await this.sourceModel.updateMany({}, { $set: { isActive: false } });
    return { success: true };
  }

  private isRowGenuineHeader(row: any[]): boolean {
    if (!row || !Array.isArray(row) || row.length === 0) return false;
    let headerKeywords = 0;
    let dataIndicators = 0;
    let textCells = 0;

    for (const cell of row) {
      const val = this.getCellValue(cell);
      if (val === null || val === undefined || val === '') continue;
      const str = String(val).trim();
      if (!str) continue;
      textCells++;

      const digits = str.replace(/\D/g, '');
      if (digits.length >= 10 && /^[5-9]\d{9}$/.test(digits.slice(-10))) {
        dataIndicators += 5;
      }
      if (/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(str)) {
        dataIndicators += 5;
      }
      if (/^\d+(\.\d+)?$/.test(str) && Number(str) > 100) {
        dataIndicators += 2;
      }
      if (
        classifyHeader(str) ||
        /name|phone|mob|contact|pan|aadhar|city|state|address|lender|bank|amount|status|date|remark|email|sr|sno|serial|roll|rank|category|year/i.test(
          str,
        )
      ) {
        headerKeywords += 3;
      }
    }
    return textCells > 0 && headerKeywords >= 3 && dataIndicators === 0;
  }

  private detectHeaderRow(rows: any[][]): { headerIndex: number; headers: string[] } {
    if (!rows || rows.length === 0) return { headerIndex: -1, headers: [] };

    const checkLimit = Math.min(5, rows.length);
    for (let i = 0; i < checkLimit; i++) {
      const row = rows[i] || [];
      if (this.isRowGenuineHeader(row)) {
        const headers: string[] = [];
        for (let cIdx = 0; cIdx < row.length; cIdx++) {
          const str = String(this.getCellValue(row[cIdx]) ?? '').trim();
          headers.push(str || `Column_${cIdx + 1}`);
        }
        return { headerIndex: i, headers };
      }
    }

    if (rows.length > 1) {
      const row0 = rows[0] || [];
      const hasLabels = row0.some((c) => {
        const v = String(this.getCellValue(c) ?? '').trim();
        return v.length > 0 && isNaN(Number(v));
      });
      if (hasLabels) {
        const headers: string[] = [];
        for (let cIdx = 0; cIdx < row0.length; cIdx++) {
          const str = String(this.getCellValue(row0[cIdx]) ?? '').trim();
          headers.push(str || `Column_${cIdx + 1}`);
        }
        return { headerIndex: 0, headers };
      }
    }

    return { headerIndex: -1, headers: [] };
  }

  private async indexSheet(
    sourceId: string,
    folderId: string,
    folderPath: string,
    fileId: string,
    fileName: string,
    sheetName: string,
    worksheet: any,
  ): Promise<{ rowsIndexed: number; colsCount: number; headers: string[] }> {
    let rawRows: any[][] = [];
    if (Array.isArray(worksheet) && worksheet.length > 0) {
      rawRows = worksheet;
    } else if (
      worksheet?.['!data'] &&
      Array.isArray(worksheet['!data']) &&
      worksheet['!data'].length > 0
    ) {
      rawRows = worksheet['!data'];
    } else if (worksheet) {
      rawRows = xlsxUtils.sheet_to_json(worksheet, {
        header: 1,
        blankrows: false,
        raw: true,
        defval: '',
      }) as any[][];
    }

    if (!rawRows || rawRows.length === 0) {
      return { rowsIndexed: 0, colsCount: 0, headers: [] };
    }

    const { headerIndex, headers } = this.detectHeaderRow(rawRows);
    let maxCols = headers.length;
    for (let i = 0; i < Math.min(30, rawRows.length); i++) {
      if (rawRows[i]?.length > maxCols) maxCols = rawRows[i].length;
    }
    while (headers.length < maxCols) {
      headers.push(`Column_${headers.length + 1}`);
    }
    const colsCount = Math.max(headers.length, maxCols);

    const phoneCols: number[] = [];
    const nameCols: number[] = [];
    const panCols: number[] = [];
    const cityCols: number[] = [];
    const stateCols: number[] = [];
    const lenderCols: number[] = [];
    const amountCols: number[] = [];
    const statusCols: number[] = [];

    headers.forEach((h, idx) => {
      const cls = classifyHeader(h);
      if (cls === 'phone') phoneCols.push(idx);
      else if (cls === 'name') nameCols.push(idx);
      else if (cls === 'pan') panCols.push(idx);
      else if (cls === 'city') cityCols.push(idx);
      else if (cls === 'state') stateCols.push(idx);
      else if (cls === 'lender') lenderCols.push(idx);
      else if (cls === 'amount') amountCols.push(idx);
      else if (cls === 'status') statusCols.push(idx);
    });

    if (nameCols.length === 0) {
      headers.forEach((h, idx) => {
        if (
          /name|customer|client|candidate|applicant|party|doctor|contact/i.test(h) &&
          !/file|sheet|directory/i.test(h)
        ) {
          nameCols.push(idx);
        }
      });
    }
    if (phoneCols.length === 0) {
      headers.forEach((h, idx) => {
        if (/num|mob|tel|contact|calling|cell|phone/i.test(h)) phoneCols.push(idx);
      });
    }

    let detectedPhoneCol = phoneCols[0] ?? -1;
    let detectedNameCol = nameCols[0] ?? -1;

    if (detectedPhoneCol === -1) {
      for (let r = 0; r < Math.min(10, rawRows.length); r++) {
        if (r === headerIndex) continue;
        const row = rawRows[r] || [];
        for (let c = 0; c < row.length; c++) {
          const digits = String(this.getCellValue(row[c]) ?? '').replace(/\D/g, '');
          if (digits.length >= 10 && /^[5-9]\d{9}$/.test(digits.slice(-10))) {
            detectedPhoneCol = c;
            phoneCols.push(c);
            break;
          }
        }
        if (detectedPhoneCol !== -1) break;
      }
    }

    if (detectedNameCol === -1) {
      for (let r = 0; r < Math.min(10, rawRows.length); r++) {
        if (r === headerIndex) continue;
        const row = rawRows[r] || [];
        for (let c = 0; c < row.length; c++) {
          if (c === detectedPhoneCol) continue;
          const str = String(this.getCellValue(row[c]) ?? '').trim();
          if (str.length >= 3 && !/^\d+$/.test(str) && !str.includes('@')) {
            detectedNameCol = c;
            nameCols.push(c);
            break;
          }
        }
        if (detectedNameCol !== -1) break;
      }
    }

    const totalDataRows = rawRows.length - (headerIndex >= 0 ? 1 : 0);
    let rowsIndexed = 0;
    let batch: any[] = [];
    const BATCH_LIMIT = 1500;

    for (let r = 0; r < rawRows.length; r++) {
      if (r === headerIndex) continue;
      const row = rawRows[r];
      if (!row || row.length === 0 || !rowHasAnyEntry(row, headers)) continue;

      const excelRowNum = r + 1;
      const rowObj: Record<string, any> = {};
      const textParts: string[] = [];

      let rawName = '';
      let rawPhone = '';
      let rawPhone2 = '';
      let rawPan = '';
      let rawCity = '';
      let rawState = '';
      let rawLender = '';
      let rawAmount = '';
      let rawStatus = '';

      const rowCols = Math.max(headers.length, row.length);
      let hasData = false;

      for (let c = 0; c < rowCols; c++) {
        const cell = row[c];
        const colHeader = headers[c] || `Column_${c + 1}`;
        const val =
          cell !== null && cell !== undefined
            ? extractSafeCellValue(cell, colHeader)
            : '';
        rowObj[colHeader] = val;

        if (val !== '' && val !== null && val !== undefined) {
          hasData = true;
          textParts.push(String(val));
        }

        if (phoneCols.includes(c)) {
          if (!rawPhone) rawPhone = String(val);
          else if (!rawPhone2) rawPhone2 = String(val);
        }
        if (nameCols.includes(c) && !rawName) rawName = String(val);
        if (panCols.includes(c) && !rawPan) rawPan = String(val);
        if (cityCols.includes(c) && !rawCity) rawCity = String(val);
        if (stateCols.includes(c) && !rawState) rawState = String(val);
        if (lenderCols.includes(c) && !rawLender) rawLender = String(val);
        if (amountCols.includes(c) && !rawAmount) rawAmount = String(val);
        if (statusCols.includes(c) && !rawStatus) rawStatus = String(val);
      }

      if (!hasData) continue;

      if (!rawPhone && detectedPhoneCol >= 0 && row[detectedPhoneCol]) {
        rawPhone = String(this.getCellValue(row[detectedPhoneCol]));
      }
      if (!rawName && detectedNameCol >= 0 && row[detectedNameCol]) {
        rawName = String(this.getCellValue(row[detectedNameCol]));
      }

      const cleanDigits = rawPhone.replace(/\D/g, '');
      const normPhone =
        cleanDigits.length >= 10 ? cleanDigits.slice(-10) : cleanDigits || null;
      const cleanDigits2 = rawPhone2.replace(/\D/g, '');
      const secondaryPhone =
        cleanDigits2.length >= 10 ? cleanDigits2.slice(-10) : null;
      const cleanName = rawName.trim();
      const normName = cleanName
        ? cleanName
            .toLowerCase()
            .replace(/[^a-z0-9\s]/g, '')
            .replace(/\s+/g, ' ')
            .trim()
        : null;
      const normPanVal = normalizePan(rawPan);

      batch.push({
        sourceId,
        folderId,
        folderPath,
        fileId,
        fileName,
        sheetName,
        rowNum: excelRowNum,
        customerName: cleanName || null,
        normName,
        phoneRaw: rawPhone || null,
        normPhone,
        secondaryPhone,
        pan: normPanVal || null,
        city: rawCity || null,
        state: rawState || null,
        lender: rawLender || null,
        loanAmount: rawAmount ? String(rawAmount) : null,
        statusVal: rawStatus || null,
        searchText: textParts.join(' '),
        rawRow: rowObj,
      });

      rowsIndexed++;

      if (batch.length >= BATCH_LIMIT) {
        await this.rowModel.insertMany(batch, { ordered: false });
        batch = [];
        this.progress = {
          ...this.progress,
          stage: 'indexing',
          message: `Indexing ${fileName} → ${sheetName}: ${rowsIndexed.toLocaleString()} / ${totalDataRows.toLocaleString()} rows`,
          currentFile: fileName,
          currentSheet: sheetName,
          rowsInSheet: totalDataRows,
          rowsProcessedInSheet: rowsIndexed,
        };
      }
    }

    if (batch.length > 0) {
      await this.rowModel.insertMany(batch, { ordered: false });
    }

    return { rowsIndexed, colsCount, headers };
  }

  private async indexFile(
    sourceId: string,
    file: DiscoveredFile,
    forceResync: boolean,
    verify: boolean,
  ): Promise<{
    sheetsIndexed: number;
    totalRows: number;
    change?: {
      file: string;
      folder: string;
      rowsBefore: number | null;
      rowsAfter: number;
      structure: string[];
      staleCopy: boolean;
      staleReason?: string;
    };
  }> {
    let freshDownloaded = false;

    if (!forceResync) {
      const existingFile = await this.fileModel
        .findOne({ sourceId, fileId: file.id })
        .lean();
      if (existingFile) {
        const realRowsCount = await this.rowModel.countDocuments({
          sourceId,
          fileId: file.id,
        });
        if (
          existingFile.fileName !== file.name &&
          existingFile.status === 'indexed' &&
          realRowsCount > 0
        ) {
          await Promise.all([
            this.fileModel.updateOne(
              { sourceId, fileId: file.id },
              { $set: { fileName: file.name, folderPath: file.folderPath } },
            ),
            this.rowModel.updateMany(
              { sourceId, fileId: file.id },
              { $set: { fileName: file.name, folderPath: file.folderPath } },
            ),
          ]);
          return {
            sheetsIndexed: existingFile.sheetsCount || 1,
            totalRows: existingFile.totalRows || 0,
          };
        }

        const driveChanged = Boolean(
          file.modifiedTime &&
            (!existingFile.modifiedTime ||
              file.modifiedTime !== existingFile.modifiedTime),
        );
        const cachedNow = this.crawler.getCachedFilePath(file.id, file.name);
        let localChanged = false;
        try {
          if (cachedNow && existingFile.fileSize) {
            localChanged = fs.statSync(cachedNow).size !== Number(existingFile.fileSize);
          }
        } catch {}

        let verifiedChanged = false;
        if (
          !driveChanged &&
          !localChanged &&
          verify &&
          !file.modifiedTime &&
          existingFile.status === 'indexed' &&
          existingFile.totalRows > 0 &&
          realRowsCount > 0
        ) {
          try {
            this.progress = {
              stage: 'downloading',
              message: `Checking ${file.name} for changes...`,
              currentFile: file.name,
            };
            const dl = await this.crawler.downloadAndCacheFile(
              file.id,
              file.name,
              true,
              file.mimeType,
            );
            if (dl.fresh) {
              freshDownloaded = true;
              const prevHash = this.loadHashes()[file.id];
              const newHash = this.fingerprint(dl.filePath);
              verifiedChanged = !prevHash || prevHash !== newHash;
              if (!verifiedChanged) freshDownloaded = false;
            }
          } catch {}
        }

        if (driveChanged || localChanged || verifiedChanged) {
          forceResync = driveChanged;
        } else if (
          existingFile.status === 'indexed' &&
          existingFile.totalRows > 0 &&
          realRowsCount > 0
        ) {
          return {
            sheetsIndexed: existingFile.sheetsCount || 1,
            totalRows: existingFile.totalRows || 0,
          };
        }
      }
    }

    this.progress = {
      ...this.progress,
      stage: 'downloading',
      message: `Verifying & loading ${file.name}...`,
      currentFile: file.name,
    };

    const dl = await this.crawler.downloadAndCacheFile(
      file.id,
      file.name,
      forceResync,
      file.mimeType,
    );
    const staleCopy = forceResync && !dl.fresh && !freshDownloaded;
    const staleReason = staleCopy
      ? dl.downloadError || 'Google did not send a new file'
      : undefined;
    if (dl.fresh || freshDownloaded) {
      try {
        this.saveHash(file.id, this.fingerprint(dl.filePath));
      } catch {}
    }

    const oldSheets = await this.sheetModel
      .find({ sourceId, fileId: file.id })
      .lean();
    const oldHeaders: Record<string, string[]> = {};
    for (const s of oldSheets) oldHeaders[s.sheetName] = s.headers || [];
    const oldFileDoc = await this.fileModel
      .findOne({ sourceId, fileId: file.id })
      .select('totalRows')
      .lean();
    const rowsBefore =
      oldFileDoc && oldFileDoc.totalRows !== undefined ? oldFileDoc.totalRows : null;

    const fileBuf = fs.readFileSync(dl.filePath);
    const workbook = XLSX.read(fileBuf, {
      type: 'buffer',
      dense: true,
      cellFormula: false,
      cellHTML: false,
      cellStyles: false,
      cellDates: false,
    });

    const sheetNames: string[] = workbook.SheetNames || [];
    let fileTotalRows = 0;
    const newHeaders: Record<string, string[]> = {};

    await Promise.all([
      this.rowModel.deleteMany({ sourceId, fileId: file.id }),
      this.sheetModel.deleteMany({ sourceId, fileId: file.id }),
    ]);

    for (let sIdx = 0; sIdx < sheetNames.length; sIdx++) {
      const sheetName = sheetNames[sIdx];
      const worksheet = workbook.Sheets[sheetName];
      this.progress = {
        ...this.progress,
        stage: 'indexing',
        message: `Reading worksheet "${sheetName}" in ${file.name}...`,
        currentFile: file.name,
        currentSheet: sheetName,
      };
      try {
        const { rowsIndexed, colsCount, headers } = await this.indexSheet(
          sourceId,
          file.folderId,
          file.folderPath,
          file.id,
          file.name,
          sheetName,
          worksheet,
        );
        fileTotalRows += rowsIndexed;
        newHeaders[sheetName] = headers;
        await this.sheetModel.findOneAndUpdate(
          { fileId: file.id, sheetName },
          {
            $set: {
              sourceId,
              fileId: file.id,
              sheetName,
              sheetIndex: sIdx,
              rowsCount: rowsIndexed,
              colsCount,
              headers,
              isIndexed: true,
              status: 'indexed',
            },
          },
          { upsert: true },
        );
      } catch (err: any) {
        await this.syncErrorModel.create({
          sourceId,
          fileId: file.id,
          fileName: file.name,
          sheetName,
          errorMessage: err?.message || 'Sheet indexing error',
          timestamp: new Date().toISOString(),
        });
      }
    }

    await this.fileModel.findOneAndUpdate(
      { sourceId, fileId: file.id },
      {
        $set: {
          sourceId,
          fileId: file.id,
          fileName: file.name,
          folderId: file.folderId,
          folderPath: file.folderPath,
          fileSize: dl.size,
          modifiedTime: file.modifiedTime || null,
          sheetsCount: sheetNames.length,
          totalRows: fileTotalRows,
          status: 'indexed',
          isSkippedDuplicate: 0,
        },
      },
      { upsert: true },
    );

    const structure: string[] = [];
    if (Object.keys(oldHeaders).length > 0) {
      for (const sn of Object.keys(newHeaders)) {
        if (!(sn in oldHeaders)) {
          structure.push(`New tab "${sn}"`);
          continue;
        }
        const o = new Set(oldHeaders[sn]);
        const n = new Set(newHeaders[sn]);
        const added = newHeaders[sn].filter((h) => !o.has(h));
        const removed = oldHeaders[sn].filter((h) => !n.has(h));
        if (added.length)
          structure.push(`${sn}: +${added.length} column(s) (${this.fmtList(added)})`);
        if (removed.length)
          structure.push(
            `${sn}: -${removed.length} column(s) (${this.fmtList(removed)})`,
          );
      }
      for (const sn of Object.keys(oldHeaders)) {
        if (!(sn in newHeaders)) structure.push(`Tab "${sn}" removed`);
      }
    }

    return {
      sheetsIndexed: sheetNames.length,
      totalRows: fileTotalRows,
      change: {
        file: file.name,
        folder: file.folderPath,
        rowsBefore,
        rowsAfter: fileTotalRows,
        structure,
        staleCopy,
        staleReason,
      },
    };
  }

  private async runSync(
    sourceId: string,
    rootFolderId: string,
    forceResync: boolean,
    manual: boolean,
  ) {
    if (this.isSyncing) return;
    this.isSyncing = true;
    const startTime = Date.now();
    const runId = `sync_${Date.now()}`;
    const changed: any[] = [];
    const staleFiles: string[] = [];
    const staleReasons: Record<string, string> = {};
    const unchangedFiles: string[] = [];
    let errorsCount = 0;
    let totalSheets = 0;
    let totalRows = 0;
    let filesProcessed = 0;
    let filesDiscovered = 0;

    try {
      await this.syncErrorModel.deleteMany({ sourceId });
      await this.syncRunModel.create({
        runId,
        sourceId,
        startedAt: new Date().toISOString(),
        status: 'running',
      });

      this.progress = {
        stage: 'discovering',
        message: 'Scanning Google Drive folders recursively...',
      };

      const { folders, files } = await this.crawler.scanRecursive(
        rootFolderId,
        (msg) => {
          this.progress = { stage: 'discovering', message: msg };
        },
      );

      await this.folderModel.deleteMany({ sourceId });
      if (folders.length > 0) {
        await this.folderModel.insertMany(
          folders.map((f) => ({
            sourceId,
            folderId: f.id,
            name: f.name,
            path: f.path,
            parentId: f.parentId,
          })),
          { ordered: false },
        );
      }

      const spreadsheetFiles = files.filter((f) => {
        const lower = (f.name || '').toLowerCase();
        return (
          lower.endsWith('.xlsx') ||
          lower.endsWith('.xls') ||
          lower.endsWith('.csv') ||
          f.mimeType === 'application/vnd.google-apps.spreadsheet' ||
          f.mimeType?.includes('spreadsheet')
        );
      });

      filesDiscovered = spreadsheetFiles.length;

      for (const file of spreadsheetFiles) {
        this.progress = {
          stage: 'downloading',
          message: `Processing ${file.name} (${filesProcessed + 1}/${spreadsheetFiles.length})`,
          currentFile: file.name,
          filesProcessed,
          totalFiles: spreadsheetFiles.length,
        };
        try {
          const out = await this.indexFile(sourceId, file, forceResync, manual);
          totalSheets += out.sheetsIndexed;
          totalRows += out.totalRows;
          if (out.change) {
            if (out.change.staleCopy) {
              staleFiles.push(out.change.file);
              if (out.change.staleReason)
                staleReasons[out.change.file] = out.change.staleReason;
            }
            if (
              out.change.rowsBefore === null ||
              out.change.rowsBefore !== out.change.rowsAfter ||
              out.change.structure.length > 0
            ) {
              changed.push(out.change);
            } else {
              unchangedFiles.push(out.change.file);
            }
          } else {
            unchangedFiles.push(file.name);
          }
          filesProcessed++;
        } catch (err: any) {
          errorsCount++;
          await this.syncErrorModel.create({
            sourceId,
            fileId: file.id,
            fileName: file.name,
            sheetName: null,
            errorMessage: err?.message || 'Failed to sync workbook',
            timestamp: new Date().toISOString(),
          });
        }
      }

      await this.syncRunModel.updateOne(
        { runId },
        {
          $set: {
            completedAt: new Date().toISOString(),
            durationMs: Date.now() - startTime,
            filesDiscovered,
            filesProcessed,
            sheetsProcessed: totalSheets,
            rowsProcessed: totalRows,
            errorsCount,
            status: 'completed',
          },
        },
      );

      await this.recomputeStatsSummary();
      this.progress = { stage: 'completed', message: 'Sync completed' };

      if (manual || forceResync) {
        const lines = changed.map((c) => {
          const rowsTxt =
            c.rowsBefore === null
              ? `${c.rowsAfter.toLocaleString()} rows (new)`
              : c.rowsBefore !== c.rowsAfter
                ? `rows ${c.rowsBefore.toLocaleString()} → ${c.rowsAfter.toLocaleString()}`
                : '';
          return `${c.file}: ${[rowsTxt, ...c.structure].filter(Boolean).join(' · ') || 'updated'}`;
        });
        for (const sf of staleFiles) {
          lines.unshift(`${sf}: NOT refreshed (${staleReasons[sf] || 'unknown'})`);
        }
        const label = forceResync ? 'Full Structure refresh' : 'Sync';
        this.lastSyncSummary = {
          level: staleFiles.length > 0 ? 'warn' : 'ok',
          title: staleFiles.length
            ? `${label} finished with ${staleFiles.length} stale file(s).`
            : `${label} done: ${changed.length} updated, ${unchangedFiles.length} unchanged.`,
          lines,
        };
        this.syncRunCounter++;
      }
    } catch (err: any) {
      this.logger.error(`Drive Directory sync failed: ${err?.message}`);
      this.progress = { stage: 'error', message: err?.message || 'Sync failed' };
      await this.syncRunModel.updateOne(
        { runId },
        {
          $set: {
            completedAt: new Date().toISOString(),
            durationMs: Date.now() - startTime,
            errorsCount: errorsCount + 1,
            status: 'failed',
          },
        },
      );
    } finally {
      this.isSyncing = false;
    }
  }

  private async getScopeCounts() {
    const now = Date.now();
    if (this.cachedScopeCounts && now - this.cachedScopeCounts.ts < 60000) {
      return this.cachedScopeCounts;
    }
    const [filesCount, sheetsCount, recordsCount] = await Promise.all([
      this.fileModel.countDocuments({ isSkippedDuplicate: { $ne: 1 } }),
      this.sheetModel.countDocuments(),
      this.rowModel.countDocuments(),
    ]);
    this.cachedScopeCounts = { filesCount, sheetsCount, recordsCount, ts: now };
    return this.cachedScopeCounts;
  }

  async search(options: {
    query: string;
    searchType?: 'phone' | 'name' | 'smart';
    limit?: number;
    offset?: number;
  }) {
    const startTime = Date.now();
    const query = String(options.query || '').trim();
    const searchType = options.searchType || 'smart';
    const limit = Math.min(500, Math.max(1, Number(options.limit) || 100));
    const offset = Math.max(0, Number(options.offset) || 0);
    const scope = await this.getScopeCounts();

    if (!query) {
      return {
        matches: [],
        totalCount: 0,
        searchQuery: query,
        searchType,
        durationMs: Date.now() - startTime,
        sourcesSearched: {
          filesCount: scope.filesCount,
          sheetsCount: scope.sheetsCount,
          recordsCount: scope.recordsCount,
        },
      };
    }

    let filter: any = {};
    if (searchType === 'phone') {
      const { normalized } = normalizePhone(query);
      const targetPhone = normalized || query.replace(/\D/g, '');
      const escapedPhone = this.escapeRegex(targetPhone);
      const escapedRaw = this.escapeRegex(query);
      filter = {
        $or: [
          { normPhone: targetPhone },
          ...(escapedPhone
            ? [{ normPhone: { $regex: escapedPhone, $options: 'i' } }]
            : []),
          { phoneRaw: { $regex: escapedRaw, $options: 'i' } },
        ],
      };
    } else if (searchType === 'name') {
      const { normalized: normQueryName } = normalizeName(query);
      const escNorm = this.escapeRegex(normQueryName);
      const escRaw = this.escapeRegex(query);
      filter = {
        $or: [
          { normName: normQueryName },
          { normName: { $regex: escNorm, $options: 'i' } },
          { customerName: { $regex: escRaw, $options: 'i' } },
        ],
      };
    } else {
      const { normalized: normQueryPhone } = normalizePhone(query);
      const { normalized: normQueryName } = normalizeName(query);
      const targetPhone =
        normQueryPhone || (/\d{5,}/.test(query) ? query.replace(/\D/g, '') : null);
      const esc = this.escapeRegex(query);
      const escName = this.escapeRegex(normQueryName);
      filter = {
        $or: [
          { searchText: { $regex: esc, $options: 'i' } },
          ...(escName ? [{ normName: { $regex: escName, $options: 'i' } }] : []),
          ...(targetPhone
            ? [
                { normPhone: targetPhone },
                { normPhone: { $regex: this.escapeRegex(targetPhone), $options: 'i' } },
              ]
            : []),
          { pan: { $regex: esc, $options: 'i' } },
          { city: { $regex: esc, $options: 'i' } },
          { state: { $regex: esc, $options: 'i' } },
          { lender: { $regex: esc, $options: 'i' } },
        ],
      };
    }

    const [docs, totalCount] = await Promise.all([
      this.rowModel.find(filter).sort({ rowNum: 1 }).skip(offset).limit(limit).lean(),
      this.rowModel.countDocuments(filter),
    ]);

    const rules = loadDiskPriorityRules();
    const matches = docs.map((d) => {
      const evalPri = evaluateSingleRecordPriority(
        {
          fileName: d.fileName,
          folderPath: d.folderPath,
          sheetName: d.sheetName,
          rawRow: d.rawRow || {},
        },
        rules,
      );
      return {
        id: d._id.toString(),
        sourceId: d.sourceId,
        folderId: d.folderId,
        folderPath: d.folderPath,
        fileId: d.fileId,
        fileName: d.fileName,
        sheetName: d.sheetName,
        rowNum: d.rowNum,
        customerName: d.customerName || '',
        phoneRaw: d.phoneRaw || '',
        normPhone: d.normPhone || '',
        pan: d.pan || '',
        city: d.city || '',
        state: d.state || '',
        lender: d.lender || '',
        loanAmount: d.loanAmount || '',
        statusVal: d.statusVal || '',
        matchType:
          searchType === 'phone'
            ? 'Exact Phone'
            : searchType === 'name'
              ? 'Partial Name'
              : 'Smart Match',
        matchedColumn: searchType === 'phone' ? 'PHONE' : 'CUSTOMER NAME',
        matchedOriginalValue: d.phoneRaw || d.customerName || query,
        rawRow: d.rawRow || {},
        priority: evalPri.priorityLabel,
        priorityCategory: evalPri.categoryName,
        priorityRank: Math.floor(evalPri.effectiveRank),
        priorityBadge: {
          bg: evalPri.badgeBg,
          text: evalPri.badgeText,
          border: evalPri.badgeBorder,
        },
      };
    });

    return {
      matches,
      totalCount,
      searchQuery: query,
      searchType,
      durationMs: Date.now() - startTime,
      sourcesSearched: {
        filesCount: scope.filesCount,
        sheetsCount: scope.sheetsCount,
        recordsCount: scope.recordsCount,
      },
    };
  }

  async getFullRow(id: string) {
    let doc: any = null;
    const loc = parseRecordKey(id);
    if (loc) {
      doc = await this.rowModel
        .findOne({
          fileId: loc.fileId,
          sheetName: loc.sheetName,
          rowNum: loc.rowNum,
        })
        .lean();
    } else if (Types.ObjectId.isValid(id)) {
      doc = await this.rowModel.findById(id).lean();
    }
    if (!doc) {
      throw new NotFoundException('Record not found in indexed Drive Directory');
    }

    const src = await this.sourceModel.findOne({ sourceId: doc.sourceId }).lean();
    const originalRow: Record<string, any> = {};
    for (const [k, v] of Object.entries(doc.rawRow || {})) {
      originalRow[k] = extractSafeCellValue(v, k);
    }

    return {
      match: {
        id: doc._id.toString(),
        sourceId: doc.sourceId,
        folderId: doc.folderId,
        folderPath: doc.folderPath,
        fileId: doc.fileId,
        fileName: doc.fileName,
        sheetName: doc.sheetName,
        rowNum: doc.rowNum,
        customerName: doc.customerName || '',
        phoneRaw: doc.phoneRaw || '',
        normPhone: doc.normPhone || '',
        pan: doc.pan || '',
        city: doc.city || '',
        state: doc.state || '',
        lender: doc.lender || '',
        loanAmount: doc.loanAmount || '',
        statusVal: doc.statusVal || '',
        matchType: 'Exact Phone',
        matchedColumn: '',
        matchedOriginalValue: '',
        rawRow: originalRow,
      },
      originalRow,
      sourceBreadcrumbs: {
        sourceName: src?.name || 'Primary Directory',
        folderPath: doc.folderPath || 'Root',
        fileName: doc.fileName,
        sheetName: doc.sheetName,
        rowNum: doc.rowNum,
      },
    };
  }

  async previewSheet(
    fileId: string,
    sheetName: string,
    options: {
      limit?: number;
      offset?: number;
      search?: string;
      rowNumber?: number | null;
      rowFrom?: number | null;
      rowTo?: number | null;
      columnName?: string | null;
      columnValue?: string | null;
      columnOperator?: string | null;
      sortBy?: string | null;
      sortOrder?: 'asc' | 'desc';
    },
  ) {
    const limit = Math.min(500, Math.max(1, Number(options.limit) || 100));
    const offset = Math.max(0, Number(options.offset) || 0);

    let fileDoc = await this.fileModel
      .findOne({ $or: [{ fileId }, { fileName: fileId }] })
      .lean();
    const canonicalFileId = fileDoc?.fileId || fileId;

    let sheetDoc = await this.sheetModel
      .findOne({ fileId: canonicalFileId, sheetName })
      .lean();
    if (!sheetDoc) {
      sheetDoc = await this.sheetModel
        .findOne({ fileId: canonicalFileId })
        .sort({ sheetIndex: 1 })
        .lean();
    }
    const resolvedSheetName = sheetDoc?.sheetName || sheetName;
    const workbookSheetsRaw = await this.sheetModel
      .find({ fileId: canonicalFileId })
      .sort({ sheetIndex: 1 })
      .lean();

    const filter: any = { fileId: canonicalFileId, sheetName: resolvedSheetName };
    if (options.rowNumber !== null && options.rowNumber !== undefined && Number.isFinite(Number(options.rowNumber))) {
      filter.rowNum = Number(options.rowNumber);
    } else if (options.rowFrom !== null || options.rowTo !== null) {
      const range: any = {};
      if (options.rowFrom !== null && options.rowFrom !== undefined && Number.isFinite(Number(options.rowFrom))) {
        range.$gte = Number(options.rowFrom);
      }
      if (options.rowTo !== null && options.rowTo !== undefined && Number.isFinite(Number(options.rowTo))) {
        range.$lte = Number(options.rowTo);
      }
      if (Object.keys(range).length > 0) filter.rowNum = range;
    }

    if (options.search && options.search.trim()) {
      filter.searchText = { $regex: this.escapeRegex(options.search.trim()), $options: 'i' };
    }

    if (options.columnName && options.columnValue && options.columnValue.trim()) {
      const valEsc = this.escapeRegex(options.columnValue.trim());
      const op = options.columnOperator || 'contains';
      let regexExpr: any;
      if (op === 'equals') regexExpr = { $regex: `^${valEsc}$`, $options: 'i' };
      else if (op === 'startsWith') regexExpr = { $regex: `^${valEsc}`, $options: 'i' };
      else if (op === 'endsWith') regexExpr = { $regex: `${valEsc}$`, $options: 'i' };
      else if (op === 'notEquals') regexExpr = { $not: { $regex: `^${valEsc}$`, $options: 'i' } };
      else regexExpr = { $regex: valEsc, $options: 'i' };

      filter[`rawRow.${options.columnName}`] = regexExpr;
    }

    const sortDir = options.sortOrder === 'desc' ? -1 : 1;
    const [docs, totalRows] = await Promise.all([
      this.rowModel.find(filter).sort({ rowNum: sortDir }).skip(offset).limit(limit).lean(),
      this.rowModel.countDocuments(filter),
    ]);

    const phones = Array.from(
      new Set(docs.map((d) => d.normPhone).filter((p): p is string => Boolean(p && p.length >= 6))),
    );
    const crossByPhone: Record<string, any[]> = {};
    if (phones.length > 0) {
      const crossDocs = await this.rowModel
        .find({ normPhone: { $in: phones } })
        .select('normPhone fileName folderPath sheetName rawRow fileId')
        .lean();
      for (const cd of crossDocs) {
        if (!cd.normPhone) continue;
        (crossByPhone[cd.normPhone] ||= []).push({
          fileName: cd.fileName,
          folderPath: cd.folderPath,
          sheetName: cd.sheetName,
          rawRow: cd.rawRow || {},
          fileId: cd.fileId,
        });
      }
    }

    const priorityRules = loadDiskPriorityRules();
    const rows = docs.map((d) => {
      const values: Record<string, any> = {};
      for (const [k, v] of Object.entries(d.rawRow || {})) {
        values[k] = extractSafeCellValue(v, k);
      }

      const matchesForPhone = d.normPhone ? crossByPhone[d.normPhone] || [] : [];
      let evalResult: any;
      if (matchesForPhone.length > 0) {
        evalResult = determineLeadPriority(matchesForPhone, priorityRules);
      } else {
        const single = evaluateSingleRecordPriority(
          {
            fileName: d.fileName,
            folderPath: d.folderPath,
            sheetName: d.sheetName,
            rawRow: values,
          },
          priorityRules,
        );
        evalResult = {
          priority: single.priorityLabel,
          categoryName: single.categoryName,
          rank: Math.floor(single.effectiveRank),
          badgeBg: single.badgeBg,
          badgeText: single.badgeText,
          badgeBorder: single.badgeBorder,
          matchingFiles: [d.fileName],
          matchingCategories: [single.categoryName],
        };
      }
      values['Priority'] = evalResult.priority;

      return {
        rowNum: d.rowNum,
        id: d._id.toString(),
        values,
        priority: evalResult.priority,
        priorityCategory: evalResult.categoryName,
        priorityRank: evalResult.rank,
        priorityBadge: {
          bg: evalResult.badgeBg,
          text: evalResult.badgeText,
          border: evalResult.badgeBorder,
        },
        occurrencesCount: matchesForPhone.length > 0 ? matchesForPhone.length : 1,
        matchingFiles: evalResult.matchingFiles || [d.fileName],
        matchingCategories: evalResult.matchingCategories || [evalResult.categoryName],
      };
    });

    const headers =
      sheetDoc?.headers?.length
        ? sheetDoc.headers
        : rows[0]
          ? Object.keys(rows[0].values).filter((k) => k !== 'Priority')
          : [];

    return {
      fileId: canonicalFileId,
      fileName: fileDoc?.fileName || docs[0]?.fileName || fileId,
      sheetName: resolvedSheetName,
      headers,
      totalRows,
      workbookSheets: workbookSheetsRaw.map((ws) => ({
        name: ws.sheetName,
        rowsCount: ws.rowsCount || 0,
      })),
      rows,
    };
  }

  async findDuplicates(options: {
    search?: string;
    page?: number;
    limit?: number;
    section?: 'cross' | 'within' | 'both';
    countFilter?: 'all' | '2' | '3' | '4' | '5' | 'gt5';
  }) {
    const page = Math.max(1, Number(options.page) || 1);
    const limit = Math.min(500, Math.max(10, Number(options.limit) || 60));
    const skip = (page - 1) * limit;
    const section = options.section || 'cross';
    const countFilter = options.countFilter || 'all';
    const search = (options.search || '').trim();

    const baseMatch: any = {
      normPhone: { $type: 'string', $regex: '^\\d{10}$' },
    };

    const statsAgg = await this.rowModel.aggregate([
      { $match: baseMatch },
      {
        $group: {
          _id: '$normPhone',
          cnt: { $sum: 1 },
          files: { $addToSet: '$fileId' },
          sheets: { $addToSet: '$sheetName' },
        },
      },
      { $match: { cnt: { $gte: 2 } } },
      {
        $project: {
          cnt: 1,
          isCross: {
            $or: [
              { $gt: [{ $size: '$files' }, 1] },
              { $gt: [{ $size: '$sheets' }, 1] },
            ],
          },
        },
      },
      {
        $group: {
          _id: '$isCross',
          total: { $sum: 1 },
          c2: { $sum: { $cond: [{ $eq: ['$cnt', 2] }, 1, 0] } },
          c3: { $sum: { $cond: [{ $eq: ['$cnt', 3] }, 1, 0] } },
          c4: { $sum: { $cond: [{ $eq: ['$cnt', 4] }, 1, 0] } },
          c5: { $sum: { $cond: [{ $eq: ['$cnt', 5] }, 1, 0] } },
          gt5: { $sum: { $cond: [{ $gt: ['$cnt', 5] }, 1, 0] } },
        },
      },
    ]);

    const fullStats = {
      cross: { total: 0, c2: 0, c3: 0, c4: 0, c5: 0, gt5: 0 },
      within: { total: 0, c2: 0, c3: 0, c4: 0, c5: 0, gt5: 0 },
      both: { total: 0, c2: 0, c3: 0, c4: 0, c5: 0, gt5: 0 },
    };

    for (const st of statsAgg) {
      const target = st._id ? fullStats.cross : fullStats.within;
      target.total = st.total || 0;
      target.c2 = st.c2 || 0;
      target.c3 = st.c3 || 0;
      target.c4 = st.c4 || 0;
      target.c5 = st.c5 || 0;
      target.gt5 = st.gt5 || 0;
    }
    fullStats.both = {
      total: fullStats.cross.total + fullStats.within.total,
      c2: fullStats.cross.c2 + fullStats.within.c2,
      c3: fullStats.cross.c3 + fullStats.within.c3,
      c4: fullStats.cross.c4 + fullStats.within.c4,
      c5: fullStats.cross.c5 + fullStats.within.c5,
      gt5: fullStats.cross.gt5 + fullStats.within.gt5,
    };

    const matchStage: any = { ...baseMatch };
    if (search) {
      const digits = search.replace(/\D/g, '');
      if (digits.length >= 4) {
        matchStage.normPhone = { $regex: this.escapeRegex(digits) };
      } else {
        const esc = this.escapeRegex(search);
        matchStage.$or = [
          { normPhone: { $regex: esc, $options: 'i' } },
          { normName: { $regex: esc, $options: 'i' } },
          { customerName: { $regex: esc, $options: 'i' } },
        ];
      }
    }

    const countCond: any =
      countFilter === '2'
        ? 2
        : countFilter === '3'
          ? 3
          : countFilter === '4'
            ? 4
            : countFilter === '5'
              ? 5
              : countFilter === 'gt5'
                ? { $gt: 5 }
                : { $gte: 2 };

    const postGroupMatch: any = { cnt: countCond };
    if (section === 'cross') postGroupMatch.isCross = true;
    else if (section === 'within') postGroupMatch.isCross = false;

    const groupsPipeline = [
      { $match: matchStage },
      {
        $group: {
          _id: '$normPhone',
          cnt: { $sum: 1 },
          files: { $addToSet: '$fileId' },
          sheets: { $addToSet: '$sheetName' },
        },
      },
      {
        $addFields: {
          isCross: {
            $or: [
              { $gt: [{ $size: '$files' }, 1] },
              { $gt: [{ $size: '$sheets' }, 1] },
            ],
          },
          fileCnt: { $size: '$files' },
        },
      },
      { $match: postGroupMatch },
      { $sort: { cnt: -1, fileCnt: -1, _id: 1 } },
    ] as any[];

    const [facetRes] = await this.rowModel.aggregate([
      ...groupsPipeline,
      {
        $facet: {
          total: [{ $count: 'cnt' }],
          groups: [{ $skip: skip }, { $limit: limit }],
        },
      },
    ]);

    const totalGroups = facetRes?.total?.[0]?.cnt || 0;
    const rawGroups = facetRes?.groups || [];
    const totalPages = Math.max(1, Math.ceil(totalGroups / limit));

    if (rawGroups.length === 0 && search) {
      const clean10 = search.replace(/\D/g, '');
      if (clean10.length === 10) {
        const single = await this.rowModel.findOne({ normPhone: clean10 }).lean();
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
              id: single._id.toString(),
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

    const keys = rawGroups.map((g: any) => g._id);
    const detailsDocs = keys.length
      ? await this.rowModel
          .find({ normPhone: { $in: keys } })
          .select('normPhone customerName phoneRaw fileName sheetName rowNum folderPath')
          .sort({ fileName: 1, sheetName: 1, rowNum: 1 })
          .lean()
      : [];

    const byKey: Record<string, any[]> = {};
    for (const d of detailsDocs) {
      const arr = (byKey[d.normPhone!] ||= []);
      if (arr.length < 50) {
        arr.push({
          id: d._id.toString(),
          customerName: d.customerName || '',
          phone: d.phoneRaw || d.normPhone,
          fileName: d.fileName,
          sheetName: d.sheetName,
          rowNum: d.rowNum,
          folderPath: d.folderPath || 'Root',
        });
      }
    }

    const duplicateGroups = rawGroups.map((g: any) => ({
      key: g._id,
      count: g.cnt,
      distinctFilesCount: g.fileCnt || 1,
      records: byKey[g._id] || [],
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

  async batchPhoneLookup(
    phoneList: { rawPhone: string; originalData?: Record<string, any> }[],
    options?: { scope?: 'neet_login_lot' | 'all' },
  ) {
    const startTime = Date.now();
    const scope = options?.scope || 'neet_login_lot';
    const normalizedItems = phoneList.map((item) => {
      const raw = String(item.rawPhone || '').trim();
      const { normalized } = normalizePhone(raw);
      return {
        rawPhone: raw,
        normPhone: normalized || raw.replace(/\D/g, ''),
        originalData: item.originalData,
      };
    });

    const uniquePhones = Array.from(
      new Set(normalizedItems.map((i) => i.normPhone).filter(Boolean)),
    );
    const recordsByPhone: Record<string, any[]> = {};
    const CHUNK = 500;

    for (let i = 0; i < uniquePhones.length; i += CHUNK) {
      const slice = uniquePhones.slice(i, i + CHUNK);
      const docs = await this.rowModel
        .find({ normPhone: { $in: slice } })
        .sort({ normPhone: 1, fileName: 1, sheetName: 1, rowNum: 1 })
        .lean();

      for (const d of docs) {
        if (!d.normPhone) continue;
        const analysis = analyzeRowSegment(
          d.fileName,
          d.sheetName,
          d.rawRow || {},
          d.folderPath || '',
        );
        (recordsByPhone[d.normPhone] ||= []).push({
          id: d._id.toString(),
          customerName: d.customerName || '',
          phone: d.phoneRaw || '',
          fileName: d.fileName,
          sheetName: d.sheetName,
          rowNum: d.rowNum,
          folderPath: d.folderPath || 'Root',
          analysis,
          rawRow: d.rawRow || {},
        });
      }
    }

    const priorityRules = loadDiskPriorityRules();
    let totalFound = 0;

    const results = normalizedItems.map((item) => {
      const matched = recordsByPhone[item.normPhone] || [];
      const found = matched.length > 0;
      if (found) totalFound++;

      const distinctSheets = Array.from(
        new Set(matched.map((m) => m.analysis.sheetLabel)),
      ).filter(Boolean);
      const loginValues = Array.from(
        new Set(matched.map((m) => m.analysis.loginVal).filter(Boolean)),
      );
      const lotValues = Array.from(
        new Set(matched.map((m) => m.analysis.lotVal).filter(Boolean)),
      );
      const neetValues = Array.from(
        new Set(matched.map((m) => m.analysis.neetVal).filter(Boolean)),
      );

      const distinctWorkbooks = Array.from(
        new Set(matched.map((m) => m.fileName)),
      ).filter(Boolean);
      const customerNames = Array.from(
        new Set(matched.map((m) => m.customerName).filter(Boolean)),
      );
      const rowNums = matched.map((m) => `Row ${m.rowNum}`).slice(0, 5).join(', ');
      const leadPriority = determineLeadPriority(matched, priorityRules);

      return {
        inputPhone: item.rawPhone,
        normPhone: item.normPhone,
        found,
        priority: found ? leadPriority.priority : '—',
        priorityCategory: found ? leadPriority.categoryName : '—',
        priorityRank: found ? leadPriority.rank : 999,
        badgeBg: leadPriority.badgeBg,
        badgeText: leadPriority.badgeText,
        badgeBorder: leadPriority.badgeBorder,
        sheetsName:
          found && distinctSheets.length > 0
            ? distinctSheets.join(', ')
            : found
              ? 'Found in Drive'
              : 'Not Found',
        login: found && loginValues.length > 0 ? loginValues.join(', ') : '—',
        lot: found && lotValues.length > 0 ? lotValues.join(', ') : '—',
        neet: found && neetValues.length > 0 ? neetValues.join(', ') : '—',
        workbookNames: found ? distinctWorkbooks.join(', ') : '—',
        customerName: customerNames[0] || '—',
        rowNumbers: found
          ? matched.length > 5
            ? `${rowNums} (+${matched.length - 5} more)`
            : rowNums
          : '—',
        matchCount: matched.length,
        records: matched.map((m) => {
          const recPri = evaluateSingleRecordPriority(m, priorityRules);
          return {
            id: m.id,
            customerName: m.customerName,
            phone: m.phone,
            fileName: m.fileName,
            sheetName: m.sheetName,
            sheetLabel: m.analysis.sheetLabel,
            login: m.analysis.loginVal || '—',
            lot: m.analysis.lotVal || '—',
            neet: m.analysis.neetVal || '—',
            priority: recPri.priorityLabel,
            rowNum: m.rowNum,
            folderPath: m.folderPath,
          };
        }),
        originalData: item.originalData,
      };
    });

    return {
      results,
      summary: {
        totalUploaded: phoneList.length,
        totalFound,
        totalNotFound: phoneList.length - totalFound,
        durationMs: Date.now() - startTime,
        scope,
      },
    };
  }

  exportResults(matches: any[], format: 'csv' | 'xlsx'): Buffer {
    const flat = (matches || []).map((m) => ({
      'Customer Name': m.customerName || '',
      Phone: m.phoneRaw || m.normPhone || '',
      PAN: m.pan || '',
      City: m.city || '',
      State: m.state || '',
      Lender: m.lender || '',
      'Loan Amount': m.loanAmount || '',
      Status: m.statusVal || '',
      Priority: m.priority || '',
      Workbook: m.fileName || '',
      Sheet: m.sheetName || '',
      Folder: m.folderPath || '',
      'Row #': m.rowNum || '',
    }));
    const wb = xlsxUtils.book_new();
    const ws = xlsxUtils.json_to_sheet(flat);
    xlsxUtils.book_append_sheet(wb, ws, 'Search Results');
    return XLSX.write(wb, {
      type: 'buffer',
      bookType: format === 'csv' ? 'csv' : 'xlsx',
    });
  }

  async exportSheetPreview(fileId: string, sheetName: string, format: 'csv' | 'xlsx'): Promise<Buffer> {
    const preview = await this.previewSheet(fileId, sheetName, { limit: 10000, offset: 0 });
    const rows = preview.rows.map((r) => ({
      Row: r.rowNum,
      Priority: r.priority,
      ...r.values,
    }));
    const wb = xlsxUtils.book_new();
    const ws = xlsxUtils.json_to_sheet(rows);
    xlsxUtils.book_append_sheet(wb, ws, (sheetName || 'Sheet').slice(0, 31));
    return XLSX.write(wb, {
      type: 'buffer',
      bookType: format === 'csv' ? 'csv' : 'xlsx',
    });
  }

  async exportDuplicatesExcel(options: { countFilter?: any; search?: string }): Promise<Buffer> {
    const res = await this.findDuplicates({
      section: 'both',
      countFilter: options.countFilter || 'all',
      search: options.search || '',
      page: 1,
      limit: 500,
    });
    const rows: any[] = [];
    for (const g of res.duplicateGroups) {
      for (const r of g.records) {
        rows.push({
          Phone: g.key,
          Occurrences: g.count,
          'Customer Name': r.customerName,
          Workbook: r.fileName,
          Sheet: r.sheetName,
          'Row #': r.rowNum,
          Folder: r.folderPath,
        });
      }
    }
    const wb = xlsxUtils.book_new();
    const ws = xlsxUtils.json_to_sheet(rows);
    xlsxUtils.book_append_sheet(wb, ws, 'Duplicates');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  }

  parseUploadedBatchFile(buffer: Buffer): { headers: string[]; rows: Record<string, any>[] } {
    if (!buffer || buffer.length === 0) {
      throw new BadRequestException('Uploaded file is empty');
    }
    const wb = XLSX.read(buffer, { type: 'buffer', cellDates: false });
    const firstSheetName = wb.SheetNames?.[0];
    if (!firstSheetName) {
      throw new BadRequestException('No sheets found in uploaded file');
    }
    const sheet = wb.Sheets[firstSheetName];
    const rows = xlsxUtils.sheet_to_json(sheet, { defval: '', raw: false }) as Record<string, any>[];
    if (!rows || rows.length === 0) {
      throw new BadRequestException('The first sheet of this file is empty.');
    }
    const headers = Object.keys(rows[0] || {});
    return { headers, rows };
  }

  exportBatchLookup(
    results: any[],
    format: 'csv' | 'xlsx',
    opts: {
      includePivot?: boolean;
      pivotTitle?: string;
      dataHeader?: string;
      countHeader?: string;
      blanksLabel?: string;
      totalLabel?: string;
    } = {},
  ): Buffer {
    const rows = (results || []).map((r) => ({
      ...(r.originalData || {}),
      'Input Phone': r.inputPhone || '',
      'Normalized Phone': r.normPhone || '',
      Status: r.found ? 'Found' : 'Not Found',
      Priority: r.priority || '—',
      Category: r.priorityCategory || '—',
      Sheets: r.sheetsName || '',
      Login: r.login || '—',
      Lot: r.lot || '—',
      NEET: r.neet || '—',
      Workbooks: r.workbookNames || '—',
      'Customer Name': r.customerName || '—',
      'Matches Count': r.matchCount || 0,
    }));

    const wb = xlsxUtils.book_new();
    const ws = xlsxUtils.json_to_sheet(rows);
    xlsxUtils.book_append_sheet(wb, ws, 'Batch Results');

    if (format === 'xlsx' && opts.includePivot !== false) {
      const counts = new Map<string, number>();
      const blankLabel = opts.blanksLabel || '(blank)';
      for (const r of results || []) {
        const key = r.found && r.priority && r.priority !== '—' ? r.priority : blankLabel;
        counts.set(key, (counts.get(key) || 0) + 1);
      }
      const dataHeader = opts.dataHeader || 'Priority';
      const countHeader = opts.countHeader || 'Count';
      const pivotRows: any[] = Array.from(counts.entries())
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => ({ [dataHeader]: k, [countHeader]: v }));
      pivotRows.push({
        [dataHeader]: opts.totalLabel || 'Grand Total',
        [countHeader]: (results || []).length,
      });
      const pWs = xlsxUtils.json_to_sheet(pivotRows);
      xlsxUtils.book_append_sheet(
        wb,
        pWs,
        (opts.pivotTitle || 'Pivot Summary').slice(0, 31),
      );
    }

    return XLSX.write(wb, {
      type: 'buffer',
      bookType: format === 'csv' ? 'csv' : 'xlsx',
    });
  }

  async getHistory() {
    const runs = await this.syncRunModel
      .find()
      .sort({ startedAt: -1 })
      .limit(50)
      .lean();
    return {
      runs: runs.map((r) => ({
        id: r.runId,
        sourceId: r.sourceId,
        startedAt: r.startedAt,
        completedAt: r.completedAt,
        durationMs: r.durationMs,
        filesDiscovered: r.filesDiscovered,
        filesProcessed: r.filesProcessed,
        sheetsProcessed: r.sheetsProcessed,
        rowsProcessed: r.rowsProcessed,
        errorsCount: r.errorsCount,
        status: r.status,
      })),
    };
  }

  async getErrors() {
    const errors = await this.syncErrorModel
      .find()
      .sort({ timestamp: -1 })
      .limit(200)
      .lean();
    return {
      errors: errors.map((e, i) => ({
        id: e._id?.toString() || i + 1,
        sourceId: e.sourceId,
        fileId: e.fileId,
        fileName: e.fileName,
        sheetName: e.sheetName,
        errorMessage: e.errorMessage,
        timestamp: e.timestamp,
      })),
    };
  }

  getPriorityRulesResponse() {
    return {
      rules: loadDiskPriorityRules(),
      defaultRules: DEFAULT_PRIORITY_RULES,
    };
  }

  savePriorityRules(rules: LeadPriorityRule[]) {
    return { rules: saveDiskPriorityRules(rules || []) };
  }

  resetPriorityRules() {
    return { rules: resetDiskPriorityRules() };
  }

  async getPriorityColumns() {
    const rules = loadDiskPriorityRules();
    const [sheetsRaw, filesRaw] = await Promise.all([
      this.sheetModel.find().lean(),
      this.fileModel.find().select('fileId fileName folderPath').lean(),
    ]);
    const fileMap = new Map<string, { fileName: string; folderPath: string }>();
    for (const f of filesRaw) {
      fileMap.set(f.fileId, {
        fileName: f.fileName,
        folderPath: f.folderPath || '',
      });
    }

    const byRule: Record<string, Set<string>> = {};
    const all = new Set<string>();
    for (const s of sheetsRaw) {
      const f = fileMap.get(s.fileId);
      if (!f) continue;
      const ev = evaluateSingleRecordPriority(
        { fileName: f.fileName, folderPath: f.folderPath, sheetName: s.sheetName },
        rules,
      );
      byRule[ev.ruleId] ||= new Set();
      for (const h of s.headers || []) {
        const clean = String(h || '').trim();
        if (clean) {
          byRule[ev.ruleId].add(clean);
          all.add(clean);
        }
      }
    }

    const columns: Record<string, string[]> = {};
    for (const [id, set] of Object.entries(byRule)) {
      columns[id] = Array.from(set).sort((a, b) => a.localeCompare(b));
    }
    return {
      columns,
      all: Array.from(all).sort((a, b) => a.localeCompare(b)),
    };
  }

  async syncPriorityRules() {
    const files = await this.fileModel.find().select('fileName folderPath').lean();
    const dirs = Array.from(new Set(files.map((f) => f.folderPath || ''))).filter(Boolean);
    const fileNames = Array.from(new Set(files.map((f) => f.fileName || ''))).filter(Boolean);
    return syncPriorityRulesWithDirectoriesAndFiles(dirs, fileNames);
  }
}
