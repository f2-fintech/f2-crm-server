import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';

import {
  FollowUp,
  FollowUpDocument,
  FollowUpMode,
  FollowUpPriority,
  FollowUpStatus,
} from './schemas/follow-up.schema';
import { User, UserDocument } from '../users/schemas/user.schema';
import { Team, TeamDocument } from '../teams/schemas/team.schema';
import {
  NotionPage,
  NotionPageDocument,
} from '../notion-pages/schemas/notion-page.schema';
import { DialerService } from '../dialer/dialer.service';
import { PowerDialStore } from '../dialer/power-dial.store';
import { Insight } from '../../common/interfaces/insight.interface';

import { CreateFollowUpDto } from './dto/create-follow-up.dto';
import { UpdateFollowUpDto } from './dto/update-follow-up.dto';
import { FollowUpQueryDto } from './dto/follow-up-query.dto';

export type FollowUpSourceType =
  | 'CRM'
  | 'NOTION'
  | 'POWER_DIALER'
  | 'DIALER_CDR';

export interface UnifiedFollowUpItem {
  _id: string;
  followUpId: string;
  source: FollowUpSourceType;
  isVirtual?: boolean;
  dispositionBadge?: string;
  sheetTitle?: string;
  teamName?: string;
  leadId?: {
    _id: string;
    leadId?: string;
    fullName?: string;
    phone?: string;
    loanType?: string;
    loanAmount?: number;
    status?: string;
    omsTicketStatus?: string;
    city?: string;
  } | null;
  assignedTo?: {
    _id: string;
    firstName?: string;
    lastName?: string;
    employeeId?: string;
  } | null;
  followUpDate: Date | string;
  followUpTime?: string;
  mode: FollowUpMode | string;
  status: FollowUpStatus | string;
  priority: FollowUpPriority | string;
  remarks?: string;
  createdAt?: Date | string;
}

const NOTION_FOLLOWUP_REGEX =
  /follow[\s_-]*up|call[\s_-]*back|callback|interested|login|docs?[\s_-]*pending|reschedule/i;
const NEGATIVE_DISP_REGEX =
  /not[\s_-]*interested|not[\s_-]*eligible|wrong[\s_-]*number|switch[\s_-]*off|call[\s_-]*cut/i;

@Injectable()
export class FollowUpsService {
  private unifiedCacheMap = new Map<
    string,
    { data: UnifiedFollowUpItem[]; timestamp: number }
  >();
  private unifiedInFlightMap = new Map<
    string,
    Promise<UnifiedFollowUpItem[]>
  >();
  private readonly FOLLOWUPS_CACHE_TTL = 45 * 1000; // 45s cache + mutation invalidation

  private invalidateFollowUpsCache() {
    this.unifiedCacheMap.clear();
  }

  constructor(
    @InjectModel(FollowUp.name)
    private readonly followUpModel: Model<FollowUpDocument>,
    @InjectModel(User.name)
    private readonly userModel: Model<UserDocument>,
    @InjectModel(Team.name)
    private readonly teamModel: Model<TeamDocument>,
    @InjectModel(NotionPage.name)
    private readonly notionPageModel: Model<NotionPageDocument>,
    private readonly dialerService: DialerService,
    private readonly powerDialStore: PowerDialStore,
  ) {}

  private isVirtualId(id: string): boolean {
    return (
      id.startsWith('notion_') ||
      id.startsWith('pd_') ||
      id.startsWith('cdr_')
    );
  }

