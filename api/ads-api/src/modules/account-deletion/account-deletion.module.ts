import { Inject, Injectable, Logger, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { runDeletionSteps, startDeletionWorker } from '@crimfig/database/schema';
import { DATABASE_TOKEN, DatabaseModule } from '../database/database.module';
import { MediaStorageRouter } from '../uploads/media-storage-router.service';
import { UploadsModule } from '../uploads/uploads.module';
import { adsDeletionSteps } from './deletion-ads-steps';

/** PLAN-0173. Does the Ads steps of accounts that two admins approved for deletion. It finds nothing to do until then. */
@Injectable()
export class AccountDeletionWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AccountDeletionWorker.name);
  private stop?: () => void;
  constructor(@Inject(DATABASE_TOKEN) private readonly db: any, private readonly provider: MediaStorageRouter) {}
  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    const steps = adsDeletionSteps((key, places) => this.provider.removeEverywhere(key, places));
    this.stop = startDeletionWorker(() => runDeletionSteps(this.db, 'ads', steps), message => this.logger.warn(message));
  }
  onModuleDestroy() { this.stop?.(); }
}
@Module({ imports: [DatabaseModule, UploadsModule], providers: [AccountDeletionWorker] })
export class AccountDeletionModule {}
