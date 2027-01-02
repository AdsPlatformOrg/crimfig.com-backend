import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { AdClearanceService } from './ad-clearance.service';
import { RewardRefillService } from './reward-refill.service';

const TICK_MS = 5 * 60_000;
/** Releases clean earnings after their 72-hour hold. Rows are locked one by one, so a second replica or a repeat run releases nothing twice. */
@Injectable()
export class AdClearanceWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AdClearanceWorker.name);
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  constructor(private readonly clearance: AdClearanceService, @Optional() private readonly refills?: RewardRefillService) {}
  onModuleInit() { this.timer = setInterval(() => void this.tick(), TICK_MS); this.timer.unref(); }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const id of await this.clearance.dueForRelease()) {
        try { await this.clearance.releaseAutomatically(id); }
        catch { this.logger.warn('An earning could not be checked; it stays held and is tried again'); }
      }
    } catch { this.logger.warn('Held earnings could not be read; they stay held and are tried again'); }
    // Publishers are paid first. Each step stands alone, so one that fails is only tried again later.
    for (const step of ['refill', 'takeBack', 'tellReadyClaims', 'warnAdmins'] as const) {
      try { await this.refills?.[step](); } catch { this.logger.warn(`Reward pots: ${step} did not finish and is tried again`); }
    }
    this.busy = false;
  }
}
