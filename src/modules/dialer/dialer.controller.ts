import {
  Controller,
  Get,
  Post,
  Body,
  Query,
  UseGuards,
  Req,
  Res,
  Headers,
} from '@nestjs/common';
import type { Response } from 'express';
import { Readable } from 'stream';
import { AuthGuard } from '@nestjs/passport';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { DialerService } from './dialer.service';
import { GetCallLogsDto } from './dto/get-call-logs.dto';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';

@ApiTags('Dialer')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN')
@Controller('dialer')
export class DialerController {
  constructor(private readonly dialerService: DialerService) {}

  @Get('call-logs')
  @ApiOperation({ summary: 'Get call log data from dialer API' })
  async getCallLogs(@Query() query: GetCallLogsDto, @Req() req: any) {
    return await this.dialerService.getCallLogs(query, req?.user);
  }

  @Post('call-logs')
  @ApiOperation({ summary: 'Query call log data with custom filter body' })
  async postCallLogs(@Body() body: GetCallLogsDto, @Req() req: any) {
    return await this.dialerService.getCallLogs(body, req?.user);
  }

  @Get('recording')
  @ApiOperation({ summary: 'Stream call recording audio from dialer server' })
  async streamRecording(
    @Query('url') url: string,
    @Query('path') path: string,
    @Headers('range') range: string | undefined,
    @Res() res: Response,
  ) {
    const upstream = await this.dialerService.fetchRecordingStream(
      url || path,
      range,
    );

    const contentType = upstream.headers.get('content-type') || 'audio/wav';
    const contentLength = upstream.headers.get('content-length');
    const contentRange = upstream.headers.get('content-range');
    const acceptRanges = upstream.headers.get('accept-ranges') || 'bytes';

    res.status(upstream.status);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Accept-Ranges', acceptRanges);
    res.setHeader('Cache-Control', 'private, max-age=300');
    if (contentLength) {
      res.setHeader('Content-Length', contentLength);
    }
    if (contentRange) {
      res.setHeader('Content-Range', contentRange);
    }

    if (!upstream.body) {
      res.end();
      return;
    }

    const nodeStream = Readable.fromWeb(upstream.body as any);
    res.on('close', () => {
      if (!nodeStream.destroyed) {
        nodeStream.destroy();
      }
    });
    nodeStream.on('error', () => {
      if (!res.headersSent) {
        res.status(502).json({ message: 'Error streaming recording audio' });
      } else {
        res.end();
      }
    });
    nodeStream.pipe(res);
  }
}
