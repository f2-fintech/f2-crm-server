import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import {
  DriveDirSource,
  DriveDirSourceSchema,
  DriveDirFolder,
  DriveDirFolderSchema,
  DriveDirFile,
  DriveDirFileSchema,
  DriveDirSheet,
  DriveDirSheetSchema,
  DriveDirRow,
  DriveDirRowSchema,
  DriveDirSyncRun,
  DriveDirSyncRunSchema,
  DriveDirSyncError,
  DriveDirSyncErrorSchema,
  DriveDirStatsSummary,
  DriveDirStatsSummarySchema,
} from './schemas/drive-directory.schemas';
import {
  MisConnectedSheet,
  MisConnectedSheetSchema,
  MisSyncLog,
  MisSyncLogSchema,
  MisRow,
  MisRowSchema,
  MisRecordCheck,
  MisRecordCheckSchema,
  MisRecordRemark,
  MisRecordRemarkSchema,
} from './schemas/mis-suite.schemas';
import { DriveDirectoryController } from './drive-directory.controller';
import { DriveDirectoryService } from './drive-directory.service';
import { LocalDirRowStore } from './local-dir-row.store';
import { LocalMisRowStore } from './local-mis-row.store';
import { F2TicketsController } from './f2-tickets.controller';
import { F2TicketsService } from './f2-tickets.service';
import { MisSuiteController } from './mis-suite.controller';
import { MisSheetsService } from './mis-sheets.service';
import { CustomerLookupService } from './customer-lookup.service';
import { DisbursementMappingService } from './disbursement-mapping.service';
import { Lead, LeadSchema } from '../leads/schemas/lead.schema';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: DriveDirSource.name, schema: DriveDirSourceSchema },
      { name: DriveDirFolder.name, schema: DriveDirFolderSchema },
      { name: DriveDirFile.name, schema: DriveDirFileSchema },
      { name: DriveDirSheet.name, schema: DriveDirSheetSchema },
      { name: DriveDirRow.name, schema: DriveDirRowSchema },
      { name: DriveDirSyncRun.name, schema: DriveDirSyncRunSchema },
      { name: DriveDirSyncError.name, schema: DriveDirSyncErrorSchema },
      { name: DriveDirStatsSummary.name, schema: DriveDirStatsSummarySchema },
      { name: MisConnectedSheet.name, schema: MisConnectedSheetSchema },
      { name: MisSyncLog.name, schema: MisSyncLogSchema },
      { name: MisRow.name, schema: MisRowSchema },
      { name: MisRecordCheck.name, schema: MisRecordCheckSchema },
      { name: MisRecordRemark.name, schema: MisRecordRemarkSchema },
      { name: Lead.name, schema: LeadSchema },
    ]),
  ],
  controllers: [
    DriveDirectoryController,
    F2TicketsController,
    MisSuiteController,
  ],
  providers: [
    LocalDirRowStore,
    LocalMisRowStore,
    DriveDirectoryService,
    F2TicketsService,
    MisSheetsService,
    CustomerLookupService,
    DisbursementMappingService,
  ],
  exports: [
    LocalDirRowStore,
    LocalMisRowStore,
    DriveDirectoryService,
    F2TicketsService,
    MisSheetsService,
    CustomerLookupService,
    DisbursementMappingService,
  ],
})
export class DriveDirectoryModule {}
