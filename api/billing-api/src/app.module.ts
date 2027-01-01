import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from './modules/database/database.module';
import { ExchangeRateModule } from './modules/exchange-rate/exchange-rate.module';
import { ProvidersModule } from './modules/providers/providers.module';
import { WalletModule } from './modules/wallet/wallet.module';
import { AccountDeletionModule } from './modules/account-deletion/account-deletion.module';
import { CardsModule } from './modules/cards/cards.module';
import { SubscriptionsModule } from './modules/subscriptions/subscriptions.module';
import { BankAccountsModule } from './modules/bank-accounts/bank-accounts.module';
import { WithdrawalsModule } from './modules/withdrawals/withdrawals.module';
import { TransactionsModule } from './modules/transactions/transactions.module';
import { WebhooksModule } from './modules/webhooks/webhooks.module';
import { EcosystemModule } from './modules/ecosystem/ecosystem.module';
import { HealthModule } from './modules/health/health.module';
import { RewardsModule } from './modules/rewards/rewards.module';
import { APP_GUARD, APP_INTERCEPTOR, Reflector } from '@nestjs/core';
import { DashboardAuthModule, ErrorMonitorCaptureInterceptor, DurableErrorMonitorSink, ErrorMonitorMetadataGuard } from '@crimfig/shared';
import { BillingAccessGuard } from './modules/security/billing-access.guard';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    DatabaseModule,
    DashboardAuthModule,
    ExchangeRateModule,
    ProvidersModule,
    WalletModule,
    CardsModule,
    AccountDeletionModule,
    SubscriptionsModule,
    BankAccountsModule,
    WithdrawalsModule,
    TransactionsModule,
    WebhooksModule,
    EcosystemModule,
    HealthModule,
    RewardsModule,
  ],
  providers: [
    {provide:DurableErrorMonitorSink,useFactory:(db:any)=>new DurableErrorMonitorSink(db,'billing-api'),inject:['DATABASE_CONNECTION']},
    {provide:APP_GUARD,useClass:ErrorMonitorMetadataGuard},
    { provide: APP_GUARD, useClass: BillingAccessGuard },
    {
      provide: APP_INTERCEPTOR,
      useFactory: (reflector: Reflector, sink:DurableErrorMonitorSink) =>
        new ErrorMonitorCaptureInterceptor('billing-api', reflector, sink),
      inject: [Reflector,DurableErrorMonitorSink],
    },
  ],
})
export class AppModule {}