  private async resolveHierarchyScope(user?: any): Promise<{
    isGlobalAdmin: boolean;
    allowedIdStrings: Set<string> | null;
    allowedOwnerValues: any[] | null;
    allowedAgentKeywords: Set<string>;
  }> {
    if (!user) {
      return {
        isGlobalAdmin: true,
        allowedIdStrings: null,
        allowedOwnerValues: null,
        allowedAgentKeywords: new Set<string>(),
      };
    }

    const role = String(user?.role || '')
      .toUpperCase()
      .replace(/[\s-]+/g, '_');
    if (['SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'].includes(role)) {
      return {
        isGlobalAdmin: true,
        allowedIdStrings: null,
        allowedOwnerValues: null,
        allowedAgentKeywords: new Set<string>(),
      };
    }

    const rawId = String(
      user?._id || user?.userId || user?.id || user?.sub || '',
    ).trim();
    if (!rawId) {
      return {
        isGlobalAdmin: false,
        allowedIdStrings: new Set<string>(),
        allowedOwnerValues: ['__none__'],
        allowedAgentKeywords: new Set<string>(),
      };
    }

    const allUsers = await this.userModel
      .find({ isActive: { $ne: false } })
      .select(
        '_id firstName lastName employeeId dialerExtension reportsTo teamId',
      )
      .lean();

    const childrenByManager = new Map<string, string[]>();
    const userById = new Map<string, any>();
    for (const u of allUsers as any[]) {
      const uid = u?._id?.toString();
      if (!uid) continue;
      userById.set(uid, u);
      const mgr = u.reportsTo ? u.reportsTo.toString() : '';
      if (mgr) {
        const list = childrenByManager.get(mgr) || [];
        list.push(uid);
        childrenByManager.set(mgr, list);
      }
    }

    // Exact reportsTo BFS tree (matches Teams org chart)
    const idSet = new Set<string>([rawId]);
    const queue: string[] = [rawId];
    while (queue.length > 0) {
      const curr = queue.shift()!;
      for (const childId of childrenByManager.get(curr) || []) {
        if (!idSet.has(childId)) {
          idSet.add(childId);
          queue.push(childId);
        }
      }
    }

    // Root team managers also include unparented direct team members
    const selfUser = userById.get(rawId);
    const selfReportsTo = selfUser?.reportsTo
      ? selfUser.reportsTo.toString()
      : '';
    const selfObjId = Types.ObjectId.isValid(rawId)
      ? new Types.ObjectId(rawId)
      : null;
    if (selfObjId) {
      const managedTeams = await this.teamModel
        .find({ managerId: selfObjId, isActive: { $ne: false } })
        .select('_id members')
        .lean();
      for (const t of managedTeams as any[]) {
        const tid = t._id?.toString();
        const parentUser = selfReportsTo ? userById.get(selfReportsTo) : null;
        if (parentUser && parentUser.teamId?.toString() === tid) continue;
        if (Array.isArray(t.members)) {
          for (const m of t.members) {
            const mid = m ? m.toString() : '';
            if (mid && !userById.get(mid)?.reportsTo) {
              idSet.add(mid);
            }
          }
        }
      }
    }

    const allowedOwnerValues: any[] = [];
    const allowedAgentKeywords = new Set<string>();
    for (const id of idSet) {
      allowedOwnerValues.push(id);
      if (Types.ObjectId.isValid(id)) {
        allowedOwnerValues.push(new Types.ObjectId(id));
      }
      const u = userById.get(id);
      if (u) {
        const fullName = `${u.firstName || ''} ${u.lastName || ''}`
          .trim()
          .toLowerCase();
        if (fullName) allowedAgentKeywords.add(fullName);
        if (u.employeeId)
          allowedAgentKeywords.add(String(u.employeeId).trim().toLowerCase());
        if (u.dialerExtension)
          allowedAgentKeywords.add(
            String(u.dialerExtension).trim().toLowerCase(),
          );
      }
    }

    return {
      isGlobalAdmin: false,
      allowedIdStrings: idSet,
      allowedOwnerValues,
      allowedAgentKeywords,
    };
  }

  private applyScope(filter: Record<string, any>, scopedOwners: any[] | null) {
    if (!scopedOwners) return filter;
    return {
      $and: [filter, { assignedTo: { $in: scopedOwners } }],
    };
  }

  private async generateFollowUpId(): Promise<string> {
    const latestFollowUp = await this.followUpModel
      .findOne()
      .sort({ createdAt: -1 })
      .select('followUpId');

    if (!latestFollowUp?.followUpId) {
      return 'FUP000001';
    }

    const lastNumber = parseInt(
      latestFollowUp.followUpId.replace('FUP', ''),
      10,
    );
    if (!Number.isFinite(lastNumber)) {
      return `FUP${Date.now().toString().slice(-6)}`;
    }

    return `FUP${String(lastNumber + 1).padStart(6, '0')}`;
  }

  async create(createFollowUpDto: CreateFollowUpDto, user?: any) {
    const followUpId = await this.generateFollowUpId();
    const resolvedAssignedTo =
      createFollowUpDto.assignedTo ||
      (user?._id
        ? String(user._id)
        : user?.userId
          ? String(user.userId)
          : '');

    if (!resolvedAssignedTo || !Types.ObjectId.isValid(resolvedAssignedTo)) {
      throw new BadRequestException('Valid assignedTo user ID is required.');
    }

    const exists = await this.followUpModel.findOne({
      leadId: createFollowUpDto.leadId,
      followUpDate: createFollowUpDto.followUpDate,
      followUpTime: createFollowUpDto.followUpTime,
      isDeleted: false,
    });

    if (exists) {
      throw new ConflictException(
        'Follow Up already exists for the selected date and time.',
      );
    }

    const createdById =
      user?._id && Types.ObjectId.isValid(String(user._id))
        ? new Types.ObjectId(String(user._id))
        : undefined;

    const followUp = new this.followUpModel({
      ...createFollowUpDto,
      assignedTo: new Types.ObjectId(resolvedAssignedTo),
      ...(createdById ? { createdBy: createdById } : {}),
      followUpId,
    });

    await followUp.save();
    this.invalidateFollowUpsCache();

    return {
      success: true,
      message: 'Follow Up created successfully.',
      data: followUp,
    };
  }

  private extractPhone10(raw?: unknown): string {
    const digits = String(raw || '').replace(/\D/g, '');
    if (digits.length === 12 && digits.startsWith('91')) {
      return digits.slice(2);
    }
    return digits.length >= 10 ? digits.slice(-10) : '';
  }

