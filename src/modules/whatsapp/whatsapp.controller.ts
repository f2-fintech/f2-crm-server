import {
  Body,
  Controller,
  Get,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { WhatsappService } from './whatsapp.service';
import {
  SendWhatsappDto,
  SimulateInboundWhatsappDto,
  UpdateWhatsappRuleDto,
} from './dto/whatsapp.dto';

@ApiTags('WhatsApp Automation')
@Controller('whatsapp')
export class WhatsappController {
  constructor(private readonly whatsappService: WhatsappService) {}

  @Get('webhook')
  @ApiOperation({ summary: 'Meta WhatsApp Cloud API webhook verification' })
  verifyWebhook(
    @Query('hub.mode') mode?: string,
    @Query('hub.verify_token') token?: string,
    @Query('hub.challenge') challenge?: string,
  ) {
    return this.whatsappService.verifyWebhook(mode, token, challenge);
  }

  @Post('webhook')
  @ApiOperation({ summary: 'Receive incoming WhatsApp Cloud API messages' })
  receiveWebhook(@Body() body: any) {
    return this.whatsappService.handleWebhookPayload(body);
  }

  @Get('status')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get WhatsApp Cloud API / WA Link readiness status' })
  getStatus() {
    return {
      success: true,
      ...this.whatsappService.getCloudConfigStatus(),
    };
  }

  @Get('conversations')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List latest WhatsApp conversations (Web & Mobile Inbox)' })
  getConversations(@Req() req: any, @Query('limit') limit?: string) {
    return this.whatsappService.getConversations(
      req?.user,
      limit ? Number(limit) : 60,
    );
  }

  @Get('messages')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get WhatsApp message thread by phone number' })
  getMessages(
    @Query('phone') phone?: string,
    @Query('limit') limit?: string,
    @Req() req?: any,
  ) {
    return this.whatsappService.getMessages(
      phone,
      limit ? Number(limit) : 50,
      req?.user,
    );
  }

  @Post('send')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Send WhatsApp template or custom message (Cloud API or WA Link fallback)',
  })
  send(@Body() body: SendWhatsappDto, @Req() req: any) {
    return this.whatsappService.sendMessage(body, req?.user);
  }

  @Post('inbound-log')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Log an incoming customer WhatsApp reply manually or from mobile app' })
  logInbound(@Body() body: SimulateInboundWhatsappDto) {
    return this.whatsappService.recordInboundMessage(body);
  }

  @Get('rules')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get WhatsApp disposition auto-trigger rules' })
  getRules() {
    return this.whatsappService.getRules();
  }

  @Patch('rules')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update WhatsApp disposition auto-trigger template rule (Admin)' })
  updateRule(@Body() body: UpdateWhatsappRuleDto, @Req() req: any) {
    return this.whatsappService.updateRule(body, req?.user);
  }
}
