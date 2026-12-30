import {
  Controller,
  Get,
  Post,
  Body,
  Query,
  Patch,
  Param,
  Delete,
  UseGuards,
  Req,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Throttle } from '@nestjs/throttler';
import { LeadsService } from './leads.service';
import { CreateLeadDto } from './dto/create-lead.dto';
import { Roles } from '../../common/decorators/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';

@Controller('leads')
export class LeadsController {
  constructor(private readonly leadsService: LeadsService) {}

  // Sanitized rate-limited public loan tracking lookup (returns masked PII only)
  @Get('public/track')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  trackLoanPublic(@Query('q') q: string) {
    return this.leadsService.trackLoanPublic(q);
  }

  @Post()
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  create(@Body() createLeadDto: CreateLeadDto, @Req() req: any) {
    return this.leadsService.create(createLeadDto, req?.user?._id);
  }

  @Get()
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  findAll(@Query() query: any, @Req() req: any) {
    return this.leadsService.findAll(query, req?.user);
  }

  @Get('filter-options')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  getFilterOptions() {
    return this.leadsService.getFilterOptions();
  }

  @Get('dashboard/stats')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  getDashboardStats(@Query() query?: any, @Req() req?: any) {
    return this.leadsService.getDashboardStats(query, req?.user);
  }

  @Post('sync-oms')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'MANAGER')
  syncOmsLeads(@Body() body: { startDate?: string; endDate?: string }) {
    return this.leadsService.syncOmsLeads(body?.startDate, body?.endDate);
  }

  @Get('oms/history/:ticketId')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  getOmsHistory(
    @Param('ticketId') ticketId: string,
    @Query('refresh') refresh?: string,
  ) {
    return this.leadsService.getOmsHistory(ticketId, refresh === 'true');
  }

  @Get('oms/detail/:ticketId')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  getOmsDetail(
    @Param('ticketId') ticketId: string,
    @Query('refresh') refresh?: string,
  ) {
    return this.leadsService.getOmsDetail(ticketId, refresh === 'true');
  }

  @Get(':id')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  findOne(@Param('id') id: string, @Req() req: any) {
    return this.leadsService.findOne(id, req?.user);
  }

  @Patch(':id')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  update(@Param('id') id: string, @Body() updateLeadDto: any, @Req() req: any) {
    return this.leadsService.update(id, updateLeadDto, req?.user);
  }

  @Delete(':id')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER')
  remove(@Param('id') id: string, @Req() req: any) {
    return this.leadsService.remove(id, req?.user?._id);
  }

  @Patch(':id/documents')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  addDocument(
    @Param('id') id: string,
    @Body() body: { type: string; url: string },
    @Req() req: any,
  ) {
    return this.leadsService.addDocument(id, body, req?.user);
  }

  @Post(':id/convert')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  convertToCustomer(@Param('id') id: string, @Req() req: any) {
    return this.leadsService.convertToCustomer(id, req?.user);
  }
}
