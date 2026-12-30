import {
  Controller, Post, Get, Header, Body, UseGuards, HttpCode, HttpStatus, Req, Res,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { IsString, MinLength, MaxLength, Length, IsOptional } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { EmailCodeService } from './email-code.service';
import { MfaService } from './mfa.service';
import { JwtAuthGuard } from '../../guards/jwt-auth.guard';
import { MfaChallengeGuard } from '../../guards/mfa-challenge.guard';
import { CurrentUser } from '../../decorators/current-user.decorator';
import { config } from '../../config/config';
import type { JwtPayload } from '../tokens/tokens.service';

// ── DTOs ──────────────────────────────────────────────────────────────────────

class ConfirmTotpDto {
  @ApiProperty({ description: '6-digit TOTP code from authenticator app', example: '123456' })
  @IsString()
  @Length(6, 6)
  code!: string;
}

class StartSetupDto {
  @ApiProperty({ description: 'Current account password' })
  @IsString() @MinLength(1) @MaxLength(128)
  password!: string;
}

class TurnOffMfaDto extends StartSetupDto {
  @ApiProperty({ description: '6-digit code or 8-character backup code' })
  @IsString() @Length(6, 8)
  code!: string;
}

class VerifyMfaDto {
  @ApiProperty({ description: '6-digit TOTP code or 8-char backup code' })
  @IsString()
  @Length(6, 8)
  code!: string;

  @ApiPropertyOptional({ description: 'Target client ID for token issuance', default: 'crimfig_auth' })
  @IsOptional()
  @IsString()
  clientId?: string;
}

class VerifyEmailCodeDto {
  @ApiProperty({ description: '6-digit code sent to the account email address' })
  @IsString()
  @Length(6, 6)
  code!: string;
}

// ── Controller ────────────────────────────────────────────────────────────────

@ApiTags('MFA')
@UseGuards(ThrottlerGuard)
@Controller({ path: 'mfa', version: '1' })
export class MfaController {
  constructor(private readonly mfaService: MfaService, private readonly emailCodes: EmailCodeService) {}

  @Get('status')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get current MFA status for the authenticated user' })
  getStatus(@CurrentUser() user: JwtPayload) {
    return this.mfaService.getMfaStatus(user.sub);
  }

  @Post('totp/enroll')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Initiate TOTP enrollment — returns QR code and secret' })
  @Header('Cache-Control', 'no-store')
  initiateTotpEnrollment(@CurrentUser() user: JwtPayload, @Body() dto: StartSetupDto) {
    return this.mfaService.initiateTotpEnrollment(user.sub, user.email, dto.password);
  }

  @Post('totp/confirm')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Confirm TOTP enrollment with first authenticator code' })
  @Header('Cache-Control', 'no-store')
  confirmTotpEnrollment(@CurrentUser() user: JwtPayload, @Body() dto: ConfirmTotpDto) {
    return this.mfaService.confirmTotpEnrollment(user.sub, dto.code);
  }

  @Post('verify')
  @UseGuards(MfaChallengeGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify MFA during login challenge and issue token pair' })
  async verifyChallenge(
    @CurrentUser() user: JwtPayload,
    @Body() dto: VerifyMfaDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const fingerprint = req.headers['x-device-fingerprint'] as string | undefined;
    const tokens = await this.mfaService.verifyLoginChallenge(
      user.sub,
      dto.code,
      dto.clientId ?? 'crimfig_auth',
      fingerprint,
    );

    this.startSession(res, tokens.refreshToken);
    return tokens;
  }

  @Post('email-code')
  @UseGuards(MfaChallengeGuard)
  @Throttle({ short: { limit: 2, ttl: 1_000 }, medium: { limit: 10, ttl: 60_000 } })
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Email a sign-in code to a staff member, after the password was accepted' })
  sendEmailCode(@CurrentUser() user: JwtPayload) {
    return this.emailCodes.send(user);
  }

  @Post('email-code/verify')
  @UseGuards(MfaChallengeGuard)
  @Throttle({ short: { limit: 3, ttl: 1_000 }, medium: { limit: 20, ttl: 60_000 } })
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Finish a staff sign-in with the emailed code and issue a token pair' })
  async verifyEmailCode(@CurrentUser() user: JwtPayload, @Body() dto: VerifyEmailCodeDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const tokens = await this.emailCodes.verify(user, dto.code, 'crimfig_auth', req.headers['x-device-fingerprint'] as string | undefined);
    this.startSession(res, tokens.refreshToken);
    return tokens;
  }

  private startSession(res: Response, refreshToken: string) {
    res.cookie('crimfig_rt', refreshToken, {
      httpOnly: true,
      secure: config.IS_PRODUCTION,
      sameSite: 'strict',
      maxAge: config.JWT.REFRESH_EXPIRES_DAYS * 24 * 60 * 60 * 1000,
      domain: config.SECURITY.COOKIE_DOMAIN,
      path: '/api/v1/auth',
    });
  }

  @Post('totp/disable')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Disable MFA (requires the password and a valid TOTP or backup code)' })
  disableMfa(@CurrentUser() user: JwtPayload, @Body() dto: TurnOffMfaDto) {
    return this.mfaService.disableMfa(user.sub, dto.password, dto.code);
  }

  @Post('reset-requests')
  @UseGuards(MfaChallengeGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Ask an administrator to reset a lost authenticator, after the password was accepted' })
  requestReset(@CurrentUser() user: JwtPayload) {
    return this.mfaService.requestReset(user.sub);
  }
}

