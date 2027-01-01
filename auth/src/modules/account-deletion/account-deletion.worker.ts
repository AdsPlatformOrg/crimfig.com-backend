import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { runDeletionSteps, startDeletionWorker } from '@crimfig/database/schema';
import { config } from '../../config/config';
import { AccountDeletionService } from './account-deletion.service';
import { AUTH_DELETION_STEPS } from './deletion-auth-steps';

/** Checks deadlines. Several Auth instances can run it: each case is locked while it is read and marked once. */
@Injectable()
export class AccountDeletionWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AccountDeletionWorker.name);
  private timer?: ReturnType<typeof setInterval>;
  private stop?: () => void;
  constructor(private readonly deletions: AccountDeletionService, @Inject('DATABASE') private readonly db: any) {}
  onModuleInit() {
    if (config.NODE_ENV === 'test') return;
    this.timer = setInterval(() => void this.tick(), 10 * 60_000); this.timer.unref();
    this.stop = startDeletionWorker(() => runDeletionSteps(this.db, 'auth', AUTH_DELETION_STEPS), message => this.logger.warn(message));
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); this.stop?.(); }
  async tick() {
    try { await this.deletions.remind(); } catch { this.logger.warn('Account deletion deadlines could not be checked; they are checked again in 10 minutes'); }
  }
}
