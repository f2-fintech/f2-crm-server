import {
  Body,
  Controller,
  Get,
  Post,
  Patch,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { Throttle } from '@nestjs/throttler';
import { IsString, IsNotEmpty } from 'class-validator';

import { AuthService } from './auth.service';
import { WebhookRoutingStore } from '../webhooks/webhook-routing.store';
import { LoginDto } from './dto/login-dto';
import { CreateAuthDto } from './dto/create-auth.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';

export class GoogleLoginDto {
  @IsString()
  @IsNotEmpty()
  idToken: string;
}

@ApiTags('Authentication')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly webhookRoutingStore: WebhookRoutingStore,
  ) {}

  @Post('register')
  @ApiOperation({
    summary:
      'Register User (Role: SUPER_ADMIN, ADMIN, MANAGER, TEAM_LEADER, EMPLOYEE)',
  })
  register(@Body() dto: CreateAuthDto) {
    return this.authService.register(dto);
  }

  @Post('login')
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @ApiOperation({ summary: 'Login User' })
  login(@Body() dto: LoginDto) {
    return this.authService.login(dto);
  }

  @Post('google')
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @ApiOperation({ summary: 'Login or Register via Google SSO' })
  googleLogin(@Body() dto: GoogleLoginDto) {
    if (!dto.idToken) {
      throw new Error('idToken is required');
    }
    return this.authService.googleLogin(dto.idToken);
  }

  @Post('forgot-password')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @ApiOperation({ summary: 'Forgot Password' })
  forgotPassword(@Body() dto: ForgotPasswordDto) {
    return this.authService.forgotPassword(dto);
  }

  @Post('reset-password')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @ApiOperation({ summary: 'Reset Password' })
  resetPassword(@Body() dto: ResetPasswordDto) {
    return this.authService.resetPassword(dto);
  }

  @Post('logout')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Logout & revoke current session token' })
  logout(@Req() req: any) {
    const authHeader = req?.headers?.authorization || '';
    const token = authHeader.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : req?.cookies?.accessToken || '';
    return this.authService.logout(token, String(req?.user?._id || ''));
  }

  @Get('profile')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get Current Profile' })
  async getProfile(@Req() req: any) {
    return this.authService.getProfile(req.user._id);
  }

  @Get('mobile-context')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Mobile app & web bootstrap: returns authenticated user profile, role permissions, and active CRM capabilities',
  })
  getMobileContext(@Req() req: any) {
    const u = req?.user || {};
    const role = String(u?.role || '')
      .toUpperCase()
      .replace(/[\s-]+/g, '_');
    const isGlobalOps = ['SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'].includes(role);
    const isAdminOnly = role === 'SUPER_ADMIN' || role === 'ADMIN';
    const whatsappCloud = Boolean(
      process.env.WHATSAPP_ACCESS_TOKEN?.trim() &&
        process.env.WHATSAPP_PHONE_NUMBER_ID?.trim(),
    );
    const dialerBridge = Boolean(process.env.DIALER_CLICK_TO_CALL_URL?.trim());

    return {
      success: true,
      user: {
        id: u?._id?.toString?.() || u?.id || '',
        firstName: u?.firstName || '',
        lastName: u?.lastName || '',
        email: u?.email || '',
        role,
        employeeId: u?.employeeId || '',
        teamId: u?.teamId?.toString?.() || u?.teamId || null,
        reportsTo: u?.reportsTo?.toString?.() || u?.reportsTo || null,
        dialerExtension: u?.dialerExtension || '',
      },
      permissions: {
        isGlobalAdmin: isAdminOnly,
        isSubAdmin: role === 'SUB_ADMIN',
        canManageAdministration: isAdminOnly,
        canViewAllCdrLogs: isGlobalOps,
        canViewMisSearch: isGlobalOps,
        canViewDriveDirectory: isGlobalOps,
        canViewDriveAllocation: isGlobalOps,
        canViewNotionRemarks: true,
        canUsePowerDialer: true,
        canUseFollowUps: true,
        canUseWhatsapp: true,
      },
      capabilities: {
        powerDialer: true,
        clickToCallMode: dialerBridge ? 'DIALER_API' : 'TEL_LINK',
        caller360: true,
        aiCallAnalysis: Boolean(process.env.GEMINI_API_KEY?.trim()),
        whatsappMode: whatsappCloud ? 'CLOUD_API' : 'WA_LINK',
        unifiedFollowUps: true,
        trackLoanUrl:
          process.env.FRONTEND_PUBLIC_URL?.trim() ||
          'https://f2crm.netlify.app/track-loan',
      },
    };
  }

  @Patch('profile')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update Current Profile' })
  updateProfile(@Req() req: any, @Body() dto: any) {
    return this.authService.updateProfile(req.user._id, dto);
  }

  @Post('change-password')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Change Password Internally' })
  changePassword(@Req() req: any, @Body() dto: any) {
    return this.authService.changePassword(req.user._id, dto);
  }

  @Post('device-token')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Register mobile app push notification token (FCM/Expo) for lead assignments & follow-up alerts',
  })
  registerDeviceToken(
    @Req() req: any,
    @Body()
    body: { deviceToken: string; platform?: string; appVersion?: string },
  ) {
    const userId = String(req?.user?._id || req?.user?.id || '');
    if (!userId || !body?.deviceToken?.trim()) {
      return { success: false, message: 'deviceToken is required' };
    }
    return this.webhookRoutingStore.registerMobileDevice({
      userId,
      deviceToken: body.deviceToken,
      platform: body.platform,
      appVersion: body.appVersion,
    });
  }
}
