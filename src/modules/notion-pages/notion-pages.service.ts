import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  OnModuleInit,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { NotionPage, NotionPageDocument } from './schemas/notion-page.schema';
import { NotionLead, NotionLeadDocument } from './schemas/notion-lead.schema';
import { User, UserDocument } from '../users/schemas/user.schema';
import { Team, TeamDocument } from '../teams/schemas/team.schema';
import { NotificationsService } from '../notifications/notifications.service';
import { MailService } from '../mail/mail.service';
import { Cron } from '@nestjs/schedule';

@Injectable()
export class NotionPagesService implements OnModuleInit {
  constructor(
    @InjectModel(NotionPage.name)
    private readonly pageModel: Model<NotionPageDocument>,
    @InjectModel(NotionLead.name)
    private readonly leadModel: Model<NotionLeadDocument>,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(Team.name) private readonly teamModel: Model<TeamDocument>,
    private readonly notificationsService: NotificationsService,
    private readonly mailService: MailService,
  ) { }

  private remarksCacheMap = new Map<
    string,
    { data: any[]; timestamp: number; stale?: boolean }
  >();
  private remarksInFlightMap = new Map<string, Promise<any[]>>();
  private remarksLastRebuildAt = new Map<string, number>();
  private readonly REMARKS_CACHE_TTL = 300 * 1000; // 5 minutes in-memory cache with SWR
  private readonly REMARKS_REBUILD_COOLDOWN = 30 * 1000; // Minimum 30s between heavy rebuilds

  private assignmentLogsCacheMap = new Map<
    string,
    {
      allLogs: any[];
      usersList: any[];
      teams: string[];
      timestamp: number;
      stale?: boolean;
    }
  >();
  private assignmentLogsInFlightMap = new Map<string, Promise<any>>();
  private readonly ASSIGNMENT_LOGS_TTL = 60 * 1000;

  private treeCacheMap = new Map<string, { data: any; timestamp: number }>();
  private readonly TREE_CACHE_TTL = 45 * 1000; // 45 seconds cache for instant tree loading

  private dashboardStatsCacheMap = new Map<string, { data: any; timestamp: number }>();
  private readonly DASHBOARD_STATS_TTL = 45 * 1000; // 45 seconds cache for ultra-fast dashboard

  private markRemarksCachesStale() {
    for (const entry of this.remarksCacheMap.values()) {
      entry.stale = true;
    }
    for (const entry of this.assignmentLogsCacheMap.values()) {
      entry.stale = true;
    }
  }

  public invalidateCache() {
    this.markRemarksCachesStale();
    this.treeCacheMap.clear();
    this.dashboardStatsCacheMap.clear();
  }

  public invalidateRemarksCache() {
    this.markRemarksCachesStale();
    this.treeCacheMap.clear();
    this.dashboardStatsCacheMap.clear();
  }

  public invalidateTreeCache() {
    this.treeCacheMap.clear();
  }

  private buildNonEmptyFieldExpr(
    rowVar: string,
    field: string,
    emptyValues: string[],
  ) {
    return {
      $not: {
        $in: [
          {
            $toLower: {
              $trim: {
                input: {
                  $convert: {
                    input: `$$${rowVar}.${field}`,
                    to: 'string',
                    onError: '',
                    onNull: '',
                  },
                },
              },
            },
          },
          emptyValues,
        ],
      },
    };
  }

  private buildWorkedRowCond(rowVar: string) {
    const emptyDispValues = [
      '',
      '-',
      '—',
      'null',
      'undefined',
      'pending',
      'select',
      'select...',
      'select disposition',
      'none',
      'n/a',
      'na',
    ];
    const emptyNoteValues = ['', '-', '—', 'null', 'undefined', 'none', 'n/a', 'na'];

    return {
      $or: [
        this.buildNonEmptyFieldExpr(rowVar, 'disposition', emptyDispValues),
        this.buildNonEmptyFieldExpr(rowVar, 'Disposition', emptyDispValues),
        this.buildNonEmptyFieldExpr(rowVar, 'feedback_notes', emptyNoteValues),
        this.buildNonEmptyFieldExpr(rowVar, 'remarks', emptyNoteValues),
        this.buildNonEmptyFieldExpr(rowVar, 'Remarks', emptyNoteValues),
        this.buildNonEmptyFieldExpr(rowVar, 'feedback', emptyNoteValues),
        this.buildNonEmptyFieldExpr(rowVar, 'notes', emptyNoteValues),
        this.buildNonEmptyFieldExpr(rowVar, 'Notes', emptyNoteValues),
      ],
    };
  }

  async onModuleInit() {
    try {
      console.log('Building NotionPage indexes for performance...');
      await this.pageModel.collection.createIndex(
        { isDeleted: 1, parentPageId: 1 },
        { background: true },
      );
      await this.pageModel.collection.createIndex(
        { isDeleted: 1, pageType: 1 },
        { background: true },
      );
      await this.pageModel.collection.createIndex(
        { isDeleted: 1, pageType: 1, updatedAt: -1 },
        { background: true },
      );
      await this.pageModel.collection.createIndex(
        { assignedMemberId: 1, isDeleted: 1, parentPageId: 1 },
        { background: true },
      );
      await this.pageModel.collection.createIndex(
        { teamId: 1, isDeleted: 1 },
        { background: true },
      );
      console.log('NotionPage indexes verified.');
      // Pre-warm Admin remarks cache asynchronously so first /notion-remarks visit is instant
      setTimeout(() => {
        this.getAllRemarks({ role: 'SUPER_ADMIN' }).catch(() => {});
      }, 6000);
    } catch (error) {
      console.error('Error building indexes:', error);
    }
  }

  async createPage(createDto: any, user: any) {
    let parentPageId = createDto.parentId;
    let assignedMemberId = null;

    if (parentPageId && parentPageId.startsWith('user_')) {
      assignedMemberId = parentPageId.replace('user_', '');
      parentPageId = null;
    }

    const role = user.role?.toUpperCase();

    if (!['SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'].includes(role)) {
      if (assignedMemberId && assignedMemberId !== user._id.toString()) {
        if (role === 'MANAGER') {
          const assignedUser = await this.userModel
            .findById(assignedMemberId)
            .lean();
          if (
            !assignedUser ||
            assignedUser.teamId?.toString() !== user.teamId?.toString()
          ) {
            throw new ForbiddenException(
              'Can only assign to your team members',
            );
          }
        } else if (role === 'TEAM_LEADER') {
          const assignedUser = await this.userModel
            .findById(assignedMemberId)
            .lean();
          if (
            !assignedUser ||
            assignedUser.reportsTo?.toString() !== user._id.toString()
          ) {
            throw new ForbiddenException(
              'Can only assign to your direct reports',
            );
          }
        } else {
          throw new ForbiddenException('You can only assign pages to yourself');
        }
      }
    }

    // A "team root folder" id (from the sidebar's Shared Workspaces roots) is a
    // Team _id, not a NotionPage _id. If a sub-page is created directly under a
    // team root, don't try to store it as parentPageId (no such Page exists) —
    // store it as a generic team page instead by leaving parentPageId null and
    // relying on teamId, matching how getTree() groups "genericPages".
    if (parentPageId && !parentPageId.startsWith('user_')) {
      const isTeamRoot = await this.teamModel.exists({ _id: parentPageId });
      if (isTeamRoot) {
        parentPageId = null;
      }
    }

    let effectiveAssignedMemberId: string | null = assignedMemberId;
    if (!effectiveAssignedMemberId && parentPageId && Types.ObjectId.isValid(parentPageId)) {
      let cursor = await this.pageModel
        .findById(parentPageId)
        .select('parentPageId assignedMemberId')
        .lean();
      const visited = new Set<string>();
      while (cursor && !cursor.assignedMemberId && cursor.parentPageId) {
        const pid = cursor.parentPageId.toString();
        if (visited.has(pid)) break;
        visited.add(pid);
        cursor = await this.pageModel
          .findById(pid)
          .select('parentPageId assignedMemberId')
          .lean();
      }
      if (cursor?.assignedMemberId) {
        effectiveAssignedMemberId = cursor.assignedMemberId.toString();
      }
    }

    const now = new Date();
    const initialAssignmentLogs = effectiveAssignedMemberId
      ? [
        {
          assignedTo: new Types.ObjectId(effectiveAssignedMemberId),
          assignedBy: user._id,
          assignedAt: now,
        },
      ]
      : [];

    const page = new this.pageModel({
      ...createDto,
      parentPageId: parentPageId ? new Types.ObjectId(parentPageId) : null,
      assignedMemberId: effectiveAssignedMemberId
        ? new Types.ObjectId(effectiveAssignedMemberId)
        : null,
      createdBy: user._id,
      teamId: user.teamId,
      assignmentLogs: initialAssignmentLogs,
    });

    const saved = await page.save();

    if (assignedMemberId && assignedMemberId !== user._id.toString()) {
      await this.notificationsService.createNotification({
        recipient: assignedMemberId,
        title: 'New Page Assigned',
        message: `You have been assigned to the new page "${saved.title}" by ${user.firstName} ${user.lastName}.`,
        type: 'PAGE_ASSIGNED',
        relatedPageId: saved._id.toString(),
      });

      // Fetch assignee to get email
      const assignee = await this.userModel.findById(assignedMemberId).lean();
      if (assignee && assignee.email) {
        this.mailService
          .sendPageAssignmentEmail(
            assignee.email,
            `${assignee.firstName} ${assignee.lastName}`,
            saved.title,
            saved._id.toString(),
          )
          .catch((e) => console.error('Mail error:', e));
      }
    }

    this.invalidateCache();
    return saved;
  }

  private toSafeObjectId(id: any): Types.ObjectId | null {
    if (!id) return null;
    if (id instanceof Types.ObjectId) return id;
    const str = id.toString();
    if (Types.ObjectId.isValid(str)) {
      return new Types.ObjectId(str);
    }
    return null;
  }

  private normalizeRole(roleStr?: string): string {
    return (roleStr || '').toUpperCase().replace(/[\s-]+/g, '_');
  }

  private async getRootAssignedMemberId(page: any): Promise<string | null> {
    let current = page;
    while (current && !current.assignedMemberId && current.parentPageId) {
      current = await this.pageModel.findById(current.parentPageId).lean();
    }
    return current?.assignedMemberId
      ? current.assignedMemberId.toString()
      : null;
  }

