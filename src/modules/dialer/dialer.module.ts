import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { DialerService } from './dialer.service';
import { DialerController } from './dialer.controller';
import { PowerDialStore } from './power-dial.store';
import { PowerDialerService } from './power-dialer.service';
import { PowerDialerController } from './power-dialer.controller';
import { User, UserSchema } from '../users/schemas/user.schema';
import { Team, TeamSchema } from '../teams/schemas/team.schema';
import { Lead, LeadSchema } from '../leads/schemas/lead.schema';
import { FollowUp, FollowUpSchema } from '../follow-ups/schemas/follow-up.schema';
import { WhatsappModule } from '../whatsapp/whatsapp.module';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: User.name, schema: UserSchema },
      { name: Team.name, schema: TeamSchema },
      { name: Lead.name, schema: LeadSchema },
      { name: FollowUp.name, schema: FollowUpSchema },
    ]),
    WhatsappModule,
  ],
  controllers: [DialerController, PowerDialerController],
  providers: [DialerService, PowerDialStore, PowerDialerService],
  exports: [DialerService, PowerDialStore, PowerDialerService],
})
export class DialerModule {}
