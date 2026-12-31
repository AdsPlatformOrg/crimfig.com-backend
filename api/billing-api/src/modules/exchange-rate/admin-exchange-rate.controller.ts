import { Body, Controller, ForbiddenException, Get, Param, ParseUUIDPipe, Post, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { FinancialOperation } from '@crimfig/shared';
import { IsString, Length, Matches } from 'class-validator';
import { BillingStaffGrants } from '../security/billing-staff-grants';
import { CrimfigRateService } from './crimfig-rate.service';

export class AcceptRateDto { @IsString() @Length(3, 500) @Matches(/\S.*\S.*\S/s) reason: string; }
type Request = { user?: { sub?: string } };

/** Staff only. A rate that moved more than 5% at once pauses withdrawals until an administrator accepts it. */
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
  @ApiOperation({ summary: 'The rate in use, or why withdrawals are paused' })
  async status(@Req() req: Request) { await this.admin(req); return { status: 'success', data: await this.rates.adminStatus() }; }
  @Post(':rateId/accept')
  @ApiOperation({ summary: 'Accept a rate that was refused only because it changed suddenly' })
  async accept(@Req() req: Request, @Param('rateId', ParseUUIDPipe) rateId: string, @Body() dto: AcceptRateDto) {
    return { status: 'success', data: await this.rates.accept(await this.grants.approver(req.user?.sub), rateId, dto.reason.trim()) };
  }
}
