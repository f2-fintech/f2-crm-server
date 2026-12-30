import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AiSummaryService } from './ai-summary.service';
import {
  AnalyzeCallDto,
  BatchCallInsightsDto,
} from './dto/analyze-call.dto';

@ApiTags('AI Summary')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller('ai-summary')
export class AiSummaryController {
  constructor(private readonly aiSummaryService: AiSummaryService) {}

  @Get('lead/:id')
  @ApiOperation({ summary: 'Get AI generated summary for a specific lead' })
  getLeadSummary(@Param('id') id: string) {
    return this.aiSummaryService.getLeadSummary(id);
  }

  @Post('analyze-call')
  @ApiOperation({
    summary:
      'Stream dialer call recording to Gemini AI for transcript, summary, sentiment, and QA score',
  })
  analyzeCall(@Body() body: AnalyzeCallDto) {
    return this.aiSummaryService.analyzeCallRecording(body);
  }

  @Get('call-insight/:logId')
  @ApiOperation({ summary: 'Get cached AI insight for a call log ID' })
  getCallInsight(@Param('logId') logId: string) {
    return this.aiSummaryService.getCallInsight(logId);
  }

  @Post('call-insights/batch')
  @ApiOperation({
    summary: 'Get cached AI insight summaries for a batch of call log IDs',
  })
  getCallInsightsBatch(@Body() body: BatchCallInsightsDto) {
    return this.aiSummaryService.getCallInsightsBatch(body.logIds || []);
  }

  @Get('caller-360')
  @ApiOperation({
    summary:
      'Get Caller 360 profile (CRM Leads, MIS, Drive Directory, past AI insights) by phone number',
  })
  getCaller360(@Query('phone') phone: string) {
    return this.aiSummaryService.getCaller360(phone);
  }
}
