import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { RATE_BACKUP_AGE_MS } from './crimfig-rate';
import { CrimfigRateService } from './crimfig-rate.service';
import { ExchangeRateService } from './exchange-rate.service';

const FIRST_RUN_MS = 10_000, TICK_MS = 5 * 60_000;
/** Keeps the official rate about an hour old at most and asks for a CrimFig rate when no visitor has, so withdrawals do not stop. A failure is tried again later. */
@Injectable()
export class ExchangeRateWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ExchangeRateWorker.name);
  private first?: ReturnType<typeof setTimeout>;
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  constructor(private readonly rates: ExchangeRateService, private readonly crimfig: CrimfigRateService) {}
  onModuleInit() {
    this.first = setTimeout(() => void this.tick(), FIRST_RUN_MS); this.first.unref();
    this.timer = setInterval(() => void this.tick(), TICK_MS); this.timer.unref();
  }
  onModuleDestroy() { clearTimeout(this.first); clearInterval(this.timer); }
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const quote = await this.rates.refreshIfDue();
      if (quote) this.logger.log(`Exchange rate saved at ${quote.fetchedAt.toISOString()}`);
    } catch { this.logger.warn('Exchange rate was not refreshed; the last good rate is unchanged and it will be tried again in 5 minutes'); }
    try { await this.crimfig.refresh(RATE_BACKUP_AGE_MS); } catch { this.logger.warn('CrimFig rate was not refreshed; the last good rate is unchanged'); }
    try {
      const paused = await this.crimfig.alertIfPaused();
      if (paused) this.logger.error(`Withdrawals are paused: ${paused}`);
    } catch { this.logger.warn('CrimFig rate could not be checked for a pause'); }
    finally { this.busy = false; }
  }
}
