import {
  Injectable,
  UnauthorizedException,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import * as bcrypt from 'bcrypt';

import { User, UserDocument } from '../users/schemas/user.schema';
import { Session, SessionDocument } from './schemas/session.schema';
import { RoleEnum } from '../../common/enums/role.enum';

import { CreateAuthDto } from './dto/create-auth.dto';
import { LoginDto } from './dto/login-dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { auth } from '../../common/firebase';

@Injectable()
export class AuthService {
  constructor(
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(Session.name)
    private readonly sessionModel: Model<SessionDocument>,
    private readonly jwtService: JwtService,
  ) {}

  /**
   * Register / Signup — Disabled for public security (Admin creates users via /users)
   */
  async register(_dto: CreateAuthDto) {
    throw new ForbiddenException(
      'Public self-registration is disabled. Contact your F2 CRM Administrator to create an account.',
    );
  }

  private readonly MAX_LOGIN_ATTEMPTS = 5;
  private readonly LOCK_COOLDOWN_MS = 24 * 60 * 60 * 1000;

  private formatRemainingCooldown(lockedUntil?: Date | string | null): string {
    if (!lockedUntil) return '24 hours';
    const diffMs = new Date(lockedUntil).getTime() - Date.now();
    if (diffMs <= 0) return '0 min';
    const totalMinutes = Math.ceil(diffMs / 60000);
    const hours = Math.floor(totalMinutes / 60);
    const mins = totalMinutes % 60;
    if (hours > 0 && mins > 0) return `${hours} hr ${mins} min`;
    if (hours > 0) return `${hours} hr`;
    return `${mins} min`;
  }

  private async checkAndClearLockout(user: any): Promise<void> {
    if (!user?.isLocked) return;

    const lockedUntil = user.lockedUntil ? new Date(user.lockedUntil) : null;
    if (lockedUntil && lockedUntil.getTime() <= Date.now()) {
      await this.userModel.updateOne(
        { _id: user._id },
        { $set: { isLocked: false, lockedUntil: null, loginAttempts: 0 } },
      );
      user.isLocked = false;
      user.lockedUntil = null;
      user.loginAttempts = 0;
      return;
    }

    const remaining = this.formatRemainingCooldown(lockedUntil);
    console.warn(`[LOGIN FAILED] Account locked for: "${user.email}" (${remaining} remaining)`);
    throw new UnauthorizedException(
      `Account locked for 24 hours due to multiple failed attempts. Remaining cooldown: ${remaining}. Contact Admin to unlock.`,
    );
  }

  /**
   * Login User
   */
  async login(dto: LoginDto) {
    const normalizedEmail = (dto.email || '').trim().toLowerCase();
    const user = await this.userModel
      .findOne({ email: normalizedEmail })
      .select('+password');

    if (!user) {
      console.warn(`[LOGIN FAILED] User not found: "${normalizedEmail}"`);
      throw new UnauthorizedException('Invalid credentials');
    }

    if (!user.isActive) {
      console.warn(`[LOGIN FAILED] Account disabled for: "${normalizedEmail}"`);
      throw new UnauthorizedException('Account disabled');
    }

    await this.checkAndClearLockout(user);

    const matched = await bcrypt.compare(dto.password, user.password);
    if (!matched) {
      const nextAttempts = Number((user as any).loginAttempts || 0) + 1;
      const remainingAttempts = Math.max(
        0,
        this.MAX_LOGIN_ATTEMPTS - nextAttempts,
      );
      const shouldLock = nextAttempts >= this.MAX_LOGIN_ATTEMPTS;
      const lockedUntil = shouldLock
        ? new Date(Date.now() + this.LOCK_COOLDOWN_MS)
        : null;

      await this.userModel.updateOne(
        { _id: user._id },
        {
          $set: {
            loginAttempts: nextAttempts,
            ...(shouldLock ? { isLocked: true, lockedUntil } : {}),
          },
        },
      );
      console.warn(
        `[LOGIN FAILED] Invalid credentials for: "${normalizedEmail}" (attempt ${nextAttempts}/${this.MAX_LOGIN_ATTEMPTS}${shouldLock ? ' - LOCKED 24H' : `, ${remainingAttempts} left`})`,
      );
      throw new UnauthorizedException(
        shouldLock
          ? 'Account locked for 24 hours after 5 failed attempts. Contact Admin to remove cooldown.'
          : `Invalid password. ${remainingAttempts} ${remainingAttempts === 1 ? 'attempt' : 'attempts'} remaining before 24-hour lockout.`,
      );
    }

    const token = await this.jwtService.signAsync({
      sub: user._id,
      email: user.email,
      role: user.role,
      employeeId: user.employeeId || 'EMP001',
    });

    await this.userModel.updateOne(
      { _id: user._id },
      {
        $set: {
          lastLogin: new Date(),
          loginAttempts: 0,
          isLocked: false,
          lockedUntil: null,
        },
      },
    );

    await this.sessionModel.create({
      userId: user._id,
      token,
      isActive: true,
    });

    const userObj: any = user.toObject();
    delete userObj.password;

    return {
      message: 'Login successful',
      token,
      user: userObj,
    };
  }

  /**
   * Google SSO Login
   */
  async googleLogin(idToken: string) {
    try {
      const decodedToken = await auth.verifyIdToken(idToken);
      const email = decodedToken.email?.toLowerCase();

      if (!email) {
        throw new BadRequestException('Google token did not contain an email');
      }

      const user = await this.userModel.findOne({ email }).select('+password');

      if (!user) {
        throw new UnauthorizedException(
          'User account not found. Sign up is disabled.',
        );
      }

      if (!user.isActive) {
        throw new UnauthorizedException('Account disabled');
      }

      await this.checkAndClearLockout(user);

      const token = await this.jwtService.signAsync({
        sub: user._id,
        email: user.email,
        role: user.role,
        employeeId: user.employeeId,
      });

      user.lastLogin = new Date();
      await user.save();

      await this.sessionModel.create({
        userId: user._id,
        token,
        isActive: true,
      });

      const userObj: any = user.toObject();
      delete userObj.password;

      return {
        message: 'Google login successful',
        token,
        user: userObj,
      };
    } catch (error) {
      if (
        error instanceof UnauthorizedException ||
        error instanceof BadRequestException
      ) {
        throw error;
      }
      throw new UnauthorizedException('Invalid Google token');
    }
  }

  /**
   * Forgot Password — never expose resetToken in public HTTP response
   */
  async forgotPassword(dto: ForgotPasswordDto) {
    const email = (dto.email || '').trim().toLowerCase();
    const user = await this.userModel.findOne({ email });
    if (user && user.isActive) {
      await this.jwtService.signAsync(
        { sub: user._id, email: user.email, purpose: 'password_reset' },
        { expiresIn: '15m' },
      );
    }

    return {
      message:
        'If an active account exists with that email, password reset instructions will be handled by your administrator.',
    };
  }

  /**
   * Reset Password
   */
  async resetPassword(dto: ResetPasswordDto) {
    if (dto.newPassword !== dto.confirmPassword) {
      throw new BadRequestException('Passwords do not match');
    }

    const payload = await this.jwtService.verifyAsync(dto.token);
    if (payload?.purpose !== 'password_reset') {
      throw new UnauthorizedException('Invalid password reset token');
    }
    const user = await this.userModel.findById(payload.sub);
    if (!user) {
      throw new NotFoundException('User not found');
    }

    user.password = await bcrypt.hash(dto.newPassword, 10);
    (user as any).loginAttempts = 0;
    (user as any).isLocked = false;
    (user as any).lockedUntil = null;
    await user.save();

    await this.sessionModel.updateMany(
      { userId: user._id },
      { $set: { isActive: false } },
    );

    return { message: 'Password reset successful' };
  }

  /**
   * Get Profile
   */
  async getProfile(userId: string) {
    const user = await this.userModel
      .findById(userId)
      .select('-password -refreshToken')
      .populate('roleId')
      .populate('branchId')
      .populate('departmentId');

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return { data: user };
  }

  /**
   * Update Profile
   */
  async updateProfile(userId: string, dto: any) {
    const user = await this.userModel.findById(userId);
    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (dto.email && dto.email.toLowerCase() !== user.email) {
      const existing = await this.userModel.findOne({
        email: dto.email.toLowerCase(),
      });
      if (existing) {
        throw new ConflictException('Email already in use');
      }
      user.email = dto.email.toLowerCase();
    }

    if (dto.firstName) user.firstName = dto.firstName;
    if (dto.lastName) user.lastName = dto.lastName;
    if (dto.phone) user.phone = dto.phone;
    if (dto.profileImage !== undefined) user.profileImage = dto.profileImage;

    // Address fields
    if (dto.country !== undefined) (user as any).country = dto.country;
    if (dto.state !== undefined) (user as any).state = dto.state;
    if (dto.city !== undefined) (user as any).city = dto.city;
    if (dto.postalCode !== undefined) (user as any).postalCode = dto.postalCode;
    if (dto.streetAddress !== undefined)
      (user as any).streetAddress = dto.streetAddress;
    if (dto.address !== undefined) (user as any).address = dto.address;

    await user.save();

    const populatedUser = await this.userModel
      .findById(user._id)
      .select('-password -refreshToken')
      .populate('roleId')
      .populate('branchId')
      .populate('departmentId');

    return {
      message: 'Profile updated successfully',
      data: populatedUser,
    };
  }

  /**
   * Change Password (Internal)
   */
  async changePassword(userId: string, dto: any) {
    if (!dto.currentPassword || !dto.newPassword) {
      throw new BadRequestException('Current and new passwords are required');
    }
    const user = await this.userModel.findById(userId).select('+password');
    if (!user) {
      throw new NotFoundException('User not found');
    }

    const isMatch = await bcrypt.compare(dto.currentPassword, user.password);
    if (!isMatch) {
      throw new BadRequestException('Incorrect current password');
    }

    user.password = await bcrypt.hash(dto.newPassword, 10);
    await user.save();

    await this.sessionModel.updateMany(
      { userId: user._id },
      { $set: { isActive: false } },
    );

    return { message: 'Password changed successfully' };
  }

  async logout(token?: string, userId?: string) {
    if (token) {
      await this.sessionModel.updateMany(
        { token },
        { $set: { isActive: false } },
      );
    } else if (userId) {
      await this.sessionModel.updateMany(
        { userId },
        { $set: { isActive: false } },
      );
    }
    return { success: true, message: 'Logged out safely' };
  }
}
