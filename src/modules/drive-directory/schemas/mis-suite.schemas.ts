import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Schema as MongooseSchema } from 'mongoose';

export type MisConnectedSheetDocument = MisConnectedSheet & Document;
export type MisSyncLogDocument = MisSyncLog & Document;
export type MisRowDocument = MisRow & Document;
export type MisRecordCheckDocument = MisRecordCheck & Document;
export type MisRecordRemarkDocument = MisRecordRemark & Document;

@Schema({ collection: 'mis_connected_sheets', timestamps: true })
export class MisConnectedSheet {
  @Prop({ required: true, unique: true })
  sheetId: string;

  @Prop({ required: true })
  name: string;

  @Prop({ required: true })
  url: string;

  @Prop({ required: true })
  spreadsheetId: string;

  @Prop({ type: [String], default: [] })
  sheetNames: string[];

  @Prop({ type: [MongooseSchema.Types.Mixed], default: [] })
  tabDetails: {
    name: string;
    rows: number;
    phones?: number;
    newRows?: number;
    changedRows?: number;
  }[];

  @Prop({ default: 0 })
  rowsCount: number;

  @Prop({ default: 'synced' })
  status: string;

  @Prop({ type: String, default: null })
  lastSyncedAt: string | null;

  @Prop({ type: String, default: null })
  lastError: string | null;

  @Prop({ default: 999 })
  priorityRank: number;

  @Prop({ default: true })
  isPermanent: boolean;

  @Prop({ default: true })
  autoSync: boolean;

  @Prop({ default: 'google_sheet' })
  sourceType: string;

  @Prop({ type: String, default: null })
  localFilePath: string | null;
}
export const MisConnectedSheetSchema =
  SchemaFactory.createForClass(MisConnectedSheet);

@Schema({ collection: 'mis_sync_logs', timestamps: true })
export class MisSyncLog {
  @Prop({ required: true })
  logId: string;

  @Prop({ index: true })
  sheetId: string;

  @Prop()
  sheetName: string;

  @Prop({ default: 'success' })
  status: string;

  @Prop({ default: '' })
  message: string;

  @Prop({ default: 0 })
  rowsAffected: number;

  @Prop({ required: true })
  timestamp: string;
}
export const MisSyncLogSchema = SchemaFactory.createForClass(MisSyncLog);
MisSyncLogSchema.index({ createdAt: -1 });

@Schema({ collection: 'mis_rows', timestamps: false })
export class MisRow {
  @Prop({ required: true, index: true })
  sheetId: string;

  @Prop({ required: true })
  fileName: string;

  @Prop({ required: true, index: true })
  sheetName: string; // Tab name inside workbook

  @Prop({ default: 'mis_sheet' })
  sourceId: string;

  @Prop({ default: '' })
  folderPath: string;

  @Prop({ required: true })
  rowNum: number;

  @Prop({ type: String, default: null })
  customerName: string | null;

  @Prop({ type: String, default: null, index: true })
  normName: string | null;

  @Prop({ type: String, default: null })
  phoneRaw: string | null;

  @Prop({ type: String, default: null, index: true })
  normPhone: string | null;

  @Prop({ type: String, default: null, index: true })
  secondaryPhone: string | null;

  @Prop({ type: String, default: null, index: true })
  pan: string | null;

  @Prop({ type: String, default: null, index: true })
  aadhar: string | null;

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

  @Prop({ default: '' })
  searchText: string;

  @Prop({ type: MongooseSchema.Types.Mixed, default: {} })
  rawRow: Record<string, any>;
}
export const MisRowSchema = SchemaFactory.createForClass(MisRow);
MisRowSchema.index({ sheetId: 1, sheetName: 1, rowNum: 1 });
MisRowSchema.index({ normPhone: 1, sheetId: 1 });

@Schema({ collection: 'mis_record_checks', timestamps: true })
export class MisRecordCheck {
  @Prop({ required: true, index: true })
  recordKey: string;

  @Prop({ required: true })
  adminName: string;

  @Prop({ required: true })
  timestamp: string;
}
export const MisRecordCheckSchema =
  SchemaFactory.createForClass(MisRecordCheck);

@Schema({ collection: 'mis_record_remarks', timestamps: true })
export class MisRecordRemark {
  @Prop({ required: true, unique: true })
  remarkId: string;

  @Prop({ required: true, index: true })
  recordKey: string;

  @Prop({ required: true })
  text: string;

  @Prop({ default: 'admin' })
  author: string;

  @Prop({ default: 'Administrator' })
  authorName: string;

  @Prop({ required: true })
  createdAt: string;
}
export const MisRecordRemarkSchema =
  SchemaFactory.createForClass(MisRecordRemark);
