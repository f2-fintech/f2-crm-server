import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import * as XLSXNamespace from 'xlsx';
import {
  DriveDirFile,
  DriveDirFileDocument,
  DriveDirSource,
  DriveDirSourceDocument,
} from './schemas/drive-directory.schemas';
import { LocalDirRow, LocalDirRowStore } from './local-dir-row.store';
import { LocalMisRowStore } from './local-mis-row.store';
import { Lead, LeadDocument } from '../leads/schemas/lead.schema';

const XLSX: any = (XLSXNamespace as any).default || XLSXNamespace;
const xlsxUtils: any = XLSX.utils || (XLSXNamespace as any).utils;

export interface DisbursementMappingItem {
  key: string;
  customerName: string;
  phone: string;
  leadId?: string;
  omsTicketId?: number | null;
  disbursedAmount: number;
  lender: string;
  disbursedDate: string;
  leadOrigin: 'CRM' | 'MIS' | 'CRM + MIS';
  matchedInDrive: boolean;
  driveFileId: string;
  driveFileName: string;
  driveFolderPath: string;
  driveSheetName: string;
  driveRowNum: number | null;
  uploadDate: string;
  syncDate: string;
  dataSource: string;
}

@Injectable()
export class DisbursementMappingService {
  constructor(
    @InjectModel(Lead.name)
    private readonly leadModel: Model<LeadDocument>,
    @InjectModel(DriveDirFile.name)
    private readonly dirFileModel: Model<DriveDirFileDocument>,
    @InjectModel(DriveDirSource.name)
    private readonly dirSourceModel: Model<DriveDirSourceDocument>,
    private readonly dirRowStore: LocalDirRowStore,
    private readonly misRowStore: LocalMisRowStore,
  ) {}

  private normalizePhone10(raw?: unknown): string {
    const digits = String(raw || '').replace(/\D/g, '');
    if (digits.length === 12 && digits.startsWith('91')) {
      return digits.slice(2);
    }
    return digits.length >= 10 ? digits.slice(-10) : '';
  }

