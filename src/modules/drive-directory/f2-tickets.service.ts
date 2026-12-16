import {
  Injectable,
  BadRequestException,
  ConflictException,
  NotFoundException,
  BadGatewayException,
  Logger,
} from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import * as XLSXNamespace from 'xlsx';
import { standardizeProvider } from './utils/standardize-provider';
import { rowHasAnyEntry } from './utils/normalizer';
import { buildZipBuffer, ZipEntryInput } from './utils/zip-builder';

const XLSX: any = (XLSXNamespace as any).default || XLSXNamespace;
const xlsxUtils: any = XLSX.utils || (XLSXNamespace as any).utils;

const F2_TICKETS_BASE_URL =
  'https://admin.f2fintech.in/api/v1/get-all-tickets';
const F2_TICKET_DETAIL_BASE_URL =
  'https://admin.f2fintech.in/api/v1/get-ticket-with-detail';
const F2_TICKET_ACTIVITIES_BASE_URL =
  'https://admin.f2fintech.in/api/v1/get-ticket-activities';
const DEFAULT_START_DATE = '2000-01-01';
const DEFAULT_END_DATE = '2099-12-31';
const PAGE_BATCH_SIZE = 1000;
const CACHE_ROOT = path.resolve(process.cwd(), 'data/directory-cache');
const TICKETS_CACHE_PATH = path.join(CACHE_ROOT, 'f2_tickets_session.json');
const DOC_FLAGS_PATH = path.join(CACHE_ROOT, 'f2_doc_flags.json');
const DOC_ZIP_DIR = path.join(CACHE_ROOT, 'doc_exports');

const CIBIL_EXTENSIONS = ['pdf'];
const CAM_EXTENSIONS = ['xlsx', 'xls', 'xlsm', 'xlsb'];
const DOC_RULES_VERSION = 2;
const DOC_SCAN_CONCURRENCY = 4;
const DOC_RESCAN_AFTER_MS = 60 * 60 * 1000;

interface DocFlag {
  cam: boolean;
  cibil: boolean;
  camVia?: string;
  cibilVia?: string;
  checkedAt: string;
  activities: number;
}

type DupField = 'name' | 'lender' | 'phone';
const ALL_DUP_FIELDS: DupField[] = ['name', 'lender', 'phone'];

@Injectable()
export class F2TicketsService {
  private readonly logger = new Logger(F2TicketsService.name);
  private readonly ticketDetailCache = new Map<string, any>();
  private readonly docFlags = new Map<string, DocFlag>();

  private activeFetchPromise: Promise<any> | null = null;
  private activeFetchKey: string | null = null;

  private memorySession: {
    records: Record<string, any>[];
    fetchedAt: string | null;
    pagesFetched: number;
    duplicatesRemoved: number;
    apiReportedCount: number | null;
    apiReportedPages: number | null;
    statusCode: number | null;
    statusMessage: string | null;
    stopReason: string | null;
    appliedStartDate: string;
    appliedEndDate: string;
    rawMetadataSample: Record<string, any> | null;
    pageLogs: any[];
    verificationReport: any | null;
  } = {
    records: [],
    fetchedAt: null,
    pagesFetched: 0,
    duplicatesRemoved: 0,
    apiReportedCount: null,
    apiReportedPages: null,
    statusCode: null,
    statusMessage: null,
    stopReason: null,
    appliedStartDate: DEFAULT_START_DATE,
    appliedEndDate: DEFAULT_END_DATE,
    rawMetadataSample: null,
    pageLogs: [],
    verificationReport: null,
  };

  private autoUpdateState = {
    enabled: false,
    intervalSeconds: 120,
    isUpdating: false,
    lastCheckedAt: null as string | null,
    lastUpdatedAt: null as string | null,
    newTicketsDetected: 0,
    totalInMemory: 0,
    syncVersion: 1,
    totalChecksRun: 0,
    lastError: null as string | null,
  };

  private docScan = {
    running: false,
    total: 0,
    done: 0,
    failed: 0,
    startedAt: null as string | null,
    finishedAt: null as string | null,
    queue: [] as string[],
  };

  private docZipJob: any = null;

  constructor() {
    this.tryLoadTicketsCache();
    this.loadDocFlags();
  }

  private tryLoadTicketsCache(): boolean {
    try {
      if (fs.existsSync(TICKETS_CACHE_PATH)) {
        const parsed = JSON.parse(fs.readFileSync(TICKETS_CACHE_PATH, 'utf-8'));
        if (Array.isArray(parsed?.records) && parsed.records.length > 0) {
          this.memorySession = parsed;
          this.autoUpdateState.totalInMemory = parsed.records.length;
          return true;
        }
      }
    } catch {}
    return false;
  }

  private trySaveTicketsCache() {
    try {
      fs.mkdirSync(path.dirname(TICKETS_CACHE_PATH), { recursive: true });
      fs.writeFileSync(
        TICKETS_CACHE_PATH,
        JSON.stringify(this.memorySession),
        'utf-8',
      );
    } catch {}
  }

  private loadDocFlags() {
    try {
      if (fs.existsSync(DOC_FLAGS_PATH)) {
        const parsed = JSON.parse(fs.readFileSync(DOC_FLAGS_PATH, 'utf8'));
        if (parsed?.v === DOC_RULES_VERSION) {
          for (const [k, v] of Object.entries(parsed.flags || {})) {
            this.docFlags.set(k, v as DocFlag);
          }
        }
      }
    } catch {}
  }

  private saveDocFlags() {
    try {
      fs.mkdirSync(path.dirname(DOC_FLAGS_PATH), { recursive: true });
      fs.writeFileSync(
        DOC_FLAGS_PATH,
        JSON.stringify({
          v: DOC_RULES_VERSION,
          flags: Object.fromEntries(this.docFlags),
        }),
      );
    } catch {}
  }

