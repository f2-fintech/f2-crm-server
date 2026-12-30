import {
  Body,
  Controller,
  Get,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PowerDialerService } from './power-dialer.service';
import {
  ClickToCallDto,
  PowerQueueQueryDto,
  SubmitPowerDispositionDto,
} from './dto/power-dial.dto';

@ApiTags('Power Dialer')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller('power-dialer')
export class PowerDialerController {
  constructor(private readonly powerDialerService: PowerDialerService) {}

  @Get('queue')
  @ApiOperation({
    summary: 'Load Power Dialer calling queue from CRM Leads or Pending Follow-ups',
  })
  getQueue(@Query() query: PowerQueueQueryDto, @Req() req: any) {
    return this.powerDialerService.getQueue(query, req?.user);
  }

  @Post('click-to-call')
  @ApiOperation({
    summary:
      'Initiate click-to-call via configured dialer bridge or return softphone tel: URI',
  })
  clickToCall(@Body() body: ClickToCallDto, @Req() req: any) {
    return this.powerDialerService.triggerClickToCall(body, req?.user);
  }

  @Post('disposition')
  @ApiOperation({
    summary:
      'Submit 1-click Power Dialer call disposition (local SQLite log + Lead status + optional Follow-up sync)',
  })
  submitDisposition(
    @Body() body: SubmitPowerDispositionDto,
    @Req() req: any,
  ) {
    return this.powerDialerService.submitDisposition(body, req?.user);
  }

  @Get('history')
  @ApiOperation({ summary: 'Get recent Power Dialer dispositions from local SQLite' })
  getHistory(
    @Query('phone') phone?: string,
    @Query('limit') limit?: string,
    @Req() req?: any,
  ) {
    return this.powerDialerService.getHistory(
      phone,
      limit ? Number(limit) : 25,
      req?.user,
    );
  }
}
