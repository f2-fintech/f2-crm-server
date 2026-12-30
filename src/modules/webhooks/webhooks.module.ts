import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Lead, LeadSchema } from '../leads/schemas/lead.schema';
import { Timeline, TimelineSchema } from '../timeline/schemas/timeline.schemas';
import { User, UserSchema } from '../users/schemas/user.schema';
import { WebhookRoutingStore } from './webhook-routing.store';
import { WebhooksController } from './webhooks.controller';
import { WebhooksService } from './webhooks.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Lead.name, schema: LeadSchema },
      { name: Timeline.name, schema: TimelineSchema },
      { name: User.name, schema: UserSchema },
    ]),
  ],
  controllers: [WebhooksController],
  providers: [WebhookRoutingStore, WebhooksService],
  exports: [WebhookRoutingStore, WebhooksService],
})
export class WebhooksModule {}