  private async fetchSinglePage(
    page: number,
    startDate: string,
    endDate: string,
    maxRetries = 2,
  ) {
    const params = new URLSearchParams({
      companyId: '101',
      page: String(page),
      startDate,
      endDate,
      limit: String(PAGE_BATCH_SIZE),
    });
    const url = `${F2_TICKETS_BASE_URL}?${params.toString()}`;
    let lastErr: any = null;
    let retriesPerformed = 0;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0) {
        retriesPerformed++;
        await new Promise((r) =>
          setTimeout(r, Math.min(1000 * Math.pow(2, attempt - 1), 8000)),
        );
      }
      try {
        const response = await fetch(url, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'Cache-Control': 'no-cache, no-store, must-revalidate',
          },
          signal: AbortSignal.timeout(90000),
        });
        if (response.status === 429 || response.status >= 500) {
          lastErr = new Error(`HTTP ${response.status} on page ${page}`);
          continue;
        }
        if (!response.ok) {
          throw new Error(
            `F2 API responded with HTTP ${response.status} on page ${page}`,
          );
        }
        const payload: any = await response.json();
        const dataNode = payload?.data;
        const results: Record<string, any>[] = Array.isArray(dataNode?.results)
          ? dataNode.results
          : Array.isArray(payload?.results)
            ? payload.results
            : Array.isArray(dataNode)
              ? dataNode
              : Array.isArray(payload)
                ? payload
                : [];
        const count =
          typeof dataNode?.count === 'number' ? dataNode.count : null;
        const pages =
          typeof dataNode?.pages === 'number' ? dataNode.pages : null;
        return {
          url,
          httpStatus: response.status,
          statusCode:
            typeof payload?.statusCode === 'number'
              ? payload.statusCode
              : response.status,
          message:
            typeof payload?.message === 'string' ? payload.message : 'OK',
          results,
          count,
          pages,
          rawMetadata: { statusCode: payload?.statusCode ?? response.status },
          retriesPerformed,
        };
      } catch (err: any) {
        lastErr = err;
      }
    }
    throw new Error(
      `Failed to fetch page ${page}: ${lastErr?.message || 'Timeout'}`,
    );
  }

  async fetchAllTicketsIntoMemory(
    startDate: string = DEFAULT_START_DATE,
    endDate: string = DEFAULT_END_DATE,
  ) {
    const cleanStart = (startDate || DEFAULT_START_DATE).trim();
    const cleanEnd = (endDate || DEFAULT_END_DATE).trim();
    const fetchKey = `${cleanStart}__${cleanEnd}`;
    if (this.activeFetchPromise && this.activeFetchKey === fetchKey) {
      return this.activeFetchPromise;
    }

    this.activeFetchKey = fetchKey;
    this.activeFetchPromise = (async () => {
      try {
        const allRecords: Record<string, any>[] = [];
        const seenKeys = new Set<string>();
        const pageLogs: any[] = [];
        let pagesFetched = 0;
        let duplicatesRemoved = 0;
        let apiReportedCount: number | null = null;
        let apiReportedPages: number | null = null;
        let statusCode: number | null = null;
        let statusMessage = 'Tickets Retrieved Successfully';
        let stopReason = '';
        let rawMetadataSample: Record<string, any> | null = null;

        const processPage = (pageNum: number, pageData: any) => {
          pagesFetched++;
          statusCode = pageData.statusCode;
          if (pageData.message) statusMessage = pageData.message;
          if (pageData.count !== null) apiReportedCount = pageData.count;
          if (pageData.pages !== null) apiReportedPages = pageData.pages;
          if (!rawMetadataSample) rawMetadataSample = pageData.rawMetadata;
          let uniqueAdded = 0;
          let dup = 0;
          for (const item of pageData.results) {
            if (!item || typeof item !== 'object') continue;
            const k =
              item.ticketId !== undefined && item.ticketId !== null
                ? `ticket_${String(item.ticketId)}`
                : `raw_${JSON.stringify(item)}`;
            if (!seenKeys.has(k)) {
              seenKeys.add(k);
              item.standardizedProvider = standardizeProvider(
                item.applicationProvider ?? item.provider,
              );
              allRecords.push(item);
              uniqueAdded++;
            } else {
              dup++;
              duplicatesRemoved++;
            }
          }
          pageLogs.push({
            page: pageNum,
            url: pageData.url,
            httpStatus: pageData.httpStatus,
            apiStatusCode: pageData.statusCode,
            resultsReturned: pageData.results.length,
            uniqueAdded,
            duplicatesSkipped: dup,
            apiReportedCount: pageData.count,
            apiReportedPages: pageData.pages,
            retriesPerformed: pageData.retriesPerformed,
          });
          return uniqueAdded;
        };

        const p1 = await this.fetchSinglePage(1, cleanStart, cleanEnd);
        processPage(1, p1);
        if (p1.results.length === 0) {
          stopReason = 'Page 1 returned empty results.';
        } else {
          const targetPages =
            apiReportedPages !== null && apiReportedPages > 1
              ? apiReportedPages
              : 1;
          let nextPage = 2;
          while (nextPage <= targetPages) {
            const batch: number[] = [];
            for (let i = 0; i < 4 && nextPage <= targetPages; i++, nextPage++) {
              batch.push(nextPage);
            }
            const resList = await Promise.all(
              batch.map(async (p) => ({
                page: p,
                data: await this.fetchSinglePage(p, cleanStart, cleanEnd),
              })),
            );
            let empty = false;
            for (const { page, data } of resList) {
              const added = processPage(page, data);
              if (data.results.length === 0 || added === 0) empty = true;
            }
            if (empty) break;
          }
          let probe = nextPage;
          while (probe <= (apiReportedPages || 50) + 2) {
            const pData = await this.fetchSinglePage(
              probe,
              cleanStart,
              cleanEnd,
            );
            const added = processPage(probe, pData);
            if (pData.results.length === 0) {
              stopReason = `Verified page=${probe} returned empty (${allRecords.length} records retrieved).`;
              break;
            }
            if (added === 0) {
              stopReason = `Stopped at page=${probe} (duplicates only).`;
              break;
            }
            probe++;
          }
        }

        const now = new Date().toISOString();
        const countMatches =
          apiReportedCount === null || allRecords.length === apiReportedCount;
        this.memorySession = {
          records: allRecords,
          fetchedAt: now,
          pagesFetched,
          duplicatesRemoved,
          apiReportedCount,
          apiReportedPages,
          statusCode,
          statusMessage,
          stopReason:
            stopReason || `Fetched ${allRecords.length} unique tickets.`,
          appliedStartDate: cleanStart,
          appliedEndDate: cleanEnd,
          rawMetadataSample,
          pageLogs,
          verificationReport: {
            sourceUrl: F2_TICKETS_BASE_URL,
            endpointIdentifier: 'F2 Fintech Tickets API (companyId: 101)',
            syncTimestamp: now,
            sourceReportedTotal: apiReportedCount,
            totalBatchesProcessed: pagesFetched,
            totalRawRecordsFetched: allRecords.length + duplicatesRemoved,
            totalUniqueRecordsFetched: allRecords.length,
            duplicatesDetected: duplicatesRemoved,
            recordsInsertedOrUpdated: allRecords.length,
            failedRequestsAndRetries: {
              failedRequests: 0,
              retriesCount: pageLogs.reduce(
                (s, p) => s + (p.retriesPerformed || 0),
                0,
              ),
              errors: [],
            },
            paginationCompleted: true,
            recordCountChecksPassed: countMatches,
            status: countMatches ? 'SUCCESS' : 'PARTIAL',
            verificationDetails: `Verified ${allRecords.length.toLocaleString()} tickets across ${pagesFetched} page(s).`,
            unresolvedDiscrepancies: [],
          },
        };
        this.autoUpdateState.totalInMemory = allRecords.length;
        this.autoUpdateState.lastUpdatedAt = now;
        this.trySaveTicketsCache();
        return this.memorySession;
      } finally {
        this.activeFetchPromise = null;
        this.activeFetchKey = null;
      }
    })();

    return this.activeFetchPromise;
  }

  async ensureTicketsLoaded(): Promise<void> {
    if (this.memorySession.records.length === 0) {
      if (this.tryLoadTicketsCache() && this.memorySession.records.length > 0) {
        return;
      }
    }
    if (
      this.memorySession.records.length === 0 &&
      this.activeFetchPromise === null
    ) {
      try {
        await this.fetchAllTicketsIntoMemory(
          DEFAULT_START_DATE,
          DEFAULT_END_DATE,
        );
      } catch (e: any) {
        this.logger.warn(`Auto tickets pre-fetch warning: ${e?.message}`);
      }
    }
  }

  getAllLoadedRecords(): Record<string, any>[] {
    return this.memorySession.records || [];
  }

  private extractRecordDateYMD(rec: Record<string, any>): string | null {
    const rawCreated = rec.createdAt ? String(rec.createdAt).trim() : '';
    if (rawCreated && /^\d{4}-\d{2}-\d{2}/.test(rawCreated)) {
      return rawCreated.slice(0, 10);
    }
    const rawAppDate = rec.applicationDate
      ? String(rec.applicationDate).trim()
      : '';
    if (rawAppDate && /^\d{4}-\d{2}-\d{2}/.test(rawAppDate)) {
      return rawAppDate.slice(0, 10);
    }
    return null;
  }

  private filterInMemoryRecords(
    records: Record<string, any>[],
    rawQuery: string,
    field: string,
    filterStartDate?: string,
    filterEndDate?: string,
  ) {
    const trimmed = rawQuery.trim();
    const cleanStart = filterStartDate?.trim() || '';
    const cleanEnd = filterEndDate?.trim() || '';
    const hasDateFilter =
      (cleanStart && cleanStart !== DEFAULT_START_DATE) ||
      (cleanEnd && cleanEnd !== DEFAULT_END_DATE);
    const queryLower = trimmed.toLowerCase().replace(/\s+/g, ' ');
    const queryDigits = trimmed.replace(/\D/g, '');
    const queryLast10 =
      queryDigits.length >= 10 ? queryDigits.slice(-10) : queryDigits;
    const ticketIdClean = trimmed
      .replace(/^(f2fin-|tck-|#|ticket\s*)/i, '')
      .trim()
      .toLowerCase();

    return records.filter((rec) => {
      if (hasDateFilter) {
        const ymd = this.extractRecordDateYMD(rec);
        if (ymd) {
          if (cleanStart && ymd < cleanStart) return false;
          if (cleanEnd && ymd > cleanEnd) return false;
        }
      }
      if (!trimmed) return true;
      const rawTicketId =
        rec.ticketId !== undefined && rec.ticketId !== null
          ? String(rec.ticketId).trim()
          : '';
      const rawCustomerName = String(rec.customerName ?? '').trim();
      const rawCustomerContact = String(rec.customerContact ?? '').trim();
      const normName = rawCustomerName.toLowerCase().replace(/\s+/g, ' ');
      const contactDigits = rawCustomerContact.replace(/\D/g, '');
      const contactLast10 =
        contactDigits.length >= 10 ? contactDigits.slice(-10) : contactDigits;

      if (field === 'phone') {
        if (queryDigits) {
          return (
            contactDigits.includes(queryDigits) ||
            (queryLast10.length === 10 && contactLast10 === queryLast10) ||
            rawCustomerContact.toLowerCase().includes(queryLower)
          );
        }
        return rawCustomerContact.toLowerCase().includes(queryLower);
      }
      if (field === 'name') {
        return normName.includes(queryLower);
      }
      if (field === 'ticketId') {
        return (
          rawTicketId.toLowerCase() === ticketIdClean ||
          rawTicketId.toLowerCase().includes(ticketIdClean) ||
          (queryDigits.length > 0 && rawTicketId.includes(queryDigits))
        );
      }
      const mPhone =
        (queryDigits.length > 0 &&
          (contactDigits.includes(queryDigits) ||
            (queryLast10.length === 10 && contactLast10 === queryLast10))) ||
        rawCustomerContact.toLowerCase().includes(queryLower);
      const mName = normName.includes(queryLower);
      const mTicket =
        rawTicketId.toLowerCase() === ticketIdClean ||
        rawTicketId.toLowerCase().includes(ticketIdClean) ||
        (queryDigits.length > 0 && rawTicketId.includes(queryDigits));
      return mPhone || mName || mTicket;
    });
  }

  async getTickets(options: {
    q?: string;
    field?: string;
    startDate?: string;
    endDate?: string;
    refresh?: boolean;
  }) {
    if (options.refresh || this.memorySession.fetchedAt === null) {
      try {
        await this.fetchAllTicketsIntoMemory(
          options.startDate || DEFAULT_START_DATE,
          options.endDate || DEFAULT_END_DATE,
        );
      } catch (err: any) {
        if (this.memorySession.records.length === 0) {
          throw new BadGatewayException(
            err?.message || 'Failed to retrieve F2 Fintech tickets',
          );
        }
      }
    }
    const matchedRecords = this.filterInMemoryRecords(
      this.memorySession.records,
      options.q || '',
      options.field || 'all',
      options.startDate,
      options.endDate,
    );
    return {
      success: true,
      searchQuery: options.q || '',
      searchField: options.field || 'all',
      fetchedAt: this.memorySession.fetchedAt,
      pagesFetched: this.memorySession.pagesFetched,
      duplicatesRemoved: this.memorySession.duplicatesRemoved,
      apiReportedCount: this.memorySession.apiReportedCount,
      apiReportedPages: this.memorySession.apiReportedPages,
      statusCode: this.memorySession.statusCode,
      statusMessage: this.memorySession.statusMessage,
      stopReason: this.memorySession.stopReason,
      appliedStartDate: this.memorySession.appliedStartDate,
      appliedEndDate: this.memorySession.appliedEndDate,
      rawMetadataSample: this.memorySession.rawMetadataSample,
      pageLogs: this.memorySession.pageLogs,
      verificationReport: this.memorySession.verificationReport,
      totalInMemory: this.memorySession.records.length,
      matchedCount: matchedRecords.length,
      records: matchedRecords,
    };
  }

  getAutoUpdateStatus() {
    return {
      success: true,
      ...this.autoUpdateState,
      totalInMemory: this.memorySession.records.length,
      fetchedAt: this.memorySession.fetchedAt,
    };
  }

  async configureAutoUpdate(body: {
    enabled?: boolean;
    intervalSeconds?: number;
    checkNow?: boolean;
  }) {
    if (typeof body?.enabled === 'boolean') {
      this.autoUpdateState.enabled = body.enabled;
    }
    if (
      typeof body?.intervalSeconds === 'number' &&
      body.intervalSeconds >= 15 &&
      body.intervalSeconds <= 3600
    ) {
      this.autoUpdateState.intervalSeconds = body.intervalSeconds;
    }
    let checkResult: any = null;
    if (body?.checkNow) {
      try {
        const sess = await this.fetchAllTicketsIntoMemory(
          DEFAULT_START_DATE,
          DEFAULT_END_DATE,
        );
        checkResult = {
          updated: true,
          newTicketsCount: 0,
          totalCount: sess.records.length,
        };
      } catch {}
    }
    return {
      success: true,
      ...this.autoUpdateState,
      totalInMemory: this.memorySession.records.length,
      fetchedAt: this.memorySession.fetchedAt,
      checkResult,
      message: this.autoUpdateState.enabled
        ? `Live Auto-Update active (${this.autoUpdateState.intervalSeconds}s).`
        : 'Live Auto-Update paused.',
    };
  }

  getVerificationReport() {
    return {
      success: true,
      report: this.memorySession.verificationReport,
    };
  }

  async getTicketDetail(ticketId: string, refresh = false) {
    const cleanId = String(ticketId || '')
      .replace(/^(f2fin-|tck-|#|ticket\s*)/i, '')
      .trim();
    if (!cleanId) {
      throw new BadRequestException('A valid Ticket ID is required.');
    }
    if (!refresh && this.ticketDetailCache.has(cleanId)) {
      return {
        success: true,
        cachedInMemory: true,
        ...this.ticketDetailCache.get(cleanId),
      };
    }
    const endpointUrl = `${F2_TICKET_DETAIL_BASE_URL}/${encodeURIComponent(cleanId)}`;
    try {
      const response = await fetch(endpointUrl, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(45000),
      });
      const payload: any = await response.json();
      if (!response.ok || payload?.statusCode === 404) {
        throw new NotFoundException(
          payload?.message || `Ticket ID ${cleanId} not found.`,
        );
      }
      const data = payload?.data || payload;
      const entry = {
        ticketId: cleanId,
        fetchedAt: new Date().toISOString(),
        endpointUrl,
        httpStatus: response.status,
        statusCode: payload?.statusCode ?? response.status,
        message: payload?.message || 'Retrieved successfully',
        data,
        documentsCount: Array.isArray(data?.documents)
          ? data.documents.length
          : 0,
      };
      this.ticketDetailCache.set(cleanId, entry);
      return { success: true, cachedInMemory: false, ...entry };
    } catch (err: any) {
      if (err instanceof NotFoundException) throw err;
      throw new BadGatewayException(
        err?.message || `Failed to fetch ticket detail for ${cleanId}`,
      );
    }
  }

  async getTicketActivities(ticketId: string) {
    const cleanId = String(ticketId || '')
      .replace(/^(f2fin-|tck-|#|ticket\s*)/i, '')
      .trim();
    if (!cleanId) {
      throw new BadRequestException('A valid Ticket ID is required.');
    }
    const endpointUrl = `${F2_TICKET_ACTIVITIES_BASE_URL}/${encodeURIComponent(cleanId)}`;
    try {
      const response = await fetch(endpointUrl, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(45000),
      });
      const payload: any = await response.json();
      if (response.status === 404 || payload?.statusCode === 404) {
        return {
          success: false,
          ticketId: cleanId,
          endpointUrl,
          httpStatus: 404,
          statusCode: 404,
          error: payload?.message || `Activities not found for ${cleanId}`,
          activities: [],
        };
      }
      if (!response.ok) {
        return {
          success: false,
          ticketId: cleanId,
          endpointUrl,
          httpStatus: response.status,
          error: payload?.message || `HTTP ${response.status}`,
          activities: [],
        };
      }
      const rawActs: Record<string, any>[] = Array.isArray(payload?.data)
        ? payload.data
        : Array.isArray(payload?.activities)
          ? payload.activities
          : Array.isArray(payload)
            ? payload
            : [];
      const sanitized = rawActs
        .map((act) => {
          if (act?.user && typeof act.user === 'object') {
            const { password: _pw, ...safeUser } = act.user;
            void _pw;
            return { ...act, user: safeUser };
          }
          return act;
        })
        .sort((a, b) => {
          const tA = a?.created_at ? Date.parse(String(a.created_at)) : 0;
          const tB = b?.created_at ? Date.parse(String(b.created_at)) : 0;
          if (!isNaN(tA) && !isNaN(tB) && tA !== tB) return tB - tA;
          return (Number(b?.id) || 0) - (Number(a?.id) || 0);
        });
      return {
        success: true,
        ticketId: cleanId,
        fetchedAt: new Date().toISOString(),
        endpointUrl,
        httpStatus: response.status,
        statusCode: payload?.statusCode ?? response.status,
        message: payload?.message || 'Ticket activities retrieved',
        activitiesCount: sanitized.length,
        activities: sanitized,
      };
    } catch (err: any) {
      throw new BadGatewayException(
        err?.message || `Failed to fetch activities for ${cleanId}`,
      );
    }
  }

  async proxyDocument(targetUrl: string) {
    if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
      throw new BadRequestException('A valid http(s) document URL is required.');
    }
    const upstream = await fetch(targetUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(60000),
    });
    if (!upstream.ok) {
      throw new BadGatewayException(
        `Upstream document server responded with HTTP ${upstream.status}`,
      );
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    const contentType = upstream.headers.get('content-type') || 'application/pdf';
    return { buffer: buf, contentType };
  }

  async previewRemoteSheet(targetUrl: string, customFileName = '') {
    if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
      throw new BadRequestException('A valid http(s) sheet URL is required.');
    }
    const upstream = await fetch(targetUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(60000),
    });
    if (!upstream.ok) {
      throw new BadGatewayException(
        `Upstream server responded with HTTP ${upstream.status}`,
      );
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    const workbook = XLSX.read(buf, { type: 'buffer', cellDates: true });
    const sheetNames: string[] = workbook.SheetNames || [];
    const sheetsData: Record<
      string,
      { headers: string[]; rows: any[][]; totalRows: number; totalCols: number }
    > = {};

    for (const sName of sheetNames) {
      const ws = workbook.Sheets[sName];
      if (!ws) continue;
      const rawRows: any[][] = xlsxUtils.sheet_to_json(ws, {
        header: 1,
        defval: '',
        blankrows: false,
      });
      if (!rawRows?.length) {
        sheetsData[sName] = {
          headers: [],
          rows: [],
          totalRows: 0,
          totalCols: 0,
        };
        continue;
      }
      let headerRowIdx = 0;
      for (let i = 0; i < Math.min(rawRows.length, 5); i++) {
        if (
          Array.isArray(rawRows[i]) &&
          rawRows[i].some((c: any) => c !== null && c !== undefined && String(c).trim() !== '')
        ) {
          headerRowIdx = i;
          break;
        }
      }
      const headerRow = rawRows[headerRowIdx] || [];
      const dataRows = rawRows.slice(headerRowIdx + 1);
      let maxCols = Math.max(
        headerRow.length,
        ...dataRows.map((r) => (Array.isArray(r) ? r.length : 0)),
        1,
      );
      const headers = Array.from({ length: maxCols }, (_, idx) => {
        const val = headerRow[idx];
        return val !== null && val !== undefined && String(val).trim() !== ''
          ? String(val).trim()
          : `Col ${idx + 1}`;
      });
      const cleanDataRows = dataRows.filter((r: any[]) =>
        rowHasAnyEntry(r, headers),
      );
      const normalizedRows = cleanDataRows.map((r: any[]) => {
        const padded: any[] = [];
        for (let c = 0; c < maxCols; c++) {
          const cell = Array.isArray(r) ? r[c] : '';
          if (cell === null || cell === undefined) padded.push('');
          else if (cell instanceof Date)
            padded.push(cell.toLocaleDateString('en-GB'));
          else padded.push(String(cell));
        }
        return padded;
      });
      sheetsData[sName] = {
        headers,
        rows: normalizedRows,
        totalRows: normalizedRows.length,
        totalCols: headers.length,
      };
    }

    const fileName =
      customFileName ||
      targetUrl.split('?')[0].split('/').pop() ||
      'sheet.xlsx';
    return { success: true, fileName, sheetNames, sheets: sheetsData };
  }

  areLendersEquivalent(rawA: any, rawB: any): boolean {
    if (!rawA || !rawB) return false;
    const sA = String(rawA).trim().toLowerCase();
    const sB = String(rawB).trim().toLowerCase();
    if (!sA || !sB) return false;
    if (sA === sB) return true;
    const stdA = standardizeProvider(rawA);
    const stdB = standardizeProvider(rawB);
    if (
      stdA !== 'No Provider Available' &&
      stdA !== 'Other / Unmapped' &&
      stdB !== 'No Provider Available' &&
      stdB !== 'Other / Unmapped' &&
      stdA === stdB
    ) {
      return true;
    }
    const groups = [
      ['aditya birla', 'abcl', 'abfl', 'birla capital'],
      ['tata', 'tata capital', 'tcfl', 'tcfsl'],
      ['chola', 'cholamandalam'],
      ['bajaj', 'bajaj finance', 'bajaj finserv', 'bfl'],
      ['l&t', 'lnt', 'lt finance'],
      ['godrej', 'goderej'],
      ['poonawalla', 'poonawala', 'magma'],
      ['incred'],
      ['shriram', 'stfc', 'scuf'],
      ['smfg', 'fullerton'],
      ['hdfc', 'hdb'],
      ['icici'],
      ['axis'],
      ['idfc'],
      ['kotak'],
      ['sbi', 'state bank'],
      ['bob', 'bank of baroda'],
      ['boi', 'bank of india'],
      ['pnb', 'punjab national'],
      ['canara'],
      ['indusind'],
      ['piramal'],
      ['hero'],
      ['iifl'],
      ['dmi'],
      ['credit saison', 'saison'],
      ['lendingkart'],
      ['paysense'],
      ['yes bank'],
    ];
    for (const g of groups) {
      if (
        g.some((k) => sA.includes(k) || k.includes(sA)) &&
        g.some((k) => sB.includes(k) || k.includes(sB))
      ) {
        return true;
      }
    }
    return (
      (sA.length >= 4 && sB.includes(sA)) ||
      (sB.length >= 4 && sA.includes(sB))
    );
  }

  findMatchingLiveTicket(params: {
    phone?: string;
    lender?: string;
    name?: string;
    ticketId?: string;
    loanAmount?: string | number;
  }): any | null {
    const records = this.memorySession.records;
    if (!records?.length) return null;
    const cleanPhoneDigits = String(params.phone || '').replace(/\D/g, '');
    const cleanPhoneLast10 =
      cleanPhoneDigits.length >= 10 ? cleanPhoneDigits.slice(-10) : '';
    if (cleanPhoneLast10.length !== 10) return null;

    const phoneCandidates = records.filter((t) => {
      const d = String(t.customerContact || '').replace(/\D/g, '');
      return d.length >= 10 && d.slice(-10) === cleanPhoneLast10;
    });
    if (phoneCandidates.length === 0) return null;

    const rawLender = String(params.lender || '').trim();
    const hasLender = Boolean(
      rawLender &&
        rawLender !== '—' &&
        rawLender !== '-' &&
        rawLender.toLowerCase() !== 'unknown',
    );
    const lenderCandidates = hasLender
      ? phoneCandidates.filter((t) =>
          this.areLendersEquivalent(
            rawLender,
            t.applicationProvider ?? t.provider,
          ),
        )
      : [];
    const pool = lenderCandidates.length > 0 ? lenderCandidates : phoneCandidates;

    const rawTicketId = String(params.ticketId || '').trim();
    const isSynthetic = /^(tck-|rec-)\d+$/i.test(rawTicketId);
    const cleanTicketId = !isSynthetic
      ? rawTicketId.replace(/^(f2fin-|tck-|#|ticket\s*)/i, '').trim().toLowerCase()
      : '';
    const inputName = String(params.name || '')
      .toLowerCase()
      .replace(/^(dr\.?|mr\.?|mrs\.?|ms\.?)\s+/i, '')
      .replace(/[^a-z0-9]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    let best: { ticket: any; score: number; reasons: string[]; matchedParams: any } | null = null;
    for (const t of pool) {
      let score = 1000;
      const reasons = [`Phone verified (+91 ${cleanPhoneLast10})`];
      const matchedParams = {
        phoneMatched: true,
        lenderMatched: false,
        nameMatched: false,
        ticketIdMatched: false,
        amountMatched: false,
      };
      const tProv = String(t.standardizedProvider || t.applicationProvider || '');
      if (hasLender && this.areLendersEquivalent(rawLender, tProv)) {
        score += 500;
        matchedParams.lenderMatched = true;
        reasons.push(`Lender verified (${tProv})`);
      }
      if (cleanTicketId && String(t.ticketId || '').toLowerCase() === cleanTicketId) {
        score += 80;
        matchedParams.ticketIdMatched = true;
        reasons.push(`Ticket #${t.ticketId}`);
      }
      const tName = String(t.customerName || '')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (inputName.length >= 3 && tName.length >= 3 && (inputName === tName || tName.includes(inputName) || inputName.includes(tName))) {
        score += 40;
        matchedParams.nameMatched = true;
        reasons.push('Name matched');
      }
      const recency = Date.parse(String(t.createdAt || t.applicationDate || '')) || 0;
      const totalScore = score + (recency > 0 ? recency / 1e15 : 0);
      if (!best || totalScore > best.score) {
        best = { ticket: t, score: totalScore, reasons, matchedParams };
      }
    }
    if (!best) return null;
    const t = best.ticket;
    const tid = t.ticketId ?? '';
    return {
      matched: true,
      ticketId: tid,
      formattedTicketId: `F2FIN-${tid}`,
      customerName: t.customerName || '',
      customerContact: t.customerContact || '',
      customerEmail: t.customerEmail,
      customerLocation: t.customerLocation,
      customerState: t.customerState,
      applicationAmount: t.applicationAmount,
      applicationProvider: t.applicationProvider,
      standardizedProvider:
        t.standardizedProvider || standardizeProvider(t.applicationProvider),
      lookupLender: rawLender || undefined,
      loanCategory: t.loanCategory,
      loanType: t.loanType,
      ticketStatus: t.ticketStatus,
      loanStatus: t.loanStatus,
      applicationDate: t.applicationDate,
      createdAt: t.createdAt,
      matchScore: best.score,
      matchReasons: best.reasons,
      matchedParameters: best.matchedParams,
    };
  }

  async checkMatchesBatch(records: any[]) {
    await this.ensureTicketsLoaded();
    const matches: Record<string, any> = {};
    for (const r of records || []) {
      const key = String(r.id ?? r.phoneNumber ?? '');
      if (!key) continue;
      const m = this.findMatchingLiveTicket({
        phone: r.phoneNumber || r.phone,
        lender: r.lenderName || r.lender,
        name: r.customerName || r.name,
        ticketId: r.ticketId,
        loanAmount: r.loanAmount || r.amount,
      });
      if (m) {
        matches[key] = m;
        if (r.id) matches[String(r.id)] = m;
        if (r.phoneNumber) matches[String(r.phoneNumber)] = m;
        const p10 = String(r.phoneNumber || '').replace(/\D/g, '').slice(-10);
        if (p10.length === 10) matches[p10] = m;
      }
    }
    return { success: true, matches };
  }

  async getByPhone(phone: string, lender = '', name = '', ticketId = '') {
    await this.ensureTicketsLoaded();
    const digits = String(phone || '').replace(/\D/g, '');
    const p10 = digits.length >= 10 ? digits.slice(-10) : '';
    if (p10.length !== 10) {
      throw new BadRequestException(
        'A valid 10-digit phone number is required.',
      );
    }
    const match = this.findMatchingLiveTicket({ phone, lender, name, ticketId });
    const allTicketsForPhone = this.memorySession.records.filter((t) => {
      const d = String(t.customerContact || '').replace(/\D/g, '').slice(-10);
      return d.length === 10 && d === p10;
    });
    return {
      success: true,
      phone: p10,
      hasMatch: Boolean(match),
      matchedTicket: match,
      totalTicketsForPhone: allTicketsForPhone.length,
      allTicketsForPhone,
    };
  }

  // ---- CAM / CIBIL Doc Scan ----
  private collectAttachments(act: Record<string, any>): { url: string; name: string }[] {
    const out: { url: string; name: string }[] = [];
    const raw =
      act.attachment ??
      act.attachments ??
      act.document_url ??
      act.documentUrl ??
      act.file_url ??
      null;
    const push = (v: any) => {
      if (typeof v === 'string' && v.trim() && v.trim().toLowerCase() !== 'null') {
        const clean = v.trim();
        const fileName = decodeURIComponent(
          clean.split('?')[0].split('#')[0].split('/').pop() || 'file',
        );
        out.push({ url: clean, name: fileName });
      } else if (v && typeof v === 'object') {
        const u = String(v.document_url || v.url || v.attachment || '').trim();
        if (u) {
          out.push({
            url: u,
            name: String(
              v.name ||
                decodeURIComponent(u.split('?')[0].split('/').pop() || 'file'),
            ),
          });
        }
      }
    };
    if (Array.isArray(raw)) raw.forEach(push);
    else if (raw) push(raw);
    return out;
  }

  private detectDocsInActivities(acts: Record<string, any>[]): DocFlag {
    const flag: DocFlag = {
      cam: false,
      cibil: false,
      checkedAt: new Date().toISOString(),
      activities: acts.length,
    };
    for (const act of acts) {
      for (const att of this.collectAttachments(act)) {
        const ext = (att.name.split('.').pop() || '').toLowerCase().trim();
        if (!flag.cibil && CIBIL_EXTENSIONS.includes(ext)) {
          flag.cibil = true;
          flag.cibilVia = att.name;
        }
        if (!flag.cam && CAM_EXTENSIONS.includes(ext)) {
          flag.cam = true;
          flag.camVia = att.name;
        }
      }
      if (flag.cam && flag.cibil) break;
    }
    return flag;
  }

  private async scanOneTicket(ticketId: string) {
    const url = `${F2_TICKET_ACTIVITIES_BASE_URL}/${encodeURIComponent(ticketId)}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(url, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(25000),
        });
        if (res.status === 404) {
          this.docFlags.set(ticketId, {
            cam: false,
            cibil: false,
            checkedAt: new Date().toISOString(),
            activities: 0,
          });
          return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const payload: any = await res.json();
        const acts: Record<string, any>[] = Array.isArray(payload?.data)
          ? payload.data
          : Array.isArray(payload?.activities)
            ? payload.activities
            : [];
        this.docFlags.set(ticketId, this.detectDocsInActivities(acts));
        return;
      } catch {
        if (attempt === 1) {
          this.docScan.failed += 1;
          return;
        }
        await new Promise((r) => setTimeout(r, 600));
      }
    }
  }

  getDocFlagsStatus() {
    const flags: Record<string, number> = {};
    this.docFlags.forEach((v, k) => {
      flags[k] = (v.cam ? 1 : 0) | (v.cibil ? 2 : 0);
    });
    return {
      success: true,
      flags,
      scan: {
        running: this.docScan.running,
        total: this.docScan.total,
        done: this.docScan.done,
        failed: this.docScan.failed,
        startedAt: this.docScan.startedAt,
        finishedAt: this.docScan.finishedAt,
      },
    };
  }

  startDocScan(body: { ticketIds?: any[]; force?: boolean }) {
    if (this.docScan.running) {
      return { alreadyRunning: true, ...this.getDocFlagsStatus() };
    }
    const now = Date.now();
    const rawIds: string[] = Array.isArray(body?.ticketIds)
      ? body.ticketIds.map((x) => String(x || '').trim()).filter(Boolean)
      : this.memorySession.records
          .map((r) => String(r.ticketId || '').trim())
          .filter(Boolean);

    const queue = rawIds.filter((id) => {
      if (body?.force) return true;
      const ex = this.docFlags.get(id);
      if (!ex) return true;
      if (ex.cam && ex.cibil) return false;
      return now - Date.parse(ex.checkedAt || '') > DOC_RESCAN_AFTER_MS;
    });

    this.docScan = {
      running: queue.length > 0,
      total: queue.length,
      done: 0,
      failed: 0,
      startedAt: new Date().toISOString(),
      finishedAt: queue.length === 0 ? new Date().toISOString() : null,
      queue: [...queue],
    };

    if (queue.length > 0) {
      void (async () => {
        let sinceSave = 0;
        const worker = async () => {
          while (this.docScan.queue.length > 0 && this.docScan.running) {
            const id = this.docScan.queue.shift();
            if (!id) break;
            await this.scanOneTicket(id);
            this.docScan.done += 1;
            if (++sinceSave >= 25) {
              sinceSave = 0;
              this.saveDocFlags();
            }
          }
        };
        try {
          await Promise.all(
            Array.from({ length: DOC_SCAN_CONCURRENCY }, worker),
          );
        } finally {
          this.saveDocFlags();
          this.docScan.running = false;
          this.docScan.finishedAt = new Date().toISOString();
        }
      })();
    }

    return this.getDocFlagsStatus();
  }

  stopDocScan() {
    this.docScan.queue = [];
    this.docScan.running = false;
    this.docScan.finishedAt = new Date().toISOString();
    this.saveDocFlags();
    return this.getDocFlagsStatus();
  }

  private titleCase(v: any): string {
    const str = String(v ?? '').trim();
    if (!str || str.toLowerCase() === 'null') return '';
    return str.toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase());
  }

  buildDocReportBuffer(ticketIds?: any[]): Buffer {
    const wanted = Array.isArray(ticketIds)
      ? new Set(ticketIds.map((x) => String(x ?? '').trim()))
      : null;
    const records = (this.memorySession.records || [])
      .filter((r) => !wanted || wanted.has(String(r.ticketId ?? '').trim()))
      .sort((a, b) => (Number(b.ticketId) || 0) - (Number(a.ticketId) || 0));

    const buckets: Record<string, any[]> = {
      all: [],
      hasCam: [],
      hasCibil: [],
      both: [],
      camOnly: [],
      cibilOnly: [],
      neither: [],
      unscanned: [],
    };
    for (const r of records) {
      const id = String(r.ticketId ?? '').trim();
      const f = this.docFlags.get(id);
      const row = {
        'Ticket ID': r.ticketId ?? '',
        'Customer Name': this.titleCase(r.customerName),
        Phone: String(r.customerContact ?? '').replace(/\D/g, '').slice(-10),
        Email: String(r.customerEmail ?? '').trim(),
        Status: this.titleCase(r.ticketStatus || r.loanStatus || 'Active'),
        Provider: String(
          r.standardizedProvider || r.applicationProvider || r.provider || '',
        ),
        'Loan Category': this.titleCase(r.loanCategory),
        'Loan Type': this.titleCase(r.loanType),
        Amount: r.applicationAmount ?? '',
        'Created At': String(r.createdAt || r.applicationDate || '').slice(0, 10),
        'CAM (Excel)': !f ? 'Not scanned' : f.cam ? 'Available' : 'Unavailable',
        'CIBIL (PDF)': !f ? 'Not scanned' : f.cibil ? 'Available' : 'Unavailable',
        'CAM File': f?.camVia ?? '',
        'CIBIL File': f?.cibilVia ?? '',
      };
      buckets.all.push(row);
      if (!f) {
        buckets.unscanned.push(row);
        continue;
      }
      if (f.cam) buckets.hasCam.push(row);
      if (f.cibil) buckets.hasCibil.push(row);
      if (f.cam && f.cibil) buckets.both.push(row);
      else if (f.cam) buckets.camOnly.push(row);
      else if (f.cibil) buckets.cibilOnly.push(row);
      else buckets.neither.push(row);
    }

    const wb = xlsxUtils.book_new();
    const defs: [string, string][] = [
      ['All Tickets', 'all'],
      ['Has CAM', 'hasCam'],
      ['Has CIBIL', 'hasCibil'],
      ['Both CAM + CIBIL', 'both'],
      ['CAM Only', 'camOnly'],
      ['CIBIL Only', 'cibilOnly'],
      ['Both Unavailable', 'neither'],
      ['Not Scanned', 'unscanned'],
    ];
    xlsxUtils.book_append_sheet(
      wb,
      xlsxUtils.json_to_sheet(
        defs.map(([label, key]) => ({
          Category: label,
          Tickets: buckets[key].length,
        })),
      ),
      'Summary',
    );
    for (const [sheetName, key] of defs) {
      xlsxUtils.book_append_sheet(
        wb,
        xlsxUtils.json_to_sheet(buckets[key]),
        sheetName.slice(0, 31),
      );
    }
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  }

  // ---- Doc ZIP background job ----
  getDocZipStatus() {
    if (!this.docZipJob) return null;
    const { cancelRequested: _c, filePath: _fp, ...pub } = this.docZipJob;
    void _c;
    void _fp;
    return pub;
  }

  async startDocZip(body: {
    startDate?: string;
    endDate?: string;
    include?: string;
  }) {
    if (this.docZipJob?.status === 'running') {
      throw new ConflictException(
        'A CIBIL & CAM download is already being prepared.',
      );
    }
    const startDate = String(body?.startDate || '').trim();
    const endDate = String(body?.endDate || '').trim();
    const include =
      body?.include === 'cibil' || body?.include === 'cam'
        ? body.include
        : 'both';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      throw new BadRequestException('Choose valid From and To dates.');
    }
    await this.ensureTicketsLoaded();
    const records = (this.memorySession.records || [])
      .filter((r) => {
        const d = this.extractRecordDateYMD(r);
        return !!d && d >= startDate && d <= endDate && String(r.ticketId ?? '').trim() !== '';
      })
      .sort((a, b) => (Number(b.ticketId) || 0) - (Number(a.ticketId) || 0));
    if (records.length === 0) {
      throw new NotFoundException(
        `No tickets found between ${startDate} and ${endDate}.`,
      );
    }

    fs.mkdirSync(DOC_ZIP_DIR, { recursive: true });
    const id = `zip_${Date.now()}`;
    const label = include === 'both' ? 'CIBIL_CAM' : include.toUpperCase();
    const fileName = `F2_${label}_${startDate}_to_${endDate}.zip`;
    const filePath = path.join(DOC_ZIP_DIR, `${id}.zip`);
    this.docZipJob = {
      id,
      status: 'running',
      startDate,
      endDate,
      include,
      totalTickets: records.length,
      doneTickets: 0,
      ticketsWithFiles: 0,
      cibilFiles: 0,
      camFiles: 0,
      failedFiles: 0,
      failedTickets: 0,
      bytes: 0,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null,
      fileName,
      filePath,
      cancelRequested: false,
    };

    void (async () => {
      const job = this.docZipJob;
      try {
        const zipEntries: ZipEntryInput[] = [];
        const indexRows: any[] = [];
        for (const t of records) {
          if (job.cancelRequested) {
            job.status = 'cancelled';
            return;
          }
          const tid = String(t.ticketId || '').trim();
          const custName = String(t.customerName || 'Customer')
            .replace(/[^a-zA-Z0-9 _-]/g, '')
            .trim()
            .slice(0, 40);
          let hasAny = false;
          try {
            const actRes = await this.getTicketActivities(tid);
            for (const act of actRes.activities || []) {
              for (const att of this.collectAttachments(act)) {
                const ext = (att.name.split('.').pop() || '').toLowerCase();
                const isPdf = CIBIL_EXTENSIONS.includes(ext);
                const isCam = CAM_EXTENSIONS.includes(ext);
                if (
                  (isPdf && (include === 'both' || include === 'cibil')) ||
                  (isCam && (include === 'both' || include === 'cam'))
                ) {
                  try {
                    const dl = await fetch(att.url, {
                      signal: AbortSignal.timeout(30000),
                    });
                    if (dl.ok) {
                      const data = Buffer.from(await dl.arrayBuffer());
                      const prefix = isPdf ? 'CIBIL' : 'CAM';
                      zipEntries.push({
                        name: `${tid} - ${custName}/${prefix} - ${att.name}`,
                        data,
                      });
                      hasAny = true;
                      if (isPdf) job.cibilFiles++;
                      else job.camFiles++;
                    } else {
                      job.failedFiles++;
                    }
                  } catch {
                    job.failedFiles++;
                  }
                }
              }
            }
          } catch {
            job.failedTickets++;
          }
          if (hasAny) job.ticketsWithFiles++;
          indexRows.push({
            'Ticket ID': tid,
            'Customer Name': custName,
            Phone: t.customerContact || '',
            'Has Files': hasAny ? 'Yes' : 'No',
          });
          job.doneTickets++;
        }
        const idxWb = xlsxUtils.book_new();
        xlsxUtils.book_append_sheet(
          idxWb,
          xlsxUtils.json_to_sheet(indexRows),
          'Index',
        );
        zipEntries.push({
          name: '_Index.xlsx',
          data: XLSX.write(idxWb, { type: 'buffer', bookType: 'xlsx' }),
        });
        const zipBuf = buildZipBuffer(zipEntries);
        fs.writeFileSync(job.filePath, zipBuf);
        job.bytes = zipBuf.length;
        job.status = 'done';
      } catch (err: any) {
        job.status = 'failed';
        job.error = err?.message || 'Failed to build ZIP';
      } finally {
        job.finishedAt = new Date().toISOString();
      }
    })();

    return { success: true, job: this.getDocZipStatus() };
  }

  cancelDocZip() {
    if (this.docZipJob?.status === 'running') {
      this.docZipJob.cancelRequested = true;
    }
    return { success: true, job: this.getDocZipStatus() };
  }

  getDocZipDownloadFile(jobId?: string) {
    const job = this.docZipJob;
    if (
      !job ||
      job.status !== 'done' ||
      (jobId && jobId !== job.id) ||
      !fs.existsSync(job.filePath)
    ) {
      throw new NotFoundException(
        'This ZIP is no longer available. Prepare it again.',
      );
    }
    return { filePath: job.filePath, fileName: job.fileName };
  }

  // ---- Duplicates Finder ----
  private parseDupFields(raw: any): DupField[] {
    const list = Array.isArray(raw)
      ? raw.map(String)
      : typeof raw === 'string' && raw.trim()
        ? raw.split(',')
        : [];
    const picked = ALL_DUP_FIELDS.filter((f) =>
      list.map((x) => x.trim().toLowerCase()).includes(f),
    );
    if (picked.length === 0) return [...ALL_DUP_FIELDS];
    if (!picked.includes('name') && !picked.includes('phone')) {
      throw new BadRequestException('Choose Name or Phone (or both).');
    }
    return picked;
  }

  async findDuplicates(src: any) {
    const fields = this.parseDupFields(src?.fields);
    const startDate = String(src?.startDate || '').trim();
    const endDate = String(src?.endDate || '').trim();
    const includeOutside =
      src?.includeOutside === true ||
      src?.includeOutside === 'true' ||
      src?.includeOutside === '1';

    await this.ensureTicketsLoaded();
    if (!this.memorySession.records.length) {
      throw new ConflictException(
        'No tickets loaded yet. Sync tickets from OMS first.',
      );
    }

    const all = this.memorySession.records;
    const hasDates = Boolean(startDate || endDate);
    const inRange = (r: any) => {
      if (!hasDates) return true;
      const ymd = this.extractRecordDateYMD(r);
      if (!ymd) return true;
      if (startDate && ymd < startDate) return false;
      if (endDate && ymd > endDate) return false;
      return true;
    };
    const rangeSet = new Set(all.filter(inRange));
    const recs =
      hasDates && !includeOutside ? all.filter((r) => rangeSet.has(r)) : all;

    const buckets = new Map<string, any[]>();
    let skipped = 0;
    for (const r of recs) {
      const parts: string[] = [];
      let ok = true;
      for (const f of fields) {
        const v =
          f === 'name'
            ? String(r.customerName || '')
                .toLowerCase()
                .replace(/[^a-z0-9\s]/g, ' ')
                .replace(/\s+/g, ' ')
                .trim()
            : f === 'phone'
              ? String(r.customerContact || '').replace(/\D/g, '').slice(-10)
              : String(
                  r.standardizedProvider ||
                    standardizeProvider(r.applicationProvider ?? r.provider),
                )
                  .trim()
                  .toLowerCase();
        if (!v || (f === 'phone' && v.length !== 10)) {
          ok = false;
          break;
        }
        parts.push(v);
      }
      if (!ok) {
        skipped++;
        continue;
      }
      const key = parts.join('|');
      const arr = buckets.get(key) || [];
      arr.push(r);
      buckets.set(key, arr);
    }

    const groups: any[] = [];
    for (const arr of buckets.values()) {
      if (arr.length < 2) continue;
      if (hasDates && includeOutside && !arr.some((r) => rangeSet.has(r))) {
        continue;
      }
      const rows = arr.map((r) => {
        const tid = String(r.ticketId ?? '').trim();
        const f = this.docFlags.get(tid);
        return {
          ticketId: Number(tid) || tid,
          formattedTicketId: `F2FIN-${tid}`,
          isMain: false,
          inRange: rangeSet.has(r),
          cam: f ? (f.cam ? 'yes' : 'no') : 'unchecked',
          cibil: f ? (f.cibil ? 'yes' : 'no') : 'unchecked',
          camFile: f?.camVia || '',
          cibilFile: f?.cibilVia || '',
          customerName: this.titleCase(r.customerName),
          phone: String(r.customerContact ?? '').replace(/\D/g, '').slice(-10),
          email: String(r.customerEmail ?? '').trim(),
          lender: String(
            r.standardizedProvider ||
              standardizeProvider(r.applicationProvider ?? r.provider),
          ),
          provider: String(r.applicationProvider ?? r.provider ?? '').trim(),
          status: this.titleCase(r.ticketStatus || r.loanStatus || 'Active'),
          loanCategory: this.titleCase(r.loanCategory),
          loanType: this.titleCase(r.loanType),
          amount: r.applicationAmount ?? '',
          createdAt: String(r.createdAt || r.applicationDate || '').slice(0, 10),
        };
      });

      const docScore = (t: any) =>
        (t.cam === 'yes' ? 1 : 0) + (t.cibil === 'yes' ? 1 : 0);
      const sorted = [...rows].sort(
        (a, b) =>
          docScore(b) - docScore(a) ||
          a.createdAt.localeCompare(b.createdAt) ||
          (Number(a.ticketId) || 0) - (Number(b.ticketId) || 0),
      );
      sorted[0].isMain = true;
      const main = sorted[0];
      const docTickets = rows.filter((t) => docScore(t) > 0).length;
      const uncheckedCount = rows.filter((t) => t.cam === 'unchecked').length;
      let mainDocs = 'none';
      let mainReason = 'Oldest ticket (no CAM/CIBIL found)';
      if (main.cam === 'yes' && main.cibil === 'yes') {
        mainDocs = 'both';
        mainReason = 'Has both CAM and CIBIL';
      } else if (main.cam === 'yes') {
        mainDocs = 'cam';
        mainReason = 'Has CAM';
      } else if (main.cibil === 'yes') {
        mainDocs = 'cibil';
        mainReason = 'Has CIBIL';
      } else if (uncheckedCount > 0) {
        mainDocs = 'unchecked';
        mainReason = 'Oldest ticket (docs not scanned yet)';
      }

      groups.push({
        id: 0,
        name: rows[0].customerName,
        lender: rows[0].lender,
        phone: rows[0].phone,
        count: rows.length,
        mainTicketId: main.ticketId,
        mainFormattedId: main.formattedTicketId,
        mainDocs,
        mainReason,
        docTickets,
        uncheckedCount,
        tickets: sorted,
      });
    }

    groups.sort((a, b) => b.count - a.count);
    groups.forEach((g, i) => (g.id = i + 1));
    const ticketsInGroups = groups.reduce((s, g) => s + g.count, 0);

    return {
      success: true,
      fields,
      dateRange: { startDate, endDate, includeOutside },
      loadedRange: {
        start: this.memorySession.appliedStartDate,
        end: this.memorySession.appliedEndDate,
      },
      fetchedAt: this.memorySession.fetchedAt,
      summary: {
        totalTickets: recs.length,
        checkedTickets: recs.length - skipped,
        skippedTickets: skipped,
        duplicateGroups: groups.length,
        ticketsInGroups,
        repeatTickets: ticketsInGroups - groups.length,
        largestGroup: groups[0]?.count || 0,
        groupsMainHasDocs: groups.filter((g) =>
          ['both', 'cam', 'cibil'].includes(g.mainDocs),
        ).length,
        groupsNoDocs: groups.filter((g) => g.mainDocs === 'none').length,
        groupsDocsUnchecked: groups.filter((g) => g.mainDocs === 'unchecked')
          .length,
        groupsManyWithDocs: groups.filter((g) => g.docTickets > 1).length,
        ticketsDocsUnchecked: groups.reduce((s, g) => s + g.uncheckedCount, 0),
      },
      groups,
    };
  }

  async exportDuplicatesBuffer(body: any): Promise<Buffer> {
    const data = await this.findDuplicates(body);
    const wb = xlsxUtils.book_new();
    const gRows = data.groups.map((g) => ({
      Group: g.id,
      'Customer Name': g.name,
      Lender: g.lender,
      Phone: g.phone,
      Tickets: g.count,
      'Main Ticket': g.mainFormattedId,
      'Main Docs': g.mainDocs,
      Reason: g.mainReason,
    }));
    const tRows: any[] = [];
    for (const g of data.groups) {
      for (const t of g.tickets) {
        tRows.push({
          Group: g.id,
          Role: t.isMain ? 'Main ticket' : 'Repeat',
          'Ticket ID': t.ticketId,
          'Customer Name': t.customerName,
          Phone: t.phone,
          Lender: t.lender,
          Status: t.status,
          Amount: t.amount,
          'Created At': t.createdAt,
          CAM: t.cam,
          CIBIL: t.cibil,
        });
      }
    }
    xlsxUtils.book_append_sheet(
      wb,
      xlsxUtils.json_to_sheet(gRows),
      'Duplicate Groups',
    );
    xlsxUtils.book_append_sheet(
      wb,
      xlsxUtils.json_to_sheet(tRows),
      'Duplicate Tickets',
    );
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  }
}
