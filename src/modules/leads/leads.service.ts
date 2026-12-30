import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Lead, LeadDocument, LeadStatus } from './schemas/lead.schema';
import { Insight } from '../../common/interfaces/insight.interface';
import { CreateLeadDto } from './dto/create-lead.dto';
import {
  Timeline,
  TimelineDocument,
  TimelineAction,
  TimelineType,
} from '../timeline/schemas/timeline.schemas';
import {
  Customer,
  CustomerDocument,
  CustomerStatus,
} from '../customers/schemas/customer.schema';
import { User, UserDocument } from '../users/schemas/user.schema';
import { Team, TeamDocument } from '../teams/schemas/team.schema';
import { LifecycleEventsService } from '../lifecycle-events/lifecycle-events.service';
import {
  LifecycleEventType,
  LifecycleEventSource,
} from '../lifecycle-events/enums/lifecycle.enum';

@Injectable()
export class LeadsService {
  constructor(
    @InjectModel(Lead.name) private leadModel: Model<LeadDocument>,
    @InjectModel(Timeline.name) private timelineModel: Model<TimelineDocument>,
    @InjectModel(Customer.name) private customerModel: Model<CustomerDocument>,
    @InjectModel(User.name) private userModel: Model<UserDocument>,
    @InjectModel(Team.name) private teamModel: Model<TeamDocument>,
    private readonly lifecycleEventsService: LifecycleEventsService,
  ) { }

  private async resolveScopedOwnerValues(user?: any): Promise<any[] | null> {
    if (!user) return null;
    const role = String(user?.role || '').toUpperCase().replace(/[\s-]+/g, '_');
    if (['SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'].includes(role)) {
      return null;
    }

    const rawId = String(user?._id || user?.userId || user?.id || user?.sub || '').trim();
    if (!rawId) return ['__none__'];

    const allUsers = await this.userModel
      .find({ isActive: { $ne: false } })
      .select('_id reportsTo teamId')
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

    // Root team managers also cover unparented direct team members
    const selfUser = userById.get(rawId);
    const selfReportsTo = selfUser?.reportsTo ? selfUser.reportsTo.toString() : '';
    const selfObjId = Types.ObjectId.isValid(rawId) ? new Types.ObjectId(rawId) : null;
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

    const out: any[] = [];
    for (const id of idSet) {
      out.push(id);
      if (Types.ObjectId.isValid(id)) {
        out.push(new Types.ObjectId(id));
      }
    }
    return out;
  }

  private applyScopeFilter(baseFilter: any, scopedOwners: any[] | null): any {
    if (!scopedOwners) return baseFilter;
    return {
      $and: [baseFilter, { assignedTo: { $in: scopedOwners } }],
    };
  }

  private leadsStatsCache: { timestamp: number; data: any } | null = null;
  private readonly LEADS_STATS_TTL = 45 * 1000; // 45 seconds cache
  private filterOptionsCache: { timestamp: number; data: any } | null = null;
  private readonly FILTER_OPTIONS_TTL = 60 * 1000; // 60 seconds cache

