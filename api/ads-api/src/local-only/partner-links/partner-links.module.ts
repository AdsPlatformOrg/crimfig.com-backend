import { ArgumentsHost, Body, Catch, Controller, ExceptionFilter, Get, HttpException, Logger, Module, Param, ParseUUIDPipe, Post, Put, Req, Res, UseFilters } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '@crimfig/shared';
import { Transform } from 'class-transformer';
import { Equals, IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Matches, Max, MaxLength, Min } from 'class-validator';
import type { Request, Response } from 'express';
import { FraudRulesService } from '../../modules/verification/fraud-rules.service';
import { AdsRoles } from '../../modules/security/ads-staff-grants';
import { ID_TYPES, type IdDetails } from './id-details';
import { PartnerLinksService } from './partner-links.service';

type Signed = Request & { user: { sub: string } };
/** Extra spaces never count towards the length. */
const Tidy = () => Transform(({ value }) => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : value);

export class OfferDto {
  @IsUUID() creativeId: string;
  @Tidy() @IsString() @Length(3, 60, { message: 'Say what you pay for in 3 to 60 letters.' }) conversion: string;
  /** The top value only stops typing mistakes. It is not a price rule. */
  @IsInt() @Min(1) @Max(1_000_000) commissionUsdCents: number;
  @IsBoolean() active: boolean;
}

export class EnrolDto {
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Enter a real date of birth.' }) dateOfBirth: string;
  @IsString() @MaxLength(2) country: string;
  @Tidy() @IsString() @Length(3, 120, { message: 'Enter your full name as it is on your ID.' }) fullName: string;
  @IsIn(ID_TYPES, { message: 'Choose the type of ID.' }) idType: IdDetails['idType'];
  @Tidy() @IsString() @Length(3, 30, { message: 'Enter your ID number.' }) idNumber: string;
  @Equals(true, { message: 'Agree to mark every post as a paid promotion.' }) promisesLabels: boolean;
}

export class IdDecisionDto {
  @IsBoolean() passed: boolean;
  @IsOptional() @Tidy() @IsString() @Length(5, 300, { message: 'Write a reason of 5 to 300 letters.' }) reason?: string;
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
  @ApiOperation({ summary: 'Send ID details for staff to check' })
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

  @AdsRoles('super_admin', 'ads_admin')
  @Get('id-checks')
  @ApiOperation({ summary: 'Staff: people waiting for an ID check' })
  async idChecks() { return { status: 'success', data: await this.partnerLinks.waitingIdChecks() }; }

  /** A POST, because each look at someone's details is recorded. */
  @AdsRoles('super_admin', 'ads_admin')
  @Post('id-checks/:submissionId/details')
  @ApiOperation({ summary: 'Staff: open the details to check' })
  async idDetails(@Req() req: Signed, @Param('submissionId', ParseUUIDPipe) submissionId: string, @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    return { status: 'success', data: await this.partnerLinks.idDetails(req.user.sub, submissionId) };
  }

  @AdsRoles('super_admin', 'ads_admin')
  @Post('id-checks/:submissionId/decision')
  @ApiOperation({ summary: 'Staff: pass or refuse an ID check' })
  async decideIdCheck(@Req() req: Signed, @Param('submissionId', ParseUUIDPipe) submissionId: string, @Body() dto: IdDecisionDto) {
    return { status: 'success', data: await this.partnerLinks.decideIdCheck(req.user.sub, submissionId, dto.passed, dto.reason) };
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
