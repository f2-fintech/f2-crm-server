import {
  Controller,
  Get,
  Post,
  Delete,
  Body,
  Param,
  Query,
  Res,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { AuthGuard } from '@nestjs/passport';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import type { Response } from 'express';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CustomerLookupService } from './customer-lookup.service';
import { MisSheetsService } from './mis-sheets.service';
import {
  DEFAULT_PRIORITY_RULES,
  getMisPriorityRules,
  saveMisPriorityRules,
  resetMisPriorityRules,
  syncMisPriorityRulesWithSources,
} from './utils/priority';

const MIME_XLSX =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

@ApiTags('Customer & MIS Suite')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN')
@Controller('drive-directory')
export class MisSuiteController {
  constructor(
    private readonly lookupService: CustomerLookupService,
    private readonly misSheetsService: MisSheetsService,
  ) {}

  // ==================== Customer Lookup & Batch Lookup ====================
  @Get('records/search')
  searchRecords(
    @Query('field') field?: string,
    @Query('q') q?: string,
    @Query('query') query?: string,
  ) {
    return this.lookupService.searchRecords(field || 'all', q ?? query ?? '');
  }

  @Get('records/:id/checks')
  getRecordChecks(@Param('id') id: string) {
    return this.lookupService.getChecks(id);
  }

  @Post('records/:id/check')
  addRecordCheck(
    @Param('id') id: string,
    @Body() body: { adminName?: string },
  ) {
    return this.lookupService.addCheck(id, body?.adminName);
  }

  @Get('records/:id/remarks')
  getRecordRemarks(@Param('id') id: string) {
    return this.lookupService.getRemarks(id);
  }

  @Post('records/:id/remarks')
  addRecordRemark(
    @Param('id') id: string,
    @Body() body: { text?: string; author?: string; authorName?: string },
  ) {
    return this.lookupService.addRemark(
      id,
      body?.text || '',
      body?.author,
      body?.authorName,
    );
  }

  @Delete('records/:id/remarks/:remarkId')
  deleteRecordRemark(@Param('remarkId') remarkId: string) {
    return this.lookupService.deleteRemark(remarkId);
  }

  @Post('records/batch-lookup')
  batchLookup(@Body() body: { phones?: any[] }) {
    return this.lookupService.batchLookup(body?.phones || []);
  }

