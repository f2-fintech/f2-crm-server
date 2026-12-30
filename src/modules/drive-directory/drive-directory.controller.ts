import {
  Controller,
  Get,
  Post,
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
import { DriveDirectoryService } from './drive-directory.service';
import { DisbursementMappingService } from './disbursement-mapping.service';

const MIME_XLSX =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

@ApiTags('Drive Directory')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN')
@Controller('drive-directory')
export class DriveDirectoryController {
  constructor(
    private readonly directoryService: DriveDirectoryService,
    private readonly disbursementMappingService: DisbursementMappingService,
  ) {}

  @Get('status')
  getStatus() {
    return this.directoryService.getStatus();
  }

  @Get('dashboard')
  getDashboard() {
    return this.directoryService.getDashboard();
  }

  @Get('directory')
  getDirectory() {
    return this.directoryService.getDirectory();
  }

  @Get('sheets')
  getSheets() {
    return this.directoryService.getSheets();
  }

  @Post('connect')
  connect(@Body() body: { rootUrl?: string; name?: string }) {
    return this.directoryService.connectSource(body?.rootUrl || '', body?.name);
  }

  @Post('sync')
  sync(@Body() body: { fullResync?: boolean }) {
    return this.directoryService.triggerSync(Boolean(body?.fullResync));
  }

  @Post('disconnect')
  disconnect() {
    return this.directoryService.disconnectSource();
  }

  @Get('search')
  search(
    @Query('q') q?: string,
    @Query('type') type?: 'phone' | 'name' | 'smart',
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.directoryService.search({
      query: q || '',
      searchType: type || 'smart',
      limit: limit ? parseInt(limit, 10) : 100,
      offset: offset ? parseInt(offset, 10) : 0,
    });
  }

  @Post('export')
  exportResults(
    @Body() body: { matches?: any[]; format?: 'csv' | 'xlsx' },
    @Res() res: Response,
  ) {
    if (!Array.isArray(body?.matches)) {
      throw new BadRequestException('matches must be an array');
    }
    const fmt = body.format === 'csv' ? 'csv' : 'xlsx';
    const buf = this.directoryService.exportResults(body.matches, fmt);
    res.setHeader('Content-Type', fmt === 'csv' ? 'text/csv' : MIME_XLSX);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="F2_Search_Export.${fmt}"`,
    );
    res.send(buf);
  }

  @Get('preview')
  previewSheet(
    @Query('fileId') fileId?: string,
    @Query('sheetName') sheetName?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('search') search?: string,
    @Query('rowNum') rowNum?: string,
    @Query('rowFrom') rowFrom?: string,
    @Query('rowTo') rowTo?: string,
    @Query('columnName') columnName?: string,
    @Query('columnValue') columnValue?: string,
    @Query('columnOperator') columnOperator?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
  ) {
    const parseOptNum = (v?: string) =>
      v === undefined || v === '' ? null : Number(v);
    return this.directoryService.previewSheet(
      String(fileId || ''),
      String(sheetName || ''),
      {
        limit: limit ? parseInt(limit, 10) : 100,
        offset: offset ? parseInt(offset, 10) : 0,
        search,
        rowNumber: parseOptNum(rowNum),
        rowFrom: parseOptNum(rowFrom),
        rowTo: parseOptNum(rowTo),
        columnName: columnName || null,
        columnValue: columnValue || null,
        columnOperator: columnOperator || null,
        sortBy: sortBy || null,
        sortOrder: sortOrder === 'desc' ? 'desc' : 'asc',
      },
    );
  }

  @Post('export-sheet')
  async exportSheetPreview(
    @Body() body: { fileId?: string; sheetName?: string; format?: 'csv' | 'xlsx' },
    @Res() res: Response,
  ) {
    const fmt = body?.format === 'csv' ? 'csv' : 'xlsx';
    const buf = await this.directoryService.exportSheetPreview(
      String(body?.fileId || ''),
      String(body?.sheetName || ''),
      fmt,
    );
    res.setHeader('Content-Type', fmt === 'csv' ? 'text/csv' : MIME_XLSX);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="Sheet_Export.${fmt}"`,
    );
    res.send(buf);
  }

  @Get('record/:id')
  getFullRow(@Param('id') id: string) {
    return this.directoryService.getFullRow(id);
  }

  @Get('duplicates')
  findDuplicates(
    @Query('section') section?: 'cross' | 'within' | 'both',
    @Query('countFilter') countFilter?: 'all' | '2' | '3' | '4' | '5' | 'gt5',
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
  ) {
    return this.directoryService.findDuplicates({
      section: ['cross', 'within', 'both'].includes(String(section))
        ? section
        : 'cross',
      countFilter: ['all', '2', '3', '4', '5', 'gt5'].includes(
        String(countFilter),
      )
        ? countFilter
        : 'all',
      page: page ? parseInt(page, 10) : 1,
      limit: limit ? parseInt(limit, 10) : 60,
      search: search || '',
    });
  }

  @Post('duplicates/export')
  async exportDuplicates(
    @Body() body: { countFilter?: string; search?: string },
    @Res() res: Response,
  ) {
    const buf = await this.directoryService.exportDuplicatesExcel({
      countFilter: body?.countFilter || 'all',
      search: body?.search || '',
    });
    res.setHeader('Content-Type', MIME_XLSX);
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="F2_Duplicates.xlsx"',
    );
    res.send(buf);
  }

  @Post('batch/parse-file')
  @UseInterceptors(FileInterceptor('file'))
  parseBatchFile(@UploadedFile() file?: { buffer?: Buffer }) {
    if (!file?.buffer) {
      throw new BadRequestException('Please attach an Excel or CSV file');
    }
    return this.directoryService.parseUploadedBatchFile(file.buffer);
  }

  @Post('batch')
  batchLookup(@Body() body: { phones?: any[]; scope?: 'neet_login_lot' | 'all' }) {
    const phones = body?.phones;
    if (!Array.isArray(phones) || phones.length === 0) {
      throw new BadRequestException('phones must be a non-empty array');
    }
    if (phones.length > 50000) {
      throw new BadRequestException(
        'Too many numbers in one batch (limit 50,000).',
      );
    }
    const list = phones.map((p: any) =>
      typeof p === 'object' && p !== null
        ? { rawPhone: String(p.rawPhone ?? p.phone ?? ''), originalData: p.originalData }
        : { rawPhone: String(p ?? '') },
    );
    return this.directoryService.batchPhoneLookup(list, {
      scope: body?.scope === 'all' ? 'all' : 'neet_login_lot',
    });
  }

  @Post('batch/export')
  exportBatch(@Body() body: any, @Res() res: Response) {
    if (!Array.isArray(body?.results)) {
      throw new BadRequestException('results must be an array');
    }
    const fmt = body.format === 'csv' ? 'csv' : 'xlsx';
    const buf = this.directoryService.exportBatchLookup(body.results, fmt, {
      includePivot: body.includePivot !== false,
      pivotTitle: body.pivotTitle,
      dataHeader: body.dataHeader,
      countHeader: body.countHeader,
      blanksLabel: body.blanksLabel,
      totalLabel: body.totalLabel,
    });
    res.setHeader('Content-Type', fmt === 'csv' ? 'text/csv' : MIME_XLSX);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="Batch_Lookup_Result.${fmt}"`,
    );
    res.send(buf);
  }

  @Get('history')
  getHistory() {
    return this.directoryService.getHistory();
  }

  @Get('errors')
  getErrors() {
    return this.directoryService.getErrors();
  }

  @Get('priority-rules')
  getPriorityRules() {
    return this.directoryService.getPriorityRulesResponse();
  }

  @Post('priority-rules')
  savePriorityRules(@Body() body: { rules?: any[] }) {
    return this.directoryService.savePriorityRules(body?.rules || []);
  }

  @Get('priority-rules/columns')
  getPriorityColumns() {
    return this.directoryService.getPriorityColumns();
  }

  @Post('priority-rules/reset')
  resetPriorityRules() {
    return this.directoryService.resetPriorityRules();
  }

  @Get('priority-rules/sync')
  syncPriorityRulesGetPlaceholder() {
    return this.directoryService.syncPriorityRules();
  }

  @Post('priority-rules/sync')
  syncPriorityRules() {
    return this.directoryService.syncPriorityRules();
  }

  @Get('disbursement-mapping')
  getDisbursementMapping(
    @Query('search') search?: string,
    @Query('filter') filter?: string,
  ) {
    return this.disbursementMappingService.getMapping({ search, filter });
  }

  @Get('disbursement-mapping/export')
  async exportDisbursementMapping(
    @Res() res: Response,
    @Query('search') search?: string,
    @Query('filter') filter?: string,
  ) {
    const buf = await this.disbursementMappingService.exportMappingXlsx({
      search,
      filter,
    });
    res.setHeader('Content-Type', MIME_XLSX);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="F2_Drive_Disbursement_Mapping.xlsx"`,
    );
    res.send(buf);
  }
}
