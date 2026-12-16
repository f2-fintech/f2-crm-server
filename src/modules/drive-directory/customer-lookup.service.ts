import {
  Injectable,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import * as crypto from 'crypto';
import * as XLSXNamespace from 'xlsx';
import {
  MisConnectedSheet,
  MisConnectedSheetDocument,
  MisRow,
  MisRowDocument,
  MisRecordCheck,
  MisRecordCheckDocument,
  MisRecordRemark,
  MisRecordRemarkDocument,
} from './schemas/mis-suite.schemas';
import {
  DriveDirRow,
  DriveDirRowDocument,
} from './schemas/drive-directory.schemas';
import { F2TicketsService } from './f2-tickets.service';
import {
  normalizePhone,
  normalizeName,
  normalizePan,
  extractSafeCellValue,
  formatExcelDateValue,
  analyzeRowSegment,
} from './utils/normalizer';
import {
  getPriorityRules,
  evaluateSingleRecordPriority,
  formatTeamXSheetName,
} from './utils/priority';

const XLSX: any = (XLSXNamespace as any).default || XLSXNamespace;
const xlsxUtils: any = XLSX.utils || (XLSXNamespace as any).utils;

const BAD_VALS = new Set([
  '-',
  '--',
  'n/a',
  'na',
  'null',
  'none',
  'nil',
  'undefined',
  '#n/a',
  '#value!',
  '#ref!',
]);

function isValidEntry(str: string): boolean {
  if (!str) return false;
  return !BAD_VALS.has(str.toLowerCase());
}

function escapeRegex(val: string): string {
  return val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

@Injectable()
export class CustomerLookupService {
  constructor(
    @InjectModel(MisConnectedSheet.name)
    private readonly sheetModel: Model<MisConnectedSheetDocument>,
    @InjectModel(MisRow.name)
    private readonly misRowModel: Model<MisRowDocument>,
    @InjectModel(DriveDirRow.name)
    private readonly dirRowModel: Model<DriveDirRowDocument>,
    @InjectModel(MisRecordCheck.name)
    private readonly checkModel: Model<MisRecordCheckDocument>,
    @InjectModel(MisRecordRemark.name)
    private readonly remarkModel: Model<MisRecordRemarkDocument>,
    private readonly f2TicketsService: F2TicketsService,
  ) {}

  private extractVal(
    rawJson: Record<string, any>,
    patterns: RegExp[],
    excludeKeyPattern?: RegExp,
  ): string {
    for (const pat of patterns) {
      for (const [k, v] of Object.entries(rawJson || {})) {
        if (v === null || v === undefined) continue;
        const str = String(v).trim();
        if (!isValidEntry(str)) continue;
        const rawKey = k.trim();
        const cleanedKey = rawKey.replace(/[_\-./()\s]+/g, ' ').trim();
        if (
          excludeKeyPattern &&
          (excludeKeyPattern.test(rawKey) || excludeKeyPattern.test(cleanedKey))
        ) {
          continue;
        }
        if (pat.test(rawKey) || pat.test(cleanedKey)) return str;
      }
    }
    return '';
  }

  private enrichRecord(
    doc: any,
    isDriveRecord: boolean,
    sheetRankMap: Map<string, number>,
    checksMap: Record<string, any[]>,
    remarksMap: Record<string, any[]>,
  ) {
    const id = doc._id.toString();
    const rawJson: Record<string, any> = {};
    for (const [k, v] of Object.entries(doc.rawRow || {})) {
      rawJson[k] = extractSafeCellValue(v, k);
    }

    let aadhar = this.extractVal(rawJson, [
      /^(aadhar|aadhaar|uid|aadhar no|aadhaar no|aadhar number|aadhaar number|aadhar card|aadhaar card)$/i,
      /\b(aadhar|aadhaar|uid)\b/i,
    ]);
    if (aadhar && /^\d+(?:\.\d+)?[eE]\+?\d+$/.test(aadhar)) {
      const n = Number(aadhar);
      if (!isNaN(n)) aadhar = Math.round(n).toString();
    }

    const pan =
      (isValidEntry(doc.pan || '') ? doc.pan : '') ||
      this.extractVal(rawJson, [
        /^(pan|pan no|pan number|applicant 1 pan|customer pan|pancard|pan card)$/i,
        /\b(pan|pancard)\b/i,
      ]);

    const phone =
      (isValidEntry(doc.normPhone || '') ? doc.normPhone : '') ||
      (isValidEntry(doc.phoneRaw || '') ? doc.phoneRaw : '') ||
      this.extractVal(
        rawJson,
        [
          /^(phone number|mobile no|mobile number|contact no|contact number|phone|mobile|contact|number 1|phone 1|calling number|applicant 1 mobile)$/i,
          /\b(phone|mobile|contact)\b/i,
        ],
        /banker|alternate|secondary|office|ref/i,
      );

    const lenderName =
      this.extractVal(
        rawJson,
        [
          /^(lender|lender name|bank|bank name|financier|nbfc|partner|login bank)$/i,
          /\b(lender|bank name|financier|nbfc)\b/i,
        ],
        /banker/i,
      ) || (isValidEntry(doc.lender || '') ? doc.lender : '');

    const manager = this.extractVal(rawJson, [
      /^(manager|reporting manager|sales manager|sm|branch manager|manager name|asm|rsm)$/i,
      /\bmanager\b/i,
    ]);
    const teamLeader = this.extractVal(rawJson, [
      /^(tl name|team leader|team lead|tl|team leader name)$/i,
      /\b(tl name|team leader|team lead)\b/i,
    ]);
    const loggedBy = this.extractVal(rawJson, [
      /^(emp name|employee name|case logged by|logged by|executive|agent name|caller name|cre name|telecaller)$/i,
      /^(login poc|poc|sourced by|dsa)$/i,
    ]);
    const loginPoc = this.extractVal(rawJson, [/^(login poc|poc|sourced by|dsa)$/i]);

    const fmtDate = (val: any) => {
      if (!val) return '';
      const f = formatExcelDateValue(val, true);
      return isValidEntry(f) ? f : '';
    };

    const rawLogin = this.extractVal(
      rawJson,
      [
        /^(case created date|case creat date|case create date|case creation date|created date|create date)$/i,
        /^(login date|actual login time|login time|application date|application_date|app date|filing date|date logged|logged date)$/i,
        /\b(case\s*creat(e|ed)?\s*date|login\s*date)\b/i,
      ],
      /approv|disburs|update|ageing|payment|cashback|poc/i,
    );
    const loginDate = fmtDate(rawLogin) || (isValidEntry(rawLogin) ? rawLogin : '');

    const rawApproval = this.extractVal(
      rawJson,
      [
        /^(approval date|approved date|approval\/reject date|sanction date|date of approval)$/i,
        /\b(approval\s*date|approved\s*date)\b/i,
      ],
      /disburs|creat|login|update|ageing|payment|cashback|amount|amt|status/i,
    );
    const approvalDate =
      fmtDate(rawApproval) || (isValidEntry(rawApproval) ? rawApproval : '');

    const rawDisbursed = this.extractVal(
      rawJson,
      [
        /^(disbursed date|disbursal date|disbursement date|date of disbursement|disbursed dt|disb date)$/i,
        /\b(disburs(ed|al|ement)?\s*(date|dt))\b/i,
      ],
      /approv|creat|login|update|ageing|payment|cashback|amount|amt|status|banker/i,
    );
    const disbursedDate =
      fmtDate(rawDisbursed) || (isValidEntry(rawDisbursed) ? rawDisbursed : '');

    const ticketId = this.extractVal(rawJson, [
      /^(ticket id|ticket no|ticket|lead id|application id|app id|ref id|reference id)$/i,
    ]);
    const lanNo = this.extractVal(rawJson, [
      /^(lan|lan no|lan number|loan account|account no|loan no|agreement no)$/i,
    ]);
    const cibilScore = this.extractVal(rawJson, [
      /^(cibil|cibil score|credit score|score)$/i,
    ]);
    const loanAmount =
      this.extractVal(
        rawJson,
        [
          /^(loan amount|loan amt|net loan amount|sanctioned amount|disbursed amount|amount|req amount|requested amount)$/i,
        ],
        /emi|tenure|rate|roi|cashback/i,
      ) || (isValidEntry(doc.loanAmount || '') ? doc.loanAmount : '');
    const city =
      this.extractVal(rawJson, [/^(city|location|town|district)$/i]) ||
      (isValidEntry(doc.city || '') ? doc.city : '');
    const state =
      this.extractVal(rawJson, [/^(state|location state|region)$/i]) ||
      (isValidEntry(doc.state || '') ? doc.state : '');
    const branch = this.extractVal(rawJson, [/^(branch|branch name|office)$/i]);
    const loanType = this.extractVal(rawJson, [
      /^(loan type|product|scheme|loan scheme)$/i,
    ]);
    const loanCategory = this.extractVal(rawJson, [
      /^(loan category|category|segment)$/i,
    ]);
    const status =
      this.extractVal(rawJson, [
        /^(status|case status|current status|stage|final status|loan status)$/i,
      ]) ||
      (isValidEntry(doc.statusVal || '') ? doc.statusVal : '') ||
      'Active';
    const opsRemarks = this.extractVal(rawJson, [
      /^(ops remarks|ops remark|operation remarks|remarks|remark)$/i,
    ]);
    const creditRemarks = this.extractVal(rawJson, [
      /^(credit remarks|credit remark)$/i,
    ]);
    const bankerName = this.extractVal(rawJson, [/^(banker name|banker)$/i]);
    const bankerPhone = this.extractVal(rawJson, [
      /^(banker phone|banker phone no|banker mobile|banker contact)$/i,
    ]);
    const bankerEmail = this.extractVal(rawJson, [
      /^(banker mail|banker mail id|banker email|banker email id)$/i,
    ]);

    const fileId = doc.sheetId || doc.fileId || '';
    const fileName =
      fileId === 'mis_master_mis'
        ? 'MASTER MIS'
        : doc.fileName || doc.sheetName || 'MIS Sheet';
    const rawSheet = doc.sheetName || 'Sheet1';
    let formattedSheet = rawSheet;
    if (isDriveRecord) {
      const seg = analyzeRowSegment(
        fileName,
        rawSheet,
        rawJson,
        doc.folderPath || '',
      );
      const tx = formatTeamXSheetName(
        rawSheet,
        fileName,
        doc.folderPath || '',
        rawJson,
      );
      if (seg.sheetLabel && seg.sheetLabel !== fileName) {
        formattedSheet = seg.sheetLabel;
      } else if (tx) {
        formattedSheet = tx;
      }
    }

    const checks = checksMap[id] || [];
    const remarks = remarksMap[id] || [];
    const rank = isDriveRecord
      ? 999
      : sheetRankMap.get(fileId) ?? (fileId === 'mis_master_mis' ? 1 : 999);

    return {
      id,
      formattedId: `REC-${id.slice(-6).toUpperCase()}`,
      customerName: doc.customerName || 'Applicant',
      doctorName: doc.customerName || '',
      phoneNumber: phone,
      panNumber: pan,
      aadharNumber: aadhar,
      lenderName,
      manager,
      teamLeader,
      loggedBy,
      loginPoc,
      loginDate,
      dateLogged: loginDate,
      rowNum: doc.rowNum || 0,
      ticketId,
      lanNo,
      cibilScore,
      loanAmount,
      branch,
      city,
      state,
      loanType,
      loanCategory,
      status,
      approvalDate,
      disbursedDate,
      opsRemarks,
      creditRemarks,
      bankerName,
      bankerPhone,
      bankerEmail,
      checkCount: checks.length,
      checkHistory: checks,
      remarks,
      fileName,
      folderPath: doc.folderPath || (isDriveRecord ? 'Root' : 'Google Sheets MIS'),
      sheetName: formattedSheet,
      rawSheetName: rawSheet,
      sourceId: doc.sourceId || (isDriveRecord ? 'drive' : 'mis_sheet'),
      fileId,
      isDriveRecord,
      rawRowJson: rawJson,
      misPriorityRank: rank,
    };
  }

  async searchRecords(field = 'all', q = '') {
    const query = String(q || '').trim();
    if (!query) {
      return {
        searchField: field,
        searchQuery: '',
        records: [],
        variantDetails: {
          distinctPanCount: 0,
          distinctAadharCount: 0,
          isMultiRecord: false,
        },
      };
    }

    const cleanDigits = query.replace(/\D/g, '');
    const cleanAlpha = query.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
    const esc = escapeRegex(query);

    let filter: any = {};
    if (field === 'phone') {
      const p10 =
        cleanDigits.length >= 10 ? cleanDigits.slice(-10) : cleanDigits;
      if (p10.length === 10) {
        filter = { $or: [{ normPhone: p10 }, { secondaryPhone: p10 }] };
      } else {
        const ep = escapeRegex(p10);
        filter = {
          $or: [
            { normPhone: { $regex: ep, $options: 'i' } },
            { phoneRaw: { $regex: ep, $options: 'i' } },
          ],
        };
      }
    } else if (field === 'pan') {
      const ep = escapeRegex(cleanAlpha);
      filter =
        cleanAlpha.length === 10
          ? { pan: cleanAlpha }
          : {
              $or: [
                { pan: { $regex: ep, $options: 'i' } },
                { searchText: { $regex: ep, $options: 'i' } },
              ],
            };
    } else if (field === 'aadhar') {
      const ed = escapeRegex(cleanDigits || query);
      filter = {
        $or: [
          { aadhar: { $regex: ed, $options: 'i' } },
          { searchText: { $regex: ed, $options: 'i' } },
        ],
      };
    } else {
      const ed = escapeRegex(cleanDigits || query);
      const ea = escapeRegex(cleanAlpha || query);
      filter = {
        $or: [
          { normPhone: { $regex: ed, $options: 'i' } },
          { secondaryPhone: { $regex: ed, $options: 'i' } },
          { pan: { $regex: ea, $options: 'i' } },
          { customerName: { $regex: esc, $options: 'i' } },
          { searchText: { $regex: esc, $options: 'i' } },
        ],
      };
    }

    const [misDocs, totalMisInDb, sheetsList] = await Promise.all([
      this.misRowModel.find(filter).limit(50).lean(),
      this.misRowModel.countDocuments(),
      this.sheetModel.find().select('sheetId priorityRank').lean(),
    ]);

    const isNumericLookup =
      field === 'phone' ||
      field === 'aadhar' ||
      (field === 'all' && /^[\d\s+\-]+$/.test(query) && cleanDigits.length >= 6);

    if (isNumericLookup && totalMisInDb > 0 && misDocs.length === 0) {
      return {
        searchField: field,
        searchQuery: query,
        records: [],
        notInMis: true,
        variantDetails: {
          distinctPanCount: 0,
          distinctAadharCount: 0,
          isMultiRecord: false,
        },
      };
    }

    const dirFilter: any =
      field === 'phone' && cleanDigits.length >= 10
        ? { normPhone: cleanDigits.slice(-10) }
        : field === 'pan' && cleanAlpha.length === 10
          ? { pan: cleanAlpha }
          : {
              $or: [
                ...(cleanDigits.length >= 6
                  ? [{ normPhone: { $regex: escapeRegex(cleanDigits.slice(-10)) } }]
                  : []),
                { pan: { $regex: escapeRegex(cleanAlpha || query), $options: 'i' } },
                { customerName: { $regex: esc, $options: 'i' } },
                { searchText: { $regex: esc, $options: 'i' } },
              ],
            };
    const dirDocs = await this.dirRowModel.find(dirFilter).limit(40).lean();

    const allIds = [
      ...misDocs.map((d: any) => d._id.toString()),
      ...dirDocs.map((d: any) => d._id.toString()),
    ];
    const [checksDocs, remarksDocs] = allIds.length
      ? await Promise.all([
          this.checkModel
            .find({ recordKey: { $in: allIds } })
            .sort({ createdAt: -1 })
            .lean(),
          this.remarkModel
            .find({ recordKey: { $in: allIds } })
            .sort({ createdAt: -1 })
            .lean(),
        ])
      : [[], []];

    const checksMap: Record<string, any[]> = {};
    for (const c of checksDocs as any[]) {
      (checksMap[c.recordKey] ||= []).push({
        id: c._id.toString(),
        adminName: c.adminName,
        timestamp: c.timestamp,
      });
    }
    const remarksMap: Record<string, any[]> = {};
    for (const r of remarksDocs as any[]) {
      (remarksMap[r.recordKey] ||= []).push({
        id: r.remarkId,
        recordId: r.recordKey,
        text: r.text,
        author: r.author,
        authorName: r.authorName,
        createdAt: r.createdAt,
      });
    }

    const sheetRankMap = new Map<string, number>();
    for (const s of sheetsList) {
      sheetRankMap.set(s.sheetId, s.priorityRank || 999);
    }

    const misRecords = misDocs.map((d) =>
      this.enrichRecord(d, false, sheetRankMap, checksMap, remarksMap),
    );
    const driveRecords = dirDocs.map((d) =>
      this.enrichRecord(d, true, sheetRankMap, checksMap, remarksMap),
    );

    misRecords.sort((a, b) => (a.misPriorityRank || 999) - (b.misPriorityRank || 999));

    const groupMap = new Map<string, any[]>();
    for (const r of misRecords) {
      const p10 = String(r.phoneNumber || '').replace(/\D/g, '').slice(-10);
      const gk = p10 || r.panNumber || `id_${r.id}`;
      const arr = groupMap.get(gk) || [];
      arr.push(r);
      groupMap.set(gk, arr);
    }
    for (const grp of groupMap.values()) {
      const primary = grp[0];
      primary.isHighestPriority = true;
      if (grp.length > 1) {
        primary.chosenPriorityReason = `Selected as primary record from "${primary.fileName}" (Priority #${primary.misPriorityRank}) over ${grp.length - 1} other MIS workbook(s).`;
        primary.otherMisMatches = grp.slice(1).map((o) => ({
          id: o.id,
          fileName: o.fileName,
          sheetName: o.sheetName,
          priorityRank: o.misPriorityRank,
          rowNum: o.rowNum,
          lenderName: o.lenderName,
          status: o.status,
          loginDate: o.loginDate,
        }));
      }
    }

    // Collect candidate phones from MIS records so Drive occurrences always populate
    const candidatePhones = new Set<string>();
    if (cleanDigits.length >= 10) candidatePhones.add(cleanDigits.slice(-10));
    for (const r of [...misRecords, ...driveRecords]) {
      const p = String(r.phoneNumber || '').replace(/\D/g, '').slice(-10);
      if (p.length === 10) candidatePhones.add(p);
    }

    const seenDirIds = new Set(driveRecords.map((d) => d.id));
    if (candidatePhones.size > 0) {
      const extraDir = await this.dirRowModel
        .find({ normPhone: { $in: Array.from(candidatePhones) } })
        .limit(30)
        .lean();
      for (const ed of extraDir) {
        const sid = (ed as any)._id.toString();
        if (!seenDirIds.has(sid)) {
          seenDirIds.add(sid);
          driveRecords.push(
            this.enrichRecord(ed, true, sheetRankMap, checksMap, remarksMap),
          );
        }
      }
    }

    const driveOccurrences = driveRecords.map((dr) => ({
      id: dr.id,
      fileName: dr.fileName,
      sheetName: dr.sheetName,
      rawSheetName: dr.rawSheetName,
      customerName: dr.customerName,
      phoneNumber: dr.phoneNumber,
      rawRowJson: dr.rawRowJson,
    }));

    const recordsToProcess = misRecords.length > 0 ? misRecords : driveRecords;
    if (recordsToProcess.length === 0) {
      return {
        searchField: field,
        searchQuery: query,
        records: [],
        variantDetails: {
          distinctPanCount: 0,
          distinctAadharCount: 0,
          isMultiRecord: false,
        },
      };
    }

    await this.f2TicketsService.ensureTicketsLoaded();

    const distinctPans = new Set<string>();
    const distinctAadhars = new Set<string>();
    const finalRecords = recordsToProcess.map((r) => {
      if (r.panNumber) distinctPans.add(r.panNumber.toUpperCase());
      if (r.aadharNumber) distinctAadhars.add(r.aadharNumber);
      const rawTid =
        r.ticketId && !String(r.ticketId).startsWith('TCK-')
          ? r.ticketId
          : undefined;
      const liveTicketMatch = this.f2TicketsService.findMatchingLiveTicket({
        phone: r.phoneNumber,
        lender: r.lenderName,
        name: r.customerName,
        ticketId: rawTid,
        loanAmount: r.loanAmount,
      });
      return {
        ...r,
        driveOccurrences: driveOccurrences.length ? driveOccurrences : undefined,
        liveTicketMatch: liveTicketMatch || undefined,
      };
    });

    return {
      searchField: field,
      searchQuery: query,
      records: finalRecords,
      variantDetails: {
        distinctPanCount: distinctPans.size,
        distinctAadharCount: distinctAadhars.size,
        isMultiRecord: finalRecords.length > 1,
        driveOccurrences,
      },
    };
  }

  async getChecks(id: string) {
    const list = await this.checkModel
      .find({ recordKey: String(id) })
      .sort({ createdAt: -1 })
      .lean();
    const checkHistory = list.map((c: any) => ({
      id: c._id.toString(),
      adminName: c.adminName,
      timestamp: c.timestamp,
    }));
    return { checkCount: checkHistory.length, checkHistory };
  }

  async addCheck(id: string, adminName = 'Admin') {
    await this.checkModel.create({
      recordKey: String(id),
      adminName: adminName || 'Admin',
      timestamp: new Date().toISOString(),
    });
    const res = await this.getChecks(id);
    return { success: true, ...res, message: 'Audit check recorded' };
  }

  async getRemarks(id: string) {
    const list = await this.remarkModel
      .find({ recordKey: String(id) })
      .sort({ createdAt: -1 })
      .lean();
    return {
      remarks: list.map((r: any) => ({
        id: r.remarkId,
        recordId: r.recordKey,
        text: r.text,
        author: r.author,
        authorName: r.authorName,
        createdAt: r.createdAt,
      })),
    };
  }

  async addRemark(
    id: string,
    text: string,
    author = 'admin',
    authorName = 'Administrator',
  ) {
    if (!text || !text.trim()) {
      throw new BadRequestException('Remark text is required');
    }
    const remarkId = `rem_${crypto.randomBytes(6).toString('hex')}`;
    const createdAt = new Date().toISOString();
    await this.remarkModel.create({
      remarkId,
      recordKey: String(id),
      text: text.trim(),
      author: author || 'admin',
      authorName: authorName || 'Administrator',
      createdAt,
    });
    return {
      success: true,
      remark: {
        id: remarkId,
        recordId: String(id),
        text: text.trim(),
        author: author || 'admin',
        authorName: authorName || 'Administrator',
        createdAt,
      },
    };
  }

  async deleteRemark(remarkId: string) {
    const del = await this.remarkModel.deleteOne({ remarkId });
    if (del.deletedCount === 0 && Types.ObjectId.isValid(remarkId)) {
      await this.remarkModel.deleteOne({ _id: remarkId });
    }
    return { success: true, message: 'Remark removed' };
  }

  async batchLookup(rawPhones: any[]) {
    const started = Date.now();
    if (!Array.isArray(rawPhones) || rawPhones.length === 0) {
      throw new BadRequestException('Send at least one phone number.');
    }
    if (rawPhones.length > 50000) {
      throw new BadRequestException('Limit is 50,000 numbers per batch.');
    }

    type Group = {
      inputPhone: string;
      normPhone: string;
      inputCount: number;
      sources: string[];
    };
    const groups = new Map<string, Group>();
    const invalid: Group[] = [];

    for (const b of rawPhones) {
      const raw = String(
        typeof b === 'object' && b !== null ? (b.rawPhone ?? '') : (b ?? ''),
      ).trim();
      if (!raw) continue;
      const srcLabel =
        typeof b === 'object' && b !== null && b.sourceRow
          ? `${b.sourceSheet ? b.sourceSheet + ' ' : ''}row ${b.sourceRow}`
          : '';
      const norm = normalizePhone(raw).normalized || '';
      if (norm.length !== 10) {
        invalid.push({
          inputPhone: raw,
          normPhone: '',
          inputCount: 1,
          sources: srcLabel ? [srcLabel] : [],
        });
        continue;
      }
      const ex = groups.get(norm);
      if (ex) {
        ex.inputCount++;
        if (srcLabel && ex.sources.length < 5) ex.sources.push(srcLabel);
      } else {
        groups.set(norm, {
          inputPhone: raw,
          normPhone: norm,
          inputCount: 1,
          sources: srcLabel ? [srcLabel] : [],
        });
      }
    }

    const phones = Array.from(groups.keys());
    const misByPhone = new Map<string, any[]>();
    const dirByPhone = new Map<string, any[]>();

    const CHUNK = 500;
    for (let i = 0; i < phones.length; i += CHUNK) {
      const slice = phones.slice(i, i + CHUNK);
      const [mDocs, dDocs] = await Promise.all([
        this.misRowModel
          .find({ $or: [{ normPhone: { $in: slice } }, { secondaryPhone: { $in: slice } }] })
          .lean(),
        this.dirRowModel.find({ normPhone: { $in: slice } }).lean(),
      ]);
      for (const m of mDocs) {
        for (const p of [m.normPhone, m.secondaryPhone]) {
          if (p && groups.has(p)) {
            const arr = misByPhone.get(p) || [];
            arr.push(m);
            misByPhone.set(p, arr);
          }
        }
      }
      for (const d of dDocs) {
        if (d.normPhone && groups.has(d.normPhone)) {
          const arr = dirByPhone.get(d.normPhone) || [];
          arr.push(d);
          dirByPhone.set(d.normPhone, arr);
        }
      }
    }

    const sheets = await this.sheetModel.find().select('sheetId priorityRank').lean();
    const rankMap = new Map<string, number>();
    for (const s of sheets) rankMap.set(s.sheetId, s.priorityRank || 999);

    await this.f2TicketsService.ensureTicketsLoaded();
    const rules = getPriorityRules();
    const pick = (raw: Record<string, any>, names: string[]) => {
      for (const n of names) {
        for (const [k, v] of Object.entries(raw || {})) {
          if (k.toLowerCase().trim() === n && v !== undefined && v !== null) {
            const s = String(v).trim();
            if (s && s !== '-') return s;
          }
        }
      }
      return '';
    };

    const results = phones.map((phone) => {
      const g = groups.get(phone)!;
      const mRows = misByPhone.get(phone) || [];
      const dRows = dirByPhone.get(phone) || [];
      const base = {
        inputPhone: g.inputPhone,
        normPhone: phone,
        inputCount: g.inputCount,
        sources: g.sources,
      };
      if (mRows.length === 0) {
        return {
          ...base,
          status: 'not_in_mis' as const,
          mis: null,
          directory: null,
          api: null,
        };
      }

      const misEntries = mRows
        .map((r: any) => {
          const raw = r.rawRow || {};
          return {
            id: r._id.toString(),
            fileId: r.sheetId,
            fileName: r.sheetId === 'mis_master_mis' ? 'MASTER MIS' : r.fileName,
            sheetName: r.sheetName,
            rowNum: r.rowNum,
            sheetRank: rankMap.get(r.sheetId) ?? 999,
            customerName:
              r.customerName || pick(raw, ['customer name', 'name']),
            lender: r.lender || pick(raw, ['lender', 'bank']),
            loanAmount:
              pick(raw, ['loan amount', 'net loan amount']) ||
              r.loanAmount ||
              '',
            status: r.statusVal || pick(raw, ['status', 'case status']),
            ticketId: pick(raw, ['ticket id', 'ticket no', 'ticket']),
            loginDate: pick(raw, [
              'login date',
              'case created date',
              'created date',
            ]),
            approvalDate: pick(raw, ['approval date', 'approved date']),
            disbursedDate: pick(raw, ['disbursed date', 'disbursal date']),
            teamLeader: pick(raw, ['team leader', 'tl name', 'tl']),
            manager: pick(raw, ['manager', 'manager name']),
            employee: pick(raw, ['employee name', 'emp name', 'agent']),
            city: r.city || pick(raw, ['city']),
            state: r.state || pick(raw, ['state']),
            cibil: pick(raw, ['cibil score', 'cibil']),
            pan: r.pan || pick(raw, ['pan', 'pan number']),
            opsRemarks: pick(raw, ['ops remarks', 'remarks']),
            creditRemarks: pick(raw, ['credit remarks']),
          };
        })
        .sort((a, b) => a.sheetRank - b.sheetRank);

      const primary = misEntries[0];
      const statuses: Record<string, number> = {};
      const lenders: Record<string, number> = {};
      const bookMap = new Map<string, any>();
      for (const e of misEntries) {
        const st = (e.status || 'NO STATUS').toUpperCase();
        statuses[st] = (statuses[st] || 0) + 1;
        const l = (e.lender || 'UNKNOWN').toUpperCase();
        lenders[l] = (lenders[l] || 0) + 1;
        const bkKey = `${e.fileId}|${e.sheetName}`;
        const cur = bookMap.get(bkKey) || {
          fileName: e.fileName,
          sheetName: e.sheetName,
          entries: 0,
          rank: e.sheetRank,
        };
        cur.entries++;
        bookMap.set(bkKey, cur);
      }

      const dirEntries = dRows.map((r: any) => {
        const ev = evaluateSingleRecordPriority(
          {
            fileName: r.fileName,
            folderPath: r.folderPath,
            sheetName: r.sheetName,
            rawRow: r.rawRow || {},
          },
          rules,
        );
        return {
          id: r._id.toString(),
          folderPath: r.folderPath,
          fileName: r.fileName,
          sheetName: r.sheetName,
          rowNum: r.rowNum,
          customerName: r.customerName,
          priority: ev.priorityLabel,
          rank: Math.floor(ev.effectiveRank),
          badge: {
            bg: ev.badgeBg,
            text: ev.badgeText,
            border: ev.badgeBorder,
          },
        };
      });

      const ticket = this.f2TicketsService.findMatchingLiveTicket({
        phone,
        lender: primary.lender,
        name: primary.customerName,
        ticketId: primary.ticketId,
        loanAmount: primary.loanAmount,
      });

      return {
        ...base,
        status: 'in_mis' as const,
        mis: {
          entryCount: misEntries.length,
          workbookCount: new Set(misEntries.map((e) => e.fileId)).size,
          tabCount: bookMap.size,
          books: Array.from(bookMap.values()),
          statuses,
          lenders,
          primary,
          entries: misEntries.slice(0, 8),
          entriesHidden: Math.max(0, misEntries.length - 8),
        },
        directory: {
          entryCount: dirEntries.length,
          fileCount: new Set(dirEntries.map((d) => d.fileName)).size,
          entries: dirEntries.slice(0, 8),
          entriesHidden: Math.max(0, dirEntries.length - 8),
        },
        api: { matched: Boolean(ticket), ticket: ticket || null },
      };
    });

    const invalidRes = invalid.map((g) => ({
      ...g,
      status: 'invalid' as const,
      mis: null,
      directory: null,
      api: null,
    }));
    const all = [...results, ...invalidRes];
    const inMis = results.filter((r) => r.status === 'in_mis');

    return {
      success: true,
      results: all,
      durationMs: Date.now() - started,
      summary: {
        rowsReceived: rawPhones.length,
        uniqueNumbers: phones.length,
        duplicatesInInput: Math.max(
          0,
          rawPhones.length - phones.length - invalid.length,
        ),
        invalid: invalid.length,
        inMis: inMis.length,
        notInMis: results.length - inMis.length,
        totalMisEntries: inMis.reduce(
          (n, r) => n + (r.mis?.entryCount || 0),
          0,
        ),
        inMisAndDirectory: inMis.filter(
          (r) => (r.directory?.entryCount || 0) > 0,
        ).length,
        inMisAndApi: inMis.filter((r) => r.api?.matched).length,
        inAllThree: inMis.filter(
          (r) => (r.directory?.entryCount || 0) > 0 && r.api?.matched,
        ).length,
        inMisOnly: inMis.filter(
          (r) => (r.directory?.entryCount || 0) === 0 && !r.api?.matched,
        ).length,
        multipleMisEntries: inMis.filter((r) => (r.mis?.entryCount || 0) > 1)
          .length,
      },
    };
  }

  exportBatchCustomerExcel(results: any[]): Buffer {
    const numbers: any[] = [];
    const misRows: any[] = [];
    const dirRows: any[] = [];
    const apiRows: any[] = [];

    for (const r of results || []) {
      const m = r.mis?.primary;
      numbers.push({
        Phone: r.normPhone || r.inputPhone,
        Status: r.status,
        'MIS entries': r.mis?.entryCount || 0,
        Directory: r.directory?.entryCount || 0,
        'Live Ticket': r.api?.matched ? r.api.ticket?.formattedTicketId || 'Yes' : 'No',
        Customer: m?.customerName || '',
        Lender: m?.lender || '',
        Amount: m?.loanAmount || '',
        'MIS Status': m?.status || '',
      });
      for (const e of r.mis?.entries || []) {
        misRows.push({
          Phone: r.normPhone,
          Workbook: e.fileName,
          Tab: e.sheetName,
          Row: e.rowNum,
          Customer: e.customerName,
          Lender: e.lender,
          Amount: e.loanAmount,
          Status: e.status,
          'Login Date': e.loginDate,
        });
      }
      for (const d of r.directory?.entries || []) {
        dirRows.push({
          Phone: r.normPhone,
          Folder: d.folderPath,
          Workbook: d.fileName,
          Sheet: d.sheetName,
          Row: d.rowNum,
          Priority: d.priority,
        });
      }
      if (r.api?.matched && r.api.ticket) {
        const t = r.api.ticket;
        apiRows.push({
          Phone: r.normPhone,
          Ticket: t.formattedTicketId,
          Customer: t.customerName,
          Provider: t.standardizedProvider || t.applicationProvider,
          Status: t.ticketStatus || t.loanStatus,
          Amount: t.applicationAmount,
        });
      }
    }

    const wb = xlsxUtils.book_new();
    xlsxUtils.book_append_sheet(wb, xlsxUtils.json_to_sheet(numbers), 'Numbers');
    xlsxUtils.book_append_sheet(wb, xlsxUtils.json_to_sheet(misRows), 'MIS entries');
    xlsxUtils.book_append_sheet(wb, xlsxUtils.json_to_sheet(dirRows), 'Directory');
    xlsxUtils.book_append_sheet(wb, xlsxUtils.json_to_sheet(apiRows), 'Live tickets');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  }

  detectPhoneColumnFromRows(rows: any[][]) {
    if (!rows?.length) {
      return { headerRowIndex: 0, headers: [], index: 0, name: '' };
    }
    let headerRowIndex = 0;
    for (let i = 0; i < Math.min(rows.length, 15); i++) {
      const r = rows[i] || [];
      if (r.some((c: any) => /phone|mobile|contact|name/i.test(String(c || '')))) {
        headerRowIndex = i;
        break;
      }
    }
    const headers = (rows[headerRowIndex] || []).map((h: any, idx: number) =>
      String(h || `Column_${idx + 1}`).trim(),
    );
    const dataSlice = rows.slice(headerRowIndex + 1, headerRowIndex + 31);
    let bestIdx = 0;
    let bestScore = -1;
    headers.forEach((h, idx) => {
      let score = /phone|mobile|contact|mob\b/i.test(h) ? 50 : 0;
      for (const dr of dataSlice) {
        const d = String(dr?.[idx] || '').replace(/\D/g, '');
        if (d.length >= 10 && /^[5-9]\d{9}$/.test(d.slice(-10))) score += 2;
      }
      if (score > bestScore) {
        bestScore = score;
        bestIdx = idx;
      }
    });
    return {
      headerRowIndex,
      headers,
      index: bestIdx,
      name: headers[bestIdx] || '',
    };
  }
}