  private async checkAccess(page: any, user: any) {
    const rawRole = this.normalizeRole(user?.role);
    if (['SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'].includes(rawRole)) return true;

    const userObjId = this.toSafeObjectId(user?._id);
    const userStr = user?._id ? user._id.toString() : '';
    const userTeamIdStr = user?.teamId ? user.teamId.toString() : '';

    const assignedToId = await this.getRootAssignedMemberId(page);

    if (assignedToId) {
      if (assignedToId === userStr) return true;

      const assignedUser = await this.userModel.findById(assignedToId).lean();
      if (!assignedUser) return false;

      const assignedUserTeamStr = assignedUser.teamId ? assignedUser.teamId.toString() : '';

      // Direct report check (for TLs/Managers)
      if (assignedUser.reportsTo?.toString() === userStr) {
        return true;
      }

      // Manager check: either in same team, or manager manages assignedUser's team
      if (rawRole === 'MANAGER') {
        if (userTeamIdStr && assignedUserTeamStr === userTeamIdStr) return true;
        if (assignedUserTeamStr) {
          const managesTeam = await this.teamModel.exists({
            _id: this.toSafeObjectId(assignedUserTeamStr),
            isActive: { $ne: false },
            $or: [{ managerId: userObjId }, { members: userObjId }],
          });
          if (managesTeam) return true;
        }
      }

      // Team Leader check: strictly direct reports
      if (['TEAM_LEADER', 'TL', 'LEADER'].includes(rawRole)) {
        if (assignedUser.reportsTo?.toString() === userStr) return true;
        return false;
      }

      return false;
    }

    if (page.teamId) {
      const pageTeamIdStr = page.teamId.toString();
      if (userTeamIdStr && pageTeamIdStr === userTeamIdStr) return true;

      const pageTeam = await this.teamModel.findById(page.teamId).lean();
      if (pageTeam) {
        if (pageTeam.managerId?.toString() === userStr) return true;
        if (pageTeam.members?.some((m: any) => m.toString() === userStr)) return true;
      }
      if (page.createdBy?.toString() === userStr) return true;
      return false;
    }

    if (page.createdBy?.toString() === userStr) return true;
    return false;
  }

  async resolveUserTeamName(user: any): Promise<string> {
    try {
      const rawRole = this.normalizeRole(user?.role);
      const isAdmin = ['SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'].includes(rawRole);
      if (isAdmin) return 'CRM Workspace';

      if (['TEAM_LEADER', 'TL', 'LEADER'].includes(rawRole)) {
        return `${user?.firstName || 'My'}’s Team`;
      }

      const userObjId = this.toSafeObjectId(user?._id);
      const userTeamObjId = this.toSafeObjectId(user?.teamId);

      // 1. By direct user.teamId
      if (userTeamObjId) {
        const t = await this.teamModel.findById(userTeamObjId).select('name').lean();
        if (t?.name) return t.name;
      }

      // 2. By team membership in teams collection
      if (userObjId) {
        const t = await this.teamModel
          .findOne({ members: userObjId, isActive: { $ne: false } })
          .select('name')
          .lean();
        if (t?.name) return t.name;
      }

      // 3. By managerId of team
      if (userObjId) {
        const t = await this.teamModel
          .findOne({ managerId: userObjId, isActive: { $ne: false } })
          .select('name')
          .lean();
        if (t?.name) return t.name;
      }

      // 4. By assigned sheet's teamId
      if (userObjId) {
        const pageWithTeam = await this.pageModel
          .findOne({
            assignedMemberId: userObjId as any,
            teamId: { $ne: null },
            isDeleted: { $ne: true },
          })
          .select('teamId')
          .lean();
        if (pageWithTeam?.teamId) {
          const t = await this.teamModel.findById(pageWithTeam.teamId).select('name').lean();
          if (t?.name) return t.name;
        }
      }

      // 5. By reportsTo (manager / team lead)
      if (user?.reportsTo) {
        const manager = await this.userModel.findById(user.reportsTo).select('firstName lastName teamId').lean();
        if (manager) {
          if (manager.teamId) {
            const t = await this.teamModel.findById(manager.teamId).select('name').lean();
            if (t?.name) return t.name;
          }
          const mgrName = `${manager.firstName} ${manager.lastName || ''}`.trim();
          if (mgrName) return mgrName;
        }
      }

      // 6. By assigned sheet's creator (e.g. sheet created by Manu Bhardwaj and assigned to this user)
      if (userObjId) {
        const assignedPage = await this.pageModel
          .findOne({
            assignedMemberId: userObjId as any,
            isDeleted: { $ne: true },
          })
          .select('createdBy')
          .lean();
        if (assignedPage?.createdBy) {
          const creator = await this.userModel.findById(assignedPage.createdBy).select('firstName lastName teamId').lean();
          if (creator) {
            if (creator.teamId) {
              const t = await this.teamModel.findById(creator.teamId).select('name').lean();
              if (t?.name) return t.name;
            }
            const creatorName = `${creator.firstName} ${creator.lastName || ''}`.trim();
            if (creatorName) return creatorName;
          }
        }
      }

      // 7. Fallback for Team Leader or Manager
      if (['TEAM_LEADER', 'TL', 'LEADER', 'MANAGER'].includes(rawRole)) {
        if (user?.teamId) {
          const t = await this.teamModel.findById(user.teamId).select('name').lean();
          if (t?.name) return t.name;
        }
        return `${user?.firstName || 'My'}’s Team`;
      }

      return 'CRM Workspace';
    } catch (err) {
      console.error('[resolveUserTeamName] Error:', err);
      return 'CRM Workspace';
    }
  }

