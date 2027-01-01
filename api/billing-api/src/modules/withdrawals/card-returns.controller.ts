import { Body, Controller, ForbiddenException, Get, Param, ParseUUIDPipe, Post, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { FinancialOperation } from '@crimfig/shared';
import { IsInt, IsUUID, Max, Min } from 'class-validator';
import { BillingStaffGrants } from '../security/billing-staff-grants';
import { CardReturnsService } from './card-returns.service';
import { RefuseWithdrawalDto } from './withdrawal-approvals.controller';
import { WithdrawalHoldsService } from './withdrawal-holds.service';

export class CardReturnDto {
  @IsUUID('4') requestId: string;
  @IsUUID() depositId: string;
  /** The two amounts the owner saw. The request is refused when they changed. */
  @IsInt() @Min(1) @Max(2147483647) amountUsdCents: number;
  @IsInt() @Min(1) @Max(2147483647) returnKobo: number;
}
type Request = { user?: { sub?: string } };

@ApiTags('Card returns')
@FinancialOperation('withdrawal')
@Controller('card-returns')
export class CardReturnsController {
  constructor(private readonly returns: CardReturnsService) {}
  @Get()
  @ApiOperation({ summary: 'Your card returns, newest first' })
  async list(@Req() req: Request) { return { status: 'success', data: await this.returns.list(req.user!.sub!) }; }
  @Get('quotes/:depositId')
  @ApiOperation({ summary: 'What goes back to the card for one unspent international card deposit' })
  async quote(@Req() req: Request, @Param('depositId', ParseUUIDPipe) depositId: string) { return { status: 'success', data: await this.returns.quote(req.user!.sub!, depositId) }; }
  @Post()
  @ApiOperation({ summary: 'Ask for unspent money to go back to the card that paid it' })
  async request(@Req() req: Request, @Body() dto: CardReturnDto) { return { status: 'success', data: await this.returns.request(req.user!.sub!, dto) }; }
  @Post(':id/cancel')
  @ApiOperation({ summary: 'Cancel a card return that is still waiting' })
  async cancel(@Req() req: Request, @Param('id', ParseUUIDPipe) id: string) { return { status: 'success', data: await this.returns.cancel(req.user!.sub!, id) }; }
}

/** Staff only. Reading needs Billing administration; deciding also needs the Withdrawal approvals permission. */
@ApiTags('Card returns')
@FinancialOperation('withdrawal')
@Controller('admin')
export class CardReturnApprovalsController {
  constructor(private readonly grants: BillingStaffGrants, private readonly returns: CardReturnsService, private readonly holds: WithdrawalHoldsService) {}
  private async admin(req: Request) {
    const actor = req.user?.sub;
    if (!actor || !(await this.grants.rolesFor(actor)).includes('super_admin')) throw new ForbiddenException('Platform administrator access required');
    return actor;
  }
  @Get('card-returns')
  @ApiOperation({ summary: 'Card returns waiting for an administrator or for Paystack' })
  async queue(@Req() req: Request) { return { status: 'success', data: await this.returns.queue(await this.admin(req)) }; }
  @Post('card-returns/:id/approve')
  @ApiOperation({ summary: 'Approve a card return and send it' })
  async approve(@Req() req: Request, @Param('id', ParseUUIDPipe) id: string) { return { status: 'success', data: await this.returns.approve(await this.grants.approver(req.user?.sub), id) }; }
  @Post('card-returns/:id/refuse')
  @ApiOperation({ summary: 'Refuse a card return and give the money back to the wallet' })
  async refuse(@Req() req: Request, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RefuseWithdrawalDto) { return { status: 'success', data: await this.returns.refuse(await this.grants.approver(req.user?.sub), id, dto.reason.trim()) }; }
  @Get('withdrawal-holds')
  @ApiOperation({ summary: 'Accounts whose withdrawals are stopped by a dispute' })
  async open(@Req() req: Request) { return { status: 'success', data: await this.holds.open(await this.admin(req)) }; }
  @Post('withdrawal-holds/:id/lift')
  @ApiOperation({ summary: 'Allow withdrawals again after a dispute, with a reason' })
  async lift(@Req() req: Request, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RefuseWithdrawalDto) { return { status: 'success', data: await this.holds.lift(await this.grants.approver(req.user?.sub), id, dto.reason.trim()) }; }
}
