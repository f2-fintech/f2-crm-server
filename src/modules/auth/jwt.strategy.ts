import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import type { Request } from 'express';
import { User, UserDocument } from '../users/schemas/user.schema';
import { Session, SessionDocument } from './schemas/session.schema';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    configService: ConfigService,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(Session.name)
    private readonly sessionModel: Model<SessionDocument>,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromExtractors([
        ExtractJwt.fromAuthHeaderAsBearerToken(),
        (req) => req?.cookies?.accessToken,
      ]),
      ignoreExpiration: false,
      secretOrKey: configService.get<string>('jwt.secret') ?? 'f2crm_secret',
      passReqToCallback: true,
    });
  }

  async validate(req: Request, payload: any) {
    const user = await this.userModel.findById(payload.sub).select('-password');
    if (!user) {
      throw new UnauthorizedException('Invalid token');
    }
    if (!user.isActive) {
      throw new UnauthorizedException('Account disabled');
    }
    if ((user as any).isLocked) {
      const lockedUntil = (user as any).lockedUntil
        ? new Date((user as any).lockedUntil)
        : null;
      if (lockedUntil && lockedUntil.getTime() <= Date.now()) {
        await this.userModel.updateOne(
          { _id: user._id },
          { $set: { isLocked: false, lockedUntil: null, loginAttempts: 0 } },
        );
      } else {
        throw new UnauthorizedException(
          'Account locked for 24-hour cooldown. Contact administrator.',
        );
      }
    }

    const authHeader = req?.headers?.authorization || '';
    const token = authHeader.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : req?.cookies?.accessToken || '';

    if (token) {
      const session = await this.sessionModel
        .findOne({ token })
        .select('isActive')
        .lean();
      if (session && !session.isActive) {
        throw new UnauthorizedException('Session has been revoked');
      }
    }

    return user;
  }
}
