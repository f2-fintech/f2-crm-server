import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MongooseSchema } from 'mongoose';

export type DriveDirSourceDocument = HydratedDocument<DriveDirSource>;
export type DriveDirFolderDocument = HydratedDocument<DriveDirFolder>;
export type DriveDirFileDocument = HydratedDocument<DriveDirFile>;
export type DriveDirSheetDocument = HydratedDocument<DriveDirSheet>;
export type DriveDirRowDocument = HydratedDocument<DriveDirRow>;
export type DriveDirSyncRunDocument = HydratedDocument<DriveDirSyncRun>;
export type DriveDirSyncErrorDocument = HydratedDocument<DriveDirSyncError>;
export type DriveDirStatsSummaryDocument = HydratedDocument<DriveDirStatsSummary>;

@Schema({ timestamps: true, collection: 'drive_dir_sources' })
export class DriveDirSource {
  @Prop({ required: true, unique: true })
  sourceId: string;

  @Prop({ required: true })
  name: string;

  @Prop({ required: true })
  rootUrl: string;

  @Prop({ required: true })
  rootFolderId: string;

  @Prop({ default: true })
  isActive: boolean;
}
export const DriveDirSourceSchema = SchemaFactory.createForClass(DriveDirSource);

@Schema({ timestamps: true, collection: 'drive_dir_folders' })
export class DriveDirFolder {
  @Prop({ required: true })
  sourceId: string;

  @Prop({ required: true })
  folderId: string;

  @Prop({ required: true })
  name: string;

  @Prop({ default: '' })
  path: string;

  @Prop({ type: String, default: null })
  parentId: string | null;
}
export const DriveDirFolderSchema = SchemaFactory.createForClass(DriveDirFolder);
DriveDirFolderSchema.index({ sourceId: 1, folderId: 1 }, { unique: true });

@Schema({ timestamps: true, collection: 'drive_dir_files' })
export class DriveDirFile {
  @Prop({ required: true })
  sourceId: string;

  @Prop({ required: true })
  fileId: string;

  @Prop({ required: true })
  fileName: string;

  @Prop({ required: true })
  folderId: string;

  @Prop({ default: 'Root' })
  folderPath: string;

  @Prop({ default: 0 })
  fileSize: number;

  @Prop({ type: String, default: null })
  modifiedTime: string | null;

  @Prop({ default: 0 })
  sheetsCount: number;

  @Prop({ default: 0 })
  totalRows: number;

  @Prop({ default: 'pending' })
  status: string;

  @Prop({ default: 0 })
  isSkippedDuplicate: number;
}
export const DriveDirFileSchema = SchemaFactory.createForClass(DriveDirFile);
DriveDirFileSchema.index({ sourceId: 1, fileId: 1 }, { unique: true });
DriveDirFileSchema.index({ fileId: 1 });

@Schema({ timestamps: true, collection: 'drive_dir_sheets' })
export class DriveDirSheet {
  @Prop({ required: true })
  sourceId: string;

  @Prop({ required: true })
  fileId: string;

  @Prop({ required: true })
  sheetName: string;

  @Prop({ default: 0 })
  sheetIndex: number;

  @Prop({ default: 0 })
  rowsCount: number;

  @Prop({ default: 0 })
  colsCount: number;

  @Prop({ type: [String], default: [] })
  headers: string[];

  @Prop({ default: false })
  isIndexed: boolean;

  @Prop({ default: 'pending' })
  status: string;
}
export const DriveDirSheetSchema = SchemaFactory.createForClass(DriveDirSheet);
DriveDirSheetSchema.index({ fileId: 1, sheetName: 1 }, { unique: true });
DriveDirSheetSchema.index({ sourceId: 1 });

@Schema({ collection: 'drive_dir_rows' })
export class DriveDirRow {
  @Prop({ required: true })
  sourceId: string;

  @Prop({ required: true })
  folderId: string;

  @Prop({ default: 'Root' })
  folderPath: string;

  @Prop({ required: true })
  fileId: string;

