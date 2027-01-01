import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { config } from '../../config/config';
import { AccountDeletionService } from './account-deletion.service';

/** Checks deadlines. Several Auth instances can run it: each case is locked while it is read and marked once. */
@Injectable()
export class AccountDeletionWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AccountDeletionWorker.name);
  private timer?: ReturnType<typeof setInterval>;
  constructor(private readonly deletions: AccountDeletionService) {}
  onModuleInit() {
    if (config.NODE_ENV === 'test') return;
    this.timer = setInterval(() => void this.tick(), 10 * 60_000); this.timer.unref();
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }
  async tick() {
    try { await this.deletions.remind(); } catch { this.logger.warn('Account deletion deadlines could not be checked; they are checked again in 10 minutes'); }
  }
}
