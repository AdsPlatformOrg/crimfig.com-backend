import { Body, Controller, ForbiddenException, Get, Post, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsObject } from 'class-validator';
import type { AdminActionProof } from '@crimfig/shared';
import { BillingStaffGrants } from '../security/billing-staff-grants';
import { WithdrawalAuthorityClient } from './withdrawal-authority.client';

export class SignedReviewerActionDto { @IsObject() proof: AdminActionProof; }

/** Deliberately outside the withdrawal pause: reviewers must be able to freeze while withdrawals are paused. */
@ApiTags('Financial security')
@Controller('admin/security/incidents')
export class WithdrawalIncidentsController {
  constructor(private readonly grants: BillingStaffGrants, private readonly authority: WithdrawalAuthorityClient) {}
  private async reviewer(req: { user?: { sub?: string } }) {
    const actor = req.user?.sub;
    if (!actor || !(await this.grants.rolesFor(actor)).includes('super_admin')) throw new ForbiddenException('Platform administrator access required');
    return actor;
  }
  @Get()
  @ApiOperation({ summary: 'Active freezes, open incidents and actions waiting for a second signature' })
  async overview(@Req() req: { user?: { sub?: string } }) {
    return { status: 'success', data: await this.authority.incidents(await this.reviewer(req)) };
  }
  @Post('actions')
  @ApiOperation({ summary: 'Submit one device-signed freeze, unfreeze, acknowledgement or resolution' })
  async act(@Req() req: { user?: { sub?: string } }, @Body() dto: SignedReviewerActionDto) {
    return { status: 'success', data: await this.authority.actOnIncident(await this.reviewer(req), dto.proof) };
  }
}