  async getTree(user: any) {
    try {
      const rawRole = this.normalizeRole(user?.role);
      const isAdmin = ['SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'].includes(rawRole);
      const isManager = rawRole === 'MANAGER';
      const isTeamLeader = ['TEAM_LEADER', 'TL', 'LEADER'].includes(rawRole);

      const userObjId = this.toSafeObjectId(user?._id);
      const userStr = user?._id ? user._id.toString() : '';
      const userTeamObjId = this.toSafeObjectId(user?.teamId);
      const userTeamStr = user?.teamId ? user.teamId.toString() : '';

      // Check In-Memory Cache for ultra-fast instant response (< 5ms)
      const cacheKey = `${rawRole}_${userStr}`;
      const cached = this.treeCacheMap.get(cacheKey);
      const now = Date.now();
      if (cached && now - cached.timestamp < this.TREE_CACHE_TTL) {
        return cached.data;
      }

      // Fast parallel fetch with INCLUSIVE projections (skips multi-megabyte `rows` and `content` arrays)
      const pagesPromise = this.pageModel
        .find({ isDeleted: { $ne: true } })
        .select('_id title pageType section parentPageId assignedMemberId teamId createdBy sharedWith')
        .lean();

      let teamsPromise: Promise<any[]>;
      let usersPromise: Promise<any[]>;

      if (isAdmin) {
        teamsPromise = this.teamModel
          .find({ isActive: { $ne: false } })
          .select('_id name managerId members isActive')
          .lean();
        usersPromise = this.userModel
          .find({ isActive: { $ne: false } })
          .select('_id firstName lastName email role teamId reportsTo isActive')
          .lean();
      } else {
        const teamQueryConds: any[] = [];
        if (userObjId) {
          teamQueryConds.push({ members: userObjId });
          teamQueryConds.push({ members: userStr });
          if (isManager) {
            teamQueryConds.push({ managerId: userObjId });
            teamQueryConds.push({ managerId: userStr });
          }
        }
        if (userTeamObjId) {
          teamQueryConds.push({ _id: userTeamObjId });
        }
        if (userTeamStr) {
          try {
            teamQueryConds.push({ _id: new Types.ObjectId(userTeamStr) });
          } catch (_) { }
        }

        teamsPromise = teamQueryConds.length > 0
          ? this.teamModel
            .find({ isActive: { $ne: false }, $or: teamQueryConds })
            .select('_id name managerId members isActive')
            .lean()
          : Promise.resolve([]);

        if (isManager) {
          usersPromise = this.userModel
            .find({
              isActive: { $ne: false },
              $or: [
                ...(userTeamObjId ? [{ teamId: userTeamObjId }] : []),
                ...(userObjId ? [{ _id: userObjId }] : []),
              ],
            })
            .select('_id firstName lastName email role teamId reportsTo isActive')
            .lean();
        } else if (isTeamLeader) {
          usersPromise = this.userModel
            .find({
              isActive: { $ne: false },
              $or: [
                ...(userObjId ? [{ reportsTo: userObjId }] : []),
                ...(userObjId ? [{ _id: userObjId }] : []),
                ...(user?.reportsTo ? [{ _id: this.toSafeObjectId(user.reportsTo) }] : []),
              ],
            })
            .select('_id firstName lastName email role teamId reportsTo isActive')
            .lean();
        } else {
          usersPromise = userObjId
            ? this.userModel
              .find({ isActive: { $ne: false }, _id: userObjId })
              .select('_id firstName lastName email role teamId reportsTo isActive')
              .lean()
            : Promise.resolve([]);
        }
      }

      // Execute all 3 queries in parallel
      const [allPages, activeTeams, fetchedUsers] = await Promise.all([
        pagesPromise,
        teamsPromise,
        usersPromise,
      ]);

      let allUsers = fetchedUsers;

      // If team leader or manager has extra relevant users (e.g. team manager)
      if (!isAdmin) {
        if (isManager) {
          const teamMemberIds = activeTeams.flatMap((t: any) =>
            (t.members || []).map((m: any) => this.toSafeObjectId(m)),
          ).filter(Boolean);

          if (teamMemberIds.length > 0) {
            const extraUsers = await this.userModel
              .find({ _id: { $in: teamMemberIds }, isActive: { $ne: false } })
              .select('_id firstName lastName email role teamId reportsTo isActive')
              .lean();

            allUsers = [...allUsers, ...extraUsers];
          }
        } else if (isTeamLeader) {
          const managerIds = activeTeams
            .map((t: any) => this.toSafeObjectId(t.managerId?._id || t.managerId))
            .filter(Boolean);

          if (managerIds.length > 0) {
            const extraManagers = await this.userModel
              .find({ _id: { $in: managerIds }, isActive: { $ne: false } })
              .select('_id firstName lastName email role teamId reportsTo isActive')
              .lean();

            allUsers = [...allUsers, ...extraManagers];
          }
        }
      }

      // 2. Build parent -> children map and identify root pages
      const allPageIds = new Set(allPages.map((p: any) => p._id.toString()));
      const childrenByParent = new Map<string, any[]>();
      const rootPages: any[] = [];

      allPages.forEach((p: any) => {
        const parentId = p.parentPageId ? p.parentPageId.toString() : null;
        if (parentId && allPageIds.has(parentId)) {
          if (!childrenByParent.has(parentId)) childrenByParent.set(parentId, []);
          childrenByParent.get(parentId)!.push(p);
        } else {
          rootPages.push(p);
        }
      });

      // Cycle-safe children attachment
      const attachChildren = (page: any, visited = new Set<string>()): any => {
        const pId = page._id?.toString();
        if (!pId || visited.has(pId)) return { ...page, id: pId, children: [] };
        visited.add(pId);
        const children = (childrenByParent.get(pId) || []).map((c) =>
          attachChildren(c, new Set(visited)),
        );
        return {
          ...page,
          id: page._id?.toString(),
          children,
        };
      };

      const hydratedRootPages = rootPages.map((p) => attachChildren(p));

      // 3. Map pages by assignedMemberId and by teamId
      const pagesByAssignedMember = new Map<string, any[]>();
      const genericPagesByTeam = new Map<string, any[]>();
      const standalonePages: any[] = [];

      hydratedRootPages.forEach((p) => {
        if (p.section === 'PRIVATE' || p.section === 'WORKSPACE') return;

        if (p.assignedMemberId) {
          const uid = p.assignedMemberId.toString();
          if (!pagesByAssignedMember.has(uid)) pagesByAssignedMember.set(uid, []);
          pagesByAssignedMember.get(uid)!.push(p);
        } else if (p.teamId) {
          const tid = p.teamId.toString();
          if (!genericPagesByTeam.has(tid)) genericPagesByTeam.set(tid, []);
          genericPagesByTeam.get(tid)!.push(p);
        } else {
          standalonePages.push(p);
        }
      });

      // Deduplicate users
      const userMap = new Map<string, any>();
      allUsers.forEach((u: any) => userMap.set(u._id.toString(), u));
      allUsers = Array.from(userMap.values());

      // 5. Build team folder nodes
      const placedPageIds = new Set<string>();

      const teamFolders = activeTeams.map((team: any) => {
        const teamIdStr = team._id.toString();
        const teamMemberStrIds = (team.members || []).map((m: any) => m.toString());

        const teamMembers = allUsers.filter((u: any) => {
          const uId = u._id.toString();
          if (isTeamLeader) {
            const mgrIdStr = team.managerId?._id?.toString() || team.managerId?.toString();
            const isManagerOfTeam = mgrIdStr && mgrIdStr === uId;
            const isMyReportsTo = user?.reportsTo && user.reportsTo.toString() === uId;
            const isMe = uId === userStr;
            const isMyDirectReport = u.reportsTo?.toString() === userStr;
            return isManagerOfTeam || isMyReportsTo || isMe || isMyDirectReport;
          }
          const matchesTeamId = u.teamId?.toString() === teamIdStr;
          const matchesMembers = teamMemberStrIds.includes(uId);
          const userPages = pagesByAssignedMember.get(uId) || [];
          const matchesPageTeam = userPages.some(
            (p: any) => p.teamId?.toString() === teamIdStr,
          );
          return matchesTeamId || matchesMembers || matchesPageTeam;
        });

        // Sort so Manager is first, then TL, then Members
        const roleOrder: Record<string, number> = {
          MANAGER: 1,
          TEAM_LEADER: 2,
          TL: 2,
          LEADER: 2,
          MEMBER: 3,
        };
        teamMembers.sort((a: any, b: any) => {
          const rA = roleOrder[this.normalizeRole(a.role)] || 4;
          const rB = roleOrder[this.normalizeRole(b.role)] || 4;
          return rA - rB;
        });

        const memberNodes = teamMembers.map((u: any) => {
          const userIdStr = u._id.toString();
          const roleLabel =
            u.role === 'MANAGER'
              ? 'Manager'
              : ['TEAM_LEADER', 'TL', 'LEADER'].includes(this.normalizeRole(u.role))
                ? 'TL'
                : 'Member';

          const userPages = pagesByAssignedMember.get(userIdStr) || [];
          userPages.forEach((p: any) => {
            if (p._id) placedPageIds.add(p._id.toString());
          });

          return {
            _id: `user_${userIdStr}`,
            id: `user_${userIdStr}`,
            title: `${u.firstName} ${u.lastName} (${roleLabel})`,
            pageType: 'PAGE',
            section: 'SHARED',
            children: userPages,
          };
        });

        const genericPages = genericPagesByTeam.get(teamIdStr) || [];
        const visibleGenericPages = isAdmin || isManager || isTeamLeader
          ? genericPages
          : genericPages.filter((p: any) => p.createdBy?.toString() === userStr);

        visibleGenericPages.forEach((p: any) => {
          if (p._id) placedPageIds.add(p._id.toString());
        });

        const folderTitle = team.name;

        return {
          _id: teamIdStr,
          id: teamIdStr,
          title: folderTitle,
          pageType: 'PAGE',
          section: 'SHARED',
          children: [...memberNodes, ...visibleGenericPages],
        };
      });

      // 6. Any unplaced pages that belong to the user or are accessible
      const unplacedPages: any[] = [];

      hydratedRootPages.forEach((p) => {
        if (p.section === 'PRIVATE' || p.section === 'WORKSPACE') return;
        const pid = p._id?.toString() || '';
        if (placedPageIds.has(pid)) return;

        if (isAdmin) {
          // Admin sees all remaining shared pages
          unplacedPages.push(p);
        } else if (userStr) {
          // Non-admin sees their assigned, created, or shared pages
          const isAssigned = p.assignedMemberId?.toString() === userStr;
          const isCreator = p.createdBy?.toString() === userStr;
          const isSharedWith = Array.isArray(p.sharedWith) && p.sharedWith.some((id: any) => id?.toString() === userStr);
          if (isAssigned || isCreator || isSharedWith) {
            unplacedPages.push(p);
          }
        }
      });

      // 7. Cleanly organize unplaced / drive allocated pages so the sidebar is never cluttered
      let extraSharedResult: any[] = [];

      if (isAdmin || isManager) {
        const unplacedByUser = new Map<string, any[]>();
        const unplacedStandalone: any[] = [];

        unplacedPages.forEach((p) => {
          if (p.assignedMemberId) {
            const uid = p.assignedMemberId.toString();
            if (!unplacedByUser.has(uid)) unplacedByUser.set(uid, []);
            unplacedByUser.get(uid)!.push(p);
          } else {
            unplacedStandalone.push(p);
          }
        });

        // Resolve any missing user info for inactive or former users
        const missingUserIds = Array.from(unplacedByUser.keys()).filter((uid) => !userMap.has(uid));
        if (missingUserIds.length > 0) {
          const missingUsers = await this.userModel
            .find({ _id: { $in: missingUserIds.map((id) => this.toSafeObjectId(id)).filter(Boolean) } })
            .select('_id firstName lastName role')
            .lean();
          missingUsers.forEach((mu: any) => userMap.set(mu._id.toString(), mu));
        }

        const individualMemberNodes: any[] = [];
        unplacedByUser.forEach((pages, uid) => {
          const u = userMap.get(uid);
          const roleLabel = u
            ? u.role === 'MANAGER'
              ? 'Manager'
              : ['TEAM_LEADER', 'TL', 'LEADER'].includes(this.normalizeRole(u.role))
                ? 'TL'
                : 'Member'
            : 'Member';
          const title = u ? `${u.firstName} ${u.lastName} (${roleLabel})` : `User (${uid.slice(-4)})`;

          individualMemberNodes.push({
            _id: `user_${uid}`,
            id: `user_${uid}`,
            title,
            pageType: 'PAGE',
            section: 'SHARED',
            children: pages,
          });
        });

        if (individualMemberNodes.length > 0) {
          extraSharedResult.push({
            _id: 'folder_individual_allocations',
            id: 'folder_individual_allocations',
            title: '📁 Individual Allocations',
            pageType: 'PAGE',
            section: 'SHARED',
            children: individualMemberNodes,
          });
        }

        if (unplacedStandalone.length > 0) {
          extraSharedResult.push({
            _id: 'folder_drive_allocations',
            id: 'folder_drive_allocations',
            title: '📁 Drive Allocated Sheets',
            pageType: 'PAGE',
            section: 'SHARED',
            children: unplacedStandalone,
          });
        }
      } else {
        extraSharedResult = unplacedPages;
      }

      // 8. Private and Workspace sections
      const privatePages = hydratedRootPages.filter(
        (p) =>
          p.section === 'PRIVATE' &&
          (isAdmin || p.createdBy?.toString() === userStr),
      );

      const workspacePages = hydratedRootPages.filter(
        (p) =>
          p.section === 'WORKSPACE' &&
          (isAdmin || p.createdBy?.toString() === userStr || p.assignedMemberId?.toString() === userStr),
      );

      const userTeamName = await this.resolveUserTeamName(user);

      const result = {
        teamName: userTeamName,
        shared: [...teamFolders, ...extraSharedResult],
        private: privatePages,
        workspace: workspacePages,
      };

      // Store in in-memory cache for subsequent instant loads
      this.treeCacheMap.set(cacheKey, { data: result, timestamp: Date.now() });

      return result;
    } catch (err) {
      console.error('[getTree] Error generating page tree:', err);
      const fallbackPages = await this.pageModel
        .find({ isDeleted: { $ne: true } })
        .select('title pageType section assignedMemberId teamId')
        .lean()
        .catch(() => []);

      return {
        shared: fallbackPages.filter((p: any) => p.section !== 'PRIVATE' && p.section !== 'WORKSPACE'),
        private: fallbackPages.filter((p: any) => p.section === 'PRIVATE'),
        workspace: fallbackPages.filter((p: any) => p.section === 'WORKSPACE'),
      };
    }
  }

  private async buildTeamRootNode(team: any, user: any, role: string) {
    const rawRole = this.normalizeRole(role);
    const isAdmin = ['SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'].includes(rawRole);
    const isManager = rawRole === 'MANAGER';
    const isTeamLeader = ['TEAM_LEADER', 'TL', 'LEADER'].includes(rawRole);

    const teamIdStr = team._id.toString();
    const teamObjId = this.toSafeObjectId(team._id);
    const userObjId = this.toSafeObjectId(user?._id);

    const teamPages = await this.pageModel
      .find({
        teamId: (teamObjId || team._id) as any,
        isDeleted: { $ne: true },
        $or: [{ parentPageId: null }, { parentPageId: { $exists: false } }],
      })
      .select('-rows -content')
      .lean();

    let teamUsers: any[] = [];
    if (isAdmin || isManager) {
      teamUsers = await this.userModel
        .find({
          isActive: { $ne: false },
          $or: [
            ...(teamObjId ? [{ teamId: teamObjId }] : []),
            ...((team.members || []).map((m: any) => ({ _id: this.toSafeObjectId(m) }))),
          ],
        })
        .lean();
    } else if (isTeamLeader) {
      teamUsers = await this.userModel
        .find({
          isActive: { $ne: false },
          $or: [
            ...(userObjId ? [{ reportsTo: userObjId }] : []),
            ...(teamObjId ? [{ teamId: teamObjId }] : []),
            ...(userObjId ? [{ _id: userObjId }] : []),
            ...((team.members || []).map((m: any) => ({ _id: this.toSafeObjectId(m) }))),
          ],
        })
        .lean();
    } else {
      teamUsers = userObjId
        ? await this.userModel
          .find({
            isActive: { $ne: false },
            _id: userObjId,
          })
          .lean()
        : [];
    }

    const userMap = new Map<string, any>();
    teamUsers.forEach((u) => userMap.set(u._id.toString(), u));
    teamUsers = Array.from(userMap.values());

    const memberNodes = teamUsers.map((u) => {
      const userIdStr = u._id.toString();
      const roleLabel =
        u.role === 'MANAGER'
          ? 'Manager'
          : ['TEAM_LEADER', 'TL', 'LEADER'].includes(this.normalizeRole(u.role))
            ? 'TL'
            : 'Member';

      return {
        _id: `user_${userIdStr}`,
        id: `user_${userIdStr}`,
        title: `${u.firstName} ${u.lastName} (${roleLabel})`,
        pageType: 'PAGE',
        section: 'SHARED',
        children: teamPages.filter(
          (p) => p.assignedMemberId?.toString() === userIdStr,
        ),
      };
    });

    const genericPages =
      isAdmin || isManager || isTeamLeader
        ? teamPages.filter((p) => !p.assignedMemberId)
        : [];

    return {
      _id: teamIdStr,
      id: teamIdStr,
      title: team.name,
      pageType: 'PAGE',
      section: 'SHARED',
      rows: [],
      columns: [],
      children: [...memberNodes, ...genericPages],
    };
  }

