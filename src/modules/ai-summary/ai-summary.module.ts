import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { MongooseModule } from '@nestjs/mongoose';
import { AiSummaryService } from './ai-summary.service';
import { AiSummaryController } from './ai-summary.controller';
import { CallInsightStore } from './call-insight.store';
import { LeadsModule } from '../leads/leads.module';
import { DialerModule } from '../dialer/dialer.module';
import { DriveDirectoryModule } from '../drive-directory/drive-directory.module';
import { Lead, LeadSchema } from '../leads/schemas/lead.schema';

@Module({
  imports: [
    ConfigModule,
    LeadsModule,
    DialerModule,
    DriveDirectoryModule,
    MongooseModule.forFeature([{ name: Lead.name, schema: LeadSchema }]),
  ],
  controllers: [AiSummaryController],
  providers: [CallInsightStore, AiSummaryService],
  exports: [AiSummaryService, CallInsightStore],
})
export class AiSummaryModule {}
