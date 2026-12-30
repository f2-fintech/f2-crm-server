import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { Model } from 'mongoose';
import { LeadsService } from '../leads/leads.service';
import { DialerService } from '../dialer/dialer.service';
import { LocalDirRowStore } from '../drive-directory/local-dir-row.store';
import { LocalMisRowStore } from '../drive-directory/local-mis-row.store';
import { Lead, LeadDocument } from '../leads/schemas/lead.schema';
import { CallInsightData, CallInsightStore } from './call-insight.store';
import { AnalyzeCallDto } from './dto/analyze-call.dto';

const MAX_INLINE_AUDIO_BYTES = 18 * 1024 * 1024; // Keep safely below Gemini 20 MB inline limit
const GEMINI_AUDIO_MODELS = ['gemini-3.8-flash', 'gemini-3.5-flash-lite'];

@Injectable()
export class AiSummaryService {
  private readonly logger = new Logger(AiSummaryService.name);
  private genAI: GoogleGenerativeAI;

  constructor(
    private readonly configService: ConfigService,
    private readonly leadsService: LeadsService,
    private readonly dialerService: DialerService,
    private readonly dirRowStore: LocalDirRowStore,
    private readonly misRowStore: LocalMisRowStore,
    private readonly callInsightStore: CallInsightStore,
    @InjectModel(Lead.name)
    private readonly leadModel: Model<LeadDocument>,
  ) {
    const apiKey = this.configService.get<string>('GEMINI_API_KEY');
    if (apiKey) {
      this.genAI = new GoogleGenerativeAI(apiKey);
    }
  }

  async getLeadSummary(leadId: string): Promise<{ summary: string }> {
    if (!this.genAI) {
      return {
        summary:
          'Gemini API key is missing. Please configure GEMINI_API_KEY in your .env file to enable free AI summaries.',
      };
    }

    try {
      const lead = await this.leadsService.findOne(leadId);
      if (!lead) {
        throw new NotFoundException(`Lead with ID ${leadId} not found`);
      }

      const prompt = `You are an expert CRM assistant. Please summarize the following lead's information in 3 concise bullet points and suggest the next best action.
      
      Lead Name: ${lead.fullName}
      Email: ${lead.email}
      Phone: ${lead.phone}
      Status: ${lead.status}
      Source: ${lead.leadSource}
      City: ${lead.city || 'N/A'}
      
      Please format the response as markdown.`;

      const model = this.genAI.getGenerativeModel({ model: 'gemini-3.8-flash' });
      const result = await model.generateContent(prompt);
      const summary = result.response.text() || 'Unable to generate summary.';

      return { summary };
    } catch (error: any) {
      console.error('Error generating AI summary:', error);
      throw new InternalServerErrorException(
        error?.message || 'Failed to generate AI summary',
      );
    }
  }

  private resolveAudioMimeType(
    headerType: string | null,
    recordingPath: string,
  ): string {
    const raw = String(headerType || '').split(';')[0].trim().toLowerCase();
    if (raw.startsWith('audio/')) {
      return raw === 'audio/x-wav' ? 'audio/wav' : raw;
    }
    const lowerPath = String(recordingPath || '').toLowerCase();
    if (lowerPath.endsWith('.mp3')) return 'audio/mp3';
    if (lowerPath.endsWith('.ogg')) return 'audio/ogg';
    if (lowerPath.endsWith('.m4a') || lowerPath.endsWith('.mp4')) return 'audio/mp4';
    if (lowerPath.endsWith('.webm')) return 'audio/webm';
    return 'audio/wav';
  }

