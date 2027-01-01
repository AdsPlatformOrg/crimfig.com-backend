import { Inject, Injectable, Logger, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { runDeletionSteps, startDeletionWorker } from '@crimfig/database/schema';
import { DATABASE_TOKEN, DatabaseModule } from '../database/database.module';
import { ProvidersModule } from '../providers/providers.module';
import { PaystackService } from '../providers/paystack.service';
import { billingDeletionSteps } from './deletion-billing-steps';

/** PLAN-0173. Does the Billing steps of accounts that two admins approved for deletion. It finds nothing to do until then. */
@Injectable()
export class AccountDeletionWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AccountDeletionWorker.name);
  private stop?: () => void;
  constructor(@Inject(DATABASE_TOKEN) private readonly db: any, private readonly provider: PaystackService) {}
  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    const steps = billingDeletionSteps(token => this.provider.deactivateAuthorization(token));
    this.stop = startDeletionWorker(() => runDeletionSteps(this.db, 'billing', steps), message => this.logger.warn(message));
  }
  onModuleDestroy() { this.stop?.(); }
}
@Module({ imports: [DatabaseModule, ProvidersModule], providers: [AccountDeletionWorker] })
export class AccountDeletionModule {}
