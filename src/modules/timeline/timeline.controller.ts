import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { RolesGuard } from '../../common/guards/roles.guard';

import { TimelineService } from './timeline.service';
import { TimelineQueryDto } from './dto/timeline-query.dto';

@ApiTags('Timeline')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Controller('timeline')
export class TimelineController {
  constructor(private readonly timelineService: TimelineService) {}

  @Get()
  findAll(@Query() query: TimelineQueryDto) {
    return this.timelineService.findAll(query);
  }

  @Get('lead/:leadId')
  getLeadTimeline(@Param('leadId') leadId: string) {
    return this.timelineService.getLeadTimeline(leadId);
  }

  @Get('customer/:customerId')
  getCustomerTimeline(@Param('customerId') customerId: string) {
    return this.timelineService.getCustomerTimeline(customerId);
  }

  @Get('application/:applicationId')
  getApplicationTimeline(@Param('applicationId') applicationId: string) {
    return this.timelineService.getApplicationTimeline(applicationId);
  }

  @Get('dashboard/stats')
  getDashboardStats() {
    return this.timelineService.getDashboardStats();
  }
}
