import { Injectable, Logger, HttpException, HttpStatus } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { User, UserDocument } from '../users/schemas/user.schema';
import { GetCallLogsDto } from './dto/get-call-logs.dto';

export interface CallLogItem {
  log_id: string;
  camaign_id?: string;
  master_id?: string;
  map_id?: string;
  TransferredTo?: string | null;
  TransferredFrom?: string | null;
  cdr_id?: string;
  dialed_phone_no?: string;
  CallType?: string;
  Status?: string;
  NoOfAttempts?: string;
  campaign_name?: string;
  extension_no?: string | null;
  DID_No?: string | null;
  agent_name?: string | null;
  employee_code?: string | null;
  crm_duration?: string;
  Wrapup_Durn?: string | null;
  call_duration?: string | null;
  HangupCause?: string;
  crm_id?: string | null;
  start_time?: string;
  end_time?: string;
  callback_time?: string | null;
  callback_no?: string | null;
  disposition?: string | null;
  sub_disposition?: string | null;
  Transfer_To?: string | null;
  Transfer_No?: string | null;
  feedback?: string | null;
  Latitude?: string | null;
  Recording_Path?: string | null;
  Doc_Attached?: string | null;
  phone?: string;
  Customer_Name?: string;
  Location?: string;
  Remark?: string | null;
  Video?: string | null;
  meeting_id?: string | null;
}

export interface AgentLeaderboardItem {
  rank: number;
  id: string;
  name: string;
  code: string;
  totalCalls: number;
  answeredCalls: number;
  unansweredCalls: number;
  connectRate: number;
  talkTimeSeconds: number;
  talkTimeFormatted: string;
  avgDurationSeconds: number;
  avgDurationFormatted: string;
  remarksCount: number;
  score: number;
}

export interface PerformanceSheetRow {
  sn: number;
  agentName: string;
  agentId: string;
  offered: number;
  connected: number;
  missed: number;
  connectRate: number;
  totalTalkSeconds: number;
  totalTalk: string;
  loginTime: string;
  logoutTime: string;
  loginHrsSeconds: number;
  loginHrs: string;
  idleTimeSeconds: number;
  idleTime: string;
  remarksCount: number;
  rank: number | null;
  score: number;
}

@Injectable()
export class DialerService {
  private readonly logger = new Logger(DialerService.name);
  private cdrFollowUpCache: { ts: number; data: CallLogItem[] } | null = null;

  constructor(
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
  ) {}

  private getApiUrl(): string {
    return (
      process.env.DIALER_API_URL ||
      'http://192.168.1.220/crm/adminapi/getCallLogData'
    );
  }

  private getRecordingBaseUrl(): string {
    const explicit = process.env.DIALER_RECORDING_BASE_URL?.trim();
    if (explicit) {
      return explicit.replace(/\/+$/, '');
    }
    try {
      return new URL(this.getApiUrl()).origin;
    } catch {
      return 'http://192.168.1.220';
    }
  }

