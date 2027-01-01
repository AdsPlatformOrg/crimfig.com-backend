import { Body, Controller, Delete, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { IsBoolean, IsEmail, IsIn, IsISO8601, IsOptional, IsString, IsUUID, Length, MaxLength } from 'class-validator';
import { JwtAuthGuard } from '../../guards/jwt-auth.guard';
import { AccountDeletionService } from './account-deletion.service';

class AskDto {
  @IsString() @MaxLength(128) password!: string;
  @IsOptional() @IsBoolean() smallBalanceAgreed?: boolean;
}
class ConfirmOwnerDto {
  @IsString() @MaxLength(2000) token!: string;
  @IsOptional() @IsBoolean() smallBalanceAgreed?: boolean;
}
class AddDto {
  @IsOptional() @IsUUID() userId?: string;
  @IsOptional() @IsEmail() @MaxLength(255) email?: string;
  @IsIn(['ticket', 'email']) source!: 'ticket' | 'email';
  @IsOptional() @IsUUID() ticketId?: string;
  @IsISO8601() receivedAt!: string;
}
class DecideDto {
  @IsIn(['approve', 'refuse']) decision!: 'approve' | 'refuse';
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}
class ReasonDto { @IsString() @Length(3, 500) reason!: string }
class CodeDto { @IsString() @Length(6, 6) code!: string }
class ListDto { @IsOptional() @IsIn(['open', 'finished']) group?: 'open' | 'finished' }

const FEW = { short: { limit: 3, ttl: 60_000 }, medium: { limit: 6, ttl: 60_000 } };
const ok = (data: unknown) => ({ status: 'success', data });

@ApiTags('Account deletion')
@Controller({ path: 'auth/account-deletion', version: '1' })
@UseGuards(ThrottlerGuard)
export class AccountDeletionController {
  constructor(private readonly deletions: AccountDeletionService) {}
  @Get() @UseGuards(JwtAuthGuard) @Header('Cache-Control', 'no-store')
  async mine(@Req() req: any) { return ok(await this.deletions.mine(req.user.sub)); }
  @Post() @HttpCode(200) @UseGuards(JwtAuthGuard) @Header('Cache-Control', 'no-store') @Throttle(FEW)
  async ask(@Req() req: any, @Body() body: AskDto) { return ok(await this.deletions.ask(req.user.sub, body.password, body.smallBalanceAgreed === true)); }
  @Delete() @UseGuards(JwtAuthGuard) @Header('Cache-Control', 'no-store') @Throttle(FEW)
  async cancel(@Req() req: any) { return ok(await this.deletions.cancel(req.user.sub)); }
  /** No sign-in: the emailed link is the proof. */
  @Post('confirm') @HttpCode(200) @Header('Cache-Control', 'no-store') @Throttle(FEW)
  async confirm(@Body() body: ConfirmOwnerDto) { return ok(await this.deletions.confirmOwner(body.token, body.smallBalanceAgreed === true)); }
}

@ApiTags('Platform access')
@Controller({ path: 'auth/platform-access/deletions', version: '1' })
@UseGuards(JwtAuthGuard, ThrottlerGuard)
export class AccountDeletionAdminController {
  constructor(private readonly deletions: AccountDeletionService) {}
  @Get() @Header('Cache-Control', 'no-store')
  async list(@Req() req: any, @Query() query: ListDto) { return ok(await this.deletions.list(req.user.sub, query.group ?? 'open')); }
  @Post() @HttpCode(200) @Header('Cache-Control', 'no-store') @Throttle(FEW)
  async add(@Req() req: any, @Body() body: AddDto) { return ok(await this.deletions.add(req.user.sub, body)); }
  @Get(':id') @Header('Cache-Control', 'no-store')
  async detail(@Req() req: any, @Param('id', new ParseUUIDPipe()) id: string) { return ok(await this.deletions.detail(req.user.sub, id)); }
  @Post(':id/decision') @HttpCode(200) @Header('Cache-Control', 'no-store') @Throttle(FEW)
  async decide(@Req() req: any, @Param('id', new ParseUUIDPipe()) id: string, @Body() body: DecideDto) { return ok(await this.deletions.decide(req.user.sub, id, body.decision, body.reason)); }
  @Post(':id/confirm') @HttpCode(200) @Header('Cache-Control', 'no-store') @Throttle(FEW)
  async confirm(@Req() req: any, @Param('id', new ParseUUIDPipe()) id: string, @Body() body: CodeDto) { return ok(await this.deletions.confirm(req.user.sub, id, body.code)); }
  @Post(':id/steps/:step') @HttpCode(200) @Header('Cache-Control', 'no-store')
  async step(@Req() req: any, @Param('id', new ParseUUIDPipe()) id: string, @Param('step') step: string) { return ok(await this.deletions.step(req.user.sub, id, step)); }
  @Post(':id/record') @HttpCode(200) @Header('Cache-Control', 'no-store') @Throttle(FEW)
  async record(@Req() req: any, @Param('id', new ParseUUIDPipe()) id: string, @Body() body: ReasonDto) { return ok(await this.deletions.record(req.user.sub, id, body.reason)); }
}
