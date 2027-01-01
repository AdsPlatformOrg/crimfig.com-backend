import { ArrayMaxSize, ArrayMinSize, IsArray, IsObject, IsString, Length, Matches } from 'class-validator';
import { Body, Controller, ForbiddenException, Get, Param, Post, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { FinancialOperation, FinancialProof } from '@crimfig/shared';
import { BillingStaffGrants } from '../security/billing-staff-grants';
import { WithdrawalAuthorityClient } from './withdrawal-authority.client';
import { WithdrawalLedgerService } from './withdrawal-ledger.service';

export class ApproveWithdrawalsDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(20) @IsObject({ each: true }) items: { reference: string; proof: FinancialProof }[];
  /** Every withdrawal the authenticator code was entered for. */
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(20) @Matches(/^[a-f0-9]{64}$/, { each: true }) covered: string[];
  @IsObject() stepUp: FinancialProof;
}
export class RefuseWithdrawalDto { @IsString() @Length(3, 500) @Matches(/\S.*\S.*\S/s) reason: string; }
type Request = { user?: { sub?: string } };

/** Staff only. Approving needs an authenticator code and a registered computer; the gateway checks both itself. */
@ApiTags('Withdrawals')
@FinancialOperation('withdrawal')
@Controller('admin/withdrawals')
export class WithdrawalApprovalsController {
  constructor(private readonly grants: BillingStaffGrants, private readonly authority: WithdrawalAuthorityClient, private readonly ledger: WithdrawalLedgerService) {}
  private async reviewer(req: Request) {
    const actor = req.user?.sub;
    if (!actor || !(await this.grants.rolesFor(actor)).includes('super_admin')) throw new ForbiddenException('Platform administrator access required');
    return actor;
  }
  @Get()
  @ApiOperation({ summary: 'Withdrawals waiting for an administrator' })
  async queue(@Req() req: Request) {
    const actor = await this.reviewer(req);
    return { status: 'success', data: { ...await this.authority.queue(actor), actorId: actor } };
  }
  @Get('computers')
  @ApiOperation({ summary: 'Which of your computers are registered to approve withdrawals' })
  async computers(@Req() req: Request) {
    return { status: 'success', data: await this.authority.computers(await this.reviewer(req)) };
  }
  @Post('approvals')
  @ApiOperation({ summary: 'Approve the selected withdrawals with one authenticator code' })
  async approve(@Req() req: Request, @Body() dto: ApproveWithdrawalsDto) {
    return { status: 'success', data: await this.authority.approve(await this.reviewer(req), dto) };
  }
  @Post(':reference/refuse')
  @ApiOperation({ summary: 'Refuse a waiting withdrawal and return its money' })
  async refuse(@Req() req: Request, @Param('reference') reference: string, @Body() dto: RefuseWithdrawalDto) {
    return { status: 'success', data: await this.ledger.refuse(await this.grants.approver(req.user?.sub), reference, dto.reason.trim()) };
  }
}