  private getRequestTimeoutMs(): number {
    const val = Number(process.env.DIALER_REQUEST_TIMEOUT_MS);
    return Number.isFinite(val) && val > 0 ? val : 15000;
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs = this.getRequestTimeoutMs(),
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        throw new Error(`Dialer request timed out after ${timeoutMs}ms`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  resolveRecordingUrl(rawPath: string): URL {
    const trimmed = (rawPath || '').trim();
    if (!trimmed) {
      throw new HttpException(
        'Recording path is required',
        HttpStatus.BAD_REQUEST,
      );
    }

    const baseOrigin = this.getRecordingBaseUrl();
    let targetBase: URL;
    try {
      targetBase = new URL(baseOrigin);
    } catch {
      throw new HttpException(
        'Invalid dialer recording base URL configuration',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }

    const allowedHosts = new Set<string>(['192.168.1.220', targetBase.hostname]);
    try {
      allowedHosts.add(new URL(this.getApiUrl()).hostname);
    } catch {
      // Ignore malformed env URL
    }

    if (/^https?:\/\//i.test(trimmed)) {
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        throw new HttpException(
          'Invalid recording URL',
          HttpStatus.BAD_REQUEST,
        );
      }
      if (!allowedHosts.has(parsed.hostname)) {
        throw new HttpException(
          'Recording URL host is not allowed',
          HttpStatus.BAD_REQUEST,
        );
      }
      // Always rewrite internal LAN IP (192.168.1.220) to the configured public/active dialer origin
      if (parsed.hostname === '192.168.1.220' && targetBase.hostname !== '192.168.1.220') {
        return new URL(`${parsed.pathname}${parsed.search}`, targetBase);
      }
      return parsed;
    }

    const relative = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
    return new URL(relative, targetBase);
  }

  async fetchRecordingStream(rawPath: string, rangeHeader?: string) {
    const targetUrl = this.resolveRecordingUrl(rawPath);
    const headers: Record<string, string> = {
      'Bypass-Tunnel-Reminder': 'true',
    };
    if (rangeHeader) {
      headers.Range = rangeHeader;
    }

    let upstreamRes: Response;
    try {
      upstreamRes = await this.fetchWithTimeout(targetUrl.toString(), {
        method: 'GET',
        headers,
      });
    } catch (err: any) {
      this.logger.error(
        `Failed to fetch recording from ${targetUrl.toString()}: ${err.message}`,
      );
      throw new HttpException(
        err.message || 'Failed to fetch recording from dialer',
        HttpStatus.BAD_GATEWAY,
      );
    }

    if (!upstreamRes.ok && upstreamRes.status !== 206) {
      throw new HttpException(
        `Dialer recording error: ${upstreamRes.status} ${upstreamRes.statusText}`,
        upstreamRes.status === 404
          ? HttpStatus.NOT_FOUND
          : HttpStatus.BAD_GATEWAY,
      );
    }

    return upstreamRes;
  }

  private getAuthToken(): string {
    return (
      process.env.DIALER_AUTH_TOKEN ||
      'NzJTQ1JCa2hEa2FKNzRMWXNzYzg5Zz09'
    );
  }

  private getProcessId(): number {
    return Number(process.env.DIALER_PROCESS_ID) || 14;
  }

  private parseDurationSeconds(raw?: string | null): number {
    if (!raw) return 0;
    const str = String(raw).trim();
    if (!str || str === '0' || str === '00:00:00' || str === '--') return 0;

    if (str.includes(':')) {
      const parts = str.split(':').map((p) => Number(p.trim()));
      if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
      if (parts.length === 3) {
        return parts[0] * 3600 + parts[1] * 60 + parts[2];
      }
      if (parts.length === 2) {
        return parts[0] * 60 + parts[1];
      }
    }

    const numeric = Number(str);
    return Number.isFinite(numeric) && numeric > 0 ? Math.round(numeric) : 0;
  }

  private formatDurationHMS(totalSeconds: number): string {
    const safe = Math.max(0, Math.round(totalSeconds));
    const hrs = Math.floor(safe / 3600);
    const mins = Math.floor((safe % 3600) / 60);
    const secs = safe % 60;
    return [hrs, mins, secs]
      .map((v) => String(v).padStart(2, '0'))
      .join(':');
  }

  private parseCallTimestampMs(raw?: string | null): number | null {
    if (!raw) return null;
    const str = String(raw).trim();
    if (!str || str === '--' || str === '0000-00-00 00:00:00') return null;
    const normalized = str.includes(' ') && !str.includes('T')
      ? str.replace(' ', 'T')
      : str;
    const parsed = Date.parse(normalized);
    if (Number.isFinite(parsed)) return parsed;
    const dmyMatch = str.match(
      /^(\d{2})[-/](\d{2})[-/](\d{4})\s+(\d{2}):(\d{2}):(\d{2})$/,
    );
    if (dmyMatch) {
      const [, dd, mm, yyyy, hh, mi, ss] = dmyMatch;
      const ms = Date.parse(`${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}`);
      return Number.isFinite(ms) ? ms : null;
    }
    return null;
  }

  private formatClockHMS(raw?: string | null, ms?: number | null): string {
    if (raw) {
      const timeMatch = String(raw).match(/(\d{2}:\d{2}:\d{2})/);
      if (timeMatch && timeMatch[1] !== '00:00:00') {
        return timeMatch[1];
      }
    }
    if (ms && Number.isFinite(ms)) {
      const d = new Date(ms);
      return [d.getHours(), d.getMinutes(), d.getSeconds()]
        .map((v) => String(v).padStart(2, '0'))
        .join(':');
    }
    return '00:00:00';
  }

  /**
   * Non-blocking cached fetch of recent Dialer CDR call logs that represent Follow-up / Callback tasks.
   * Never throws if dialer IP/tunnel is offline or timed out.
   */
  async fetchFollowUpLogsSafe(daysBack = 7): Promise<CallLogItem[]> {
    const now = Date.now();
    if (this.cdrFollowUpCache && now - this.cdrFollowUpCache.ts < 45000) {
      return this.cdrFollowUpCache.data;
    }

    try {
      const end = new Date();
      const start = new Date(end.getTime() - daysBack * 24 * 60 * 60 * 1000);
      const fmt = (d: Date) => d.toISOString().split('T')[0];

      const payload = {
        process_id: this.getProcessId(),
        report_type: '',
        campaigns: '',
        agent: '',
        from_date: `${fmt(start)} 00:00:00`,
        from_date_to: `${fmt(end)} 23:59:59`,
        phone_number: '',
        limit: 500,
      };

      const res = await this.fetchWithTimeout(
        this.getApiUrl(),
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: this.getAuthToken(),
            'Bypass-Tunnel-Reminder': 'true',
          },
          body: JSON.stringify(payload),
        },
        4000,
      );

      if (!res.ok) {
        return this.cdrFollowUpCache?.data || [];
      }

      const json = await res.json();
      const rawLogs: CallLogItem[] = Array.isArray(json?.result?.allCallLog)
        ? json.result.allCallLog
        : [];

      const followUpPattern =
        /follow[\s_-]*up|call[\s_-]*back|callback|interested|docs[\s_-]*pending/i;
      const negativePattern = /not[\s_-]*interested|not[\s_-]*eligible/i;

      const filtered = rawLogs.filter((log) => {
        const ct = String(log.CallType || '').trim().toLowerCase();
        if (ct === 'system dispose' || ct === 'system disposition') return false;

        const disp = String(log.disposition || '').trim();
        const sub = String(log.sub_disposition || '').trim();
        const cb = String(log.callback_time || '').trim();
        const combined = `${disp} ${sub}`.trim();
        if (negativePattern.test(combined)) return false;

        return Boolean(
          (cb && cb !== '--' && cb !== '0000-00-00 00:00:00') ||
            followUpPattern.test(combined),
        );
      });

      this.cdrFollowUpCache = { ts: now, data: filtered };
      return filtered;
    } catch {
      return this.cdrFollowUpCache?.data || [];
    }
  }

