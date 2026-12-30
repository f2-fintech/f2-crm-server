import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import type { Response } from 'express';
import * as fs from 'fs';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { F2TicketsService } from './f2-tickets.service';

const MIME_XLSX =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

@ApiTags('F2 Tickets (MIS)')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN')
@Controller('drive-directory/f2-tickets')
export class F2TicketsController {
  constructor(private readonly f2Service: F2TicketsService) {}

  @Post('fetch')
  fetchAll(@Body() body: { startDate?: string; endDate?: string }) {
    return this.f2Service.fetchAllTicketsIntoMemory(
      body?.startDate,
      body?.endDate,
    );
  }

  @Get('auto-update-status')
  getAutoUpdateStatus() {
    return this.f2Service.getAutoUpdateStatus();
  }

  @Post('auto-update-config')
  configureAutoUpdate(
    @Body()
    body: { enabled?: boolean; intervalSeconds?: number; checkNow?: boolean },
  ) {
    return this.f2Service.configureAutoUpdate(body || {});
  }

  @Get()
  getTickets(
    @Query('q') q?: string,
    @Query('query') query?: string,
    @Query('field') field?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('refresh') refresh?: string,
  ) {
    return this.f2Service.getTickets({
      q: q ?? query ?? '',
      field: field || 'all',
      startDate,
      endDate,
      refresh: refresh === 'true',
    });
  }

  @Get('verification-report')
  getVerificationReport() {
    return this.f2Service.getVerificationReport();
  }

  @Get('detail/:ticketId')
  getDetail(
    @Param('ticketId') ticketId: string,
    @Query('refresh') refresh?: string,
  ) {
    return this.f2Service.getTicketDetail(ticketId, refresh === 'true');
  }

  @Get('activities/:ticketId')
  getActivities(@Param('ticketId') ticketId: string) {
    return this.f2Service.getTicketActivities(ticketId);
  }

  @Get('proxy-document')
  async proxyDoc(
    @Query('url') url: string,
    @Query('download') download?: string,
    @Query('filename') filename?: string,
    @Res() res?: Response,
  ) {
    const { buffer, contentType } = await this.f2Service.proxyDocument(url);
    const cleanName =
      filename || url.split('?')[0].split('/').pop() || 'document.pdf';
    res!.setHeader('Content-Type', contentType);
    res!.setHeader(
      'Content-Disposition',
      `${download === '1' || download === 'true' ? 'attachment' : 'inline'}; filename="${cleanName}"`,
    );
    res!.send(buffer);
  }

  @Get('preview-sheet')
  previewSheet(
    @Query('url') url: string,
    @Query('filename') filename?: string,
  ) {
    return this.f2Service.previewRemoteSheet(url, filename);
  }

  @Get('check-match')
  async checkMatch(
    @Query('phone') phone?: string,
    @Query('lender') lender?: string,
    @Query('name') name?: string,
    @Query('ticketId') ticketId?: string,
    @Query('loanAmount') loanAmount?: string,
  ) {
    await this.f2Service.ensureTicketsLoaded();
    const match = this.f2Service.findMatchingLiveTicket({
      phone,
      lender,
      name,
      ticketId,
      loanAmount,
    });
    return { success: true, matched: Boolean(match), match };
  }

  @Post('check-matches')
  checkMatches(@Body() body: { records?: any[] }) {
    return this.f2Service.checkMatchesBatch(body?.records || []);
  }

  @Get('by-phone')
  getByPhone(
    @Query('phone') phone?: string,
    @Query('phoneNumber') phoneNumber?: string,
    @Query('number') number?: string,
    @Query('lender') lender?: string,
    @Query('name') name?: string,
    @Query('ticketId') ticketId?: string,
  ) {
    return this.f2Service.getByPhone(
      phone || phoneNumber || number || '',
      lender,
      name,
      ticketId,
    );
  }

  @Get('doc-flags')
  getDocFlags() {
    return this.f2Service.getDocFlagsStatus();
  }

  @Post('doc-scan')
  startDocScan(@Body() body: { ticketIds?: any[]; force?: boolean }) {
    return this.f2Service.startDocScan(body || {});
  }

  @Post('doc-scan/stop')
  stopDocScan() {
    return this.f2Service.stopDocScan();
  }

  @Post('doc-report')
  docReport(@Body() body: { ticketIds?: any[] }, @Res() res: Response) {
    const buf = this.f2Service.buildDocReportBuffer(body?.ticketIds);
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', MIME_XLSX);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="F2_CAM_CIBIL_Report_${stamp}.xlsx"`,
    );
    res.send(buf);
  }

  @Post('doc-zip/start')
  startDocZip(
    @Body() body: { startDate?: string; endDate?: string; include?: string },
  ) {
    return this.f2Service.startDocZip(body || {});
  }

  @Get('doc-zip/status')
  getDocZipStatus() {
    return { success: true, job: this.f2Service.getDocZipStatus() };
  }

  @Post('doc-zip/cancel')
  cancelDocZip() {
    return this.f2Service.cancelDocZip();
  }

  @Get('doc-zip/download')
  downloadDocZip(@Query('jobId') jobId: string, @Res() res: Response) {
    const { filePath, fileName } = this.f2Service.getDocZipDownloadFile(jobId);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.send(fs.readFileSync(filePath));
  }

  @Get('duplicates')
  findDuplicates(
    @Query('fields') fields?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('includeOutside') includeOutside?: string,
  ) {
    return this.f2Service.findDuplicates({
      fields,
      startDate,
      endDate,
      includeOutside,
    });
  }

  @Post('duplicates/export')
  async exportDuplicates(@Body() body: any, @Res() res: Response) {
    const buf = await this.f2Service.exportDuplicatesBuffer(body || {});
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', MIME_XLSX);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="F2_Duplicate_Tickets_${stamp}.xlsx"`,
    );
    res.send(buf);
  }
}
