import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';

import { OptionalJwtAuthGuard } from '../../common/guards/optional-jwt-auth.guard';
import { FollowUpsService } from './follow-ups.service';
import { CreateFollowUpDto } from './dto/create-follow-up.dto';
import { UpdateFollowUpDto } from './dto/update-follow-up.dto';
import { FollowUpQueryDto } from './dto/follow-up-query.dto';
import { FollowUpStatus } from './schemas/follow-up.schema';

@ApiTags('Follow Ups')
@ApiBearerAuth()
@UseGuards(OptionalJwtAuthGuard)
@Controller('follow-ups')
export class FollowUpsController {
  constructor(private readonly followUpsService: FollowUpsService) {}

  @Post()
  @ApiOperation({
    summary: 'Create Follow Up',
  })
  @ApiResponse({
    status: 201,
    description: 'Follow Up created successfully.',
  })
  create(@Body() createFollowUpDto: CreateFollowUpDto, @Req() req: any) {
    return this.followUpsService.create(createFollowUpDto, req?.user);
  }

  @Get()
  @ApiOperation({
    summary: 'Get All Follow Ups',
  })
  findAll(@Query() query: FollowUpQueryDto, @Req() req: any) {
    return this.followUpsService.findAll(query, req?.user);
  }

  @Get('dashboard/stats')
  @ApiOperation({
    summary: 'Follow Up Dashboard Statistics',
  })
  getDashboardStats(@Req() req: any) {
    return this.followUpsService.getDashboardStats(req?.user);
  }

  @Get('today')
  @ApiOperation({
    summary: "Today's Follow Ups",
  })
  getTodayFollowUps(@Req() req: any) {
    return this.followUpsService.getTodayFollowUps(req?.user);
  }

  @Get('upcoming')
  @ApiOperation({
    summary: 'Upcoming Follow Ups',
  })
  getUpcomingFollowUps(@Req() req: any) {
    return this.followUpsService.getUpcomingFollowUps(req?.user);
  }

  @Get('overdue')
  @ApiOperation({
    summary: 'Overdue Follow Ups',
  })
  getOverdueFollowUps(@Req() req: any) {
    return this.followUpsService.getOverdueFollowUps(req?.user);
  }

  @Get(':id')
  @ApiOperation({
    summary: 'Get Follow Up By Id',
  })
  findOne(@Param('id') id: string) {
    return this.followUpsService.findOne(id);
  }

  @Patch(':id')
  @ApiOperation({
    summary: 'Update Follow Up',
  })
  update(
    @Param('id') id: string,
    @Body() updateFollowUpDto: UpdateFollowUpDto,
  ) {
    return this.followUpsService.update(id, updateFollowUpDto);
  }

  @Patch(':id/status')
  @ApiOperation({
    summary: 'Change Follow Up Status',
  })
  changeStatus(
    @Param('id') id: string,
    @Body('status') status: FollowUpStatus,
  ) {
    return this.followUpsService.changeStatus(id, status);
  }

  @Delete(':id')
  @ApiOperation({
    summary: 'Delete Follow Up',
  })
  remove(@Param('id') id: string) {
    return this.followUpsService.remove(id);
  }
}