  /**
   * Determine allowed dialer agent identifiers for the logged-in user based on role & team hierarchy
   */
  private async getAllowedAgentIdentifiers(
    user?: any,
  ): Promise<{
    isUnrestricted: boolean;
    identifiers: Set<string>;
    teamMembers: {
      id: string;
      name: string;
      role: string;
      employeeId?: string;
      dialerExtension?: string;
    }[];
  }> {
    if (!user) {
      return { isUnrestricted: true, identifiers: new Set(), teamMembers: [] };
    }

    const role = (user.role || '').toUpperCase();

    // Super Admin, Admin, and Sub Admin have unrestricted company-wide access to all logs
    if (role === 'SUPER_ADMIN' || role === 'ADMIN' || role === 'SUB_ADMIN') {
      return { isUnrestricted: true, identifiers: new Set(), teamMembers: [] };
    }

    // Restrict access for all other roles
    throw new HttpException(
      'Access denied. Dialer call logs are restricted to Administrators only.',
      HttpStatus.FORBIDDEN,
    );
  }

  async getCallLogs(dto: GetCallLogsDto, user?: any): Promise<{
    success: boolean;
    total: number;
    data: CallLogItem[];
    teamMembers?: {
      id: string;
      name: string;
      role: string;
      employeeId?: string;
      dialerExtension?: string;
    }[];
    leaderboard?: AgentLeaderboardItem[];
    performanceSheet?: PerformanceSheetRow[];
    stats: {
      totalCalls: number;
      answeredCalls: number;
      unansweredCalls: number;
      uniqueAgents: number;
      totalTalkTimeSeconds: number;
      totalTalkTimeFormatted: string;
      connectRate: number;
      highestConnectedAgent?: AgentLeaderboardItem | null;
      highestTalkTimeAgent?: AgentLeaderboardItem | null;
      topPerformer?: AgentLeaderboardItem | null;
    };
  }> {
    try {
      const today = new Date().toISOString().split('T')[0];
      const payload = {
        process_id: dto.process_id || this.getProcessId(),
        report_type: dto.report_type || '',
        campaigns: dto.campaigns || '',
        agent: dto.agent || '',
        from_date: dto.from_date || `${today} 00:00:00`,
        from_date_to: dto.from_date_to || `${today} 23:59:59`,
        phone_number: dto.phone_number || '',
        limit: dto.limit || 1000,
      };

      let response: Response;
      const primaryUrl = this.getApiUrl();
      const localUrl = 'http://192.168.1.220/crm/adminapi/getCallLogData';
      const allowLocalFallback =
        primaryUrl !== localUrl &&
        (process.env.DIALER_ENABLE_LOCAL_FALLBACK === 'true' ||
          process.env.NODE_ENV !== 'production');

      try {
        response = await this.fetchWithTimeout(primaryUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: this.getAuthToken(),
            'Bypass-Tunnel-Reminder': 'true',
          },
          body: JSON.stringify(payload),
        });

        if (!response.ok && allowLocalFallback) {
          this.logger.warn(
            `Primary dialer URL (${primaryUrl}) returned status ${response.status}. Trying local fallback (${localUrl})...`,
          );
          response = await this.fetchWithTimeout(localUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: this.getAuthToken(),
              'Bypass-Tunnel-Reminder': 'true',
            },
            body: JSON.stringify(payload),
          });
        }
      } catch (primaryErr: any) {
        if (allowLocalFallback) {
          this.logger.warn(
            `Primary dialer URL (${primaryUrl}) failed: ${primaryErr.message}. Trying local fallback (${localUrl})...`,
          );
          response = await this.fetchWithTimeout(localUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: this.getAuthToken(),
              'Bypass-Tunnel-Reminder': 'true',
            },
            body: JSON.stringify(payload),
          });
        } else {
          throw primaryErr;
        }
      }

      if (!response.ok) {
        throw new HttpException(
          `Dialer API error: ${response.status} ${response.statusText}`,
          HttpStatus.BAD_GATEWAY,
        );
      }

      const json = await response.json();
      const rawLogs: CallLogItem[] = json?.result?.allCallLog || [];

      // Role-Based Team & Hierarchy Filtering
      const { isUnrestricted, identifiers, teamMembers } =
        await this.getAllowedAgentIdentifiers(user);

      const logs = isUnrestricted
        ? rawLogs
        : rawLogs.filter((log) => {
            const emp = (log.employee_code || '').trim().toLowerCase();
            const agent = (
              log.agent_name ||
              log.extension_no ||
              ''
            )
              .trim()
              .toLowerCase();

            for (const id of identifiers) {
              if (!id) continue;
              // Exact match on extension, employee code or name
              if (emp === id || agent === id) return true;
              // Substring match for full name
              if (emp && (emp.includes(id) || id.includes(emp))) return true;
              if (agent && (agent.includes(id) || id.includes(agent))) return true;
            }
            return false;
          });

      // Calculate summary metrics and agent performance leaderboard for filtered logs
      let answered = 0;
      let unanswered = 0;
      let totalTalkTimeSeconds = 0;
      const agents = new Set<string>();
      const agentStatsMap = new Map<
        string,
        {
          id: string;
          name: string;
          code: string;
          totalCalls: number;
          answeredCalls: number;
          unansweredCalls: number;
          talkTimeSeconds: number;
          remarksCount: number;
          firstCallMs: number | null;
          firstCallRaw: string;
          lastCallMs: number | null;
          lastCallRaw: string;
        }
      >();

      for (const log of logs) {
        const rawCode = (log.agent_name || log.extension_no || '').trim();
        const rawName = (log.employee_code || '').trim();
        const agKey = (rawName || rawCode).trim();
        if (agKey) agents.add(agKey);

        const durationStr = log.call_duration || log.crm_duration || '00:00:00';
        const callSeconds = this.parseDurationSeconds(durationStr);
        const isConnected =
          callSeconds > 0 ||
          (durationStr !== '00:00:00' && durationStr !== '0' && Boolean(durationStr.trim()));

        if (isConnected) {
          answered++;
          totalTalkTimeSeconds += callSeconds;
        } else {
          unanswered++;
        }

        const hasRemarkOrDisp = Boolean(
          (log.Remark && log.Remark.trim() && log.Remark.trim() !== '--') ||
            (log.feedback && log.feedback.trim() && log.feedback.trim() !== '--') ||
            (log.disposition && log.disposition.trim() && log.disposition.trim() !== '--'),
        );

        const startRaw = (log.start_time || '').trim();
        const endRaw = (log.end_time || log.start_time || '').trim();
        const startMs = this.parseCallTimestampMs(startRaw);
        const endMs = this.parseCallTimestampMs(endRaw) ?? startMs;

        if (agKey) {
          const mapKey = agKey.toLowerCase();
          let entry = agentStatsMap.get(mapKey);
          if (!entry) {
            entry = {
              id: rawCode || rawName,
              name: rawName || (rawCode ? `Agent ${rawCode}` : 'Unknown Agent'),
              code: rawCode,
              totalCalls: 0,
              answeredCalls: 0,
              unansweredCalls: 0,
              talkTimeSeconds: 0,
              remarksCount: 0,
              firstCallMs: startMs,
              firstCallRaw: startRaw,
              lastCallMs: endMs,
              lastCallRaw: endRaw,
            };
            agentStatsMap.set(mapKey, entry);
          } else {
            if (startMs !== null && (entry.firstCallMs === null || startMs < entry.firstCallMs)) {
              entry.firstCallMs = startMs;
              entry.firstCallRaw = startRaw;
            }
            if (endMs !== null && (entry.lastCallMs === null || endMs > entry.lastCallMs)) {
              entry.lastCallMs = endMs;
              entry.lastCallRaw = endRaw;
            }
          }
          if (!entry.code && rawCode) entry.code = rawCode;
          entry.totalCalls += 1;
          if (isConnected) {
            entry.answeredCalls += 1;
            entry.talkTimeSeconds += callSeconds;
          } else {
            entry.unansweredCalls += 1;
          }
          if (hasRemarkOrDisp) {
            entry.remarksCount += 1;
          }
        }
      }

      const leaderboard: AgentLeaderboardItem[] = Array.from(agentStatsMap.values())
        .map((ag) => {
          const connectRate =
            ag.totalCalls > 0
              ? Math.round((ag.answeredCalls / ag.totalCalls) * 100)
              : 0;
          const avgDurationSeconds =
            ag.answeredCalls > 0
              ? Math.round(ag.talkTimeSeconds / ag.answeredCalls)
              : 0;
          const score =
            ag.answeredCalls * 10 +
            Math.round(ag.talkTimeSeconds / 60) * 2 +
            ag.remarksCount;

          return {
            rank: 0,
            id: ag.id,
            name: ag.name,
            code: ag.code,
            totalCalls: ag.totalCalls,
            answeredCalls: ag.answeredCalls,
            unansweredCalls: ag.unansweredCalls,
            connectRate,
            talkTimeSeconds: ag.talkTimeSeconds,
            talkTimeFormatted: this.formatDurationHMS(ag.talkTimeSeconds),
            avgDurationSeconds,
            avgDurationFormatted: this.formatDurationHMS(avgDurationSeconds),
            remarksCount: ag.remarksCount,
            score,
          };
        })
        .sort(
          (a, b) =>
            b.score - a.score ||
            b.answeredCalls - a.answeredCalls ||
            b.talkTimeSeconds - a.talkTimeSeconds,
        )
        .map((ag, idx) => ({ ...ag, rank: idx + 1 }));

      const highestConnectedAgent =
        leaderboard.length > 0
          ? [...leaderboard].sort(
              (a, b) =>
                b.answeredCalls - a.answeredCalls ||
                b.talkTimeSeconds - a.talkTimeSeconds,
            )[0]
          : null;

      const highestTalkTimeAgent =
        leaderboard.length > 0
          ? [...leaderboard].sort(
              (a, b) =>
                b.talkTimeSeconds - a.talkTimeSeconds ||
                b.answeredCalls - a.answeredCalls,
            )[0]
          : null;

      const topPerformer = leaderboard.length > 0 ? leaderboard[0] : null;
      const connectRate =
        logs.length > 0 ? Math.round((answered / logs.length) * 100) : 0;

      // Build Agent-wise Performance Sheet directly from Dialer logs (sorted by Top Performer rank)
      const leaderboardByKey = new Map<string, AgentLeaderboardItem>();
      for (const item of leaderboard) {
        leaderboardByKey.set(`${item.name.toLowerCase()}__${item.code.toLowerCase()}`, item);
        leaderboardByKey.set(item.name.toLowerCase(), item);
      }

      const rawSheetRows: Omit<PerformanceSheetRow, 'sn'>[] = Array.from(
        agentStatsMap.values(),
      ).map((stat) => {
        const lbItem =
          leaderboardByKey.get(`${stat.name.toLowerCase()}__${stat.code.toLowerCase()}`) ||
          leaderboardByKey.get(stat.name.toLowerCase());

        const totalTalkSeconds = stat.talkTimeSeconds || 0;
        const loginHrsSeconds =
          stat.firstCallMs !== null &&
          stat.lastCallMs !== null &&
          stat.lastCallMs >= stat.firstCallMs
            ? Math.round((stat.lastCallMs - stat.firstCallMs) / 1000)
            : 0;
        const idleTimeSeconds = Math.max(0, loginHrsSeconds - totalTalkSeconds);
        const agentConnectRate =
          stat.totalCalls > 0
            ? Math.round((stat.answeredCalls / stat.totalCalls) * 100)
            : 0;

        return {
          agentName: stat.name.toUpperCase(),
          agentId: stat.code || '--',
          offered: stat.totalCalls,
          connected: stat.answeredCalls,
          missed: stat.unansweredCalls,
          connectRate: agentConnectRate,
          totalTalkSeconds,
          totalTalk: this.formatDurationHMS(totalTalkSeconds),
          loginTime: this.formatClockHMS(stat.firstCallRaw, stat.firstCallMs),
          logoutTime: this.formatClockHMS(stat.lastCallRaw, stat.lastCallMs),
          loginHrsSeconds,
          loginHrs: this.formatDurationHMS(loginHrsSeconds),
          idleTimeSeconds,
          idleTime: this.formatDurationHMS(idleTimeSeconds),
          remarksCount: stat.remarksCount,
          rank: lbItem?.rank ?? null,
          score: lbItem?.score ?? 0,
        };
      });

      rawSheetRows.sort(
        (a, b) =>
          b.score - a.score ||
          b.connected - a.connected ||
          b.totalTalkSeconds - a.totalTalkSeconds ||
          a.agentName.localeCompare(b.agentName),
      );

      const performanceSheet: PerformanceSheetRow[] = rawSheetRows.map((row, idx) => ({
        sn: idx + 1,
        ...row,
      }));

      return {
        success: true,
        total: logs.length,
        data: logs,
        teamMembers,
        leaderboard,
        performanceSheet,
        stats: {
          totalCalls: logs.length,
          answeredCalls: answered,
          unansweredCalls: unanswered,
          uniqueAgents: agents.size,
          totalTalkTimeSeconds,
          totalTalkTimeFormatted: this.formatDurationHMS(totalTalkTimeSeconds),
          connectRate,
          highestConnectedAgent,
          highestTalkTimeAgent,
          topPerformer,
        },
      };
    } catch (err: any) {
      this.logger.error(`Error fetching call logs from dialer: ${err.message}`);
      throw new HttpException(
        err.message || 'Failed to fetch call logs from dialer',
        err.status || HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }
}
