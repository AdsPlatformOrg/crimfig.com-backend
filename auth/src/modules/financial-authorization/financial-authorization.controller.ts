import { Body, Controller, Get, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsObject, IsString, Matches } from 'class-validator';
import { JwtAuthGuard } from '../../guards/jwt-auth.guard';
import { CurrentUser } from '../../decorators/current-user.decorator';
import { FinancialAuthorizationService } from './financial-authorization.service';
class ConfirmFinancialChallengeDto { @IsString() @Matches(/^\d{6}$/) code!: string; }
class ReviewSelectionDto { @IsArray() @ArrayMinSize(1) @ArrayMaxSize(20) @IsObject({ each: true }) items!: { reference: string; digest: string }[]; }
@Controller({ path: 'financial-authorizations', version: '1' })
@UseGuards(JwtAuthGuard)
export class FinancialAuthorizationController {
  constructor(private readonly service: FinancialAuthorizationService) {}
  /** Emails a code to the owner. Calling it again sends a new code and cancels the old one. */
  @Post('withdrawals/:reference/challenges')
  async begin(@CurrentUser() user: { sub: string }, @Param('reference') reference: string) {
    return { status: 'success', data: await this.service.begin(user.sub, reference) };
  }
  /** Prepares one authenticator confirmation for the withdrawals an administrator selected. */
  @Post('withdrawal-reviews')
  async beginReview(@CurrentUser() user: { sub: string }, @Body() body: ReviewSelectionDto) {
    return { status: 'success', data: await this.service.beginReview(user.sub, body.items) };
  }
  @Post('challenges/:id/confirm')
  async confirm(@CurrentUser() user: { sub: string }, @Param('id', new ParseUUIDPipe()) id: string, @Body() body: ConfirmFinancialChallengeDto) {
    return { status: 'success', data: await this.service.confirm(user.sub, id, body.code) };
  }
  @Get('challenges/:id')
  async read(@CurrentUser() user: { sub: string }, @Param('id', new ParseUUIDPipe()) id: string) {
    return { status: 'success', data: await this.service.read(user.sub, id) };
  }
}