  private escapeRegex(val: string): string {
    return val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  private parseDateBoundary(raw: unknown, endOfDay: boolean): Date | null {
    if (raw === null || raw === undefined) return null;
    const str = String(raw).trim();
    if (!str) return null;

    // Normalize YYYY-MM-DD (from <input type="date">) to explicit IST (+05:30) day bounds
    const isoDateMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (isoDateMatch) {
      const [, yyyy, mm, dd] = isoDateMatch;
      const suffix = endOfDay ? 'T23:59:59.999+05:30' : 'T00:00:00.000+05:30';
      const parsed = new Date(`${yyyy}-${mm}-${dd}${suffix}`);
      return Number.isNaN(parsed.getTime()) ? null : parsed;
    }

    // Also support DD-MM-YYYY if sent directly
    const dmyMatch = str.match(/^(\d{2})-(\d{2})-(\d{4})$/);
    if (dmyMatch) {
      const [, dd, mm, yyyy] = dmyMatch;
      const suffix = endOfDay ? 'T23:59:59.999+05:30' : 'T00:00:00.000+05:30';
      const parsed = new Date(`${yyyy}-${mm}-${dd}${suffix}`);
      return Number.isNaN(parsed.getTime()) ? null : parsed;
    }

    const parsed = new Date(str);
    if (Number.isNaN(parsed.getTime())) return null;
    if (endOfDay && !/[T ]\d{2}:\d{2}/.test(str)) {
      parsed.setUTCHours(23, 59, 59, 999);
    }
    return parsed;
  }

  private cleanDistinctValues(values: unknown[], excludeInvalid = true): string[] {
    const seen = new Map<string, string>();
    for (const v of values) {
      if (v === null || v === undefined) continue;
      const str = String(v).trim();
      if (!str) continue;
      const lower = str.toLowerCase();
      if (excludeInvalid && (lower === 'n/a' || lower === 'na' || lower === 'null' || lower === 'undefined' || str === '-')) {
        continue;
      }
      if (!seen.has(lower)) {
        seen.set(lower, str);
      }
    }
    return Array.from(seen.values()).sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: 'base' }),
    );
  }

  async getFilterOptions(): Promise<{
    statuses: string[];
    omsTicketStatuses: string[];
    leadSources: string[];
    omsLeadTypes: string[];
    omsProviders: string[];
    loanTypes: string[];
    cities: string[];
    appliedByNames: string[];
    assignedUsers: Array<{ _id: string; name: string }>;
    hasAmountRange: boolean;
    dateRange: { minDate: string | null; maxDate: string | null };
  }> {
    const now = Date.now();
    if (
      this.filterOptionsCache &&
      now - this.filterOptionsCache.timestamp < this.FILTER_OPTIONS_TTL
    ) {
      return this.filterOptionsCache.data;
    }

    const baseMatch = { isDeleted: false };
    const [
      statusesRaw,
      omsTicketStatusesRaw,
      leadSourcesRaw,
      omsLeadTypesRaw,
      omsProvidersRaw,
      loanTypesRaw,
      citiesRaw,
      appliedByRaw,
      assignedUsersAgg,
      amountCount,
      dateBoundsAgg,
    ] = await Promise.all([
      this.leadModel.distinct('status', baseMatch),
      this.leadModel.distinct('omsTicketStatus', baseMatch),
      this.leadModel.distinct('leadSource', baseMatch),
      this.leadModel.distinct('omsLeadType', baseMatch),
      this.leadModel.distinct('omsProvider', baseMatch),
      this.leadModel.distinct('loanType', baseMatch),
      this.leadModel.distinct('city', baseMatch),
      this.leadModel.distinct('omsAppliedByName', baseMatch),
      this.leadModel.aggregate([
        { $match: { isDeleted: false, assignedTo: { $ne: null } } },
        { $group: { _id: '$assignedTo' } },
        {
          $lookup: {
            from: 'users',
            let: { uid: '$_id' },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $or: [
                      { $eq: ['$_id', '$$uid'] },
                      { $eq: [{ $toString: '$_id' }, { $toString: '$$uid' }] },
                    ],
                  },
                },
              },
              { $project: { firstName: 1, lastName: 1 } },
            ],
            as: 'userDoc',
          },
        },
        { $unwind: '$userDoc' },
        {
          $project: {
            _id: { $toString: '$userDoc._id' },
            firstName: '$userDoc.firstName',
            lastName: '$userDoc.lastName',
          },
        },
      ]),
      this.leadModel.countDocuments({ isDeleted: false, loanAmount: { $gt: 0 } }),
      this.leadModel.aggregate([
        { $match: { isDeleted: false, createdAt: { $ne: null } } },
        {
          $group: {
            _id: null,
            minDate: { $min: '$createdAt' },
            maxDate: { $max: '$createdAt' },
          },
        },
      ]),
    ]);

    const assignedUsers = (assignedUsersAgg || [])
      .map((u: any) => ({
        _id: String(u._id || ''),
        name: `${u.firstName || ''} ${u.lastName || ''}`.trim(),
      }))
      .filter((u: { _id: string; name: string }) => u._id && u.name)
      .sort((a: { name: string }, b: { name: string }) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
      );

    const dateBounds = dateBoundsAgg?.[0] || {};
    const formatYmdIst = (val: unknown): string | null => {
      if (!val) return null;
      const d = new Date(val as any);
      if (Number.isNaN(d.getTime())) return null;
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(d);
    };

    const data = {
      statuses: this.cleanDistinctValues(statusesRaw),
      omsTicketStatuses: this.cleanDistinctValues(omsTicketStatusesRaw),
      leadSources: this.cleanDistinctValues(leadSourcesRaw),
      omsLeadTypes: this.cleanDistinctValues(omsLeadTypesRaw),
      omsProviders: this.cleanDistinctValues(omsProvidersRaw),
      loanTypes: this.cleanDistinctValues(loanTypesRaw),
      cities: this.cleanDistinctValues(citiesRaw),
      appliedByNames: this.cleanDistinctValues(appliedByRaw),
      assignedUsers,
      hasAmountRange: amountCount > 0,
      dateRange: {
        minDate: formatYmdIst(dateBounds.minDate),
        maxDate: formatYmdIst(dateBounds.maxDate),
      },
    };

    this.filterOptionsCache = { timestamp: now, data };
    return data;
  }

  async create(createLeadDto: CreateLeadDto, userId?: any): Promise<Lead> {
    this.filterOptionsCache = null;
    this.leadsStatsCache = null;
    const leadId = 'L' + Date.now().toString();
    const createdLead = new this.leadModel({
      ...createLeadDto,
      leadId,
      status: LeadStatus.NEW,
    });

    const savedLead = await createdLead.save();

    // Log to Timeline
    await this.timelineModel.create({
      timelineId: 'T' + Date.now().toString(),
      entityType: TimelineType.LEAD,
      entityId: savedLead._id,
      action: TimelineAction.CREATED,
      title: 'Lead Created',
      description: `Lead for ${createLeadDto.fullName} was added to the system.`,
      metadata: { source: 'Manual Entry' },
      performedBy: userId,
    });
    // Record Lifecycle Event
    await this.lifecycleEventsService.transitionStage({
      entityType: 'Lead',
      entityId: savedLead._id.toString(),
      leadId: savedLead._id.toString(),
      eventType: LifecycleEventType.LEAD_CREATED,
      toStage: LeadStatus.NEW,
      performedBy: userId,
      source: LifecycleEventSource.CRM,
    });

    return savedLead;
  }

  private buildLeadFilter(query: any = {}, excludeCardStatus = false): any {
    const {
      isAssigned,
      assignedTo,
      search,
      status,
      omsTicketStatus,
      isDoctor,
      leadSource,
      omsLeadType,
      omsProvider,
      city,
      loanType,
      omsAppliedByName,
      minAmount,
      maxAmount,
      fromDate,
      toDate,
    } = query || {};

    const finalFilter: any = { isDeleted: false };
    const andConditions: any[] = [];

    if (isAssigned === 'true' || assignedTo === 'assigned') {
      andConditions.push({ $or: [{ assignedTo: { $exists: true, $ne: null } }, { omsUserId: { $exists: true, $ne: null } }, { omsAppliedByName: { $exists: true, $ne: '' } }] });
    } else if (isAssigned === 'false' || assignedTo === 'unassigned') {
      andConditions.push({ $and: [{ assignedTo: { $exists: false } }, { omsUserId: null }, { $or: [{ omsAppliedByName: { $exists: false } }, { omsAppliedByName: '' }] }] });
    } else if (assignedTo && assignedTo !== 'all') {
      const assignedStr = String(assignedTo).trim();
      if (Types.ObjectId.isValid(assignedStr)) {
        andConditions.push({
          $or: [
            { assignedTo: assignedStr },
            { assignedTo: new Types.ObjectId(assignedStr) },
          ],
        });
      } else {
        andConditions.push({
          omsAppliedByName: { $regex: this.escapeRegex(assignedStr), $options: 'i' },
        });
      }
    }

    if (isDoctor === 'true') {
      andConditions.push({
        $or: [
          { fullName: { $regex: '^dr\\.?\\s', $options: 'i' } },
          { loanType: { $regex: 'doctor', $options: 'i' } },
          { omsLeadType: { $regex: 'doctor', $options: 'i' } },
        ],
      });
    }

    if (search && String(search).trim()) {
      const trimmedSearch = String(search).trim();
      const escapedSearch = this.escapeRegex(trimmedSearch);
      const searchRegex = new RegExp(escapedSearch, 'i');
      const searchOr: any[] = [
        { fullName: searchRegex },
        { email: searchRegex },
        { phone: searchRegex },
        { city: searchRegex },
        { loanType: searchRegex },
        { omsLeadType: searchRegex },
        { omsProvider: searchRegex },
        { omsAppliedByName: searchRegex },
        { leadSource: searchRegex },
        { leadId: searchRegex },
      ];
      if (/^\d+$/.test(trimmedSearch)) {
        searchOr.push({ omsTicketId: Number(trimmedSearch) });
      }
      andConditions.push({ $or: searchOr });
    }

    const cardShortcutStatuses = [
      'APPROVED',
      'REJECTED',
      'DISBURSED',
      'FOLLOW_UP',
      'NOTION',
      'DIALER',
      'DIALLER',
    ];

    if (status && String(status).trim() && String(status).toUpperCase() !== 'ALL') {
      const statusStr = String(status).trim();
      const upper = statusStr.toUpperCase();
      if (!(excludeCardStatus && cardShortcutStatuses.includes(upper))) {
        if (['APPROVED', 'REJECTED', 'DISBURSED'].includes(upper)) {
          andConditions.push({ omsTicketStatus: { $regex: this.escapeRegex(statusStr), $options: 'i' } });
        } else if (upper === 'FOLLOW_UP') {
          andConditions.push({ status: { $nin: [LeadStatus.CONVERTED, LeadStatus.LOST] } });
        } else if (upper === 'NOTION') {
          andConditions.push({
            $or: [
              { leadSource: { $regex: 'notion', $options: 'i' } },
              { omsLeadType: { $regex: 'notion', $options: 'i' } },
            ],
          });
        } else if (upper === 'DIALER' || upper === 'DIALLER') {
          andConditions.push({
            $or: [
              { leadSource: { $regex: 'diall?er', $options: 'i' } },
              { omsLeadType: { $regex: 'diall?er', $options: 'i' } },
            ],
          });
        } else {
          andConditions.push({
            status: { $regex: `^\\s*${this.escapeRegex(statusStr)}\\s*$`, $options: 'i' },
          });
        }
      }
    }

    if (omsTicketStatus && String(omsTicketStatus).trim() && String(omsTicketStatus).toUpperCase() !== 'ALL') {
      const tsStr = String(omsTicketStatus).trim();
      if (tsStr.toUpperCase() === 'PENDING') {
        andConditions.push({
          $or: [
            { omsTicketStatus: { $in: ['', null] } },
            { omsTicketStatus: { $regex: '^\\s*pending\\s*$', $options: 'i' } },
          ],
        });
      } else {
        andConditions.push({
          omsTicketStatus: { $regex: `^\\s*${this.escapeRegex(tsStr)}\\s*$`, $options: 'i' },
        });
      }
    }

    if (leadSource && String(leadSource).trim() && String(leadSource).toUpperCase() !== 'ALL') {
      andConditions.push({
        leadSource: { $regex: `^\\s*${this.escapeRegex(String(leadSource).trim())}\\s*$`, $options: 'i' },
      });
    }

    if (omsLeadType && String(omsLeadType).trim() && String(omsLeadType).toUpperCase() !== 'ALL') {
      andConditions.push({
        omsLeadType: { $regex: `^\\s*${this.escapeRegex(String(omsLeadType).trim())}\\s*$`, $options: 'i' },
      });
    }

    if (omsProvider && String(omsProvider).trim() && String(omsProvider).toUpperCase() !== 'ALL') {
      andConditions.push({
        omsProvider: { $regex: `^\\s*${this.escapeRegex(String(omsProvider).trim())}\\s*$`, $options: 'i' },
      });
    }

    if (city && String(city).trim()) {
      andConditions.push({
        city: { $regex: this.escapeRegex(String(city).trim()), $options: 'i' },
      });
    }

    if (loanType && String(loanType).trim()) {
      andConditions.push({
        loanType: { $regex: this.escapeRegex(String(loanType).trim()), $options: 'i' },
      });
    }

    if (omsAppliedByName && String(omsAppliedByName).trim()) {
      andConditions.push({
        omsAppliedByName: {
          $regex: `^\\s*${this.escapeRegex(String(omsAppliedByName).trim())}\\s*$`,
          $options: 'i',
        },
      });
    }

    const hasMinAmount =
      minAmount !== undefined && minAmount !== '' && Number.isFinite(Number(minAmount));
    const hasMaxAmount =
      maxAmount !== undefined && maxAmount !== '' && Number.isFinite(Number(maxAmount));

    if (hasMinAmount || hasMaxAmount) {
      const amountFilter: any = {};
      let minVal = hasMinAmount ? Number(minAmount) : null;
      let maxVal = hasMaxAmount ? Number(maxAmount) : null;
      if (minVal !== null && maxVal !== null && minVal > maxVal) {
        [minVal, maxVal] = [maxVal, minVal];
      }
      if (minVal !== null) amountFilter.$gte = minVal;
      if (maxVal !== null) amountFilter.$lte = maxVal;
      andConditions.push({ loanAmount: amountFilter });
    }

    if (fromDate || toDate) {
      let fromBound = this.parseDateBoundary(fromDate, false);
      let toBound = this.parseDateBoundary(toDate, true);

      if (fromBound && toBound && fromBound > toBound) {
        const swappedFrom = this.parseDateBoundary(toDate, false);
        const swappedTo = this.parseDateBoundary(fromDate, true);
        fromBound = swappedFrom || toBound;
        toBound = swappedTo || fromBound;
      }

      const dateFilter: any = {};
      if (fromBound) dateFilter.$gte = fromBound;
      if (toBound) dateFilter.$lte = toBound;

      if (Object.keys(dateFilter).length > 0) {
        andConditions.push({ createdAt: dateFilter });
      }
    }

    if (andConditions.length > 0) {
      finalFilter.$and = andConditions;
    }

    return finalFilter;
  }

  private async assertLeadAccess(lead: any, user?: any): Promise<void> {
    if (!user) return;
    const scopedOwners = await this.resolveScopedOwnerValues(user);
    if (scopedOwners === null) return;
    const ownerStr = lead?.assignedTo ? String(lead.assignedTo) : '';
    const allowedSet = new Set(scopedOwners.map((v) => String(v)));
    if (!ownerStr || !allowedSet.has(ownerStr)) {
      throw new ForbiddenException(
        'Access denied: Lead is outside your reporting scope.',
      );
    }
  }

  private maskCustomerName(name?: string): string {
    const clean = (name || '').trim();
    if (!clean) return 'Applicant';
    return clean
      .split(/\s+/)
      .map((part) =>
        part.length <= 1 ? '*' : `${part[0]}${'*'.repeat(Math.min(part.length - 1, 4))}`,
      )
      .join(' ');
  }

  private maskPhone(phone?: string): string {
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits.length < 4) return '******';
    return `${'*'.repeat(Math.max(4, digits.length - 4))}${digits.slice(-4)}`;
  }

  async findAll(query: any, user?: any): Promise<any> {
    const { page = 1, limit = 10 } = query;
    const parsedPage = Math.max(1, Number(page) || 1);
    const role = String(user?.role || '').toUpperCase().replace(/[\s-]+/g, '_');
    const maxCap = ['SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'MANAGER', 'TEAM_LEADER'].includes(role)
      ? 1000
      : 100;
    const parsedLimit = Math.min(Math.max(1, Number(limit) || 10), maxCap);
    const parsedSkip = (parsedPage - 1) * parsedLimit;

    const scopedOwners = await this.resolveScopedOwnerValues(user);
    const finalFilter = this.applyScopeFilter(
      this.buildLeadFilter(query, false),
      scopedOwners,
    );

    const [data, total] = await Promise.all([
      this.leadModel.aggregate([
        { $match: finalFilter },
        { $sort: { createdAt: -1 } },
        { $skip: parsedSkip },
        { $limit: parsedLimit },
        {
          $lookup: {
            from: "timelines", // Name of the timelines collection
            localField: "_id",
            foreignField: "entityId",
            as: "timelineItems"
          }
        },
        {
          $lookup: {
            from: "users",
            let: { uid: "$assignedTo" },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $or: [
                      { $eq: ["$_id", "$$uid"] },
                      { $eq: [{ $toString: "$_id" }, { $toString: "$$uid" }] }
                    ]
                  }
                }
              },
              { $project: { firstName: 1, lastName: 1, email: 1, role: 1 } }
            ],
            as: "assignedUserArr"
          }
        },
        {
          $addFields: {
            assignedTo: {
              $cond: {
                if: { $gt: [{ $size: "$assignedUserArr" }, 0] },
                then: { $arrayElemAt: ["$assignedUserArr", 0] },
                else: null
              }
            },
            touchpointsCount: { $size: "$timelineItems" },
            latestTimelineItem: { $arrayElemAt: ["$timelineItems", -1] },
            id: { $toString: "$_id" }
          }
        },
        { $project: { timelineItems: 0, assignedUserArr: 0 } }
      ]),
      this.leadModel.countDocuments(finalFilter),
    ]);

    return {
      data,
      pagination: {
        total,
        page: parsedPage,
        limit: parsedLimit,
        totalPages: Math.ceil(total / parsedLimit),
      },
    };
  }

  async addDocument(
    id: string,
    body: { type: string; url: string },
    user?: any,
  ): Promise<Lead> {
    const lead = await this.leadModel.findOne({ _id: id, isDeleted: false });
    if (!lead) throw new NotFoundException('Lead not found');
    await this.assertLeadAccess(lead, user);

    lead.documents.push({ type: body.type, url: body.url, verified: false });
    const savedLead = await lead.save();
    const userId = user?._id || user?.id || user;

    await this.timelineModel.create({
      timelineId: 'T' + Date.now().toString(),
      entityType: TimelineType.LEAD,
      entityId: savedLead._id,
      action: TimelineAction.UPDATED,
      title: 'Document Added',
      description: `Document of type ${body.type} was uploaded.`,
      performedBy: userId,
    });

    return savedLead;
  }

  async convertToCustomer(id: string, user?: any): Promise<Customer> {
    const lead = await this.leadModel.findOne({ _id: id, isDeleted: false });
    if (!lead) throw new NotFoundException('Lead not found');
    await this.assertLeadAccess(lead, user);
    const userId = user?._id || user?.id || user;
    if (lead.status === LeadStatus.CONVERTED) {
      throw new BadRequestException('Lead is already converted to a customer');
    }

    const customerId = 'CUS' + Date.now().toString();
    const customer = new this.customerModel({
      customerId,
      leadId: lead._id.toString(),
      fullName: lead.fullName,
      phone: lead.phone,
      email: lead.email,
      city: lead.city,
      loanType: lead.loanType,
      loanAmount: lead.loanAmount,
      status: CustomerStatus.ACTIVE,
    });

    const savedCustomer = await customer.save();

    lead.status = LeadStatus.CONVERTED;
    await lead.save();

    await this.timelineModel.create({
      timelineId: 'T' + Date.now().toString(),
      entityType: TimelineType.LEAD,
      entityId: lead._id,
      action: TimelineAction.UPDATED,
      title: 'Lead Converted',
      description: `Lead successfully converted to Customer (${customerId}).`,
      performedBy: userId,
    });
    await this.lifecycleEventsService.transitionStage({
      entityType: 'Lead',
      entityId: lead._id.toString(),
      leadId: lead._id.toString(),
      customerId: savedCustomer._id.toString(),
      eventType: LifecycleEventType.LEAD_CONVERTED,
      fromStage: lead.status,
      toStage: LeadStatus.CONVERTED,
      performedBy: userId,
      source: LifecycleEventSource.CRM,
    });

    await this.lifecycleEventsService.transitionStage({
      entityType: 'Customer',
      entityId: savedCustomer._id.toString(),
      leadId: lead._id.toString(),
      customerId: savedCustomer._id.toString(),
      eventType: LifecycleEventType.CUSTOMER_CREATED,
      toStage: CustomerStatus.ACTIVE,
      performedBy: userId,
      source: LifecycleEventSource.CRM,
    });

    return savedCustomer;
  }

  async getDashboardStats(query?: any, user?: any): Promise<any> {
    const scopedOwners = await this.resolveScopedOwnerValues(user);
    const built = this.buildLeadFilter(query, true);
    const isUnfiltered =
      scopedOwners === null && (!built.$and || built.$and.length === 0);
    const baseFilter = this.applyScopeFilter(built, scopedOwners);

    const now = Date.now();
    if (
      isUnfiltered &&
      this.leadsStatsCache &&
      now - this.leadsStatsCache.timestamp < this.LEADS_STATS_TTL
    ) {
      return this.leadsStatsCache.data;
    }

    const withBase = (extra?: any) =>
      extra ? { $and: [baseFilter, extra] } : baseFilter;

    const twoWeeksAgo = new Date();
    twoWeeksAgo.setDate(twoWeeksAgo.getDate() - 14);

    const [
      totalLeads,
      convertedLeads,
      approvedLeads,
      rejectedLeads,
      disbursedLeads,
      activeLeads,
      newLeads,
      dialerCount,
      notionCount,
      sourceStats,
      inactiveLeads,
      doctorLeadsList,
    ] = await Promise.all([
      this.leadModel.countDocuments(baseFilter),
      this.leadModel.countDocuments(withBase({ status: LeadStatus.CONVERTED })),
      this.leadModel.countDocuments(
        withBase({ omsTicketStatus: { $regex: 'approved', $options: 'i' } }),
      ),
      this.leadModel.countDocuments(
        withBase({ omsTicketStatus: { $regex: 'rejected', $options: 'i' } }),
      ),
      this.leadModel.countDocuments(
        withBase({ omsTicketStatus: { $regex: 'disbursed', $options: 'i' } }),
      ),
      this.leadModel.countDocuments(
        withBase({ status: { $nin: [LeadStatus.CONVERTED, LeadStatus.LOST] } }),
      ),
      this.leadModel.countDocuments(withBase({ status: LeadStatus.NEW })),
      this.leadModel.countDocuments(
        withBase({
          $or: [
            { leadSource: { $regex: 'diall?er', $options: 'i' } },
            { omsLeadType: { $regex: 'diall?er', $options: 'i' } },
          ],
        }),
      ),
      this.leadModel.countDocuments(
        withBase({
          $or: [
            { leadSource: { $regex: 'notion', $options: 'i' } },
            { omsLeadType: { $regex: 'notion', $options: 'i' } },
          ],
        }),
      ),
      this.leadModel.aggregate([
        { $match: baseFilter },
        { $group: { _id: '$leadSource', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 100 },
      ]),
      this.leadModel.countDocuments(
        withBase({
          status: { $nin: [LeadStatus.CONVERTED, LeadStatus.LOST] },
          updatedAt: { $lt: twoWeeksAgo },
        }),
      ),
      this.leadModel
        .find(
          withBase({
            $or: [
              { loanType: { $regex: 'doctor', $options: 'i' } },
              { omsLeadType: { $regex: 'doctor', $options: 'i' } },
            ],
          }),
        )
        .select('omsTicketStatus')
        .lean(),
    ]);

    const insights: Insight[] = [];

    if (inactiveLeads > 0) {
      insights.push({
        title: "Idle Leads",
        metric: inactiveLeads,
        explanation: "No recent activity is recorded for these leads.",
        severity: "info",
        action: { label: "View Idle", href: "/leads?status=active" }
      });
    }

    if (newLeads > 0) {
      insights.push({
        title: "New Leads",
        metric: newLeads,
        explanation: "Leads that have just entered the system.",
        severity: "info"
      });
    }

    insights.push({
      title: "Dialer Leads",
      metric: dialerCount,
      explanation: `Leads generated through the dialer integration.`,
      severity: "info"
    });

    insights.push({
      title: "Notion Leads",
      metric: notionCount,
      explanation: `Leads captured via Notion.`,
      severity: "info"
    });

    if (sourceStats.length > 0) {
      const topSource = sourceStats[0];
      insights.push({
        title: "Top Lead Source",
        metric: topSource._id || "Unknown",
        explanation: `Highest volume source with ${topSource.count} leads generated.`,
        severity: "info"
      });
    }

    let conversionRate = 0;
    if (totalLeads > 0) {
      conversionRate = Math.round((convertedLeads / totalLeads) * 100);
      if (conversionRate > 0) {
        insights.push({
          title: "Conversion Rate",
          metric: `${conversionRate}%`,
          explanation: `Overall lead to customer conversion rate.`,
          severity: "info"
        });
      }
    }

    let doctorApproved = 0;
    let doctorRejected = 0;
    let doctorDisbursed = 0;
    let doctorPending = 0;

    doctorLeadsList.forEach((lead: any) => {
      const s = (lead.omsTicketStatus || '').toLowerCase();
      if (s.includes('disburse')) doctorDisbursed++;
      else if (s.includes('approv')) doctorApproved++;
      else if (s.includes('reject')) doctorRejected++;
      else doctorPending++;
    });

    const responseData = {
      success: true,
      data: {
        overview: {
          totalLeads,
          approvedLeads,
          rejectedLeads,
          disbursedLeads,
          followUpLeads: activeLeads,
          dialerLeads: dialerCount,
          notionLeads: notionCount,
        },
        doctorStats: {
          total: doctorLeadsList.length,
          approved: doctorApproved,
          rejected: doctorRejected,
          disbursed: doctorDisbursed,
          pending: doctorPending
        },
        performance: {
          todayLeads: newLeads,
          conversionRate,
        },
        insights
      },
    };

    if (isUnfiltered) {
      this.leadsStatsCache = { timestamp: now, data: responseData };
    }
    return responseData;
  }

  async findOne(id: string, user?: any): Promise<Lead> {
    const lead = await this.leadModel.findOne({ _id: id, isDeleted: false });
    if (!lead) throw new NotFoundException('Lead not found');
    await this.assertLeadAccess(lead, user);
    return lead;
  }

  async update(id: string, updateData: any, user?: any): Promise<Lead> {
    const existing = await this.leadModel.findOne({ _id: id, isDeleted: false });
    if (!existing) throw new NotFoundException('Lead not found');
    await this.assertLeadAccess(existing, user);
    const userId = user?._id || user?.id || user;

    this.filterOptionsCache = null;
    this.leadsStatsCache = null;
    const lead = await this.leadModel.findOneAndUpdate(
      { _id: id, isDeleted: false },
      { $set: updateData },
      { new: true }
    );
    if (!lead) throw new NotFoundException('Lead not found');

    if (updateData.assignedTo) {
      await this.timelineModel.create({
        timelineId: 'T' + Date.now().toString(),
        entityType: TimelineType.LEAD,
        entityId: lead._id,
        action: TimelineAction.ASSIGNED,
        title: 'Lead Assigned',
        description: `Lead was assigned to a team member.`,
        performedBy: userId,
      });

      await this.lifecycleEventsService.transitionStage({
        entityType: 'Lead',
        entityId: lead._id.toString(),
        leadId: lead._id.toString(),
        eventType: LifecycleEventType.LEAD_ASSIGNED,
        toStage: lead.status,
        performedBy: userId,
        source: LifecycleEventSource.CRM,
      });
    } else {
      await this.timelineModel.create({
        timelineId: 'T' + Date.now().toString(),
        entityType: TimelineType.LEAD,
        entityId: lead._id,
        action: TimelineAction.UPDATED,
        title: 'Lead Updated',
        description: 'Lead details were updated',
        performedBy: userId,
      });
    }

    return lead;
  }

  async remove(id: string, userId?: any): Promise<{ success: boolean }> {
    this.filterOptionsCache = null;
    this.leadsStatsCache = null;
    const lead = await this.leadModel.findOneAndUpdate(
      { _id: id, isDeleted: false },
      { $set: { isDeleted: true } },
      { new: true }
    );
    if (!lead) throw new NotFoundException('Lead not found');

    await this.timelineModel.create({
      timelineId: 'T' + Date.now().toString(),
      entityType: TimelineType.LEAD,
      entityId: lead._id,
      action: TimelineAction.UPDATED,
      title: 'Lead Deleted',
      description: 'Lead was marked as deleted',
      performedBy: userId,
    });

    return { success: true };
  }

  private isSyncing = false;

  // Persistent agent lookup cache across sync runs (eliminates get-ticket-with-detail loop calls)
  private readonly omsAgentCache = new Map<number, string>([
    [26, 'Manoj Kumar'],
    [38, 'Rashi Gangwar'],
    [39, 'Ravish Sharma'],
    [42, 'Riya Chaddha'],
    [45, 'Anil'],
    [61, 'Dharmveer Kumar'],
    [63, 'Amit Kumar'],
    [67, 'Gaurav Vaidh'],
    [74, 'Hirdesh Kumar'],
    [78, 'Harsh Sharma'],
    [81, 'Sumit Chaudhary'],
    [88, 'Sumit Chaudhary'],
    [90, 'Shivam Agnihotri'],
    [94, 'Harsh Sharma'],
    [95, 'Shivam Sharma'],
    [97, 'Shagun Saini'],
    [98, 'Shrutika Dubey'],
    [99, 'Samreen Khan'],
    [103, 'Sumit Kumar'],
    [104, 'Aleena Khan'],
    [105, 'Ankush Yadav'],
    [106, 'Swati Kumari'],
    [108, 'Ajay Bariyal'],
    [109, 'Gungun Singh'],
    [111, 'Neha Choudhary'],
    [112, 'Tarun Jauhari'],
    [114, 'Mohd Shalim'],
    [119, 'Himansh Kakkar'],
  ]);

  // Circuit breaker state (auto-pauses OMS polling for 10 min after 3 consecutive failures)
  private omsConsecutiveFailures = 0;
  private omsCircuitOpenUntil = 0;
  private readonly OMS_CIRCUIT_THRESHOLD = 3;
  private readonly OMS_CIRCUIT_COOLDOWN_MS = 10 * 60 * 1000;

  // On-demand detail/history caches & single-flight deduplication (5 minutes TTL)
  private readonly omsDetailCache = new Map<string, { data: any; timestamp: number }>();
  private readonly omsHistoryCache = new Map<string, { data: any; timestamp: number }>();
  private readonly inFlightDetailCalls = new Map<string, Promise<any>>();
  private readonly inFlightHistoryCalls = new Map<string, Promise<any>>();
  private readonly OMS_PROXY_CACHE_TTL = 5 * 60 * 1000;

  private recordOmsSuccess() {
    this.omsConsecutiveFailures = 0;
    this.omsCircuitOpenUntil = 0;
  }

  private recordOmsFailure() {
    this.omsConsecutiveFailures++;
    if (this.omsConsecutiveFailures >= this.OMS_CIRCUIT_THRESHOLD) {
      this.omsCircuitOpenUntil = Date.now() + this.OMS_CIRCUIT_COOLDOWN_MS;
      console.warn(
        `[OMS Circuit Breaker] Opened for 10 minutes after ${this.omsConsecutiveFailures} consecutive OMS failures.`,
      );
    }
  }

  /**
   * Office-Hours Micro-Delta Sync (runs every 30 min, 9 AM - 9 PM IST only; 0 overnight calls).
   * - Disabled on dev/office machines unless ENABLE_OMS_CRON=true
   * - Single PM2 worker guard (only instance 0 executes in cluster mode)
   * - Never calls get-ticket-with-detail or get-ticket-histories in background
   */
  @Cron('*/30 9-21 * * *', { timeZone: 'Asia/Kolkata' })
  async scheduledSyncOmsLeads() {
    if (process.env.ENABLE_OMS_CRON === 'false' || process.env.DISABLE_OMS_CRON === 'true') {
      return;
    }

    // In PM2 cluster mode, only leader instance 0 runs the cron
    if (process.env.NODE_APP_INSTANCE && process.env.NODE_APP_INSTANCE !== '0') {
      return;
    }

    const appUrl = (process.env.APP_URL || '').toLowerCase();
    const frontendUrl = (process.env.FRONTEND_URL || '').toLowerCase();
    const isProductionHost =
      process.env.ENABLE_OMS_CRON === 'true' ||
      process.env.NODE_ENV === 'production' ||
      (Boolean(appUrl) && !appUrl.includes('localhost') && !appUrl.includes('127.0.0.1')) ||
      (Boolean(frontendUrl) && !frontendUrl.includes('localhost') && !frontendUrl.includes('127.0.0.1'));

    if (!isProductionHost) {
      return;
    }

    if (Date.now() < this.omsCircuitOpenUntil) {
      return;
    }

    return this.syncOmsLeads(undefined, undefined, { isCron: true });
  }

  /**
   * Sync Leads from OMS:
   * - Automated daytime cron fetches only latest 25 tickets (limit=25) with ZERO child detail/history calls
   * - Manual POST /leads/sync-oms fetches requested range with limit=100
   */
  async syncOmsLeads(startDate?: string, endDate?: string, options?: { isCron?: boolean }) {
    if (this.isSyncing) {
      return { success: false, message: 'Sync already in progress' };
    }
    this.isSyncing = true;
    this.filterOptionsCache = null;
    this.leadsStatsCache = null;

    const OMS_BASE_URL = process.env.OMS_BASE_URL || 'https://admin.f2fintech.in';
    const OMS_COMPANY_ID = process.env.OMS_COMPANY_ID || '101';
    const isCron = options?.isCron === true;
    const limit = isCron ? 25 : 100;

    try {
      let url = `${OMS_BASE_URL}/api/v1/get-all-tickets?companyId=${OMS_COMPANY_ID}&page=1&limit=${limit}`;
      if (startDate && endDate) {
        url += `&startDate=${startDate}&endDate=${endDate}`;
      }

      const response = await fetch(url, {
        headers: {
          companyid: OMS_COMPANY_ID,
          Accept: 'application/json',
          'User-Agent': 'F2CRM-Server/1.0',
        },
        signal: AbortSignal.timeout(20000),
      });

      if (!response.ok) {
        this.recordOmsFailure();
        throw new Error(`OMS API returned ${response.status}`);
      }

      this.recordOmsSuccess();
      const payload = await response.json();
      const results = payload?.data?.results || [];

      // Bulk-load existing leads in 1 query instead of N sequential findOne calls
      const ticketIds = results
        .map((r: any) => r.ticketId || r.ticket_id)
        .filter((id: any) => id !== null && id !== undefined);
      const phones = results
        .map((r: any) => r.customerContact)
        .filter((p: any) => Boolean(p));

      const orFilters: any[] = [];
      if (ticketIds.length > 0) orFilters.push({ omsTicketId: { $in: ticketIds } });
      if (phones.length > 0) orFilters.push({ phone: { $in: phones } });

      const existingLeads = orFilters.length > 0
        ? await this.leadModel.find({ isDeleted: false, $or: orFilters })
        : [];

      const byTicketId = new Map<any, LeadDocument>();
      const byPhone = new Map<string, LeadDocument>();
      for (const lead of existingLeads) {
        if (lead.omsTicketId !== undefined && lead.omsTicketId !== null) {
          byTicketId.set(lead.omsTicketId, lead);
        }
        if (lead.phone) {
          byPhone.set(lead.phone, lead);
        }
        if (lead.omsUserId && lead.omsAppliedByName && lead.omsAppliedByName !== 'N/A') {
          this.omsAgentCache.set(Number(lead.omsUserId), lead.omsAppliedByName);
        }
      }

      let created = 0;
      let updated = 0;
      let skipped = 0;

      for (const item of results) {
        const phone = item.customerContact;
        if (!phone) {
          skipped++;
          continue;
        }

        const omsTicketId = item.ticketId || item.ticket_id || null;
        const existingLead = omsTicketId
          ? byTicketId.get(omsTicketId) || byPhone.get(phone) || null
          : byPhone.get(phone) || null;

        const omsTicketStatus = item.ticketStatus || item.loanStatus || '';
        const omsApprovedAmount = parseFloat(item.approvedAmount) || 0;
        const omsDisbursedAmount = parseFloat(item.disbursedAmount) || 0;
        const omsUserId = item.appliedBy || null;
        const omsProvider = item.applicationProvider || item.provider || '';
        const omsTenure = parseInt(item.applicationTenure) || 0;
        const omsLeadType = item.leadType || '';
        const leadSource = item.applicationSource || item.source || item.leadType || 'OMS';

        const appliedByNum = item.appliedBy ? Number(item.appliedBy) : null;
        const omsAppliedByName =
          (appliedByNum && this.omsAgentCache.get(appliedByNum)) ||
          (existingLead?.omsAppliedByName && existingLead.omsAppliedByName !== 'N/A'
            ? existingLead.omsAppliedByName
            : '') ||
          (item.appliedByName && item.appliedByName !== 'N/A' ? item.appliedByName : '');

        if (omsAppliedByName && appliedByNum) {
          this.omsAgentCache.set(appliedByNum, omsAppliedByName);
        }

        if (!existingLead) {
          const leadId = 'L' + Date.now().toString() + Math.floor(Math.random() * 1000);
          const omsCreatedAt = item.created_at || item.createdAt;

          const newLead = new this.leadModel({
            leadId,
            fullName: item.customerName || 'Unknown OMS Lead',
            phone,
            email: item.customerEmail || '',
            city: item.customerLocation || '',
            loanType: item.loanType || '',
            loanAmount: parseFloat(item.applicationAmount) || 0,
            leadSource,
            status: LeadStatus.NEW,
            omsTicketStatus,
            omsApprovedAmount,
            omsDisbursedAmount,
            omsUserId,
            omsTicketId,
            omsAppliedByName,
            omsProvider,
            omsTenure,
            omsLeadType,
            ...(omsCreatedAt ? { createdAt: new Date(omsCreatedAt) } : {}),
          } as any);

          await newLead.save();

          await this.timelineModel.create({
            timelineId: 'T' + Date.now().toString() + Math.floor(Math.random() * 1000),
            entityType: TimelineType.LEAD,
            entityId: newLead._id,
            action: TimelineAction.CREATED,
            title: 'Lead Synced from OMS',
            description: `Lead created via OMS Sync from ticket ${item.ticketId || item.applicationId}`,
            metadata: { omsApplicationId: item.applicationId, source: 'OMS' },
          });

          await this.lifecycleEventsService.transitionStage({
            entityType: 'Lead',
            entityId: newLead._id.toString(),
            leadId: newLead._id.toString(),
            eventType: LifecycleEventType.LEAD_CREATED,
            toStage: LeadStatus.NEW,
            source: LifecycleEventSource.OMS,
            omsId: String(item.applicationId),
          });

          created++;
        } else {
          const hasChanges =
            existingLead.omsTicketStatus !== omsTicketStatus ||
            existingLead.omsApprovedAmount !== omsApprovedAmount ||
            existingLead.omsDisbursedAmount !== omsDisbursedAmount ||
            existingLead.omsUserId !== omsUserId ||
            existingLead.omsTicketId !== omsTicketId ||
            (Boolean(omsAppliedByName) && existingLead.omsAppliedByName !== omsAppliedByName) ||
            existingLead.omsProvider !== omsProvider ||
            existingLead.omsTenure !== omsTenure ||
            existingLead.omsLeadType !== omsLeadType ||
            (Boolean(leadSource) && existingLead.leadSource !== leadSource);

          if (hasChanges) {
            existingLead.omsTicketStatus = omsTicketStatus;
            existingLead.omsApprovedAmount = omsApprovedAmount;
            existingLead.omsDisbursedAmount = omsDisbursedAmount;
            existingLead.omsUserId = omsUserId;
            existingLead.omsTicketId = omsTicketId;
            if (omsAppliedByName) existingLead.omsAppliedByName = omsAppliedByName;
            existingLead.omsProvider = omsProvider;
            existingLead.omsTenure = omsTenure;
            existingLead.omsLeadType = omsLeadType;
            if (leadSource) existingLead.leadSource = leadSource;
            await existingLead.save();
            updated++;
          } else {
            skipped++;
          }
        }
      }

      if (created > 0 || updated > 0) {
        this.leadsStatsCache = null;
      }

      return { success: true, created, updated, skipped };
    } catch (err: any) {
      this.recordOmsFailure();
      console.warn(`[OMS Sync] Warning during OMS sync: ${err.message}`);
      return { success: false, message: err.message };
    } finally {
      this.isSyncing = false;
    }
  }

  /**
   * Persist fetched OMS ticket histories into MongoDB timelines in a single bulk operation
   */
  private async saveOmsHistoriesToDb(ticketId: string, histories: any[]) {
    if (!Array.isArray(histories) || histories.length === 0) return;
    const numericTicketId = Number(ticketId);
    if (isNaN(numericTicketId)) return;

    const lead = await this.leadModel
      .findOne({ omsTicketId: numericTicketId, isDeleted: false })
      .select('_id')
      .lean();
    if (!lead?._id) return;

    const validHistories = histories.filter((h) => h && h.id !== undefined && h.id !== null);
    if (validHistories.length === 0) return;

    const histIds = validHistories.map((h) => h.id);
    const existing = await this.timelineModel
      .find({ 'metadata.omsHistoryId': { $in: histIds } })
      .select('metadata.omsHistoryId')
      .lean();

    const existingSet = new Set(existing.map((e: any) => e?.metadata?.omsHistoryId));
    const nowTs = Date.now();
    const toInsert = validHistories
      .filter((h) => !existingSet.has(h.id))
      .map((h, idx) => ({
        timelineId: `T${nowTs}-${h.id}-${idx}-${Math.floor(Math.random() * 1000)}`,
        entityType: TimelineType.LEAD,
        entityId: lead._id,
        action: TimelineAction.ACTIVITY,
        title: 'OMS Action',
        description: h.action || 'Ticket updated',
        metadata: { omsHistoryId: h.id, user_name: h.user_name || '', source: 'OMS' },
        createdAt: h.created_at ? new Date(h.created_at) : new Date(),
      }));

    if (toInsert.length > 0) {
      await this.timelineModel.insertMany(toInsert, { ordered: false }).catch(() => { });
    }
  }

  private async fetchOmsEndpointWithFallback(path: string): Promise<{ status: number; data: any }> {
    const baseUrl = process.env.OMS_BASE_URL || 'https://admin.f2fintech.in';
    const companyId = process.env.OMS_COMPANY_ID || '101';

    const parseJsonSafe = async (res: Response) => {
      const ct = res.headers.get('content-type') || '';
      return ct.includes('application/json') ? res.json() : null;
    };

    const response = await fetch(`${baseUrl}${path}`, {
      headers: { companyid: companyId, Accept: 'application/json', 'User-Agent': 'F2CRM-Server/1.0' },
      signal: AbortSignal.timeout(15000),
    });
    let data = await parseJsonSafe(response);

    if (response.status === 404 || (data && !data?.data && data?.statusCode === 404)) {
      const fallbackId = companyId === '101' ? '6' : '101';
      const alt = await fetch(`${baseUrl}${path}`, {
        headers: { companyid: fallbackId, Accept: 'application/json', 'User-Agent': 'F2CRM-Server/1.0' },
        signal: AbortSignal.timeout(15000),
      });
      const altData = await parseJsonSafe(alt);
      if (altData?.data) {
        return { status: alt.status, data: altData };
      }
    }

    return { status: response.status, data };
  }

  /**
   * 100% On-Demand OMS History:
   * 1) Instant (<15ms) return from RAM cache or MongoDB `timelines` if already synced
   * 2) Fetches remote OMS only on first visit or explicit Refresh (?refresh=true), then persists to MongoDB
   */
  async trackLoanPublic(rawQuery: string) {
    const q = String(rawQuery || '').trim();
    if (!q || q.length < 4) {
      throw new BadRequestException(
        'Enter a valid Ticket ID or 10-digit Mobile Number.',
      );
    }

    const digits = q.replace(/\D/g, '');
    let cachedLead: any = null;
    let ticketIdToFetch = '';

    if (digits.length === 10) {
      cachedLead = await this.leadModel
        .findOne({
          isDeleted: false,
          phone: { $regex: `${digits}$` },
        })
        .sort({ updatedAt: -1 })
        .select(
          'leadId fullName phone loanType loanAmount omsTicketId omsTicketStatus omsApprovedAmount omsDisbursedAmount omsProvider omsTenure createdAt updatedAt status',
        )
        .lean()
        .exec();
      if (cachedLead?.omsTicketId) {
        ticketIdToFetch = String(cachedLead.omsTicketId);
      }
    } else if (/^\d{4,8}$/.test(q)) {
      ticketIdToFetch = q;
      cachedLead = await this.leadModel
        .findOne({ isDeleted: false, omsTicketId: Number(q) })
        .select(
          'leadId fullName phone loanType loanAmount omsTicketId omsTicketStatus omsApprovedAmount omsDisbursedAmount omsProvider omsTenure createdAt updatedAt status',
        )
        .lean()
        .exec();
    } else {
      cachedLead = await this.leadModel
        .findOne({ isDeleted: false, leadId: q })
        .select(
          'leadId fullName phone loanType loanAmount omsTicketId omsTicketStatus omsApprovedAmount omsDisbursedAmount omsProvider omsTenure createdAt updatedAt status',
        )
        .lean()
        .exec();
      if (cachedLead?.omsTicketId) {
        ticketIdToFetch = String(cachedLead.omsTicketId);
      }
    }

    let detailData: any = null;
    let historyData: any[] = [];
    if (ticketIdToFetch) {
      const [detailRes, histRes] = await Promise.allSettled([
        this.getOmsDetail(ticketIdToFetch, false),
        this.getOmsHistory(ticketIdToFetch, false),
      ]);
      if (detailRes.status === 'fulfilled' && detailRes.value?.data) {
        detailData = detailRes.value.data;
      }
      if (histRes.status === 'fulfilled' && Array.isArray(histRes.value?.data)) {
        historyData = histRes.value.data;
      }
    }

    if (!detailData && !cachedLead) {
      throw new NotFoundException(
        'No loan application found for that Ticket ID or Mobile Number.',
      );
    }

    const d = detailData || {};
    const sanitizedTimeline = (historyData || []).map((item: any) => ({
      stage: item?.stage || item?.status || 'Update',
      date: item?.date || item?.createdAt || item?.created_at || null,
      remarks: item?.remarks || item?.note || '',
    }));

    return {
      success: true,
      data: {
        ticketId: d.ticketId || ticketIdToFetch || cachedLead?.leadId || q,
        customerName: this.maskCustomerName(
          d.customerName || d.name || cachedLead?.fullName,
        ),
        customerContact: this.maskPhone(
          d.customerContact || d.contactNo || d.phone || cachedLead?.phone,
        ),
        applicationAmount:
          d.applicationAmount || d.amount || cachedLead?.loanAmount || 0,
        approvedAmount:
          d.approved_amount ||
          d.approvedAmount ||
          cachedLead?.omsApprovedAmount ||
          null,
        disbursedAmount:
          d.disbursed_amount ||
          d.disbursedAmount ||
          cachedLead?.omsDisbursedAmount ||
          null,
        provider:
          d.provider || d.bankName || cachedLead?.omsProvider || 'Partner Bank',
        ticketStatus: String(
          d.employeeStatus ||
            d.status ||
            d.ticketStatus ||
            d.loanStatus ||
            cachedLead?.omsTicketStatus ||
            cachedLead?.status ||
            'IN_PROCESS',
        ).toUpperCase(),
        loanType:
          d.loanType || d.leadType || cachedLead?.loanType || 'Loan',
        tenure: d.applicationTenure || d.tenure || cachedLead?.omsTenure || null,
        createdAt:
          d.applicationDate ||
          d.createdAt ||
          d.created_at ||
          d.date ||
          cachedLead?.createdAt ||
          null,
        updatedAt:
          d.updatedAt || d.updated_at || cachedLead?.updatedAt || null,
      },
      timeline: sanitizedTimeline,
    };
  }

  async getOmsHistory(ticketId: string, refresh = false) {
    const now = Date.now();
    if (!refresh) {
      const cached = this.omsHistoryCache.get(ticketId);
      if (cached && now - cached.timestamp < this.OMS_PROXY_CACHE_TTL) {
        return cached.data;
      }

      // DB-first instant lookup from MongoDB timelines (avoids waiting on slow remote OMS)
      const numericTicketId = Number(ticketId);
      if (!isNaN(numericTicketId)) {
        const lead = await this.leadModel
          .findOne({ omsTicketId: numericTicketId, isDeleted: false })
          .select('_id')
          .lean();

        if (lead?._id) {
          const dbItems = await this.timelineModel
            .find({
              entityId: { $in: [lead._id, lead._id.toString()] },
              'metadata.omsHistoryId': { $exists: true },
              isDeleted: false,
            })
            .sort({ createdAt: 1 })
            .lean();

          if (dbItems.length > 0) {
            const dbPayload = {
              success: true,
              source: 'crm_db',
              data: dbItems.map((t: any) => ({
                id: t.metadata?.omsHistoryId,
                action: t.description || t.title,
                user_name: t.metadata?.user_name || '',
                created_at: t.createdAt,
              })),
            };
            if (this.omsHistoryCache.size > 500) this.omsHistoryCache.clear();
            this.omsHistoryCache.set(ticketId, { data: dbPayload, timestamp: now });
            return dbPayload;
          }
        }
      }
    }

    const inFlight = this.inFlightHistoryCalls.get(ticketId);
    if (inFlight && !refresh) {
      return inFlight;
    }

    const promise = (async () => {
      try {
        const { status, data } = await this.fetchOmsEndpointWithFallback(`/api/v1/get-ticket-histories/${ticketId}`);

        if (data?.data && Array.isArray(data.data) && data.data.length > 0) {
          this.saveOmsHistoriesToDb(ticketId, data.data).catch(() => { });
          if (this.omsHistoryCache.size > 500) this.omsHistoryCache.clear();
          this.omsHistoryCache.set(ticketId, { data, timestamp: Date.now() });
        }

        return data || { success: false, data: [], message: `OMS returned status ${status}` };
      } catch (error: any) {
        return { success: false, message: error.message };
      } finally {
        this.inFlightHistoryCalls.delete(ticketId);
      }
    })();

    this.inFlightHistoryCalls.set(ticketId, promise);
    return promise;
  }

  /**
   * 100% On-Demand OMS Detail (5-minute cache + single-flight deduplication + MongoDB write-back)
   */
  async getOmsDetail(ticketId: string, refresh = false) {
    const now = Date.now();
    if (!refresh) {
      const cached = this.omsDetailCache.get(ticketId);
      if (cached && now - cached.timestamp < this.OMS_PROXY_CACHE_TTL) {
        return cached.data;
      }
    }

    const inFlight = this.inFlightDetailCalls.get(ticketId);
    if (inFlight && !refresh) {
      return inFlight;
    }

    const promise = (async () => {
      try {
        const { status, data } = await this.fetchOmsEndpointWithFallback(`/api/v1/get-ticket-with-detail/${ticketId}`);

        // Write-back live OMS status & agent details to MongoDB whenever user checks live status
        if (data?.data) {
          const d = data.data;
          const numericTicketId = Number(ticketId);
          const updateFields: any = {};
          if (d.ticketStatus || d.loanStatus) updateFields.omsTicketStatus = d.ticketStatus || d.loanStatus;
          if (d.approvedAmount !== undefined) updateFields.omsApprovedAmount = parseFloat(d.approvedAmount) || 0;
          if (d.disbursedAmount !== undefined) updateFields.omsDisbursedAmount = parseFloat(d.disbursedAmount) || 0;
          if (d.appliedByName && d.appliedByName !== 'N/A') updateFields.omsAppliedByName = d.appliedByName;
          if (d.applicationProvider || d.provider) updateFields.omsProvider = d.applicationProvider || d.provider;
          if (d.applicationTenure !== undefined) updateFields.omsTenure = parseInt(d.applicationTenure) || 0;
          if (d.leadType) updateFields.omsLeadType = d.leadType;

          if (Object.keys(updateFields).length > 0 && !isNaN(numericTicketId)) {
            this.leadModel
              .updateMany({ omsTicketId: numericTicketId, isDeleted: false }, { $set: updateFields })
              .exec()
              .catch(() => { });
            this.leadsStatsCache = null;
          }

          if (this.omsDetailCache.size > 500) this.omsDetailCache.clear();
          this.omsDetailCache.set(ticketId, { data, timestamp: Date.now() });
        }

        return data || { success: false, message: `OMS returned status ${status}` };
      } catch (error: any) {
        return { success: false, message: error.message };
      } finally {
        this.inFlightDetailCalls.delete(ticketId);
      }
    })();

    this.inFlightDetailCalls.set(ticketId, promise);
    return promise;
  }
}