import { RefundReviewService } from './refund-review.service';
import { WithdrawalLedgerService } from './withdrawal-ledger.service';
import { WithdrawalDispatchService } from './withdrawal-dispatch.service';
import { Module } from '@nestjs/common';
import { WithdrawalsService } from './withdrawals.service';
import { WithdrawalsController } from './withdrawals.controller';
import { WalletModule } from '../wallet/wallet.module';
import { ExchangeRateModule } from '../exchange-rate/exchange-rate.module';
import { ProvidersModule } from '../providers/providers.module';
import { WithdrawalAuthorityClient } from './withdrawal-authority.client';
import { BillingStaffGrants } from '../security/billing-staff-grants';
import { WithdrawalApprovalsController } from './withdrawal-approvals.controller';
import { WithdrawalPayoutWorker } from './withdrawal-payout.worker';
import { WithdrawalIncidentsController } from './withdrawal-incidents.controller';

@Module({
  imports: [WalletModule, ExchangeRateModule, ProvidersModule],
  controllers: [WithdrawalsController, WithdrawalApprovalsController, WithdrawalIncidentsController],
  providers: [BillingStaffGrants, RefundReviewService, WithdrawalsService, WithdrawalLedgerService, WithdrawalDispatchService, WithdrawalAuthorityClient, WithdrawalPayoutWorker],
  exports: [WithdrawalsService, WithdrawalLedgerService, WithdrawalDispatchService],
})
export class WithdrawalsModule {}
