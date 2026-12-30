import {
  Controller, Post, Get, Patch, Body, Query, Req, Res, HttpCode, HttpStatus,
  UseGuards, UnauthorizedException,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiProperty } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength, IsIn, Validate, ValidateIf, ValidatorConstraint, type ValidatorConstraintInterface } from 'class-validator';
import { SUPPORTED_LOCALES } from '../../../../shared/src/config/supported-locales';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { AuthService, ForgotPasswordDto, ResendConfirmationDto, ResetPasswordDto } from './auth.service';
import { SignupDto } from './dto/signup.dto';
import { LoginDto } from './dto/login.dto';
import { RefreshTokenDto } from './dto/refresh-token.dto';
import { JwtAuthGuard } from '../../guards/jwt-auth.guard';
import { CurrentUser } from '../../decorators/current-user.decorator';
import { config } from '../../config/config';
import type { JwtPayload } from '../tokens/tokens.service';

import { AuthStaffGrants } from '../../security/auth-staff-grants';

export class UpdateLocaleDto {
  @IsString()
  @IsIn(SUPPORTED_LOCALES)
  preferredLocale!: string;
}

@ValidatorConstraint({ name: 'timeZone' })
class TimeZoneName implements ValidatorConstraintInterface {
  validate(value: unknown) {
    if (typeof value !== 'string' || value.length > 64 || !/^(UTC|[A-Z][A-Za-z_]*(\/[A-Za-z0-9_+-]+){1,2})$/.test(value)) return false;
    try {
      new Intl.DateTimeFormat('en', { timeZone: value });
      return true;
    } catch {
      return false;
    }
  }
  defaultMessage() { return 'Choose a valid time zone.'; }
}

export class UpdateTimeZoneDto {
  /** Null means automatic. A missing value is refused, so it cannot clear a saved choice. */
  @ApiProperty({ type: String, nullable: true, example: 'Africa/Lagos' })
  @ValidateIf(dto => dto.timeZone !== null)
  @Validate(TimeZoneName)
  timeZone!: string | null;
}

export class UpdateAvatarDto {
  @IsOptional()
  @IsString()
  @MaxLength(50)
  presetId?: string | null;
}

@ApiTags('Auth')
@UseGuards(ThrottlerGuard)
@Controller({ path: 'auth', version: '1' })
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly staffGrants: AuthStaffGrants,
  ) {}

  @Get('staff-status')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Check auth staff privilege status and assigned roles for current authenticated session' })
  async getStaffStatus(@CurrentUser() user: JwtPayload) {
    const userId = user?.sub;
    if (!userId) {
      return {
        status: 'success',
        data: {
          userId: null,
          isStaff: false,
          roles: [],
        },
      };
    }
    const roles = await this.staffGrants.rolesFor(userId);
    return {
      status: 'success',
      data: {
        userId,
        isStaff: roles.length > 0,
        roles: [...roles],
      },
    };
  }

  // ── Registration & Login ─────────────────────────────────────────────────

  @Post('signup')
  @ApiOperation({ summary: 'Create a new individual account' })
  signup(@Body() dto: SignupDto) {
    return this.authService.signup(dto);
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Login with email & password' })
  async login(@Body() dto: LoginDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const fingerprint = req.headers['x-device-fingerprint'] as string | undefined;
    const result = await this.authService.login(dto, fingerprint);

    if (!result.requiresMfa && 'refreshToken' in result) {
      res.cookie('crimfig_rt', result.refreshToken, {
        httpOnly: true,
        secure: config.IS_PRODUCTION,
        sameSite: 'strict',
        maxAge: config.JWT.REFRESH_EXPIRES_DAYS * 24 * 60 * 60 * 1000,
        domain: config.SECURITY.COOKIE_DOMAIN,
        path: '/api/v1/auth',
      });
    }

    return result;
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Rotate and exchange refresh token for new token pair' })
  async refresh(
    @Body() dto: RefreshTokenDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const rt = dto.refreshToken || req.cookies?.crimfig_rt;
    if (!rt) {
      throw new UnauthorizedException('No refresh token provided');
    }

    const fingerprint = req.headers['x-device-fingerprint'] as string | undefined;
    // Durations only, so slow renewals can be traced without exposing session data.
    const tokens = await this.authService.refreshToken(rt, fingerprint, timing => {
      res.setHeader('Server-Timing', Object.entries(timing).map(([name, ms]) => `${name};dur=${ms.toFixed(1)}`).join(', '));
    });

    res.cookie('crimfig_rt', tokens.refreshToken, {
      httpOnly: true,
      secure: config.IS_PRODUCTION,
      sameSite: 'strict',
      maxAge: config.JWT.REFRESH_EXPIRES_DAYS * 24 * 60 * 60 * 1000,
      domain: config.SECURITY.COOKIE_DOMAIN,
      path: '/api/v1/auth',
    });

    return tokens;
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Logout and revoke refresh token' })
  async logout(@CurrentUser() user: JwtPayload, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const rt = req.cookies?.crimfig_rt;
    res.clearCookie('crimfig_rt', {
      domain: config.SECURITY.COOKIE_DOMAIN,
      path: '/api/v1/auth',
    });
    return this.authService.logout(user.sub, rt);
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get current authenticated user and avatar' })
  getMe(@CurrentUser() user: JwtPayload) {
    return this.authService.getProfile(user.sub);
  }

  @Get('avatar-presets')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List curated avatar presets and attribution' })
  getAvatarPresets() {
    return this.authService.avatarCatalog();
  }

  @Patch('profile/locale')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Save the authenticated account language preference' })
  updateLocale(@CurrentUser() user: JwtPayload, @Body() dto: UpdateLocaleDto) {
    return this.authService.updatePreferredLocale(user.sub,dto.preferredLocale);
  }

  @Patch('profile/time-zone')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Save the authenticated account time zone, or null for automatic' })
  updateTimeZone(@CurrentUser() user: JwtPayload, @Body() dto: UpdateTimeZoneDto) {
    return this.authService.updateTimeZone(user.sub, dto.timeZone);
  }

  @Patch('profile/avatar')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Select or reset the current user avatar preset' })
  updateAvatar(@CurrentUser() user: JwtPayload, @Body() dto: UpdateAvatarDto) {
    return this.authService.updateAvatarPreset(user.sub, dto.presetId ?? null);
  }

  // ── Email Verification ───────────────────────────────────────────────────

  @Get('verify-email')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify email address from link in email' })
  verifyEmail(@Query('token') token: string) {
    return this.authService.verifyEmail(token);
  }

  @Post('resend-verification')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Resend email verification link' })
  resendVerification(@CurrentUser() user: JwtPayload) {
    return this.authService.resendVerification(user.sub);
  }

  @Post('resend-verification-link')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Send a new confirmation link from an expired one, without signing in' })
  resendFromLink(@Body() dto: ResendConfirmationDto) {
    return this.authService.resendFromLink(dto.token);
  }

  // ── Password Reset ───────────────────────────────────────────────────────

  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Request a password reset email' })
  forgotPassword(@Body() dto: ForgotPasswordDto) {
    return this.authService.forgotPassword(dto);
  }

  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reset password using token from email' })
  resetPassword(@Body() dto: ResetPasswordDto) {
    return this.authService.resetPassword(dto);
  }
}
