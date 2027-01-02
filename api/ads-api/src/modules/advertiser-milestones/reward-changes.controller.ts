import { Body, Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsObject, IsOptional, IsString, IsUUID, Matches, MaxLength } from 'class-validator';
import { REWARD_POTS } from '@crimfig/database/schema';
import { AdsRoles } from '../security/ads-staff-grants';
import { RewardChangesService } from './reward-changes.service';

class ChangeDto { @IsObject() change: Record<string, unknown>; }
class AskDto extends ChangeDto {
  @IsUUID() requestId: string;
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}
class ApproveDto {
  @IsUUID() requestId: string;
  @Matches(/^[a-f0-9]{64}$/) numbers: string;
}
class CloseDto { @IsOptional() @IsString() @MaxLength(500) reason?: string; }
class PauseDto {
  @IsUUID() requestId: string;
  @IsIn(['all', ...REWARD_POTS]) pot: string;
  @IsBoolean() paused: boolean;
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

/** PLAN-0234 phase 2. The service checks who may ask, approve and pause. */
@ApiTags('Admin Reward Money')
@AdsRoles('super_admin', 'ads_finance')
@Controller('admin/rewards/money')
export class RewardChangesController {
  constructor(private readonly changes: RewardChangesService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Reward pots, refills, limits and change requests' })
  async overview(@Req() req: any) { return { status: 'success', data: await this.changes.overview(req.user.sub) }; }

  @Post('preview') @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Old and new values of a change that was not sent yet' })
  async preview(@Req() req: any, @Body() body: ChangeDto) { return { status: 'success', data: await this.changes.preview(req.user.sub, body.change) }; }

  @Post('changes')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Ask for a change. Another Platform Admin approves it' })
  async ask(@Req() req: any, @Body() body: AskDto) { return { status: 'success', data: await this.changes.ask(req.user.sub, body) }; }

  @Post('changes/:id/approve') @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Approve a change with the numbers that were shown' })
  async approve(@Req() req: any, @Param('id', new ParseUUIDPipe()) id: string, @Body() body: ApproveDto) { return { status: 'success', data: await this.changes.approve(req.user.sub, id, body) }; }

  @Post('changes/:id/close') @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Take back your own request, or refuse another one' })
  async close(@Req() req: any, @Param('id', new ParseUUIDPipe()) id: string, @Body() body: CloseDto) { return { status: 'success', data: await this.changes.close(req.user.sub, id, body.reason) }; }

  @Post('refills') @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Pause or start automatic refills' })
  async refills(@Req() req: any, @Body() body: PauseDto) { return { status: 'success', data: await this.changes.pauseRefills(req.user.sub, body) }; }
}
