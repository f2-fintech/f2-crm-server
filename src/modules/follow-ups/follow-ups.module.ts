import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';

import { FollowUpsController } from './follow-ups.controller';
import { FollowUpsService } from './follow-ups.service';

import { FollowUp, FollowUpSchema } from './schemas/follow-up.schema';
import { User, UserSchema } from '../users/schemas/user.schema';
import { Team, TeamSchema } from '../teams/schemas/team.schema';
import {
  NotionPage,
  NotionPageSchema,
} from '../notion-pages/schemas/notion-page.schema';
import { DialerModule } from '../dialer/dialer.module';

@Module({
  imports: [
    MongooseModule.forFeature([
      {
        name: FollowUp.name,
        schema: FollowUpSchema,
      },
      {
        name: User.name,
        schema: UserSchema,
      },
      {
        name: Team.name,
        schema: TeamSchema,
      },
      {
        name: NotionPage.name,
        schema: NotionPageSchema,
      },
    ]),
    DialerModule,
  ],
  controllers: [FollowUpsController],
  providers: [FollowUpsService],
  exports: [FollowUpsService],
})
export class FollowUpsModule {}