  async getPageById(id: string, user: any) {
    const rawRole = this.normalizeRole(user?.role);
    const userStr = user?._id ? user._id.toString() : '';

    if (id === 'folder_individual_allocations') {
      return {
        _id: id,
        id: id,
        title: '📁 Individual Allocations',
        pageType: 'PAGE',
        section: 'SHARED',
        rows: [],
        columns: [],
        children: [],
      };
    }

    if (id === 'folder_drive_allocations') {
      return {
        _id: id,
        id: id,
        title: '📁 Drive Allocated Sheets',
        pageType: 'PAGE',
        section: 'SHARED',
        rows: [],
        columns: [],
        children: [],
      };
    }

    if (id.startsWith('user_')) {
      const userId = id.replace('user_', '');

      if (!['SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'].includes(rawRole)) {
        if (userId !== userStr) {
          const targetUser = await this.userModel.findById(userId).lean();
          if (!targetUser) {
            throw new NotFoundException('User not found');
          }

          if (rawRole === 'MANAGER') {
            const hasAccess =
              targetUser.teamId?.toString() === user?.teamId?.toString() ||
              (await this.teamModel.exists({
                _id: this.toSafeObjectId(targetUser.teamId),
                isActive: { $ne: false },
                $or: [{ managerId: this.toSafeObjectId(userStr) }, { members: this.toSafeObjectId(userStr) }],
              }));

            if (!hasAccess) {
              throw new ForbiddenException('Not allowed to view this folder');
            }
          } else if (['TEAM_LEADER', 'TL', 'LEADER'].includes(rawRole)) {
            const hasAccess =
              targetUser.reportsTo?.toString() === userStr ||
              targetUser._id?.toString() === userStr;

            if (!hasAccess) {
              throw new ForbiddenException('Not allowed to view this folder');
            }
          } else {
            throw new ForbiddenException('Not allowed to view this folder');
          }
        }
      }

      const targetUser = await this.userModel.findById(userId).lean();
      if (!targetUser) throw new NotFoundException('User not found');

      const userPages = await this.pageModel
        .find({
          assignedMemberId: this.toSafeObjectId(userId) as any,
          parentPageId: null,
          isDeleted: { $ne: true },
        })
        .select('-rows -content')
        .lean();

      return {
        _id: id,
        id: id,
        title: `${targetUser.firstName} ${targetUser.lastName}`,
        pageType: 'PAGE',
        section: 'SHARED',
        rows: [],
        columns: [],
        children: userPages,
      };
    }

    if (Types.ObjectId.isValid(id)) {
      const team = await this.teamModel.findById(id).lean();
      if (team) {
        if (!['SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'].includes(rawRole)) {
          const isMyTeam =
            user?.teamId?.toString() === id ||
            team.managerId?.toString() === userStr ||
            team.members?.some((m: any) => m.toString() === userStr);

          if (!isMyTeam) {
            throw new ForbiddenException(
              'Not allowed to view this team folder',
            );
          }
        }
        return this.buildTeamRootNode(team, user, user?.role);
      }
    }

    const page = await this.pageModel
      .findById(id)
      .populate('assignmentLogs.assignedTo', 'firstName lastName')
      .populate('assignmentLogs.assignedBy', 'firstName lastName')
      .populate('updateLogs.updatedBy', 'firstName lastName')
      .lean();
    if (!page) throw new NotFoundException('Page not found');

    const hasAccess = await this.checkAccess(page, user);
    if (!hasAccess)
      throw new ForbiddenException('You do not have access to this page');

    const children = await this.pageModel
      .find({ parentPageId: this.toSafeObjectId(id) as any, isDeleted: { $ne: true } })
      .select('-rows -content')
      .lean();
    return {
      ...page,
      rows: Array.isArray(page.rows) ? page.rows : [],
      columns: Array.isArray(page.columns) ? page.columns : [],
      children: Array.isArray(children) ? children : [],
    };
  }

  async updatePage(id: string, updateData: any, user: any) {
    // Team root folders and user_ folders are synthetic containers, not real
    // NotionPage documents — nothing to patch on them. Reject early instead
    // of letting a stray PATCH from the client 404 against pageModel.
    if (id.startsWith('user_')) {
      throw new BadRequestException('Cannot update a user folder directly');
    }
    if (Types.ObjectId.isValid(id)) {
      const isTeamRoot = await this.teamModel.exists({ _id: id });
      if (isTeamRoot) {
        throw new BadRequestException('Cannot update a team folder directly');
      }
    }

    const page = await this.pageModel.findById(id).lean();
    if (!page) throw new NotFoundException('Page not found');

    const hasAccess = await this.checkAccess(page, user);
    if (!hasAccess)
      throw new ForbiddenException(
        'You do not have access to update this page',
      );

    if (
      updateData.assignedMemberId &&
      updateData.assignedMemberId !== page.assignedMemberId?.toString()
    ) {
      const role = user.role?.toUpperCase();
      if (!['SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'].includes(role)) {
        if (role === 'MANAGER') {
          const targetUser = await this.userModel
            .findById(updateData.assignedMemberId)
            .lean();
          if (
            !targetUser ||
            targetUser.teamId?.toString() !== user.teamId?.toString()
          ) {
            throw new ForbiddenException(
              'Can only assign to your team members',
            );
          }
        } else if (role === 'TEAM_LEADER') {
          const targetUser = await this.userModel
            .findById(updateData.assignedMemberId)
            .lean();
          if (
            !targetUser ||
            targetUser.reportsTo?.toString() !== user._id.toString()
          ) {
            throw new ForbiddenException(
              'Can only assign to your direct reports',
            );
          }
        } else {
          throw new ForbiddenException('Not allowed to reassign this page');
        }
      }
    }

    const pushUpdate: any = {};
    const pushObj: any = {};

    if (
      updateData.assignedMemberId &&
      updateData.assignedMemberId !== page.assignedMemberId?.toString()
    ) {
      pushObj.assignmentLogs = {
        assignedTo: new Types.ObjectId(updateData.assignedMemberId),
        assignedBy: user._id,
        assignedAt: new Date(),
      };
    }

    if (updateData.rows || updateData.columns) {
      pushObj.updateLogs = {
        updatedBy: user._id,
        updatedAt: new Date(),
        action: 'Updated sheet data',
      };
    } else if (updateData.content) {
      pushObj.updateLogs = {
        updatedBy: user._id,
        updatedAt: new Date(),
        action: 'Updated document content',
      };
    }

    if (Object.keys(pushObj).length > 0) {
      pushUpdate.$push = pushObj;
    }

    const updatedPage = await this.pageModel
      .findByIdAndUpdate(id, { ...updateData, ...pushUpdate }, { new: true })
      .populate('assignmentLogs.assignedTo', 'firstName lastName')
      .populate('assignmentLogs.assignedBy', 'firstName lastName')
      .populate('updateLogs.updatedBy', 'firstName lastName');

    if (!updatedPage) {
      throw new NotFoundException('Page not found');
    }

    if (
      updateData.assignedMemberId &&
      updateData.assignedMemberId !== page.assignedMemberId?.toString()
    ) {
      await this.notificationsService.createNotification({
        recipient: updateData.assignedMemberId,
        title: 'New Page Assigned',
        message: `You have been assigned to the page "${updatedPage.title}" by ${user.firstName} ${user.lastName}.`,
        type: 'PAGE_ASSIGNED',
        relatedPageId: id,
      });

      // Fetch assignee to get email
      const assignee = await this.userModel
        .findById(updateData.assignedMemberId)
        .lean();
      if (assignee && assignee.email) {
        this.mailService
          .sendPageAssignmentEmail(
            assignee.email,
            `${assignee.firstName} ${assignee.lastName}`,
            updatedPage.title,
            id,
          )
          .catch((e) => console.error('Mail error:', e));
      }
    }

    this.invalidateCache();
    return updatedPage;
  }

  async deletePage(id: string, user: any) {
    const role = user.role?.toUpperCase();
    if (!['SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'].includes(role)) {
      throw new ForbiddenException('Only admins can delete pages');
    }

    if (id.startsWith('user_')) {
      throw new BadRequestException('Cannot delete a user folder');
    }
    if (Types.ObjectId.isValid(id)) {
      const isTeamRoot = await this.teamModel.exists({ _id: id });
      if (isTeamRoot) {
        throw new BadRequestException('Cannot delete a team folder');
      }
    }

    const page = await this.pageModel.findById(id).lean();
    if (!page) throw new NotFoundException('Page not found');

    await this.pageModel.findByIdAndUpdate(id, {
      isDeleted: true,
      deletedBy: user._id || user.id,
      deletedAt: new Date(),
    });
    this.invalidateCache();
    return { success: true };
  }

  async getActivityLog(id: string, user: any) {
    if (id.startsWith('user_') || !Types.ObjectId.isValid(id)) {
      return { logs: [] };
    }

    const page = await this.pageModel
      .findById(id)
      .populate('createdBy', 'firstName lastName email')
      .populate('assignedMemberId', 'firstName lastName email')
      .populate({
        path: 'assignmentLogs.assignedTo',
        select: 'firstName lastName email',
      })
      .populate({
        path: 'assignmentLogs.assignedBy',
        select: 'firstName lastName email',
      })
      .populate({
        path: 'updateLogs.updatedBy',
        select: 'firstName lastName email',
      })
      .lean();

    if (!page) throw new NotFoundException('Page not found');

    const hasAccess = await this.checkAccess(page, user);
    if (!hasAccess) throw new ForbiddenException('Access denied');

    // Build a unified timeline of events
    const logs: any[] = [];

    // Creation event
    if (page.createdBy) {
      logs.push({
        type: 'CREATED',
        action: 'Page created',
        actor: page.createdBy,
        timestamp: (page as any).createdAt || new Date(),
      });
    }

    // Assignment logs
    for (const al of page.assignmentLogs || []) {
      logs.push({
        type: 'ASSIGNED',
        action: `Page assigned`,
        actor: al.assignedBy,
        target: al.assignedTo,
        timestamp: al.assignedAt,
      });
    }

    // Update logs
    for (const ul of page.updateLogs || []) {
      logs.push({
        type: 'UPDATED',
        action: ul.action || 'Page updated',
        actor: ul.updatedBy,
        timestamp: ul.updatedAt,
      });
    }

    // Sort by timestamp descending (newest first)
    logs.sort(
      (a, b) =>
        new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
    );

    return { logs, page: { _id: page._id, title: page.title } };
  }

