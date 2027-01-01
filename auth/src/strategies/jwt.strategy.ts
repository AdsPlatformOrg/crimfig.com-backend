import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { sql } from 'drizzle-orm';
import { config } from '../config/config';
import type { JwtPayload } from '../modules/tokens/tokens.service';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(@Inject('DATABASE') private readonly db: any) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: config.JWT.ACCESS_SECRET,
    });
  }

  /** Reads the account every time, as Ads and Billing do, so a closed or suspended account stops at once. */
  async validate(payload: JwtPayload): Promise<JwtPayload> {
    // Only accept full access tokens, not mfa_challenge tokens
    if (payload.type !== 'access') {
      throw new UnauthorizedException('Invalid token type');
    }
    const result = await this.db.execute(sql`SELECT status FROM users WHERE id::text=${payload.sub}`);
    const status = (result.rows ?? result)[0]?.status;
    if (!status || status === 'SUSPENDED' || status === 'DELETED') throw new UnauthorizedException('Account is not available');
    return payload;
  }
}
