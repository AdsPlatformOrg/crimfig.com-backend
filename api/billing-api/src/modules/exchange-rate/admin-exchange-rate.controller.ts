import { Body, Controller, ForbiddenException, Get, HttpCode, Param, ParseUUIDPipe, Post, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsOptional, IsString, IsUUID, Matches } from 'class-validator';
import { FinancialOperation } from '@crimfig/shared';
import { BillingStaffGrants } from '../security/billing-staff-grants';
import { CrimfigRateService } from './crimfig-rate.service';

/** `rate` is the market rate. CrimFig's own two rates are worked out from it. `replaces` is the rate that was on the screen. */
export class SetRateDto {
  @IsUUID() requestId: string;
  @IsString() @Matches(/^[1-9]\d{1,5}(\.\d{1,2})?$/, { message: 'Enter a rate in naira for $1, with at most 2 decimals' }) rate: string;
  @IsOptional() @IsUUID() replaces?: string | null;
  @IsBoolean() largeChange: boolean;
}
export class ApproveRateDto { @IsUUID() requestId: string; }
type Request = { user?: { sub?: string } };

/** Staff only. A rate that moved more than 5% at once is not used until an administrator accepts it. */
@ApiTags('Exchange Rates')
@FinancialOperation('withdrawal')
@Controller('admin/exchange-rate')
export class AdminExchangeRateController {
  constructor(private readonly grants: BillingStaffGrants, private readonly rates: CrimfigRateService) {}
  private async admin(req: Request) {
    const actor = req.user?.sub;
    if (!actor || !(await this.grants.rolesFor(actor)).includes('super_admin')) throw new ForbiddenException('Platform administrator access required');
    return actor;
  }
  @Get()
  @ApiOperation({ summary: 'The rates in use, and any problem with the newest one' })
  async status(@Req() req: Request) { return { status: 'success', data: await this.rates.adminStatus(await this.admin(req)) }; }
  @Post('check') @HttpCode(200)
  @ApiOperation({ summary: 'Ask for a new rate now. At most once a minute, because each request costs money' })
  async check(@Req() req: Request) { return { status: 'success', data: await this.rates.checkNow(await this.grants.approver(req.user?.sub)) }; }
  @Post('manual') @HttpCode(200)
  @ApiOperation({ summary: 'Enter a rate by hand when there is no automatic rate from the last day. It waits for another Platform Admin' })
  async set(@Req() req: Request, @Body() dto: SetRateDto) { return { status: 'success', data: await this.rates.propose(await this.admin(req), { ...dto, replaces: dto.replaces ?? null }) }; }
  @Post('manual/:id/approve') @HttpCode(200)
  @ApiOperation({ summary: 'Approve a rate that another Platform Admin entered, with an authenticator code. It is used at once' })
  async approve(@Req() req: Request, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ApproveRateDto) { return { status: 'success', data: await this.rates.approve(await this.admin(req), id, dto.requestId) }; }
  @Post('manual/:id/cancel') @HttpCode(200)
  @ApiOperation({ summary: 'Stop a rate that waits for approval' })
  async cancel(@Req() req: Request, @Param('id', ParseUUIDPipe) id: string) { return { status: 'success', data: await this.rates.cancelProposal(await this.admin(req), id) }; }
  @Post(':rateId/accept')
  @ApiOperation({ summary: 'Accept a rate that was refused only because it changed suddenly' })
  async accept(@Req() req: Request, @Param('rateId', ParseUUIDPipe) rateId: string) {
    return { status: 'success', data: await this.rates.accept(await this.grants.approver(req.user?.sub), rateId) };
  }
}
