import { Body, Controller, ForbiddenException, Get, Post, Query, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsIn, IsOptional, Matches } from 'class-validator';
import { BillingStaffGrants } from '../security/billing-staff-grants';
import { AdminSecurityService } from './admin-security.service';

const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{1,6}Z$/;
export class SecurityNotificationsQuery {
  @IsOptional() @IsIn(['all', 'action', 'failed']) filter?: 'all' | 'action' | 'failed';
  @IsOptional() @Matches(STAMP) before?: string;
}
export class ReadSecurityNotificationsDto { @Matches(STAMP) upTo: string; }
type Request = { user?: { sub?: string } };

/** View only, for every Platform Admin with Billing access. Lifting a stop needs a registered computer and has its own route. */
@ApiTags('Financial security')
@Controller('admin/security')
export class AdminSecurityController {
  constructor(private readonly grants: BillingStaffGrants, private readonly security: AdminSecurityService) {}
  private async admin(req: Request) {
    const actor = req.user?.sub;
    if (!actor || !(await this.grants.rolesFor(actor)).includes('super_admin')) throw new ForbiddenException('Platform administrator access required');
    return actor;
  }
  @Get('status')
  @ApiOperation({ summary: 'What is stopped, why, who can act and how many new notifications there are' })
  async status(@Req() req: Request) { return { status: 'success', data: await this.security.status(await this.admin(req)) }; }
  @Get('notifications')
  @ApiOperation({ summary: 'Security events and the emails sent about them, newest first' })
  async notifications(@Req() req: Request, @Query() query: SecurityNotificationsQuery) {
    return { status: 'success', data: await this.security.notifications(await this.admin(req), query.filter ?? 'all', query.before ?? null) };
  }
  @Post('notifications/read')
  @ApiOperation({ summary: 'Mark notifications as read for yourself, up to a time' })
  async read(@Req() req: Request, @Body() dto: ReadSecurityNotificationsDto) { await this.security.markRead(await this.admin(req), dto.upTo); return { status: 'success' }; }
}