  async getDeletedPages(user: any) {
    const role = user.role?.toUpperCase();
    if (!['SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'].includes(role)) {
      throw new ForbiddenException('Only admins can view deleted pages');
    }
    const fortyFiveDaysAgo = new Date();
    fortyFiveDaysAgo.setDate(fortyFiveDaysAgo.getDate() - 45);

    return this.pageModel
      .find({
        isDeleted: true,
        deletedAt: { $gte: fortyFiveDaysAgo },
      })
      .populate({
        path: 'createdBy',
        select: 'firstName lastName email teamId',
        populate: { path: 'teamId', select: 'name' },
      })
      .populate('deletedBy', 'firstName lastName email')
      .lean();
  }

  async restorePage(id: string, user: any) {
    const role = user.role?.toUpperCase();
    if (!['SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'].includes(role)) {
      throw new ForbiddenException('Only admins can restore pages');
    }
    const page = await this.pageModel.findById(id).lean();
    if (!page) throw new NotFoundException('Page not found');

    await this.pageModel.findByIdAndUpdate(id, {
      $set: { isDeleted: false },
      $unset: { deletedBy: 1, deletedAt: 1 },
    });
    this.invalidateCache();
    return { success: true };
  }

  @Cron('0 0 * * *') // Run every day at midnight
  async purgeExpiredTrash() {
    const fortyFiveDaysAgo = new Date();
    fortyFiveDaysAgo.setDate(fortyFiveDaysAgo.getDate() - 45);

    await this.pageModel.deleteMany({
      isDeleted: true,
      deletedAt: { $lt: fortyFiveDaysAgo },
    });
  }

  async clearPageData(id: string, user: any) {
    // Restricted to SUPER_ADMIN/ADMIN only — enforced here, not just in the UI,
    // so a direct API call from a non-admin can't bypass the frontend's button gating.
    const role = user.role?.toUpperCase();
    if (!['SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'].includes(role)) {
      throw new ForbiddenException('Only admins can clear page data');
    }

    if (id.startsWith('user_')) {
      throw new BadRequestException('Cannot clear data on a user folder');
    }
    if (Types.ObjectId.isValid(id)) {
      const isTeamRoot = await this.teamModel.exists({ _id: id });
      if (isTeamRoot) {
        throw new BadRequestException('Cannot clear data on a team folder');
      }
    }

    const page = await this.pageModel.findById(id).lean();
    if (!page) throw new NotFoundException('Page not found');

    const updatedPage = await this.pageModel.findByIdAndUpdate(
      id,
      {
        columns: [],
        rows: [],
        $push: {
          updateLogs: {
            updatedBy: user._id,
            updatedAt: new Date(),
            action: 'Cleared sheet data',
          },
        },
      },
      { new: true },
    );
    this.invalidateRemarksCache();
    return updatedPage;
  }

  async shareEmail(pageId: string, email: string) {
    const token = 'mock_token_123_' + Date.now();

    // Dispatch real email using MailService
    this.mailService
      .sendPageInviteEmail(email, token)
      .catch((e) => console.error('Invite Mail error:', e));

    return { success: true, message: 'Invite sent', token };
  }

  async acceptInvite(token: string) {
    return { success: true, message: 'Invite accepted' };
  }

  async cloneFormat(pageId: string, targetParentId?: string) {
    const page = await this.pageModel.findById(pageId).lean();
    if (!page) throw new NotFoundException('Page not found');

    const clone = new this.pageModel({
      title: `${page.title} (Clone)`,
      pageType: page.pageType,
      section: page.section,
      columns: page.columns,
      parentPageId: targetParentId || page.parentPageId,
      createdBy: page.createdBy,
      teamId: page.teamId,
      rows: [], // clone format, not data
    });

    const savedClone = await clone.save();
    this.invalidateCache();
    return savedClone;
  }

  async updateRowField(
    id: string,
    body: { rowIndex?: number; rowId?: string; field: string; value: any },
    user: any,
  ) {
    if (!id || !body.field) {
      throw new BadRequestException('Invalid page ID or field');
    }

    const page = await this.pageModel.findById(id).lean();
    if (!page) throw new NotFoundException('Page not found');

    const hasAccess = await this.checkAccess(page, user);
    if (!hasAccess) {
      throw new ForbiddenException('You do not have access to update this page');
    }

    let updated = false;
    if (body.rowId) {
      const res = await this.pageModel.updateOne(
        { _id: id, 'rows.id': body.rowId },
        { $set: { [`rows.$.${body.field}`]: body.value } },
      );
      if (res.matchedCount > 0) updated = true;
    }

    if (!updated && typeof body.rowIndex === 'number' && body.rowIndex >= 0) {
      const res = await this.pageModel.updateOne(
        { _id: id },
        { $set: { [`rows.${body.rowIndex}.${body.field}`]: body.value } },
      );
      if (res.matchedCount > 0) updated = true;
    }

    if (!updated) {
      // Fallback: If neither rowId nor valid rowIndex worked directly, do in-memory update
      const fullPage = await this.pageModel.findById(id);
      if (fullPage && Array.isArray(fullPage.rows)) {
        let foundIdx = -1;
        if (body.rowId) {
          foundIdx = fullPage.rows.findIndex(
            (r: any) => r && (r.id === body.rowId || r._id?.toString() === body.rowId),
          );
        }
        if (foundIdx === -1 && typeof body.rowIndex === 'number' && body.rowIndex >= 0 && body.rowIndex < fullPage.rows.length) {
          foundIdx = body.rowIndex;
        }

        if (foundIdx !== -1) {
          const rowObj = fullPage.rows[foundIdx] || {};
          rowObj[body.field] = body.value;
          fullPage.rows[foundIdx] = rowObj;
          fullPage.markModified('rows');
          await fullPage.save();
          updated = true;
        }
      }
    }

    if (!updated) {
      throw new BadRequestException('Either valid rowId or rowIndex must be provided');
    }

    this.invalidateRemarksCache();
    return { success: true, field: body.field, value: body.value };
  }

  async getAllRemarks(
    user: any,
    options?: {
      page?: number;
      limit?: number;
      search?: string;
      team?: string;
      sentiment?: string;
    },
  ) {
    const rawRole = this.normalizeRole(user?.role);
    const isAdmin = ['SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'].includes(rawRole);
    const isManager = rawRole === 'MANAGER';
    const isTeamLeader = ['TEAM_LEADER', 'TL', 'LEADER'].includes(rawRole);

    const userObjId = this.toSafeObjectId(user?._id);
    const userTeamObjId = this.toSafeObjectId(user?.teamId);

    // Build filter based on role so any authenticated staff member can view remarks safely
    const pageFilter: any = { isDeleted: { $ne: true }, pageType: 'SHEET' };

    if (!isAdmin) {
      if (isManager && (userObjId || userTeamObjId)) {
        const managedTeams = await this.teamModel.find({
          isActive: { $ne: false },
          $or: [
            ...(userObjId ? [{ managerId: userObjId }, { members: userObjId }] : []),
            ...(userTeamObjId ? [{ _id: userTeamObjId }] : []),
          ],
        }).select('_id').lean();
        const teamIds = managedTeams.map((t) => t._id);
        pageFilter.$or = [
          { teamId: { $in: teamIds } },
          { assignedMemberId: userObjId },
          { createdBy: userObjId },
        ];
      } else if (isTeamLeader && (userObjId || userTeamObjId)) {
        pageFilter.$or = [
          ...(userTeamObjId ? [{ teamId: userTeamObjId }] : []),
          { assignedMemberId: userObjId },
          { createdBy: userObjId },
        ];
      } else if (userObjId) {
        pageFilter.$or = [
          { assignedMemberId: userObjId },
          { createdBy: userObjId },
          ...(userTeamObjId ? [{ teamId: userTeamObjId }] : []),
        ];
      }
    }

    const cacheKey = isAdmin ? 'ALL' : `${rawRole}_${user?._id || 'anon'}`;
    const cached = this.remarksCacheMap.get(cacheKey);
    const now = Date.now();
    let result: any[];

    const triggerRemarksRefresh = () => {
      let inFlight = this.remarksInFlightMap.get(cacheKey);
      if (!inFlight) {
        this.remarksLastRebuildAt.set(cacheKey, Date.now());
        inFlight = this.loadRemarksData(pageFilter, cacheKey).finally(() => {
          this.remarksInFlightMap.delete(cacheKey);
        });
        this.remarksInFlightMap.set(cacheKey, inFlight);
      }
      return inFlight;
    };

    if (cached) {
      result = cached.data;
      const isExpired = cached.stale || now - cached.timestamp >= this.REMARKS_CACHE_TTL;
      const lastRebuild = this.remarksLastRebuildAt.get(cacheKey) || 0;
      if (isExpired && now - lastRebuild >= this.REMARKS_REBUILD_COOLDOWN) {
        // Stale-while-revalidate: return cached snapshot immediately and refresh in background
        triggerRemarksRefresh().catch(() => {});
      }
    } else {
      result = await triggerRemarksRefresh();
    }

    // If options with page or limit are provided, return structured pagination
    if (options && (options.page !== undefined || options.limit !== undefined)) {
      let filtered = [...result];
      if (options.team && options.team !== 'All') {
        filtered = filtered.filter((p) => p.teamName === options.team);
      }
      if (options.search) {
        const s = options.search.toLowerCase();
        filtered = filtered.filter(
          (p) =>
            (p.title && p.title.toLowerCase().includes(s)) ||
            (p.teamName && p.teamName.toLowerCase().includes(s)) ||
            (p.assignedTo && p.assignedTo.toLowerCase().includes(s)),
        );
      }
      const page = Math.max(1, options.page || 1);
      const limit = Math.max(1, options.limit || 15);
      const total = filtered.length;
      const totalPages = Math.ceil(total / limit) || 1;
      const paginatedPages = filtered.slice((page - 1) * limit, page * limit);

      return {
        data: paginatedPages,
        pagination: {
          total,
          page,
          limit,
          totalPages,
          hasNextPage: page < totalPages,
          hasPrevPage: page > 1,
        },
      };
    }

    return result;
  }