  @Post('records/batch-export')
  exportBatch(@Body() body: { results?: any[] }, @Res() res: Response) {
    const buf = this.lookupService.exportBatchCustomerExcel(body?.results || []);
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', MIME_XLSX);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="F2_Batch_Customer_Lookup_${stamp}.xlsx"`,
    );
    res.send(buf);
  }

  @Post('phone-column/detect')
  detectPhoneColumn(@Body() body: { rows?: any[][] }) {
    return this.lookupService.detectPhoneColumnFromRows(body?.rows || []);
  }

  // ==================== Google Sheets MIS ====================
  @Get('mis/service-account')
  getServiceAccount() {
    return this.misSheetsService.getServiceAccount();
  }

  @Get('mis/sheets')
  listMisSheets() {
    return this.misSheetsService.listSheets();
  }

  @Post('mis/sheets')
  connectMisSheets(@Body() body: any) {
    return this.misSheetsService.connectSheets(body || {});
  }

  @Post('mis/sheets/discover-folder')
  discoverMisFolder(@Body() body: { folderUrl?: string; url?: string }) {
    return this.misSheetsService.discoverFolder(
      body?.folderUrl || body?.url || '',
    );
  }

  @Post('mis/upload-sheet')
  @UseInterceptors(FileInterceptor('file'))
  uploadMisSheet(
    @UploadedFile() file?: { buffer?: Buffer; originalname?: string },
    @Body()
    body?: {
      fileName?: string;
      fileBase64?: string;
      name?: string;
      targetSheetId?: string;
    },
  ) {
    return this.misSheetsService.uploadSheet({
      buffer: file?.buffer,
      fileBase64: body?.fileBase64,
      fileName: file?.originalname || body?.fileName,
      name: body?.name,
      targetSheetId: body?.targetSheetId,
    });
  }

  @Post('mis/sheets/:id/sync')
  syncSingleMisSheet(@Param('id') id: string) {
    return this.misSheetsService.syncSingleSheet(id);
  }

  @Post('mis/sheets/:id/attach-url')
  attachSheetUrl(@Param('id') id: string, @Body() body: { url?: string }) {
    return this.misSheetsService.attachUrl(id, body?.url || '');
  }

  @Delete('mis/sheets/:id')
  deleteMisSheet(@Param('id') id: string) {
    return this.misSheetsService.deleteSheet(id);
  }

  @Post('mis/sheets/:id/toggle-permanent')
  togglePermanent(@Param('id') id: string) {
    return this.misSheetsService.togglePermanent(id);
  }

  @Post('mis/sheets/auto-sync-on-load')
  autoSyncOnLoad() {
    return this.misSheetsService.getAutoSyncStatus();
  }

  @Post('mis/sheets/sync-all')
  syncAllMisSheets() {
    return this.misSheetsService.syncAllSheets();
  }

  @Post('mis/crawler-sync-all')
  crawlerSyncAll() {
    return this.misSheetsService.syncAllSheets();
  }

  @Get('mis/sheet-priorities')
  getSheetPriorities() {
    return this.misSheetsService.getSheetPriorities();
  }

  @Post('mis/sheet-priorities')
  saveSheetPriorities(@Body() body: { priorities?: any[] }) {
    return this.misSheetsService.saveSheetPriorities(body?.priorities || []);
  }

  @Get('mis/auto-sync-status')
  getAutoSyncStatus() {
    return this.misSheetsService.getAutoSyncStatus();
  }

  @Post('mis/auto-sync-config')
  configureAutoSync(@Body() body: any) {
    return this.misSheetsService.configureAutoSync(body || {});
  }

  @Get('mis/cached-sheets')
  getCachedSheets() {
    return this.misSheetsService.getCachedSheets();
  }

  @Post('mis/connect-cached-sheet')
  connectCachedSheet(@Body() body: { fileName?: string }) {
    return this.misSheetsService.connectCachedSheet(body?.fileName || '');
  }

  @Get('mis/sync-logs')
  getSyncLogs() {
    return this.misSheetsService.getSyncLogs();
  }

  @Get('mis/verification-report')
  getVerificationReport(@Query('sheetId') sheetId?: string) {
    return this.misSheetsService.getVerificationReport(sheetId);
  }

  // ==================== MIS Analyzer ====================
  @Post('mis/parse-workbook')
  @UseInterceptors(FileInterceptor('file'))
  parseMisWorkbook(@UploadedFile() file?: { buffer?: Buffer }) {
    if (!file?.buffer) {
      throw new BadRequestException('Please attach an Excel or CSV file.');
    }
    return {
      success: true,
      ...this.misSheetsService.parseWorkbookMultiSheet(file.buffer),
    };
  }

  @Post('mis/process-google-sheet')
  processGoogleSheet(@Body() body: any) {
    return this.misSheetsService.processGoogleSheetForAnalyzer(body || {});
  }

  @Post('mis/analyze-rows')
  analyzeRows(@Body() body: { rows?: any[] }) {
    return this.misSheetsService.analyzeRows(body?.rows || []);
  }

  @Post('mis/export-enriched')
  exportEnrichedMis(@Body() body: { results?: any[] }, @Res() res: Response) {
    const buf = this.misSheetsService.exportEnrichedMisBuffer(
      body?.results || [],
    );
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', MIME_XLSX);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="MIS_Analyzed_${stamp}.xlsx"`,
    );
    res.send(buf);
  }

  // ==================== MIS Priority Rules ====================
  @Get('mis-priority-rules')
  getMisRules() {
    return {
      rules: getMisPriorityRules(),
      defaultRules: DEFAULT_PRIORITY_RULES,
    };
  }

  @Post('mis-priority-rules')
  saveMisRules(@Body() body: { rules?: any[] }) {
    return { rules: saveMisPriorityRules(body?.rules || []) };
  }

  @Post('mis-priority-rules/reset')
  resetMisRules() {
    return { rules: resetMisPriorityRules() };
  }

  @Post('mis-priority-rules/sync')
  async syncMisRules() {
    const list = await this.misSheetsService.listSheets();
    const names = (list.sheets || []).map((s: any) => s.name);
    return syncMisPriorityRulesWithSources(names, names);
  }

  // ==================== MIS Dashboard ====================
  @Get('mis-dashboard/sheets')
  getDashboardSheets() {
    return this.misSheetsService.getDashboardSheets();
  }

  @Get('mis-dashboard/date-columns')
  getDateColumns(
    @Query('sheetId') sheetId?: string,
    @Query('tabName') tabName?: string,
  ) {
    return this.misSheetsService.getDateColumns(sheetId, tabName);
  }

  @Get('mis-dashboard/available-dates')
  getAvailableDates(
    @Query('sheetId') sheetId?: string,
    @Query('tabName') tabName?: string,
    @Query('dateColumn') dateColumn?: string,
  ) {
    return this.misSheetsService.getAvailableDates(
      sheetId,
      tabName,
      dateColumn,
    );
  }

  @Post('mis-dashboard/query')
  queryDashboard(@Body() body: any) {
    return this.misSheetsService.queryDashboard(body || {});
  }

  @Post('mis-dashboard/export')
  async exportDashboard(@Body() body: any, @Res() res: Response) {
    const buf = await this.misSheetsService.exportDashboardExcel(body || {});
    res.setHeader('Content-Type', MIME_XLSX);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="MIS_Cases_${body?.date || 'Export'}.xlsx"`,
    );
    res.send(buf);
  }

  @Post('mis-dashboard/sync-sheet')
  syncDashboardSheet(@Body() body: { sheetId?: string }) {
    if (!body?.sheetId || body.sheetId === 'all') {
      return this.misSheetsService.syncAllSheets();
    }
    return this.misSheetsService.syncSingleSheet(body.sheetId);
  }

  @Post('mis-dashboard/upload-oct-file')
  @UseInterceptors(FileInterceptor('file'))
  uploadOctFile(
    @UploadedFile() file?: { buffer?: Buffer; originalname?: string },
    @Body() body?: { fileName?: string; fileBase64?: string },
  ) {
    return this.misSheetsService.uploadSheet({
      buffer: file?.buffer,
      fileBase64: body?.fileBase64,
      fileName: file?.originalname || body?.fileName || 'OCT_26.xlsx',
      name: 'OCT 26 MIS',
      targetSheetId: 'mis_oct_26',
    });
  }

  // ==================== MIS Search Book ====================
  @Post('mis-search-book/upload-workbook')
  @UseInterceptors(FileInterceptor('file'))
  uploadSearchBookWorkbook(
    @UploadedFile() file?: { buffer?: Buffer; originalname?: string },
    @Body() body?: { fileName?: string; fileBase64?: string },
  ) {
    return this.misSheetsService.uploadSheet({
      buffer: file?.buffer,
      fileBase64: body?.fileBase64,
      fileName: file?.originalname || body?.fileName || 'MIS_Workbook.xlsx',
    });
  }

  @Get('mis-search-book/sheets')
  getSearchBookSheets(@Query('sheetId') sheetId?: string) {
    return this.misSheetsService.getMisSearchBookSheets(sheetId);
  }

  @Post('mis-search-book/process')
  processSearchBook(@Body() body: any) {
    return this.misSheetsService.processMisSearchBook(body || {});
  }

  @Post('mis-search-book/export')
  exportSearchBook(@Body() body: any, @Res() res: Response) {
    const buf = this.misSheetsService.exportMisSearchBookBuffer(body || {});
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', MIME_XLSX);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="MIS_Search_Book_${stamp}.xlsx"`,
    );
    res.send(buf);
  }
}
