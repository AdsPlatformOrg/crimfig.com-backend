import { Body, Controller, Get, Headers, HttpCode, Inject, NotFoundException, Post, Put, Req, UnauthorizedException, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiExcludeController, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import { ThrottlerGuard } from '@nestjs/throttler';
import { Transform } from 'class-transformer';
import { IsBoolean } from 'class-validator';
import { config } from '../../config/config';
import { CurrentUser } from '../../decorators/current-user.decorator';
import { JwtAuthGuard } from '../../guards/jwt-auth.guard';
import { DATABASE_TOKEN } from '../database/database.module';
import type { JwtPayload } from '../tokens/tokens.service';
import { readEmailNewsChoice, saveEmailNewsChoice, unsubscribedInMailchimp } from './email-news.store';
import { validMailchimpSignature } from './mailchimp';

export class EmailNewsDto {
  /** Reads the value as sent, so text such as "false" is refused and never becomes yes. */
  @ApiProperty({ example: true })
  @Transform(({ obj }) => obj.wants)
  @IsBoolean()
  wants!: boolean;
}

@ApiTags('Auth')
@UseGuards(ThrottlerGuard, JwtAuthGuard)
@ApiBearerAuth()
@Controller({ path: 'auth/email-news', version: '1' })
export class EmailNewsController {
  constructor(@Inject(DATABASE_TOKEN) private readonly db: any) {}

  @Get()
  @ApiOperation({ summary: 'Show whether I get CRIMFIG news by email' })
  async read(@CurrentUser() user: JwtPayload) {
    const choice = await readEmailNewsChoice(this.db, user.sub);
    if (!choice) throw new NotFoundException('Account is not available');
    return { status: 'success', data: choice };
  }

  @Put()
  @ApiOperation({ summary: 'Choose whether I get CRIMFIG news by email' })
  async change(@CurrentUser() user: JwtPayload, @Body() dto: EmailNewsDto) {
    await saveEmailNewsChoice(this.db, user.sub, dto.wants, 'settings');
    return this.read(user);
  }
}

/** Only used if the Mailchimp plan has webhooks. Without them, the check every 48 hours does the same. Mailchimp calls this. The signature is the only way in, so there is no sign-in. */
@ApiExcludeController()
@Controller({ path: 'auth/mailchimp/events', version: '1' })
export class MailchimpEventsController {
  constructor(@Inject(DATABASE_TOKEN) private readonly db: any) {}

  /** Mailchimp may open the address once to check it exists. */
  @Get()
  check() { return { status: 'success' }; }

  @Post()
  @HttpCode(200)
  async receive(@Req() req: { rawBody?: Buffer; body?: any }, @Headers('x-mailchimp-signature') signature?: string) {
    if (!validMailchimpSignature(signature, req.rawBody)) throw new UnauthorizedException('Signature not accepted');
    // Form bodies arrive as data[email]=…, which is read as an object, the same as JSON.
    const { type, fired_at: fired, data } = req.body ?? {};
    if (type !== 'unsubscribe' || typeof data?.email !== 'string' || data.list_id !== config.MAILCHIMP.AUDIENCE_ID) return { status: 'success' };
    const time = typeof fired === 'string' ? new Date(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(fired) ? `${fired.replace(' ', 'T')}Z` : fired) : null;
    await unsubscribedInMailchimp(this.db, data.email, time && !Number.isNaN(time.getTime()) ? time : undefined);
    return { status: 'success' };
  }
}