  private async loadRemarksData(pageFilter: any, cacheKey: string): Promise<any[]> {
    const REMARK_KEYWORDS = ['remark', 'feedback', 'comment', 'note'];

    const [matchedIdDocs, allTeams, allPageMeta, allUsers] = await Promise.all([
      this.pageModel.find(pageFilter).select('_id').lean(),
      this.teamModel.find().select('name managerId members').lean(),
      this.pageModel
        .find({ isDeleted: { $ne: true } })
        .select('_id title parentPageId assignedMemberId teamId')
        .lean(),
      this.userModel.find().select('_id firstName lastName teamId role createdAt').lean(),
    ]);

    const BATCH_SIZE = 25;
    const CONCURRENCY = 2;
    const idBatches: any[][] = [];
    for (let i = 0; i < (matchedIdDocs || []).length; i += BATCH_SIZE) {
      idBatches.push(
        matchedIdDocs.slice(i, i + BATCH_SIZE).map((d: any) => d._id),
      );
    }

    const rawPages: any[] = [];
    for (let i = 0; i < idBatches.length; i += CONCURRENCY) {
      const batchGroup = idBatches.slice(i, i + CONCURRENCY);
      const batchResults = await Promise.all(
        batchGroup.map((batchIds) =>
          this.pageModel.aggregate([
            { $match: { _id: { $in: batchIds } } },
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
                assignmentLogs: 1,
                totalRows: { $size: { $ifNull: ['$rows', []] } },
                workedSummary: {
                  $let: {
                    vars: {
                      worked: {
                        $filter: {
                          input: { $ifNull: ['$rows', []] },
                          as: 'row',
                          cond: this.buildWorkedRowCond('row'),
                        },
                      },
                    },
                    in: {
                      filled: { $size: '$$worked' },
                      slice: { $slice: ['$$worked', 80] },
                    },
                  },
                },
              },
            },
          ]),
        ),
      );
      for (const rows of batchResults) {
        rawPages.push(...rows);
      }
    }

    const teamNameById = new Map<string, string>();
    const memberTeamNameByUserId = new Map<string, string>();
    for (const t of (allTeams || []) as any[]) {
      const tid = t?._id?.toString();
      if (!tid || !t.name) continue;
      teamNameById.set(tid, t.name);
      if (t.managerId) {
        memberTeamNameByUserId.set(t.managerId.toString(), t.name);
      }
      if (Array.isArray(t.members)) {
        for (const m of t.members) {
          if (m) memberTeamNameByUserId.set(m.toString(), t.name);
        }
      }
    }

    const userById = new Map<
      string,
      { name: string; teamId: string; role?: string; createdAt?: Date | string | null }
    >();
    for (const u of (allUsers || []) as any[]) {
      const uid = u?._id?.toString();
      if (!uid) continue;
      const name = `${u.firstName || ''} ${u.lastName || ''}`.trim();
      userById.set(uid, {
        name,
        teamId: u.teamId ? u.teamId.toString() : '',
        role: u.role || '',
        createdAt: u.createdAt || null,
      });
    }

    const pageMetaById = new Map<string, any>();
    for (const pm of (allPageMeta || []) as any[]) {
      if (pm?._id) pageMetaById.set(pm._id.toString(), pm);
    }

    const result = (rawPages || [])
      .map((page: any) => {
        if (!page) return null;

        let resolvedMemberId = page.assignedMemberId ? page.assignedMemberId.toString() : '';
        let resolvedTeamId = page.teamId ? page.teamId.toString() : '';
        let fallbackFolderName = '';

        let cursorParentId = page.parentPageId ? page.parentPageId.toString() : '';
        const visitedParents = new Set<string>();
        while (cursorParentId && !visitedParents.has(cursorParentId)) {
          visitedParents.add(cursorParentId);
          const parentMeta = pageMetaById.get(cursorParentId);
          if (!parentMeta) break;
          if (!resolvedMemberId && parentMeta.assignedMemberId) {
            resolvedMemberId = parentMeta.assignedMemberId.toString();
          }
          if (!resolvedTeamId && parentMeta.teamId) {
            resolvedTeamId = parentMeta.teamId.toString();
          }
          if (!fallbackFolderName && parentMeta.title && !/team$/i.test(String(parentMeta.title).trim())) {
            fallbackFolderName = String(parentMeta.title).trim();
          }
          cursorParentId = parentMeta.parentPageId ? parentMeta.parentPageId.toString() : '';
        }

        const resolvedUser = resolvedMemberId ? userById.get(resolvedMemberId) : undefined;
        const memberTeamIdStr = resolvedUser?.teamId || '';

        const teamName =
          (resolvedTeamId && teamNameById.get(resolvedTeamId)) ||
          (memberTeamIdStr && teamNameById.get(memberTeamIdStr)) ||
          (resolvedMemberId && memberTeamNameByUserId.get(resolvedMemberId)) ||
          'Unassigned';

        const assignedTo = resolvedUser?.name || fallbackFolderName || 'Unassigned';

        const colMap: Record<string, string> = {};
        if (Array.isArray(page.columns)) {
          page.columns.forEach((col: any) => {
            if (col && col.key) colMap[col.key] = col.name || col.key;
          });
        }

        const remarkKeys = Object.entries(colMap)
          .filter(([, name]) => {
            const n = String(name || '').toLowerCase();
            return REMARK_KEYWORDS.some((kw) => n.includes(kw)) && !n.includes('disposition');
          })
          .map(([key]) => key);

        Object.keys(colMap).forEach((k) => {
          const kl = k.toLowerCase();
          if (REMARK_KEYWORDS.some((kw) => kl.includes(kw)) && !kl.includes('disposition') && !remarkKeys.includes(k)) {
            remarkKeys.push(k);
          }
        });
        if (!remarkKeys.includes('feedback_notes')) remarkKeys.push('feedback_notes');

        const mappedRows: any[] = [];
        for (const row of page.workedSummary?.slice || []) {
          if (!row || typeof row !== 'object') continue;
          const readable: Record<string, any> = { _rowId: String(row.id || '') };
          Object.entries(row).forEach(([key, value]) => {
            if (key === 'id') return;
            if (key === 'disposition') {
              readable.disposition = value;
              return;
            }
            if (key === 'feedback_notes') {
              readable.feedback_notes = value;
              readable['Remarks'] = value;
              return;
            }
            readable[colMap[key] || key] = value;
          });
          if (readable.disposition === undefined) readable.disposition = '';
          if (readable.feedback_notes === undefined) readable.feedback_notes = '';
          if (readable['Remarks'] === undefined) readable['Remarks'] = readable.feedback_notes || '';
          mappedRows.push(readable);
        }

        const totalRows = page.totalRows || 0;
        const remarksFilled = page.workedSummary?.filled || 0;
        const remarksEmpty = Math.max(0, totalRows - remarksFilled);

        const rawAssignLogs = Array.isArray(page.assignmentLogs) ? page.assignmentLogs : [];
        const latestAssignLog = rawAssignLogs.length > 0 ? rawAssignLogs[rawAssignLogs.length - 1] : null;
        const assignedByUser = latestAssignLog?.assignedBy
          ? userById.get(latestAssignLog.assignedBy.toString())
          : page.createdBy
            ? userById.get(page.createdBy.toString())
            : undefined;
        const assignedAt = latestAssignLog?.assignedAt || page.createdAt || null;

        return {
          _id: page._id ? page._id.toString() : String(page._id),
          title: page.title || 'Untitled Sheet',
          teamName,
          assignedTo,
          assignedToId: resolvedMemberId || null,
          userCreatedAt: resolvedUser?.createdAt || null,
          assignedBy: assignedByUser?.name || '',
          assignedAt,
          createdAt: page.createdAt,
          updatedAt: page.updatedAt || page.createdAt,
          remarkColumnNames: ['Remarks', 'feedback_notes', ...remarkKeys.map((k) => colMap[k] || k)],
          totalRows,
          remarksFilled,
          remarksEmpty,
          rows: mappedRows,
        };
      })
      .filter(Boolean) as any[];

    result.sort((a, b) => {
      const tb = new Date(b.updatedAt || b.createdAt || 0).getTime();
      const ta = new Date(a.updatedAt || a.createdAt || 0).getTime();
      return tb - ta;
    });

    this.remarksCacheMap.set(cacheKey, {
      data: result,
      timestamp: Date.now(),
      stale: false,
    });
    return result;
  }

  private parseIstDateBoundary(raw: unknown, endOfDay: boolean): Date | null {
    if (raw === null || raw === undefined) return null;
    const str = String(raw).trim();
    if (!str) return null;

    const isoMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (isoMatch) {
      const [, yyyy, mm, dd] = isoMatch;
      const suffix = endOfDay ? 'T23:59:59.999+05:30' : 'T00:00:00.000+05:30';
      const parsed = new Date(`${yyyy}-${mm}-${dd}${suffix}`);
      return Number.isNaN(parsed.getTime()) ? null : parsed;
    }

    const dmyMatch = str.match(/^(\d{2})-(\d{2})-(\d{4})$/);
    if (dmyMatch) {
      const [, dd, mm, yyyy] = dmyMatch;
      const suffix = endOfDay ? 'T23:59:59.999+05:30' : 'T00:00:00.000+05:30';
      const parsed = new Date(`${yyyy}-${mm}-${dd}${suffix}`);
      return Number.isNaN(parsed.getTime()) ? null : parsed;
    }

    const parsed = new Date(str);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  async getSheetAssignmentLogs(
    user: any,
    options?: {
      page?: number;
      limit?: number;
      search?: string;
      userId?: string;
      team?: string;
      fromDate?: string;
      toDate?: string;
      sortOrder?: string;
    },
  ) {
    const rawRole = this.normalizeRole(user?.role);
    const isAdmin = ['SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'].includes(rawRole);
    const isManager = rawRole === 'MANAGER';
    const isTeamLeader = ['TEAM_LEADER', 'TL', 'LEADER'].includes(rawRole);

    const userObjId = this.toSafeObjectId(user?._id);
    const userTeamObjId = this.toSafeObjectId(user?.teamId);

    const pageFilter: any = { isDeleted: { $ne: true }, pageType: 'SHEET' };

    if (!isAdmin) {
      if (isManager && (userObjId || userTeamObjId)) {
        const managedTeams = await this.teamModel
          .find({
            isActive: { $ne: false },
            $or: [
              ...(userObjId ? [{ managerId: userObjId }, { members: userObjId }] : []),
              ...(userTeamObjId ? [{ _id: userTeamObjId }] : []),
            ],
          })
          .select('_id')
          .lean();
        const teamIds = managedTeams.map((t) => t._id);
        pageFilter.$or = [
          { teamId: { $in: teamIds } },
          { assignedMemberId: userObjId },
          { createdBy: userObjId },
        ];
      } else if (isTeamLeader && (userObjId || userTeamObjId)) {
        pageFilter.$or = [
          ...(userTeamObjId ? [{ teamId: userTeamObjId }] : []),
          { assignedMemberId: userObjId },
          { createdBy: userObjId },
        ];
      } else if (userObjId) {
        pageFilter.$or = [
          { assignedMemberId: userObjId },
          { createdBy: userObjId },
          ...(userTeamObjId ? [{ teamId: userTeamObjId }] : []),
        ];
      }
    }

    const cacheKey = isAdmin ? 'ALL' : `${rawRole}_${user?._id || 'anon'}`;
    const cached = this.assignmentLogsCacheMap.get(cacheKey);
    const now = Date.now();

    const loadAssignmentLogsBase = async () => {
      const [matchedIdDocs, allTeams, allPageMeta, allUsers] = await Promise.all([
        this.pageModel.find(pageFilter).select('_id').lean(),
        this.teamModel.find().select('name managerId members').lean(),
        this.pageModel
          .find({ isDeleted: { $ne: true } })
          .select('_id title parentPageId assignedMemberId teamId')
          .lean(),
        this.userModel
          .find({ isActive: { $ne: false } })
          .select('_id firstName lastName email role teamId createdAt')
          .lean(),
      ]);

      const BATCH_SIZE = 40;
      const sheets: any[] = [];
      for (let i = 0; i < (matchedIdDocs || []).length; i += BATCH_SIZE) {
        const batchIds = matchedIdDocs
          .slice(i, i + BATCH_SIZE)
          .map((d: any) => d._id);
        const rows = await this.pageModel.aggregate([
          { $match: { _id: { $in: batchIds } } },
          {
            $project: {
              title: 1,
              createdAt: 1,
              updatedAt: 1,
              parentPageId: 1,
              teamId: 1,
              assignedMemberId: 1,
              createdBy: 1,
              assignmentLogs: 1,
              totalRows: { $size: { $ifNull: ['$rows', []] } },
            },
          },
        ]);
        sheets.push(...rows);
      }

      return { sheets, allTeams, allPageMeta, allUsers };
    };

    const buildAssignmentLogsSnapshot = async () => {
      const { sheets, allTeams, allPageMeta, allUsers } =
        await loadAssignmentLogsBase();

    const teamNameById = new Map<string, string>();
    const memberTeamNameByUserId = new Map<string, string>();
    for (const t of (allTeams || []) as any[]) {
      const tid = t?._id?.toString();
      if (!tid || !t.name) continue;
      teamNameById.set(tid, t.name);
      if (t.managerId) memberTeamNameByUserId.set(t.managerId.toString(), t.name);
      if (Array.isArray(t.members)) {
        for (const m of t.members) {
          if (m) memberTeamNameByUserId.set(m.toString(), t.name);
        }
      }
    }

    const userById = new Map<
      string,
      { _id: string; name: string; email: string; role: string; teamId: string; createdAt: Date | null }
    >();
    for (const u of (allUsers || []) as any[]) {
      const uid = u?._id?.toString();
      if (!uid) continue;
      userById.set(uid, {
        _id: uid,
        name: `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.email || 'Unknown',
        email: u.email || '',
        role: u.role || '',
        teamId: u.teamId ? u.teamId.toString() : '',
        createdAt: u.createdAt || null,
      });
    }

    const pageMetaById = new Map<string, any>();
    for (const pm of (allPageMeta || []) as any[]) {
      if (pm?._id) pageMetaById.set(pm._id.toString(), pm);
    }

    const allLogs: any[] = [];
    const teamsSet = new Set<string>();
    const sheetsCountByUser = new Map<string, number>();
    const leadsCountByUser = new Map<string, number>();

    for (const sheet of sheets || []) {
      let resolvedMemberId = sheet.assignedMemberId ? sheet.assignedMemberId.toString() : '';
      let resolvedTeamId = sheet.teamId ? sheet.teamId.toString() : '';
      let fallbackFolderName = '';

      let cursorParentId = sheet.parentPageId ? sheet.parentPageId.toString() : '';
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
        if (!fallbackFolderName && parentMeta.title && !/team$/i.test(String(parentMeta.title).trim())) {
          fallbackFolderName = String(parentMeta.title).trim();
        }
        cursorParentId = parentMeta.parentPageId ? parentMeta.parentPageId.toString() : '';
      }

      const resolveTeamName = (memberId: string) => {
        const u = memberId ? userById.get(memberId) : undefined;
        return (
          (resolvedTeamId && teamNameById.get(resolvedTeamId)) ||
          (u?.teamId && teamNameById.get(u.teamId)) ||
          (memberId && memberTeamNameByUserId.get(memberId)) ||
          'Unassigned'
        );
      };

      const creatorId = sheet.createdBy ? sheet.createdBy.toString() : '';
      const creatorName = creatorId ? userById.get(creatorId)?.name || 'Admin' : 'System';
      const totalRows = Number(sheet.totalRows) || 0;
      const sheetId = sheet._id ? sheet._id.toString() : '';
      const sheetTitle = sheet.title || 'Untitled Sheet';

      if (Array.isArray(sheet.assignmentLogs) && sheet.assignmentLogs.length > 0) {
        sheet.assignmentLogs.forEach((al: any, idx: number) => {
          const targetId = al?.assignedTo ? al.assignedTo.toString() : resolvedMemberId;
          const targetUser = targetId ? userById.get(targetId) : undefined;
          const byId = al?.assignedBy ? al.assignedBy.toString() : creatorId;
          const byUser = byId ? userById.get(byId) : undefined;
          const tName = resolveTeamName(targetId);
          teamsSet.add(tName);

          if (targetId) {
            sheetsCountByUser.set(targetId, (sheetsCountByUser.get(targetId) || 0) + 1);
            leadsCountByUser.set(targetId, (leadsCountByUser.get(targetId) || 0) + totalRows);
          }

          allLogs.push({
            logId: `${sheetId}_${idx}`,
            sheetId,
            sheetTitle,
            teamName: tName,
            assignedToId: targetId || null,
            assignedToName: targetUser?.name || fallbackFolderName || 'Unassigned',
            assignedToEmail: targetUser?.email || '',
            assignedToRole: targetUser?.role || '',
            userCreatedAt: targetUser?.createdAt || null,
            assignedByName: byUser?.name || creatorName,
            assignedAt: al?.assignedAt || sheet.createdAt || null,
            totalRows,
            eventType: idx === 0 ? 'Assigned' : 'Reassigned',
          });
        });
      } else {
        const tName = resolveTeamName(resolvedMemberId);
        teamsSet.add(tName);
        if (resolvedMemberId) {
          sheetsCountByUser.set(resolvedMemberId, (sheetsCountByUser.get(resolvedMemberId) || 0) + 1);
          leadsCountByUser.set(resolvedMemberId, (leadsCountByUser.get(resolvedMemberId) || 0) + totalRows);
        }

        allLogs.push({
          logId: `${sheetId}_0`,
          sheetId,
          sheetTitle,
          teamName: tName,
          assignedToId: resolvedMemberId || null,
          assignedToName:
            (resolvedMemberId && userById.get(resolvedMemberId)?.name) ||
            fallbackFolderName ||
            'Unassigned',
          assignedToEmail: resolvedMemberId ? userById.get(resolvedMemberId)?.email || '' : '',
          assignedToRole: resolvedMemberId ? userById.get(resolvedMemberId)?.role || '' : '',
          userCreatedAt: resolvedMemberId ? userById.get(resolvedMemberId)?.createdAt || null : null,
          assignedByName: creatorName,
          assignedAt: sheet.createdAt || null,
          totalRows,
          eventType: 'Created & Assigned',
        });
      }
    }

      const usersList = Array.from(userById.values())
        .map((u) => ({
          _id: u._id,
          name: u.name,
          role: u.role,
          createdAt: u.createdAt,
          sheetsCount: sheetsCountByUser.get(u._id) || 0,
          leadsCount: leadsCountByUser.get(u._id) || 0,
        }))
        .sort((a, b) => {
          const ta = a.createdAt ? new Date(a.createdAt).getTime() : 0;
          const tb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
          return tb - ta;
        });

      const snapshot = {
        allLogs,
        usersList,
        teams: Array.from(teamsSet).sort(),
        timestamp: Date.now(),
        stale: false,
      };
      this.assignmentLogsCacheMap.set(cacheKey, snapshot);
      return snapshot;
    };

    const triggerLogsRefresh = () => {
      let inFlight = this.assignmentLogsInFlightMap.get(cacheKey);
      if (!inFlight) {
        inFlight = buildAssignmentLogsSnapshot().finally(() => {
          this.assignmentLogsInFlightMap.delete(cacheKey);
        });
        this.assignmentLogsInFlightMap.set(cacheKey, inFlight);
      }
      return inFlight;
    };

    let baseSnapshot: {
      allLogs: any[];
      usersList: any[];
      teams: string[];
      timestamp: number;
      stale?: boolean;
    };
    if (cached) {
      baseSnapshot = cached;
      if (cached.stale || now - cached.timestamp >= this.ASSIGNMENT_LOGS_TTL) {
        triggerLogsRefresh().catch(() => {});
      }
    } else {
      baseSnapshot = await triggerLogsRefresh();
    }

    let filtered = [...baseSnapshot.allLogs];

    if (options?.userId && options.userId !== 'ALL') {
      filtered = filtered.filter((l) => l.assignedToId === options.userId);
    }

    if (options?.team && options.team !== 'ALL' && options.team !== 'All') {
      filtered = filtered.filter((l) => l.teamName === options.team);
    }

    if (options?.search && options.search.trim()) {
      const s = options.search.trim().toLowerCase();
      filtered = filtered.filter(
        (l) =>
          (l.sheetTitle && l.sheetTitle.toLowerCase().includes(s)) ||
          (l.assignedToName && l.assignedToName.toLowerCase().includes(s)) ||
          (l.assignedByName && l.assignedByName.toLowerCase().includes(s)) ||
          (l.teamName && l.teamName.toLowerCase().includes(s)),
      );
    }

    if (options?.fromDate || options?.toDate) {
      let fromBound = this.parseIstDateBoundary(options.fromDate, false);
      let toBound = this.parseIstDateBoundary(options.toDate, true);
      if (fromBound && toBound && fromBound > toBound) {
        const swappedFrom = this.parseIstDateBoundary(options.toDate, false);
        const swappedTo = this.parseIstDateBoundary(options.fromDate, true);
        fromBound = swappedFrom || toBound;
        toBound = swappedTo || fromBound;
      }
      filtered = filtered.filter((l) => {
        if (!l.assignedAt) return false;
        const ts = new Date(l.assignedAt).getTime();
        if (Number.isNaN(ts)) return false;
        if (fromBound && ts < fromBound.getTime()) return false;
        if (toBound && ts > toBound.getTime()) return false;
        return true;
      });
    }

    const sortDir = options?.sortOrder === 'asc' ? 1 : -1;
    filtered.sort((a, b) => {
      const ta = a.assignedAt ? new Date(a.assignedAt).getTime() : 0;
      const tb = b.assignedAt ? new Date(b.assignedAt).getTime() : 0;
      return (ta - tb) * sortDir;
    });

    const total = filtered.length;
    const totalLeadsAssigned = filtered.reduce((acc, item) => acc + (Number(item.totalRows) || 0), 0);
    const uniqueUsersCount = new Set(filtered.map((l) => l.assignedToId || l.assignedToName)).size;

    const page = Math.max(1, Number(options?.page) || 1);
    const limit = Math.max(1, Number(options?.limit) || 25);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const paginatedLogs = filtered.slice((safePage - 1) * limit, safePage * limit);

    return {
      data: paginatedLogs,
      pagination: {
        total,
        page: safePage,
        limit,
        totalPages,
        hasNextPage: safePage < totalPages,
        hasPrevPage: safePage > 1,
      },
      summary: {
        totalLogs: total,
        totalLeadsAssigned,
        uniqueUsersCount,
      },
      users: baseSnapshot.usersList,
      teams: baseSnapshot.teams,
    };
  }

  async getDashboardStats(user: any) {
    const role = user.role?.toUpperCase() || 'EMPLOYEE';
    const userId = user._id ? user._id.toString() : user.id?.toString();

    const cacheKey = `${role}_${userId || 'all'}`;
    const cached = this.dashboardStatsCacheMap.get(cacheKey);
    const now = Date.now();
    if (cached && now - cached.timestamp < this.DASHBOARD_STATS_TTL) {
      return cached.data;
    }

    const cacheAndReturn = (result: any) => {
      this.dashboardStatsCacheMap.set(cacheKey, { timestamp: now, data: result });
      return result;
    };

    // --- HIGH PERFORMANCE: In-document row counts on DB side without unwinding 930k rows into RAM ---
    const aggregateSheetStats = async (sheetIds: any[]): Promise<Record<string, { total: number; filled: number; empty: number }>> => {
      if (!sheetIds.length) return {};
      const safeIds = sheetIds.map((id) => this.toSafeObjectId(id)).filter(Boolean);
      if (!safeIds.length) return {};

      const agg = await this.pageModel.aggregate([
        { $match: { _id: { $in: safeIds } } },
        {
          $project: {
            total: { $size: { $ifNull: ['$rows', []] } },
            filled: {
              $size: {
                $filter: {
                  input: { $ifNull: ['$rows', []] },
                  as: 'r',
                  cond: this.buildWorkedRowCond('r'),
                },
              },
            },
          },
        },
      ]).exec().catch(() => []);

      const map: Record<string, { total: number; filled: number; empty: number }> = {};
      (agg || []).forEach((r: any) => {
        if (r._id) {
          const tot = r.total || 0;
          const fil = r.filled || 0;
          map[r._id.toString()] = { total: tot, filled: fil, empty: Math.max(0, tot - fil) };
        }
      });
      return map;
    };

    if (['SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'].includes(role)) {
      const [allTeams, allUsers, allSheets] = await Promise.all([
        this.teamModel.find({ isActive: true }).select('name').lean(),
        this.userModel
          .find({ isActive: true, role: { $nin: ['SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'] } })
          .select('firstName lastName email role teamId')
          .lean(),
        // NO rows field — only metadata
        this.pageModel
          .find({ isDeleted: { $ne: true }, pageType: 'SHEET' })
          .select('title teamId assignedMemberId columns createdAt')
          .lean(),
      ]);

      const teamMap: Record<string, any> = {};
      allTeams.forEach((t) => {
        teamMap[t._id.toString()] = {
          teamId: t._id,
          teamName: t.name,
          sheetsCount: 0,
          totalLeads: 0,
          remarksFilled: 0,
          remarksEmpty: 0,
        };
      });
      teamMap['unassigned'] = {
        teamId: null,
        teamName: 'General / Unassigned',
        sheetsCount: 0,
        totalLeads: 0,
        remarksFilled: 0,
        remarksEmpty: 0,
      };

      const memberMap: Record<string, any> = {};
      const userTeamById: Record<string, string> = {};
      allUsers.forEach((u: any) => {
        if (u._id && u.teamId) {
          userTeamById[u._id.toString()] = u.teamId.toString();
        }
        memberMap[u._id.toString()] = {
          memberId: u._id,
          name: `${u.firstName} ${u.lastName || ''}`.trim(),
          role: u.role,
          sheetsCount: 0,
          totalLeads: 0,
          remarksFilled: 0,
          remarksEmpty: 0,
        };
      });

      let grandTotalSheets = 0;
      let grandTotalLeads = 0;
      let grandTotalFilled = 0;
      let grandTotalEmpty = 0;

      // Aggregate stats for all sheets in one DB call (no rows in RAM)
      const sheetIds = allSheets.map((s) => s._id);
      const statsMap = await aggregateSheetStats(sheetIds);

      allSheets.forEach((sheet) => {
        const sid = sheet._id.toString();
        const { total, filled, empty } = statsMap[sid] || { total: 0, filled: 0, empty: 0 };
        grandTotalSheets++;
        grandTotalLeads += total;
        grandTotalFilled += filled;
        grandTotalEmpty += empty;

        const mid = sheet.assignedMemberId ? sheet.assignedMemberId.toString() : '';
        const tid = sheet.teamId
          ? sheet.teamId.toString()
          : (mid && userTeamById[mid]) || 'unassigned';
        if (!teamMap[tid]) {
          teamMap[tid] = {
            teamId: sheet.teamId,
            teamName: 'Other Team',
            sheetsCount: 0,
            totalLeads: 0,
            remarksFilled: 0,
            remarksEmpty: 0,
          };
        }
        teamMap[tid].sheetsCount++;
        teamMap[tid].totalLeads += total;
        teamMap[tid].remarksFilled += filled;
        teamMap[tid].remarksEmpty += empty;

        if (sheet.assignedMemberId) {
          const mid = sheet.assignedMemberId.toString();
          if (memberMap[mid]) {
            memberMap[mid].sheetsCount++;
            memberMap[mid].totalLeads += total;
            memberMap[mid].remarksFilled += filled;
            memberMap[mid].remarksEmpty += empty;
          }
        }
      });

      return cacheAndReturn({
        role: 'ADMIN',
        summary: {
          totalSheets: grandTotalSheets,
          totalLeads: grandTotalLeads,
          remarksFilled: grandTotalFilled,
          remarksEmpty: grandTotalEmpty,
        },
        teams: Object.values(teamMap).filter((t: any) => t.sheetsCount > 0),
        members: Object.values(memberMap)
          .filter((m: any) => m.sheetsCount > 0)
          .sort((a: any, b: any) => b.totalLeads - a.totalLeads),
      });
    }

    if (['MANAGER', 'TEAM_LEADER'].includes(role)) {

      let teamId = user.teamId;
      let teamMembers: any[] = [];
      const userObjId = user._id ? (typeof user._id === 'string' ? new Types.ObjectId(user._id) : user._id) : null;

      if (role === 'TEAM_LEADER') {
        // Strictly only direct reports assigned to this Team Leader
        teamMembers = await this.userModel
          .find({
            reportsTo: { $in: [user._id, userObjId].filter(Boolean) },
            isActive: true,
          })
          .select('firstName lastName email role')
          .lean();
      } else {
        const managedTeams = await this.teamModel
          .find({
            isActive: true,
            $or: [
              { managerId: { $in: [user._id, userObjId].filter(Boolean) } },
              { members: { $in: [user._id, userObjId].filter(Boolean) } },
            ],
          })
          .lean();
        const teamIds = managedTeams.map((t) => t._id);
        if (teamId && !teamIds.some((id) => id.toString() === teamId.toString())) {
          teamIds.push(teamId);
        }
        teamMembers = await this.userModel
          .find({ teamId: { $in: teamIds }, isActive: true })
          .select('firstName lastName email role')
          .lean();
      }

      const memberIds = teamMembers.map((m) => m._id);
      const allScopedIds = [
        user._id,
        ...(userObjId ? [userObjId] : []),
        ...memberIds,
      ];

      // Sheets belonging strictly to this group:
      // Manager can see all teamId sheets, but Team Leader only sees sheets of their direct reports + self
      const queryCond: any = {
        isDeleted: { $ne: true },
        pageType: 'SHEET',
        $or: [
          ...(role === 'MANAGER' && teamId ? [{ teamId }] : []),
          { assignedMemberId: { $in: allScopedIds } },
          { createdBy: user._id },
        ],
      };

      const sheets = await this.pageModel
        .find(queryCond)
        .select('title teamId assignedMemberId columns createdAt')
        .lean();

      let teamSheets = 0;
      let totalLeads = 0;
      let remarksFilled = 0;
      let remarksEmpty = 0;

      const memberStatsMap: Record<string, any> = {};
      teamMembers.forEach((m) => {
        memberStatsMap[m._id.toString()] = {
          memberId: m._id,
          name: `${m.firstName} ${m.lastName || ''}`.trim(),
          role: m.role,
          sheetsCount: 0,
          totalLeads: 0,
          remarksFilled: 0,
          remarksEmpty: 0,
        };
      });

      // Aggregate stats for manager/TL sheets in one DB call
      const sheetIds2 = sheets.map((s) => s._id);
      const statsMap2 = await aggregateSheetStats(sheetIds2);

      sheets.forEach((sheet) => {
        const sid = sheet._id.toString();
        const { total, filled, empty } = statsMap2[sid] || { total: 0, filled: 0, empty: 0 };
        teamSheets++;
        totalLeads += total;
        remarksFilled += filled;
        remarksEmpty += empty;

        if (sheet.assignedMemberId) {
          const mid = sheet.assignedMemberId.toString();
          if (memberStatsMap[mid]) {
            memberStatsMap[mid].sheetsCount++;
            memberStatsMap[mid].totalLeads += total;
            memberStatsMap[mid].remarksFilled += filled;
            memberStatsMap[mid].remarksEmpty += empty;
          }
        }
      });

      let teamName = await this.resolveUserTeamName(user);

      return cacheAndReturn({
        role,
        teamName,
        summary: {
          teamSheets,
          totalLeads,
          remarksFilled,
          remarksEmpty,
        },
        members: Object.values(memberStatsMap),
      });
    }

    // Default: Employee / Sourcer / Channel Partner
    const mySheets = await this.pageModel
      .find({
        isDeleted: { $ne: true },
        pageType: 'SHEET',
        $or: [
          { assignedMemberId: user._id },
          { createdBy: user._id },
          { sharedWith: user._id },
        ],
      })
      .select('title columns createdAt')
      .lean();

    let totalLeads = 0;
    let remarksFilled = 0;
    let remarksEmpty = 0;

    // Aggregate stats for employee's sheets
    const mySheetIds = mySheets.map((s) => s._id);
    const myStatsMap = await aggregateSheetStats(mySheetIds);

    const sheetList = mySheets.map((sheet: any) => {
      const { total, filled, empty } = myStatsMap[sheet._id.toString()] || { total: 0, filled: 0, empty: 0 };
      totalLeads += total;
      remarksFilled += filled;
      remarksEmpty += empty;
      return {
        _id: sheet._id,
        title: sheet.title,
        totalLeads: total,
        remarksFilled: filled,
        remarksEmpty: empty,
        createdAt: sheet.createdAt,
      };
    });

    const userTeamName = await this.resolveUserTeamName(user);

    return cacheAndReturn({
      role: 'EMPLOYEE',
      teamName: userTeamName,
      summary: {
        mySheets: mySheets.length,
        totalLeads,
        remarksFilled,
        remarksEmpty,
      },
      sheets: sheetList,
    });
  }
}
