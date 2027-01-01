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
import { AdminSecurityController } from './admin-security.controller';
import { AdminSecurityService } from './admin-security.service';
import { CardReturnApprovalsController, CardReturnsController } from './card-returns.controller';
import { CardReturnsService } from './card-returns.service';
import { WithdrawalHoldsService } from './withdrawal-holds.service';

@Module({
  imports: [WalletModule, ExchangeRateModule, ProvidersModule],
  controllers: [WithdrawalsController, WithdrawalApprovalsController, WithdrawalIncidentsController, AdminSecurityController, CardReturnsController, CardReturnApprovalsController],
  providers: [BillingStaffGrants, WithdrawalsService, WithdrawalLedgerService, WithdrawalDispatchService, WithdrawalAuthorityClient, WithdrawalPayoutWorker, AdminSecurityService, CardReturnsService, WithdrawalHoldsService],
  exports: [WithdrawalsService, WithdrawalLedgerService, WithdrawalDispatchService, CardReturnsService, WithdrawalHoldsService],
})
export class WithdrawalsModule {}