  async getMapping(options?: {
    search?: string;
    filter?: string;
  }): Promise<{
    success: boolean;
    summary: {
      totalDisbursed: number;
      mappedInDrive: number;
      unmapped: number;
      totalDisbursedAmount: number;
    };
    items: DisbursementMappingItem[];
  }> {
    const [crmDisbursed, misDisbursed, allFiles, allSources] = await Promise.all([
      this.leadModel
        .find({
          isDeleted: false,
          $or: [
            { omsTicketStatus: { $regex: 'disburs', $options: 'i' } },
            { omsDisbursedAmount: { $gt: 0 } },
          ],
        })
        .select(
          'leadId fullName phone loanType loanAmount omsTicketId omsTicketStatus omsDisbursedAmount omsApprovedAmount omsProvider leadSource updatedAt createdAt',
        )
        .sort({ updatedAt: -1 })
        .limit(500)
        .lean(),
      Promise.resolve(this.misRowStore.findDisbursedRows(500)),
      this.dirFileModel
        .find()
        .select('sourceId fileId fileName folderPath modifiedTime createdAt updatedAt')
        .lean(),
      this.dirSourceModel.find().select('sourceId name rootUrl').lean(),
    ]);

    const fileMetaById = new Map<string, any>();
    for (const f of allFiles as any[]) {
      if (f?.fileId) fileMetaById.set(String(f.fileId), f);
    }
    const sourceNameById = new Map<string, string>();
    for (const s of allSources as any[]) {
      if (s?.sourceId) sourceNameById.set(String(s.sourceId), s.name || s.sourceId);
    }

    // Merge disbursed entries by normalized 10-digit phone
    const byPhone = new Map<
      string,
      {
        customerName: string;
        phone: string;
        leadId?: string;
        omsTicketId?: number | null;
        disbursedAmount: number;
        lender: string;
        disbursedDate: string;
        leadOrigin: 'CRM' | 'MIS' | 'CRM + MIS';
        crmSource?: string;
      }
    >();

    for (const l of crmDisbursed as any[]) {
      const p10 = this.normalizePhone10(l.phone);
      if (!p10) continue;
      const amt = Number(l.omsDisbursedAmount || l.omsApprovedAmount || l.loanAmount || 0);
      byPhone.set(p10, {
        customerName: l.fullName || `Lead ${p10}`,
        phone: p10,
        leadId: l.leadId || '',
        omsTicketId: l.omsTicketId || null,
        disbursedAmount: Number.isFinite(amt) ? amt : 0,
        lender: l.omsProvider || l.loanType || '',
        disbursedDate: l.updatedAt
          ? new Date(l.updatedAt).toISOString().slice(0, 10)
          : '',
        leadOrigin: 'CRM',
        crmSource: l.leadSource || '',
      });
    }

    for (const m of misDisbursed) {
      const p10 = this.normalizePhone10(m.normPhone || m.phoneRaw);
      if (!p10) continue;
      const rawAmt = Number(
        String(m.loanAmount || '').replace(/[^0-9.]/g, ''),
      );
      const misAmt = Number.isFinite(rawAmt) ? rawAmt : 0;

      const existing = byPhone.get(p10);
      if (existing) {
        existing.leadOrigin = 'CRM + MIS';
        if (!existing.disbursedAmount && misAmt) existing.disbursedAmount = misAmt;
        if (!existing.lender && m.lender) existing.lender = m.lender;
      } else {
        const rawDate =
          m.rawRow?.['Disbursed Date'] ||
          m.rawRow?.['Disbursal Date'] ||
          m.rawRow?.['DISBURSED DATE'] ||
          '';
        byPhone.set(p10, {
          customerName: m.customerName || `MIS Customer ${p10}`,
          phone: p10,
          disbursedAmount: misAmt,
          lender: m.lender || '',
          disbursedDate: String(rawDate || ''),
          leadOrigin: 'MIS',
        });
      }
    }

    const phones = Array.from(byPhone.keys());
    const driveMatches =
      phones.length > 0 ? this.dirRowStore.findByPhones(phones) : [];

    const firstDriveRowByPhone = new Map<string, LocalDirRow>();
    for (const dr of driveMatches) {
      const p1 = this.normalizePhone10(dr.normPhone || dr.phoneRaw);
      const p2 = this.normalizePhone10(dr.secondaryPhone);
      if (p1 && !firstDriveRowByPhone.has(p1)) {
        firstDriveRowByPhone.set(p1, dr);
      }
      if (p2 && !firstDriveRowByPhone.has(p2)) {
        firstDriveRowByPhone.set(p2, dr);
      }
    }

    let items: DisbursementMappingItem[] = [];
    for (const [phone, entry] of byPhone.entries()) {
      const dr = firstDriveRowByPhone.get(phone);
      const fileMeta = dr?.fileId ? fileMetaById.get(String(dr.fileId)) : null;
      const srcName = dr?.sourceId
        ? sourceNameById.get(String(dr.sourceId)) || 'Google Drive Directory'
        : entry.crmSource || 'CRM / MIS';

      items.push({
        key: `${phone}_${dr?._id || 'none'}`,
        customerName: entry.customerName,
        phone,
        leadId: entry.leadId,
        omsTicketId: entry.omsTicketId,
        disbursedAmount: entry.disbursedAmount,
        lender: entry.lender || dr?.lender || '',
        disbursedDate: entry.disbursedDate,
        leadOrigin: entry.leadOrigin,
        matchedInDrive: Boolean(dr),
        driveFileId: dr?.fileId || '',
        driveFileName: dr?.fileName || fileMeta?.fileName || '',
        driveFolderPath: dr?.folderPath || fileMeta?.folderPath || '',
        driveSheetName: dr?.sheetName || '',
        driveRowNum: dr?.rowNum ?? null,
        uploadDate: fileMeta?.modifiedTime
          ? String(fileMeta.modifiedTime).slice(0, 10)
          : fileMeta?.createdAt
            ? new Date(fileMeta.createdAt).toISOString().slice(0, 10)
            : '',
        syncDate: fileMeta?.updatedAt
          ? new Date(fileMeta.updatedAt).toISOString().slice(0, 10)
          : '',
        dataSource: dr ? srcName : entry.crmSource || 'Not Matched in Drive',
      });
    }

    // Summary over full dataset before search/filter
    const mappedInDrive = items.filter((i) => i.matchedInDrive).length;
    const totalDisbursedAmount = items.reduce(
      (s, i) => s + (i.disbursedAmount || 0),
      0,
    );
    const summary = {
      totalDisbursed: items.length,
      mappedInDrive,
      unmapped: items.length - mappedInDrive,
      totalDisbursedAmount,
    };

    if (options?.filter === 'mapped') {
      items = items.filter((i) => i.matchedInDrive);
    } else if (options?.filter === 'unmapped') {
      items = items.filter((i) => !i.matchedInDrive);
    }

    if (options?.search && options.search.trim()) {
      const q = options.search.trim().toLowerCase();
      items = items.filter((i) =>
        [
          i.customerName,
          i.phone,
          i.leadId,
          i.omsTicketId,
          i.lender,
          i.driveFileName,
          i.driveFolderPath,
          i.dataSource,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
          .includes(q),
      );
    }

    items.sort((a, b) => Number(b.matchedInDrive) - Number(a.matchedInDrive));
    return { success: true, summary, items };
  }

  async exportMappingXlsx(options?: {
    search?: string;
    filter?: string;
  }): Promise<Buffer> {
    const { items } = await this.getMapping(options);
    const rows = items.map((i, idx) => ({
      'Sr No': idx + 1,
      'Customer Name': i.customerName,
      Phone: i.phone,
      'Lead ID': i.leadId || '--',
      'OMS Ticket ID': i.omsTicketId || '--',
      'Disbursed Amount': i.disbursedAmount,
      Lender: i.lender || '--',
      'Disbursed Date': i.disbursedDate || '--',
      Origin: i.leadOrigin,
      'Mapped in Drive': i.matchedInDrive ? 'Yes' : 'No',
      'Original Drive File Name': i.driveFileName || '--',
      'Drive Folder Path': i.driveFolderPath || '--',
      'Sheet Tab': i.driveSheetName || '--',
      'Row No': i.driveRowNum ?? '--',
      'File Upload / Modified Date': i.uploadDate || '--',
      'CRM Sync Date': i.syncDate || '--',
      'Data Source': i.dataSource,
    }));

    const wb = xlsxUtils.book_new();
    const ws = xlsxUtils.json_to_sheet(rows);
    xlsxUtils.book_append_sheet(wb, ws, 'Drive Disbursement Mapping');
    return XLSX.write(wb, { bookType: 'xlsx', type: 'buffer' });
  }
}