  private parseAiJsonResponse(rawText: string): any {
    const trimmed = String(rawText || '').trim();
    const cleaned = trimmed
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```$/i, '')
      .trim();
    return JSON.parse(cleaned);
  }

  private normalizeSentiment(
    val: string,
  ): 'HOT' | 'WARM' | 'COLD' | 'NOT_INTERESTED' {
    const upper = String(val || '').toUpperCase().replace(/[^A-Z_]/g, '');
    if (upper === 'HOT') return 'HOT';
    if (upper === 'COLD') return 'COLD';
    if (upper === 'NOT_INTERESTED' || upper === 'NOTINTERESTED') {
      return 'NOT_INTERESTED';
    }
    return 'WARM';
  }

  private clampScore(n: any, min = 1, max = 10): number {
    const num = Number(n);
    if (!Number.isFinite(num)) return 6;
    return Math.max(min, Math.min(max, Math.round(num)));
  }

  async analyzeCallRecording(dto: AnalyzeCallDto) {
    const logId = String(dto.logId || '').trim();
    if (!logId || !dto.recordingPath) {
      throw new BadRequestException('logId and recordingPath are required.');
    }

    if (!dto.forceRefresh) {
      const cached = this.callInsightStore.getByLogId(logId);
      if (cached) {
        return { success: true, cached: true, insight: cached };
      }
    }

    if (!this.genAI) {
      throw new BadRequestException(
        'GEMINI_API_KEY is not configured in crm-server .env.',
      );
    }

    const upstream = await this.dialerService.fetchRecordingStream(
      dto.recordingPath,
    );
    const mimeType = this.resolveAudioMimeType(
      upstream.headers.get('content-type'),
      dto.recordingPath,
    );

    const declaredLength = Number(upstream.headers.get('content-length') || 0);
    if (declaredLength > MAX_INLINE_AUDIO_BYTES) {
      throw new BadRequestException(
        'Recording exceeds 18 MB limit for inline AI analysis.',
      );
    }

    const arrBuf = await upstream.arrayBuffer();
    const audioBuf = Buffer.from(arrBuf);
    if (audioBuf.length === 0) {
      throw new BadRequestException('Dialer returned an empty recording file.');
    }
    if (audioBuf.length > MAX_INLINE_AUDIO_BYTES) {
      throw new BadRequestException(
        'Recording exceeds 18 MB limit for inline AI analysis.',
      );
    }

    const base64Audio = audioBuf.toString('base64');
    const prompt = `You are a senior Fintech Loan Sales QA Manager reviewing a telecalling recording (Indian loan/financial advisory CRM: Business Loan, Personal Loan, Doctor Loan, Home Loan, LAP).
Listen carefully to the audio (likely Hindi, Hinglish, or English) and return STRICT valid JSON ONLY (no markdown fences) with this exact structure:
{
  "detectedLanguage": "Hindi / Hinglish | English | Regional",
  "transcript": "Speaker-labeled clean transcript line by line using 'Agent:' and 'Customer:' (preserve Hindi/Hinglish words naturally in Roman or Devanagari cleanly).",
  "summaryBullets": [
    "Key point 1 about customer requirement/eligibility",
    "Key point 2 about discussion/documents/objections",
    "Key point 3 about final call outcome"
  ],
  "sentiment": "HOT | WARM | COLD | NOT_INTERESTED",
  "sentimentReason": "Short 1-line reason explaining customer's interest level",
  "qaScore": 8,
  "qaBreakdown": {
    "greeting": 8,
    "clarity": 8,
    "discovery": 7,
    "objectionHandling": 8,
    "closing": 7
  },
  "coachingTip": "One specific, actionable tip for the calling agent to improve conversion on the next call.",
  "nextBestAction": "Exact recommended CRM follow-up action (e.g., Send WhatsApp docs checklist and callback tomorrow at 11 AM).",
  "loanDetailsMentioned": {
    "loanType": "e.g. Business Loan / Personal Loan / Doctor Loan or empty",
    "amount": "e.g. 15 Lakhs or empty",
    "lender": "e.g. HDFC / Bajaj / ICICI or empty",
    "urgency": "e.g. Immediate / This Week / Just Enquiring or empty"
  }
}

Call Metadata Context:
- Customer Name: ${dto.customerName || 'Unknown'}
- Agent Name: ${dto.agentName || 'Unknown'}
- Duration: ${dto.duration || 'Unknown'}
- Logged Disposition: ${dto.disposition || 'N/A'} ${dto.subDisposition ? `(${dto.subDisposition})` : ''}`;

    let rawResponseText = '';
    let usedModel = GEMINI_AUDIO_MODELS[0];
    let lastErr: any = null;

    for (const modelName of GEMINI_AUDIO_MODELS) {
      try {
        const model = this.genAI.getGenerativeModel({
          model: modelName,
          generationConfig: {
            responseMimeType: 'application/json',
            temperature: 0.2,
          },
        });
        const result = await model.generateContent([
          { text: prompt },
          {
            inlineData: {
              mimeType,
              data: base64Audio,
            },
          },
        ]);
        rawResponseText = result.response.text() || '';
        usedModel = modelName;
        if (rawResponseText) break;
      } catch (err: any) {
        lastErr = err;
        this.logger.warn(
          `Gemini audio model ${modelName} failed for log ${logId}: ${err?.message || err}`,
        );
      }
    }

    if (!rawResponseText) {
      throw new InternalServerErrorException(
        lastErr?.message || 'Gemini AI failed to analyze this recording.',
      );
    }

    let parsed: any = {};
    try {
      parsed = this.parseAiJsonResponse(rawResponseText);
    } catch {
      parsed = {
        detectedLanguage: 'Hindi / Hinglish',
        transcript: rawResponseText,
        summaryBullets: ['AI generated transcript from call recording.'],
        sentiment: 'WARM',
        sentimentReason: 'Parsed from unstructured response.',
        qaScore: 6,
        nextBestAction: 'Review call transcript and schedule follow-up.',
      };
    }

    const insight: CallInsightData = {
      logId,
      phone: String(dto.phone || '').trim(),
      customerName: String(dto.customerName || '').trim(),
      agentName: String(dto.agentName || '').trim(),
      duration: String(dto.duration || '').trim(),
      recordingPath: dto.recordingPath,
      detectedLanguage: String(parsed.detectedLanguage || 'Hindi / Hinglish'),
      sentiment: this.normalizeSentiment(parsed.sentiment),
      sentimentReason: String(
        parsed.sentimentReason || 'Evaluated from call conversation tone.',
      ),
      qaScore: this.clampScore(parsed.qaScore),
      qaBreakdown: {
        greeting: this.clampScore(parsed.qaBreakdown?.greeting ?? parsed.qaScore),
        clarity: this.clampScore(parsed.qaBreakdown?.clarity ?? parsed.qaScore),
        discovery: this.clampScore(
          parsed.qaBreakdown?.discovery ?? parsed.qaScore,
        ),
        objectionHandling: this.clampScore(
          parsed.qaBreakdown?.objectionHandling ?? parsed.qaScore,
        ),
        closing: this.clampScore(parsed.qaBreakdown?.closing ?? parsed.qaScore),
      },
      coachingTip: String(
        parsed.coachingTip ||
          'Confirm monthly turnover/salary eligibility and lock a callback slot.',
      ),
      summaryBullets: Array.isArray(parsed.summaryBullets)
        ? parsed.summaryBullets.map((b: any) => String(b)).filter(Boolean).slice(0, 5)
        : ['Call analyzed successfully.'],
      nextBestAction: String(
        parsed.nextBestAction || 'Update lead disposition and schedule follow-up.',
      ),
      loanDetailsMentioned: {
        loanType: String(parsed.loanDetailsMentioned?.loanType || '').trim(),
        amount: String(parsed.loanDetailsMentioned?.amount || '').trim(),
        lender: String(parsed.loanDetailsMentioned?.lender || '').trim(),
        urgency: String(parsed.loanDetailsMentioned?.urgency || '').trim(),
      },
      transcript: String(parsed.transcript || '').trim(),
      modelUsed: usedModel,
      analyzedAt: new Date().toISOString(),
    };

    this.callInsightStore.save(insight);
    return { success: true, cached: false, insight };
  }

  getCallInsight(logId: string) {
    const insight = this.callInsightStore.getByLogId(logId);
    return {
      success: true,
      found: Boolean(insight),
      insight,
    };
  }

  getCallInsightsBatch(logIds: string[]) {
    return {
      success: true,
      insights: this.callInsightStore.getBatchSummaries(logIds),
    };
  }

  async getCaller360(rawPhone: string) {
    const digits = String(rawPhone || '').replace(/\D/g, '');
    const p10 = digits.length >= 10 ? digits.slice(-10) : digits;
    if (!p10 || p10.length < 6) {
      throw new BadRequestException('Valid phone number is required.');
    }

    const escapedDigits = p10.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const [crmLeads, misRows, driveRows] = await Promise.all([
      this.leadModel
        .find({ phone: { $regex: escapedDigits } })
        .select(
          'leadId fullName phone email city loanType loanAmount status leadSource omsTicketId omsTicketStatus omsApprovedAmount updatedAt assignedTo',
        )
        .populate('assignedTo', 'firstName lastName')
        .sort({ updatedAt: -1 })
        .limit(5)
        .lean(),
      Promise.resolve(
        p10.length === 10 ? this.misRowStore.findByPhones([p10]) : [],
      ),
      Promise.resolve(
        p10.length === 10 ? this.dirRowStore.findByPhones([p10]) : [],
      ),
    ]);

    const pastInsights = this.callInsightStore.getByPhone(p10, 5);

    return {
      success: true,
      phone: p10,
      summary: {
        crmLeadsCount: crmLeads.length,
        misMatchesCount: misRows.length,
        driveMatchesCount: driveRows.length,
        pastAiInsightsCount: pastInsights.length,
      },
      crmLeads: crmLeads.map((l: any) => ({
        id: l._id?.toString(),
        leadId: l.leadId,
        fullName: l.fullName,
        phone: l.phone,
        city: l.city || '',
        loanType: l.loanType || '',
        loanAmount: l.loanAmount || 0,
        status: l.status,
        leadSource: l.leadSource || '',
        omsTicketId: l.omsTicketId || null,
        omsTicketStatus: l.omsTicketStatus || '',
        omsApprovedAmount: l.omsApprovedAmount || 0,
        assignedToName: l.assignedTo
          ? `${l.assignedTo.firstName || ''} ${l.assignedTo.lastName || ''}`.trim()
          : '',
        updatedAt: l.updatedAt,
      })),
      misRecords: misRows.slice(0, 15).map((m) => ({
        id: m._id,
        fileName: m.fileName,
        sheetName: m.sheetName,
        rowNum: m.rowNum,
        customerName: m.customerName || '',
        phone: m.phoneRaw || m.normPhone || '',
        lender: m.lender || '',
        loanAmount: m.loanAmount || '',
        status: m.statusVal || '',
        city: m.city || '',
        pan: m.pan || '',
        rawRow: m.rawRow || {},
      })),
      driveRecords: driveRows.slice(0, 20).map((d) => ({
        id: d._id,
        fileName: d.fileName,
        sheetName: d.sheetName,
        folderPath: d.folderPath,
        rowNum: d.rowNum,
        customerName: d.customerName || '',
        phone: d.phoneRaw || d.normPhone || '',
        lender: d.lender || '',
        loanAmount: d.loanAmount || '',
        status: d.statusVal || '',
        city: d.city || '',
        pan: d.pan || '',
        rawRow: d.rawRow || {},
      })),
      pastInsights: pastInsights.map((pi) => ({
        logId: pi.logId,
        agentName: pi.agentName,
        duration: pi.duration,
        sentiment: pi.sentiment,
        qaScore: pi.qaScore,
        summaryBullets: pi.summaryBullets,
        nextBestAction: pi.nextBestAction,
        analyzedAt: pi.analyzedAt,
      })),
    };
  }
}
