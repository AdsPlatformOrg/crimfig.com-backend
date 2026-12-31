import { ArgumentsHost, Body, Catch, Controller, ExceptionFilter, Get, HttpException, Logger, Module, Param, ParseUUIDPipe, Post, Put, Req, Res, UseFilters } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '@crimfig/shared';
import { Equals, IsBoolean, IsIn, IsInt, IsString, IsUUID, Matches, Max, MaxLength, Min } from 'class-validator';
import type { Request, Response } from 'express';
import { FraudRulesService } from '../../modules/verification/fraud-rules.service';
import { type ConversionType, PartnerLinksService } from './partner-links.service';

type Signed = Request & { user: { sub: string } };

export class OfferDto {
  @IsUUID() creativeId: string;
  @IsIn(['sale', 'signup']) conversionType: ConversionType;
  /** The top value only stops typing mistakes. It is not a price rule. */
  @IsInt() @Min(1) @Max(1_000_000) commissionUsdCents: number;
  @IsBoolean() active: boolean;
}

export class EnrolDto {
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Enter a real date of birth.' }) dateOfBirth: string;
  @IsString() @MaxLength(2) country: string;
  @IsString() @MaxLength(20) testId: string;
  @Equals(true, { message: 'Agree to mark every post as a paid promotion.' }) promisesLabels: boolean;
}

/** Shows this feature's own messages. The public API contract must not list them while they are locked. */
@Catch()
export class PartnerLinksErrors implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost) {
    const status = error instanceof HttpException ? error.getStatus() : 500;
    const body = error instanceof HttpException ? error.getResponse() : null;
    const message = typeof body === 'object' && body && 'message' in body ? [(body as { message: string | string[] }).message].flat()[0] : null;
    if (status >= 500) new Logger('PartnerLinks').error(error instanceof Error ? error.stack : 'Unknown error');
    host.switchToHttp().getResponse<Response>().status(status)
      .json({ statusCode: status, message: status < 500 && message ? message : 'Something went wrong. Try again.' });
  }
}

/** PLAN-0217 phase 2. Runs only on a developer's own computer. No money moves here. */
@ApiTags('Partner links')
@UseFilters(PartnerLinksErrors)
@Controller('partner-links')
export class PartnerLinksController {
  constructor(private readonly partnerLinks: PartnerLinksService) {}

  @Get('status')
  @ApiOperation({ summary: 'Shows that partner links are running locally' })
  status() { return { status: 'success', data: { localOnly: true } }; }

  @Get('campaigns')
  @ApiOperation({ summary: "The advertiser's campaigns that can offer commission" })
  async campaigns(@Req() req: Signed) { return { status: 'success', data: await this.partnerLinks.campaigns(req.user.sub) }; }

  @Put('campaigns/:campaignId/offer')
  @ApiOperation({ summary: 'Start, change or stop a partner offer' })
  async saveOffer(@Req() req: Signed, @Param('campaignId', ParseUUIDPipe) campaignId: string, @Body() dto: OfferDto) {
    return { status: 'success', data: await this.partnerLinks.saveOffer(req.user.sub, campaignId, dto) };
  }

  @Get('me')
  @ApiOperation({ summary: "The signed-in person's ID check" })
  async me(@Req() req: Signed) { return { status: 'success', data: await this.partnerLinks.partner(req.user.sub) }; }

  @Post('me')
  @ApiOperation({ summary: 'Become a partner with a pretend ID check' })
  async enrol(@Req() req: Signed, @Body() dto: EnrolDto) {
    return { status: 'success', data: await this.partnerLinks.enrol(req.user.sub, dto) };
  }

  @Get('offers')
  @ApiOperation({ summary: 'Offers a partner can share' })
  async offers(@Req() req: Signed) { return { status: 'success', data: await this.partnerLinks.offers(req.user.sub) }; }

  @Post('offers/:offerId/link')
  @ApiOperation({ summary: "Get the partner's link for an offer" })
  async createLink(@Req() req: Signed, @Param('offerId', ParseUUIDPipe) offerId: string) {
    return { status: 'success', data: await this.partnerLinks.createLink(req.user.sub, offerId) };
  }

  /** Anything added to the address is ignored: the page always comes from the approved ad. */
  @Public()
  @Get('open/:code')
  @ApiOperation({ summary: 'Open a partner link' })
  async open(@Param('code') code: string, @Req() req: Request, @Res() res: Response) {
    const page = await this.partnerLinks.open(code, { method: req.method, userAgent: req.headers['user-agent'] });
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex');
    if (page) res.redirect(302, page);
    else res.status(404).type('text/plain').send('This link no longer works.');
  }
}

@Module({ controllers: [PartnerLinksController], providers: [PartnerLinksService, FraudRulesService] })
export class PartnerLinksModule {}
