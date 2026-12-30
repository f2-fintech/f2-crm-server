import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { MongooseModule } from '@nestjs/mongoose';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { ScheduleModule } from '@nestjs/schedule';

import { AppController } from './app.controller';
import { AppService } from './app.service';

import configuration from './config/configuration';
import { AuthModule } from './modules/auth/auth.module';
import { UsersModule } from './modules/users/users.module';
import { RolesModule } from './modules/roles/roles.module';
import { BranchesModule } from './modules/branches/branches.module';
import { DepartmentsModule } from './modules/departments/departments.module';
import { TeamsModule } from './modules/teams/teams.module';
import { CustomersModule } from './modules/customers/customers.module';
import { ApplicationsModule } from './modules/applications/applications.module';
import { AttendanceModule } from './modules/attendance/attendance.module';
import { NotionPagesModule } from './modules/notion-pages/notion-pages.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { SlaConfigModule } from './modules/sla-config/sla-config.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { MailModule } from './modules/mail/mail.module';
import { ChatModule } from './modules/chat/chat.module';
import { TodosModule } from './modules/todos/todos.module';
import { LeadsModule } from './modules/leads/leads.module';
import { TimelineModule } from './modules/timeline/timeline.module';
import { LifecycleEventsModule } from './modules/lifecycle-events/lifecycle-events.module';
import { StageHistoryModule } from './modules/stage-history/stage-history.module';
import { AiSummaryModule } from './modules/ai-summary/ai-summary.module';
import { DriveAllocationModule } from './modules/drive-allocation/drive-allocation.module';
import { DialerModule } from './modules/dialer/dialer.module';
import { DriveDirectoryModule } from './modules/drive-directory/drive-directory.module';
import { FollowUpsModule } from './modules/follow-ups/follow-ups.module';
import { WhatsappModule } from './modules/whatsapp/whatsapp.module';
import { WebhooksModule } from './modules/webhooks/webhooks.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      load: [configuration],
    }),

    ThrottlerModule.forRoot([
      {
        ttl: 60000,
        limit: 600,
      },
    ]),

    ScheduleModule.forRoot(),

    MongooseModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        uri: config.get<string>('database.uri'),
      }),
    }),

    // Active Core Modules
    AuthModule,
    UsersModule,
    RolesModule,
    BranchesModule,
    DepartmentsModule,
    TeamsModule,
    CustomersModule,
    ApplicationsModule,
    AttendanceModule,
    NotionPagesModule,
    DashboardModule,
    SlaConfigModule,
    NotificationsModule,
    MailModule,
    ChatModule,
    TodosModule,
    LeadsModule,
    TimelineModule,
    LifecycleEventsModule,
    StageHistoryModule,
    AiSummaryModule,
    DriveAllocationModule,
    DialerModule,
    DriveDirectoryModule,
    FollowUpsModule,
    WhatsappModule,
    WebhooksModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule {}
