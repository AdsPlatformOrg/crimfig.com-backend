import { Body, Controller, Delete, Get, Header, Headers, Param, ParseUUIDPipe, Post, Req } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Public } from '@crimfig/shared';
import { IsString, Matches, MaxLength } from 'class-validator';
import type { Request } from 'express';
import { resolveClientIp } from '../delivery/client-ip';
import { requireWordPressToken, WordPressInstallationsService } from './wordpress-installations.service';

class ExchangeWordPressCodeDto {
  @Matches(/^[A-Za-z0-9_-]{32}$/)
  code!: string;

  @IsString()
  @MaxLength(2048)
  @Matches(/^https:\/\//i)
  siteUrl!: string;
}

@ApiTags('WordPress installations')
@Controller('promoters/wordpress')
export class WordPressInstallationsController {
  constructor(private readonly installations: WordPressInstallationsService) {}

  @Post('websites/:websiteId/pairing-code')
  @Header('Cache-Control', 'no-store')
  async issue(@Req() req: Request & { user: { sub: string } }, @Param('websiteId', ParseUUIDPipe) websiteId: string) {
    return { status: 'success', data: await this.installations.issue(req.user.sub, websiteId) };
  }

  @Get('websites/:websiteId')
  @Header('Cache-Control', 'no-store')
  async status(@Req() req: Request & { user: { sub: string } }, @Param('websiteId', ParseUUIDPipe) websiteId: string) {
    return { status: 'success', data: await this.installations.status(req.user.sub, websiteId) };
  }

  @Delete('websites/:websiteId')
  async revoke(@Req() req: Request & { user: { sub: string } }, @Param('websiteId', ParseUUIDPipe) websiteId: string) {
    await this.installations.revoke(req.user.sub, websiteId);
    return { status: 'success', data: null };
  }

  @Public()
  @Post('exchange')
  @Header('Cache-Control', 'no-store')
  async exchange(@Req() req: Request, @Body() dto: ExchangeWordPressCodeDto) {
    this.installations.limitExchange(resolveClientIp(req));
    return { status: 'success', data: await this.installations.exchange(dto.code, dto.siteUrl) };
  }

  @Public()
  @Get('connection')
  @Header('Cache-Control', 'no-store')
  async connection(@Headers('authorization') authorization?: string) {
    const { promoterId, ...data } = await this.installations.readConnection(requireWordPressToken(authorization));
    return { status: 'success', data };
  }

  @Public()
  @Get('connection/slots/:slotId/diagnostics')
  @Header('Cache-Control', 'no-store')
  async diagnostics(
    @Param('slotId', ParseUUIDPipe) slotId: string,
    @Headers('authorization') authorization?: string,
  ) {
    return { status: 'success', data: await this.installations.slotDiagnostics(requireWordPressToken(authorization), slotId) };
  }

  @Public()
  @Delete('connection')
  async disconnect(@Headers('authorization') authorization?: string) {
    await this.installations.disconnect(requireWordPressToken(authorization));
    return { status: 'success', data: null };
  }
}
