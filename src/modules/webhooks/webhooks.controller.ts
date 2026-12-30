import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Roles } from '../../common/decorators/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { WebhooksService } from './webhooks.service';

@ApiTags('Webhooks & Lead Routing')
@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly webhooksService: WebhooksService) {}

  // Public verification endpoint (Meta Lead Ads challenge, etc.)
  @Get('ingest/:webhookKey')
  verifyWebhook(
    @Param('webhookKey') webhookKey: string,
    @Query() query: Record<string, any>,
  ) {
    return this.webhooksService.verifyWebhook(webhookKey, query);
  }

  // Public ingest endpoint for Meta/Google/Website/Partner forms
  @Post('ingest/:webhookKey')
  ingestLead(
    @Param('webhookKey') webhookKey: string,
    @Body() payload: any,
    @Headers('x-webhook-secret') secret?: string,
  ) {
    return this.webhooksService.ingestByKey(webhookKey, payload, secret);
  }

  // Admin Management Endpoints
  @Get('sources')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles('SUPER_ADMIN', 'ADMIN')
  @ApiBearerAuth()
  listSources() {
    return this.webhooksService.listSources();
  }

  @Post('sources')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles('SUPER_ADMIN', 'ADMIN')
  @ApiBearerAuth()
  createSource(
    @Body()
    body: {
      name: string;
      provider?: string;
      defaultSource?: string;
      roundRobinEnabled?: boolean;
      eligibleUserIds?: string[];
    },
  ) {
    return this.webhooksService.createSource(body);
  }

  @Patch('sources/:id')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles('SUPER_ADMIN', 'ADMIN')
  @ApiBearerAuth()
  updateSource(
    @Param('id', ParseIntPipe) id: number,
    @Body()
    body: {
      name?: string;
      defaultSource?: string;
      isActive?: boolean;
      roundRobinEnabled?: boolean;
      eligibleUserIds?: string[];
    },
  ) {
    return this.webhooksService.updateSource(id, body);
  }

  @Delete('sources/:id')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles('SUPER_ADMIN', 'ADMIN')
  @ApiBearerAuth()
  deleteSource(@Param('id', ParseIntPipe) id: number) {
    return this.webhooksService.deleteSource(id);
  }

  @Post('sources/:id/test')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles('SUPER_ADMIN', 'ADMIN')
  @ApiBearerAuth()
  testIngest(
    @Param('id', ParseIntPipe) id: number,
    @Body() body?: { fullName?: string; phone?: string; city?: string; loanType?: string },
  ) {
    return this.webhooksService.testIngest(id, body);
  }

  @Get('logs')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles('SUPER_ADMIN', 'ADMIN')
  @ApiBearerAuth()
  listLogs(@Query('limit') limit?: string) {
    return this.webhooksService.listLogs(limit ? Number(limit) : 50);
  }
}
