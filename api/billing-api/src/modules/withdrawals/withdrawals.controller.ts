import { Controller, Get, Post, Body, Req, Param } from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { FinancialOperation, FinancialProof } from '@crimfig/shared';
import { WithdrawalsService } from './withdrawals.service';
import { IsNumber, IsUUID, Max, Min, IsObject, IsOptional } from 'class-validator';

export class QuoteWithdrawalDto {
  @IsUUID('4')
  requestId: string;

  @IsUUID()
  bankAccountId: string;

  @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false })
  @Min(5)
  @Max(21474836.47)
  amountUsd: number;
}

export class RequestWithdrawalDto extends QuoteWithdrawalDto {
  @IsOptional()
  @IsObject()
  ownerProof?: FinancialProof;
  @IsUUID('4')
  quoteId: string;
}

@ApiTags('Withdrawals')
@FinancialOperation('withdrawal')
@Controller('withdrawals')
export class WithdrawalsController {
  constructor(private readonly withdrawalsService: WithdrawalsService) {}
  @Get('availability')
  async availability(@Req() req: any) { return { status: 'success', data: await this.withdrawalsService.availability(req.user.sub) }; }
  @Post('authorizations')
  async prepareAuthorization(@Req() req: any, @Body() dto: RequestWithdrawalDto) {
    return { status: 'success', data: await this.withdrawalsService.prepareAuthorization({ userId: req.user.sub,
      requestId: dto.requestId, quoteId: dto.quoteId, bankAccountId: dto.bankAccountId, amountUsd: dto.amountUsd }) };
  }

  @Get()
  @ApiOperation({ summary: 'Get list of withdrawal requests' })
  async getWithdrawals(@Req() req: any) {
    const userId = req.user.sub;
    const withdrawals = await this.withdrawalsService.getUserWithdrawals(userId);
    return { status: 'success', data: withdrawals };
  }

  @Post()
  @ApiOperation({ summary: 'Ask for a withdrawal. An administrator must approve it before anything is sent' })
  async requestWithdrawal(@Req() req: any, @Body() dto: RequestWithdrawalDto) {
    const userId = req.user.sub;
    const result = await this.withdrawalsService.requestWithdrawal({
      userId,
      requestId: dto.requestId,
      quoteId: dto.quoteId,
      bankAccountId: dto.bankAccountId,
      amountUsd: dto.amountUsd,
      ownerProof: dto.ownerProof,
    });
    return { status: 'success', data: result };
  }
  @Post('quote')
  @ApiOperation({ summary: 'Quote withdrawal fees, levy, exchange rate and net payout before confirmation' })
  async quote(@Req() req: any, @Body() dto: QuoteWithdrawalDto) {
    return { status: 'success', data: await this.withdrawalsService.quoteWithdrawal({ userId: req.user.sub,
      requestId: dto.requestId, bankAccountId: dto.bankAccountId, amountUsd: dto.amountUsd }) };
  }

  @Get('requests/:requestId')
  @ApiOperation({ summary: 'Recover an owned durable withdrawal request after a lost creation response' })
  async recoverRequest(@Req() req: any, @Param('requestId') requestId: string) {
    return { status: 'success', data: await this.withdrawalsService.recoverRequest(req.user.sub, requestId) };
  }

  @Get(':reference/status')
  @ApiOperation({ summary: 'Recover an owned withdrawal using provider verification; never re-dispatch' })
  async recover(@Req() req: any, @Param('reference') reference: string) {
    return { status: 'success', data: await this.withdrawalsService.recoverWithdrawal(req.user.sub, reference) };
  }

  @Post(':reference/cancel')
  @ApiOperation({ summary: 'Cancel an owned request before it is sent' })
  async cancel(@Req() req: any, @Param('reference') reference: string) {
    return { status: 'success', data: await this.withdrawalsService.cancelWithdrawal(req.user.sub, reference) };
  }
}
