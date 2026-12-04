import {
  Injectable,
  NotFoundException,
  BadRequestException,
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
    private readonly lifecycleEventsService: LifecycleEventsService,
  ) { }

  private leadsStatsCache: { timestamp: number; data: any } | null = null;
  private readonly LEADS_STATS_TTL = 45 * 1000; // 45 seconds cache

  async create(createLeadDto: CreateLeadDto, userId?: any): Promise<Lead> {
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

  async findAll(query: any): Promise<any> {
    const {
      page = 1,
      limit = 10,
      isAssigned,
      assignedTo,
      search,
      status,
      isDoctor,
      leadSource,
      priority,
      city,
      loanType,
      fromDate,
      toDate,
    } = query;
    const skip = (page - 1) * limit;

    const finalFilter: any = { isDeleted: false };
    const andConditions: any[] = [];

    if (isAssigned === 'true' || assignedTo === 'assigned') {
      andConditions.push({ $or: [{ assignedTo: { $exists: true, $ne: null } }, { omsUserId: { $exists: true, $ne: null } }, { omsAppliedByName: { $exists: true, $ne: '' } }] });
    } else if (isAssigned === 'false' || assignedTo === 'unassigned') {
      andConditions.push({ $and: [{ assignedTo: { $exists: false } }, { omsUserId: null }, { $or: [{ omsAppliedByName: { $exists: false } }, { omsAppliedByName: '' }] }] });
    } else if (assignedTo && assignedTo !== 'all') {
      const isOid = Types.ObjectId.isValid(assignedTo);
      if (isOid) {
        andConditions.push({
          $or: [
            { assignedTo },
            { assignedTo: new Types.ObjectId(assignedTo) },
          ],
        });
      } else {
        andConditions.push({ assignedTo });
      }
    }

    if (isDoctor === 'true') {
      andConditions.push({
        $or: [
          { fullName: { $regex: '^dr\\.?\\s', $options: 'i' } },
          { loanType: { $regex: 'doctor', $options: 'i' } },
          { omsLeadType: { $regex: 'doctor', $options: 'i' } }
        ]
      });
    }

    if (search) {
      andConditions.push({
        $or: [
          { fullName: new RegExp(search, 'i') },
          { email: new RegExp(search, 'i') },
          { phone: new RegExp(search, 'i') },
          { loanType: new RegExp(search, 'i') },
          { omsLeadType: new RegExp(search, 'i') }
        ]
      });
    }

    if (status && status.toUpperCase() !== 'ALL') {
      const upper = status.toUpperCase();
      if (['APPROVED', 'REJECTED', 'DISBURSED'].includes(upper)) {
        andConditions.push({ omsTicketStatus: { $regex: status, $options: 'i' } });
      } else if (upper === 'FOLLOW_UP') {
        andConditions.push({ status: { $nin: [LeadStatus.CONVERTED, LeadStatus.LOST] } });
      } else if (upper === 'NOTION') {
        andConditions.push({
          $or: [
            { leadSource: { $regex: 'notion', $options: 'i' } },
            { omsLeadType: { $regex: 'notion', $options: 'i' } }
          ]
        });
      } else if (upper === 'DIALER' || upper === 'DIALLER') {
        andConditions.push({
          $or: [
            { leadSource: { $regex: 'diall?er', $options: 'i' } },
            { omsLeadType: { $regex: 'diall?er', $options: 'i' } }
          ]
        });
      } else {
        andConditions.push({ status });
      }
    }

    if (leadSource && leadSource.toUpperCase() !== 'ALL') {
      andConditions.push({
        $or: [
          { leadSource: { $regex: leadSource, $options: 'i' } },
          { omsLeadType: { $regex: leadSource, $options: 'i' } }
        ]
      });
    }

    if (priority && priority.toUpperCase() !== 'ALL') {
      andConditions.push({ priority });
    }

    if (city) {
      andConditions.push({ city: { $regex: city, $options: 'i' } });
    }

    if (loanType) {
      andConditions.push({ loanType: { $regex: loanType, $options: 'i' } });
    }

    if (query.omsAppliedByName) {
      andConditions.push({
        $or: [
          { omsAppliedByName: { $regex: query.omsAppliedByName, $options: 'i' } },
          { leadSource: { $regex: query.omsAppliedByName, $options: 'i' } }
        ]
      });
    }

    if (fromDate || toDate) {
      const dateFilter: any = {};
      if (fromDate) dateFilter.$gte = new Date(fromDate);
      if (toDate) {
        const to = new Date(toDate);
        to.setHours(23, 59, 59, 999);
        dateFilter.$lte = to;
      }
      andConditions.push({ createdAt: dateFilter });
    }

    if (andConditions.length > 0) {
      finalFilter.$and = andConditions;
    }

    const parsedLimit = Number(limit) || 10;
    const parsedSkip = Number(skip) || 0;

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
        page: Number(page),
        limit: Number(limit),
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async addDocument(
    id: string,
    body: { type: string; url: string },
    userId?: any,
  ): Promise<Lead> {
    const lead = await this.leadModel.findById(id);
    if (!lead) throw new NotFoundException('Lead not found');

    lead.documents.push({ type: body.type, url: body.url, verified: false });
    const savedLead = await lead.save();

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

  async convertToCustomer(id: string, userId?: any): Promise<Customer> {
    const lead = await this.leadModel.findById(id);
    if (!lead) throw new NotFoundException('Lead not found');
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

  async getDashboardStats(): Promise<any> {
    const now = Date.now();
    if (this.leadsStatsCache && now - this.leadsStatsCache.timestamp < this.LEADS_STATS_TTL) {
      return this.leadsStatsCache.data;
    }

    const [
      totalLeads,
      convertedLeads,
      approvedLeads,
      rejectedLeads,
      disbursedLeads,
      activeLeads,
      newLeads,
      dialerCount,
      notionCount
    ] = await Promise.all([
      this.leadModel.countDocuments({ isDeleted: false }),
      this.leadModel.countDocuments({ isDeleted: false, status: LeadStatus.CONVERTED }),
      this.leadModel.countDocuments({ isDeleted: false, omsTicketStatus: { $regex: 'approved', $options: 'i' } }),
      this.leadModel.countDocuments({ isDeleted: false, omsTicketStatus: { $regex: 'rejected', $options: 'i' } }),
      this.leadModel.countDocuments({ isDeleted: false, omsTicketStatus: { $regex: 'disbursed', $options: 'i' } }),
      this.leadModel.countDocuments({
        isDeleted: false,
        status: { $nin: [LeadStatus.CONVERTED, LeadStatus.LOST] }
      }),
      this.leadModel.countDocuments({ isDeleted: false, status: LeadStatus.NEW }),
      this.leadModel.countDocuments({
        isDeleted: false,
        $or: [
          { leadSource: { $regex: 'diall?er', $options: 'i' } },
          { omsLeadType: { $regex: 'diall?er', $options: 'i' } }
        ]
      }),
      this.leadModel.countDocuments({
        isDeleted: false,
        $or: [
          { leadSource: { $regex: 'notion', $options: 'i' } },
          { omsLeadType: { $regex: 'notion', $options: 'i' } }
        ]
      })
    ]);

    // Source distribution
    const sourceStats = await this.leadModel.aggregate([
      { $match: { isDeleted: false } },
      { $group: { _id: '$leadSource', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 100 }
    ]);

    // Active aging > 14 days
    const twoWeeksAgo = new Date();
    twoWeeksAgo.setDate(twoWeeksAgo.getDate() - 14);

    const inactiveLeads = await this.leadModel.countDocuments({
      isDeleted: false,
      status: { $nin: [LeadStatus.CONVERTED, LeadStatus.LOST] },
      updatedAt: { $lt: twoWeeksAgo }
    });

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

    const doctorLeadsList = await this.leadModel.find({
      isDeleted: false,
      $or: [
        { loanType: { $regex: 'doctor', $options: 'i' } },
        { omsLeadType: { $regex: 'doctor', $options: 'i' } }
      ]
    }).select('omsTicketStatus').lean();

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

    this.leadsStatsCache = { timestamp: now, data: responseData };
    return responseData;
  }

  async findOne(id: string): Promise<Lead> {
    const lead = await this.leadModel.findOne({ _id: id, isDeleted: false });
    if (!lead) throw new NotFoundException('Lead not found');
    return lead;
  }

  async update(id: string, updateData: any, userId?: any): Promise<Lead> {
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
      await this.timelineModel.insertMany(toInsert, { ordered: false }).catch(() => {});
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
          this.saveOmsHistoriesToDb(ticketId, data.data).catch(() => {});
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
              .catch(() => {});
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