  @Prop({ required: true })
  fileName: string;

  @Prop({ required: true })
  sheetName: string;

  @Prop({ required: true })
  rowNum: number;

  @Prop({ type: String, default: null })
  customerName: string | null;

  @Prop({ type: String, default: null })
  normName: string | null;

  @Prop({ type: String, default: null })
  phoneRaw: string | null;

  @Prop({ type: String, default: null })
  normPhone: string | null;

  @Prop({ type: String, default: null })
  secondaryPhone: string | null;

  @Prop({ type: String, default: null })
  pan: string | null;

  @Prop({ type: String, default: null })
  city: string | null;

  @Prop({ type: String, default: null })
  state: string | null;

  @Prop({ type: String, default: null })
  lender: string | null;

  @Prop({ type: String, default: null })
  loanAmount: string | null;

  @Prop({ type: String, default: null })
  statusVal: string | null;

  @Prop({ type: String, default: '' })
  searchText: string;

  @Prop({ type: MongooseSchema.Types.Mixed, default: {} })
  rawRow: Record<string, any>;
}
export const DriveDirRowSchema = SchemaFactory.createForClass(DriveDirRow);
DriveDirRowSchema.index({ normPhone: 1 });
DriveDirRowSchema.index({ normName: 1 });
DriveDirRowSchema.index({ pan: 1 });
DriveDirRowSchema.index({ sourceId: 1 });
DriveDirRowSchema.index({ fileId: 1, sheetName: 1, rowNum: 1 });

@Schema({ collection: 'drive_dir_sync_runs' })
export class DriveDirSyncRun {
  @Prop({ required: true, unique: true })
  runId: string;

  @Prop({ required: true })
  sourceId: string;

  @Prop({ required: true })
  startedAt: string;

  @Prop({ type: String, default: null })
  completedAt: string | null;

  @Prop({ default: 0 })
  durationMs: number;

  @Prop({ default: 0 })
  filesDiscovered: number;

  @Prop({ default: 0 })
  filesProcessed: number;

  @Prop({ default: 0 })
  sheetsProcessed: number;

  @Prop({ default: 0 })
  rowsProcessed: number;

  @Prop({ default: 0 })
  errorsCount: number;

  @Prop({ default: 'running' })
  status: string;
}
export const DriveDirSyncRunSchema = SchemaFactory.createForClass(DriveDirSyncRun);
DriveDirSyncRunSchema.index({ startedAt: -1 });

@Schema({ collection: 'drive_dir_sync_errors' })
export class DriveDirSyncError {
  @Prop({ required: true })
  sourceId: string;

  @Prop({ type: String, default: null })
  fileId: string | null;

  @Prop({ type: String, default: null })
  fileName: string | null;

  @Prop({ type: String, default: null })
  sheetName: string | null;

  @Prop({ required: true })
  errorMessage: string;

  @Prop({ required: true })
  timestamp: string;
}
export const DriveDirSyncErrorSchema = SchemaFactory.createForClass(DriveDirSyncError);
DriveDirSyncErrorSchema.index({ timestamp: -1 });

@Schema({ collection: 'drive_dir_stats_summary' })
export class DriveDirStatsSummary {
  @Prop({ required: true, unique: true })
  summaryKey: string;

  @Prop({ default: 0 })
  filesCount: number;

  @Prop({ default: 0 })
  foldersCount: number;

  @Prop({ default: 0 })
  sheetsCount: number;

  @Prop({ default: 0 })
  totalRows: number;

  @Prop({ default: 0 })
  indexedRows: number;

  @Prop({ default: 0 })
  uniquePhones: number;

  @Prop({ default: 0 })
  uniqueNames: number;

  @Prop({ default: 0 })
  duplicateGroups: number;

  @Prop({ default: 0 })
  totalSizeBytes: number;

  @Prop({ default: '' })
  updatedAt: string;
}
export const DriveDirStatsSummarySchema = SchemaFactory.createForClass(DriveDirStatsSummary);