  private parseFlexibleDate(raw: unknown, fallback: Date): Date {
    if (!raw) return fallback;
    const str = String(raw).trim();
    if (!str || str === '--' || str === '0000-00-00 00:00:00') {
      return fallback;
    }
    const iso = Date.parse(
      str.includes(' ') && !str.includes('T') ? str.replace(' ', 'T') : str,
    );
    if (Number.isFinite(iso)) return new Date(iso);
    const dmy = str.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
    if (dmy) {
      const [, dd, mm, yyyy] = dmy;
      const ms = Date.parse(
        `${yyyy}-${mm.padStart(2, '0')}-${dd.padStart(2, '0')}T11:00:00`,
      );
      if (Number.isFinite(ms)) return new Date(ms);
    }
    return fallback;
  }

  private formatDisplayTime(d: Date, rawStr?: string): string {
    if (rawStr) {
      const m = String(rawStr).match(/(\d{1,2}:\d{2}(?:\s*[AP]M)?)/i);
      if (m && m[1] !== '00:00') return m[1];
    }
    return d.toLocaleTimeString('en-IN', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });
  }

  private async fetchNotionFollowUps(
    scope: Awaited<ReturnType<FollowUpsService['resolveHierarchyScope']>>,
    overridesMap: Map<string, any>,
  ): Promise<UnifiedFollowUpItem[]> {
    const pageFilter: any = { isDeleted: { $ne: true }, pageType: 'SHEET' };

    if (!scope.isGlobalAdmin) {
      const ownerObjIds = Array.from(scope.allowedIdStrings || [])
        .filter((id) => Types.ObjectId.isValid(id))
        .map((id) => new Types.ObjectId(id));

      if (ownerObjIds.length === 0) return [];

      const ownedFolders = await this.notionPageModel
        .find({
          isDeleted: { $ne: true },
          assignedMemberId: { $in: ownerObjIds } as any,
        })
        .select('_id')
        .lean();
      const folderIds = ownedFolders.map((f: any) => f._id).filter(Boolean);

      pageFilter.$or = [
        { assignedMemberId: { $in: ownerObjIds } },
        { createdBy: { $in: ownerObjIds } },
        ...(folderIds.length > 0 ? [{ parentPageId: { $in: folderIds } }] : []),
      ];
    }

    const [sheets, allTeams, allPageMeta, allUsers] = await Promise.all([
      this.notionPageModel.aggregate(
        [
          { $match: pageFilter },
          {
            $project: {
              title: 1,
              columns: 1,
              createdAt: 1,
              updatedAt: 1,
              parentPageId: 1,
              teamId: 1,
              assignedMemberId: 1,
              createdBy: 1,
              followupRows: {
                $slice: [
                  {
                    $filter: {
                      input: { $ifNull: ['$rows', []] },
                      as: 'row',
                      cond: {
                        $or: [
                          {
                            $regexMatch: {
                              input: {
                                $toString: {
                                  $ifNull: ['$$row.disposition', ''],
                                },
                              },
                              regex:
                                'follow[\\s_-]*up|call[\\s_-]*back|callback|interested|login|docs?[\\s_-]*pending|reschedule',
                              options: 'i',
                            },
                          },
                          {
                            $regexMatch: {
                              input: {
                                $toString: {
                                  $ifNull: ['$$row.Disposition', ''],
                                },
                              },
                              regex:
                                'follow[\\s_-]*up|call[\\s_-]*back|callback|interested|login|docs?[\\s_-]*pending|reschedule',
                              options: 'i',
                            },
                          },
                          {
                            $regexMatch: {
                              input: {
                                $toString: {
                                  $ifNull: ['$$row.feedback_notes', ''],
                                },
                              },
                              regex:
                                'follow[\\s_-]*up|call[\\s_-]*back|callback',
                              options: 'i',
                            },
                          },
                        ],
                      },
                    },
                  },
                  80,
                ],
              },
            },
          },
          { $match: { 'followupRows.0': { $exists: true } } },
        ],
        { allowDiskUse: true },
      ),
      this.teamModel.find().select('name managerId members').lean(),
      this.notionPageModel
        .find({ isDeleted: { $ne: true } })
        .select('_id title parentPageId assignedMemberId teamId')
        .lean(),
      this.userModel
        .find()
        .select('_id firstName lastName employeeId teamId')
        .lean(),
    ]);

    const teamNameById = new Map<string, string>();
    for (const t of (allTeams || []) as any[]) {
      if (t?._id && t.name) teamNameById.set(t._id.toString(), t.name);
    }

    const userById = new Map<string, any>();
    for (const u of (allUsers || []) as any[]) {
      if (u?._id) userById.set(u._id.toString(), u);
    }

    const pageMetaById = new Map<string, any>();
    for (const pm of (allPageMeta || []) as any[]) {
      if (pm?._id) pageMetaById.set(pm._id.toString(), pm);
    }

    const results: UnifiedFollowUpItem[] = [];
    const seenNotionKeys = new Set<string>();

    for (const page of (sheets || []) as any[]) {
      let resolvedMemberId = page.assignedMemberId
        ? page.assignedMemberId.toString()
        : '';
      let resolvedTeamId = page.teamId ? page.teamId.toString() : '';

      let cursorParentId = page.parentPageId
        ? page.parentPageId.toString()
        : '';
      const visited = new Set<string>();
      while (cursorParentId && !visited.has(cursorParentId)) {
        visited.add(cursorParentId);
        const parentMeta = pageMetaById.get(cursorParentId);
        if (!parentMeta) break;
        if (!resolvedMemberId && parentMeta.assignedMemberId) {
          resolvedMemberId = parentMeta.assignedMemberId.toString();
        }
        if (!resolvedTeamId && parentMeta.teamId) {
          resolvedTeamId = parentMeta.teamId.toString();
        }
        cursorParentId = parentMeta.parentPageId
          ? parentMeta.parentPageId.toString()
          : '';
      }

      const createdById = page.createdBy ? page.createdBy.toString() : '';
      if (scope.allowedIdStrings) {
        const ownerMatch =
          (resolvedMemberId && scope.allowedIdStrings.has(resolvedMemberId)) ||
          (!resolvedMemberId &&
            createdById &&
            scope.allowedIdStrings.has(createdById));
        if (!ownerMatch) continue;
      }

      const ownerUser = resolvedMemberId
        ? userById.get(resolvedMemberId)
        : createdById
          ? userById.get(createdById)
          : null;

      const teamName =
        (resolvedTeamId && teamNameById.get(resolvedTeamId)) ||
        (ownerUser?.teamId && teamNameById.get(ownerUser.teamId.toString())) ||
        '';

      const colMap: Record<string, string> = {};
      if (Array.isArray(page.columns)) {
        for (const col of page.columns) {
          if (col?.key) colMap[col.key] = String(col.name || col.key);
        }
      }

      const sheetFallbackDate = page.updatedAt
        ? new Date(page.updatedAt)
        : page.createdAt
          ? new Date(page.createdAt)
          : new Date();

      for (let idx = 0; idx < (page.followupRows || []).length; idx++) {
        const row = page.followupRows[idx];
        if (!row || typeof row !== 'object') continue;

        const dispRaw = String(row.disposition ?? row.Disposition ?? '').trim();
        let noteRaw = String(row.feedback_notes ?? row.Remarks ?? row.remarks ?? '').trim();

        let phone = '';
        let fullName = '';
        let dateRaw: unknown = null;
        let loanType = '';
        let loanAmount = 0;

        for (const [key, val] of Object.entries(row)) {
          if (val === null || val === undefined) continue;
          const valStr = String(val).trim();
          if (!valStr) continue;
          const colLabel = (colMap[key] || key).toLowerCase();

          if (!phone && /phone|mobile|mob|contact|tel|number/i.test(colLabel)) {
            const p = this.extractPhone10(valStr);
            if (p) phone = p;
          } else if (
            !fullName &&
            /name|customer|client|candidate|applicant/i.test(colLabel) &&
            valStr.length >= 2 &&
            !/^\d+$/.test(valStr)
          ) {
            fullName = valStr;
          } else if (!dateRaw && /follow|callback|next.*date/i.test(colLabel)) {
            dateRaw = valStr;
          } else if (!noteRaw && /remark|note|feedback|comment/i.test(colLabel) && !/disp/i.test(colLabel)) {
            noteRaw = valStr;
          } else if (!loanType && /product|loan.*type|category/i.test(colLabel)) {
            loanType = valStr;
          } else if (!loanAmount && /amount|amt|ticket/i.test(colLabel)) {
            const n = Number(valStr.replace(/[^0-9.]/g, ''));
            if (Number.isFinite(n) && n > 0) loanAmount = n;
          }
        }

        if (!phone) {
          for (const val of Object.values(row)) {
            const p = this.extractPhone10(val);
            if (p) {
              phone = p;
              break;
            }
          }
        }

        const combined = `${dispRaw} ${noteRaw}`.trim();
        if (NEGATIVE_DISP_REGEX.test(dispRaw)) continue;
        if (!NOTION_FOLLOWUP_REGEX.test(combined)) continue;

        const rowKey = String(row.id || row._rowId || `${idx}_${phone}`);
        const externalId = `notion_${page._id}_${rowKey}`;
        if (seenNotionKeys.has(externalId)) continue;
        seenNotionKeys.add(externalId);

        const ov = overridesMap.get(externalId);
        if (ov?.isDeleted) continue;

        const parsedDate = ov?.followUpDate
          ? this.parseFlexibleDate(ov.followUpDate, sheetFallbackDate)
          : this.parseFlexibleDate(dateRaw, sheetFallbackDate);

        const isPriorityHigh = /follow|call[\s_-]*back|callback|interested|login|docs/i.test(
          dispRaw || combined,
        );

        results.push({
          _id: externalId,
          followUpId: `NTN-${String(page._id).slice(-4).toUpperCase()}-${idx + 1}`,
          source: 'NOTION',
          isVirtual: true,
          dispositionBadge: dispRaw || 'Follow up',
          sheetTitle: page.title || 'Notion Sheet',
          teamName,
          leadId: {
            _id: externalId,
            fullName: fullName || `Notion Lead (${phone || rowKey})`,
            phone,
            loanType,
            loanAmount,
            status: dispRaw || 'Follow up',
          },
          assignedTo: ownerUser
            ? {
                _id: ownerUser._id.toString(),
                firstName: ownerUser.firstName,
                lastName: ownerUser.lastName,
                employeeId: ownerUser.employeeId,
              }
            : null,
          followUpDate: parsedDate,
          followUpTime: ov?.followUpTime || '11:00 AM',
          mode: FollowUpMode.CALL,
          status:
            (ov?.status as FollowUpStatus) || FollowUpStatus.PENDING,
          priority: isPriorityHigh
            ? FollowUpPriority.HIGH
            : FollowUpPriority.MEDIUM,
          remarks:
            ov?.remarks ||
            noteRaw ||
            `${dispRaw || 'Follow up'} (${page.title || 'Notion Sheet'})`,
          createdAt: sheetFallbackDate,
        });
      }
    }

    return results;
  }

  private async getUnifiedFollowUps(user?: any): Promise<UnifiedFollowUpItem[]> {
    const scope = await this.resolveHierarchyScope(user);
    const cacheKey = scope.isGlobalAdmin
      ? 'GLOBAL'
      : `SCOPED_${String(user?._id || user?.userId || user?.id || 'anon')}`;

    const cached = this.unifiedCacheMap.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < this.FOLLOWUPS_CACHE_TTL) {
      return cached.data;
    }

    let inFlight = this.unifiedInFlightMap.get(cacheKey);
    if (!inFlight) {
      inFlight = this.loadUnifiedFollowUps(scope)
        .then((items) => {
          this.unifiedCacheMap.set(cacheKey, {
            data: items,
            timestamp: Date.now(),
          });
          return items;
        })
        .finally(() => {
          this.unifiedInFlightMap.delete(cacheKey);
        });
      this.unifiedInFlightMap.set(cacheKey, inFlight);
    }

    return inFlight;
  }

  private async loadUnifiedFollowUps(scope: {
    isGlobalAdmin: boolean;
    allowedIdStrings: Set<string> | null;
    allowedOwnerValues: any[] | null;
    allowedAgentKeywords: Set<string>;
  }): Promise<UnifiedFollowUpItem[]> {
    const overridesMap = this.powerDialStore.getFollowUpOverridesMap();

    const crmFilter = this.applyScope(
      { isDeleted: false },
      scope.allowedOwnerValues,
    );

    const [crmDocs, notionItems, cdrRawLogs] = await Promise.all([
      this.followUpModel
        .find(crmFilter)
        .populate(
          'leadId',
          'leadId fullName phone loanType loanAmount status omsTicketStatus city',
        )
        .populate('assignedTo', 'firstName lastName employeeId')
        .sort({ followUpDate: 1 })
        .lean(),
      this.fetchNotionFollowUps(scope, overridesMap),
      this.dialerService.fetchFollowUpLogsSafe(7),
    ]);

    const crmItems: UnifiedFollowUpItem[] = (crmDocs as any[]).map((d) => ({
      _id: d._id.toString(),
      followUpId: d.followUpId || `FUP-${d._id.toString().slice(-5)}`,
      source: 'CRM',
      isVirtual: false,
      leadId: d.leadId || null,
      assignedTo: d.assignedTo || null,
      followUpDate: d.followUpDate,
      followUpTime: d.followUpTime || '',
      mode: d.mode || FollowUpMode.CALL,
      status: d.status || FollowUpStatus.PENDING,
      priority: d.priority || FollowUpPriority.MEDIUM,
      remarks: d.remarks || '',
      createdAt: d.createdAt,
    }));

    // Track CRM (phone + YYYY-MM-DD) so Power Dialer entries don't duplicate an already-synced CRM FollowUp
    const crmPhoneDateSet = new Set<string>();
    for (const c of crmItems) {
      const p = this.extractPhone10(c.leadId?.phone);
      const dt = c.followUpDate
        ? new Date(c.followUpDate).toISOString().slice(0, 10)
        : '';
      if (p) crmPhoneDateSet.add(`${p}_${dt}`);
    }

    // Power Dialer SQLite dispositions
    const pdRows = this.powerDialStore.getFollowUpDispositions(
      scope.allowedIdStrings,
      150,
    );
    const pdItems: UnifiedFollowUpItem[] = [];
    for (const pd of pdRows) {
      const externalId = `pd_${pd.id}`;
      const ov = overridesMap.get(externalId);
      if (ov?.isDeleted) continue;

      const targetDateStr =
        ov?.followUpDate || pd.nextFollowUpDate || pd.createdAt;
      const parsedDate = this.parseFlexibleDate(targetDateStr, new Date());
      const dateKey = parsedDate.toISOString().slice(0, 10);
      if (pd.phone && crmPhoneDateSet.has(`${pd.phone}_${dateKey}`)) {
        continue;
      }

      const isHigh =
        pd.disposition === 'CALLBACK' ||
        pd.disposition === 'INTERESTED' ||
        pd.disposition === 'DOCS_PENDING';

      pdItems.push({
        _id: externalId,
        followUpId: `PD-${pd.id}`,
        source: 'POWER_DIALER',
        isVirtual: true,
        dispositionBadge: pd.disposition,
        leadId: {
          _id: pd.leadMongoId || externalId,
          leadId: pd.leadId || undefined,
          fullName: pd.customerName || `Caller ${pd.phone}`,
          phone: pd.phone,
        },
        assignedTo: pd.agentName
          ? {
              _id: pd.agentId || '',
              firstName: pd.agentName,
              lastName: '',
            }
          : null,
        followUpDate: parsedDate,
        followUpTime:
          ov?.followUpTime || pd.nextFollowUpTime || '11:00 AM',
        mode: FollowUpMode.CALL,
        status: (ov?.status as FollowUpStatus) || FollowUpStatus.PENDING,
        priority: isHigh ? FollowUpPriority.HIGH : FollowUpPriority.MEDIUM,
        remarks:
          ov?.remarks ||
          pd.remarks ||
          `Power Dialer: ${pd.disposition}`,
        createdAt: pd.createdAt,
      });
    }

    // Dialer Portal CDR Callback / Follow-up logs
    const cdrItems: UnifiedFollowUpItem[] = [];
    const seenCdrPhones = new Set<string>();
    for (const log of cdrRawLogs) {
      const p10 = this.extractPhone10(log.dialed_phone_no || log.phone);
      if (!p10 || seenCdrPhones.has(p10)) continue;

      if (!scope.isGlobalAdmin) {
        const emp = String(log.employee_code || '').trim().toLowerCase();
        const agent = String(log.agent_name || log.extension_no || '')
          .trim()
          .toLowerCase();
        let matched = false;
        for (const kw of scope.allowedAgentKeywords) {
          if (!kw) continue;
          if (
            emp === kw ||
            agent === kw ||
            (emp && (emp.includes(kw) || kw.includes(emp))) ||
            (agent && (agent.includes(kw) || kw.includes(agent)))
          ) {
            matched = true;
            break;
          }
        }
        if (!matched) continue;
      }

      const externalId = `cdr_${log.log_id || p10}`;
      const ov = overridesMap.get(externalId);
      if (ov?.isDeleted) continue;

      seenCdrPhones.add(p10);

      const fallbackDate = this.parseFlexibleDate(log.start_time, new Date());
      const parsedDate = ov?.followUpDate
        ? this.parseFlexibleDate(ov.followUpDate, fallbackDate)
        : this.parseFlexibleDate(log.callback_time, fallbackDate);

      const dispLabel = [log.disposition, log.sub_disposition]
        .filter(Boolean)
        .join(' / ');

      cdrItems.push({
        _id: externalId,
        followUpId: `CDR-${String(log.log_id || p10).slice(-5)}`,
        source: 'DIALER_CDR',
        isVirtual: true,
        dispositionBadge: dispLabel || 'Dialer Callback',
        leadId: {
          _id: externalId,
          fullName: log.Customer_Name || `Dialer Caller ${p10}`,
          phone: p10,
        },
        assignedTo:
          log.employee_code || log.agent_name
            ? {
                _id: '',
                firstName: String(log.employee_code || log.agent_name),
                lastName: '',
              }
            : null,
        followUpDate: parsedDate,
        followUpTime:
          ov?.followUpTime ||
          this.formatDisplayTime(parsedDate, log.callback_time || log.start_time),
        mode: FollowUpMode.CALL,
        status: (ov?.status as FollowUpStatus) || FollowUpStatus.PENDING,
        priority: FollowUpPriority.HIGH,
        remarks:
          ov?.remarks ||
          log.Remark ||
          `Dialer ${dispLabel || 'Callback'}${log.campaign_name ? ` (${log.campaign_name})` : ''}`,
        createdAt: fallbackDate,
      });
    }

    const merged = [...crmItems, ...notionItems, ...pdItems, ...cdrItems];
    merged.sort((a, b) => {
      const ta = new Date(a.followUpDate).getTime() || 0;
      const tb = new Date(b.followUpDate).getTime() || 0;
      return tb - ta;
    });
    return merged;
  }

  async findAll(query: FollowUpQueryDto, user?: any) {
    const {
      page = 1,
      limit = 100,
      search,
      status,
      priority,
      assignedTo,
      leadId,
      source,
      sortBy = 'followUpDate',
      sortOrder = 'asc',
    } = query;

    const parsedPage = Math.max(1, Number(page) || 1);
    const parsedLimit = Math.min(300, Math.max(1, Number(limit) || 100));

    let items = await this.getUnifiedFollowUps(user);

    if (source && source !== 'ALL') {
      items = items.filter((i) => i.source === source);
    }
    if (status) {
      items = items.filter((i) => i.status === status);
    }
    if (priority) {
      items = items.filter((i) => i.priority === priority);
    }
    if (assignedTo) {
      items = items.filter((i) => i.assignedTo?._id === assignedTo);
    }
    if (leadId) {
      items = items.filter((i) => i.leadId?._id === leadId);
    }
    if (search && String(search).trim()) {
      const q = String(search).trim().toLowerCase();
      items = items.filter((i) =>
        [
          i.followUpId,
          i.remarks,
          i.dispositionBadge,
          i.sheetTitle,
          i.leadId?.fullName,
          i.leadId?.phone,
          i.leadId?.leadId,
          i.assignedTo?.firstName,
          i.assignedTo?.lastName,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
          .includes(q),
      );
    }

    items.sort((a, b) => {
      const valA =
        sortBy === 'createdAt'
          ? new Date(a.createdAt || a.followUpDate).getTime()
          : new Date(a.followUpDate).getTime();
      const valB =
        sortBy === 'createdAt'
          ? new Date(b.createdAt || b.followUpDate).getTime()
          : new Date(b.followUpDate).getTime();
      return sortOrder === 'desc' ? valB - valA : valA - valB;
    });

    const total = items.length;
    const skip = (parsedPage - 1) * parsedLimit;
    const paged = items.slice(skip, skip + parsedLimit);

    return {
      success: true,
      message: 'Follow Ups fetched successfully.',
      data: paged,
      pagination: {
        total,
        page: parsedPage,
        limit: parsedLimit,
        totalPages: Math.max(1, Math.ceil(total / parsedLimit)),
        hasNext: parsedPage * parsedLimit < total,
        hasPrevious: parsedPage > 1,
      },
    };
  }

  async findOne(id: string) {
    const followUp = await this.followUpModel
      .findOne({
        _id: id,
        isDeleted: false,
      })
      .populate(
        'leadId',
        'leadId fullName phone loanType loanAmount status omsTicketStatus city',
      )
      .populate('customerId', 'customerId fullName phone')
      .populate(
        'applicationId',
        'applicationId applicantName loanAmount status',
      )
      .populate('assignedTo', 'firstName lastName employeeId')
      .populate('createdBy', 'firstName lastName employeeId')
      .populate('updatedBy', 'firstName lastName employeeId');

    if (!followUp) {
      throw new NotFoundException('Follow Up not found.');
    }

    return {
      success: true,
      message: 'Follow Up fetched successfully.',
      data: followUp,
    };
  }

  async update(id: string, updateFollowUpDto: UpdateFollowUpDto) {
    if (this.isVirtualId(id)) {
      const saved = this.powerDialStore.upsertFollowUpOverride(id, {
        status: (updateFollowUpDto as any).status || FollowUpStatus.PENDING,
        followUpDate: updateFollowUpDto.followUpDate
          ? new Date(updateFollowUpDto.followUpDate).toISOString().slice(0, 10)
          : '',
        followUpTime: updateFollowUpDto.followUpTime || '',
        remarks: updateFollowUpDto.remarks,
      });
      this.invalidateFollowUpsCache();
      return {
        success: true,
        message: 'Follow Up updated successfully.',
        data: saved,
      };
    }

    const followUp = await this.followUpModel.findOne({
      _id: id,
      isDeleted: false,
    });

    if (!followUp) {
      throw new NotFoundException('Follow Up not found.');
    }

    if (updateFollowUpDto.followUpDate && updateFollowUpDto.followUpTime) {
      const exists = await this.followUpModel.findOne({
        _id: { $ne: id },
        leadId: updateFollowUpDto.leadId ?? followUp.leadId,
        followUpDate: updateFollowUpDto.followUpDate,
        followUpTime: updateFollowUpDto.followUpTime,
        isDeleted: false,
      });

      if (exists) {
        throw new ConflictException(
          'Follow Up already exists for the selected date and time.',
        );
      }
    }

    const updatedFollowUp = await this.followUpModel.findByIdAndUpdate(
      id,
      { $set: updateFollowUpDto },
      { new: true, runValidators: true },
    );

    this.invalidateFollowUpsCache();
    return {
      success: true,
      message: 'Follow Up updated successfully.',
      data: updatedFollowUp,
    };
  }

  async remove(id: string) {
    if (this.isVirtualId(id)) {
      this.powerDialStore.upsertFollowUpOverride(id, { isDeleted: 1 });
      this.invalidateFollowUpsCache();
      return {
        success: true,
        message: 'Follow Up deleted successfully.',
      };
    }

    const followUp = await this.followUpModel.findOne({
      _id: id,
      isDeleted: false,
    });

    if (!followUp) {
      throw new NotFoundException('Follow Up not found.');
    }

    await this.followUpModel.findByIdAndUpdate(id, { isDeleted: true });
    this.invalidateFollowUpsCache();

    return {
      success: true,
      message: 'Follow Up deleted successfully.',
    };
  }

  async changeStatus(id: string, status: FollowUpStatus) {
    if (this.isVirtualId(id)) {
      const saved = this.powerDialStore.upsertFollowUpOverride(id, { status });
      this.invalidateFollowUpsCache();
      return {
        success: true,
        message: 'Follow Up status updated successfully.',
        data: saved,
      };
    }

    const followUp = await this.followUpModel.findOne({
      _id: id,
      isDeleted: false,
    });

    if (!followUp) {
      throw new NotFoundException('Follow Up not found.');
    }

    followUp.status = status;
    await followUp.save();
    this.invalidateFollowUpsCache();

    return {
      success: true,
      message: 'Follow Up status updated successfully.',
      data: followUp,
    };
  }

  async getTodayFollowUps(user?: any) {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const end = new Date();
    end.setHours(23, 59, 59, 999);

    const all = await this.getUnifiedFollowUps(user);
    const data = all.filter((item) => {
      const d = new Date(item.followUpDate);
      return d >= start && d <= end;
    });

    return { success: true, data };
  }

  async getUpcomingFollowUps(user?: any) {
    const end = new Date();
    end.setHours(23, 59, 59, 999);

    const all = await this.getUnifiedFollowUps(user);
    const data = all.filter((item) => new Date(item.followUpDate) > end);

    return { success: true, data };
  }

  async getOverdueFollowUps(user?: any) {
    const start = new Date();
    start.setHours(0, 0, 0, 0);

    const all = await this.getUnifiedFollowUps(user);
    const data = all.filter(
      (item) =>
        item.status === FollowUpStatus.PENDING &&
        new Date(item.followUpDate) < start,
    );

    return { success: true, data };
  }

  async getDashboardStats(user?: any) {
    const all = await this.getUnifiedFollowUps(user);

    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const endOfToday = new Date();
    endOfToday.setHours(23, 59, 59, 999);

    let pendingFollowUps = 0;
    let completedFollowUps = 0;
    let missedFollowUps = 0;
    let rescheduledFollowUps = 0;
    let cancelledFollowUps = 0;
    let overduePendingCount = 0;
    let todayPendingCount = 0;
    let upcomingPendingCount = 0;

    const sourceCounts = {
      crm: 0,
      notion: 0,
      powerDialer: 0,
      dialerCdr: 0,
    };

    for (const item of all) {
      if (item.source === 'CRM') sourceCounts.crm += 1;
      else if (item.source === 'NOTION') sourceCounts.notion += 1;
      else if (item.source === 'POWER_DIALER') sourceCounts.powerDialer += 1;
      else if (item.source === 'DIALER_CDR') sourceCounts.dialerCdr += 1;

      if (item.status === FollowUpStatus.COMPLETED) {
        completedFollowUps += 1;
      } else if (item.status === FollowUpStatus.MISSED) {
        missedFollowUps += 1;
      } else if (item.status === FollowUpStatus.RESCHEDULED) {
        rescheduledFollowUps += 1;
      } else if (item.status === FollowUpStatus.CANCELLED) {
        cancelledFollowUps += 1;
      } else {
        pendingFollowUps += 1;
        const d = new Date(item.followUpDate);
        if (d < startOfToday) overduePendingCount += 1;
        else if (d <= endOfToday) todayPendingCount += 1;
        else upcomingPendingCount += 1;
      }
    }

    const totalFollowUps = all.length;
    const overdueTotal = overduePendingCount + missedFollowUps;
    const insights: Insight[] = [
      {
        title: 'Notion & Dialer Follow-ups',
        metric: `${sourceCounts.notion} Notion · ${sourceCounts.powerDialer + sourceCounts.dialerCdr} Dialer`,
        explanation: `${sourceCounts.crm} CRM scheduled · Auto-synced from Notion dispositions & Dialer callbacks.`,
        severity: 'info',
      },
      {
        title: 'Overdue Follow-ups',
        metric: overdueTotal,
        explanation: 'Pending tasks past due date plus missed callbacks.',
        severity: overdueTotal > 0 ? 'warning' : 'info',
      },
      {
        title: "Today's Due Tasks",
        metric: todayPendingCount,
        explanation: 'Follow-ups scheduled or disposed for today.',
        severity: 'info',
      },
      {
        title: 'Completion Rate',
        metric: `${
          totalFollowUps > 0
            ? Math.round((completedFollowUps / totalFollowUps) * 100)
            : 0
        }%`,
        explanation: `${completedFollowUps} completed out of ${totalFollowUps} unified follow-ups.`,
        severity: 'info',
      },
    ];

    return {
      success: true,
      data: {
        totalFollowUps,
        pendingFollowUps,
        completedFollowUps,
        missedFollowUps,
        rescheduledFollowUps,
        cancelledFollowUps,
        overdueTotal,
        todayPendingCount,
        upcomingPendingCount,
        sourceCounts,
        insights,
      },
    };
  }
}
