import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ExchangeRateService } from './exchange-rate.service';

const FIRST_RUN_MS = 10_000, TICK_MS = 5 * 60_000;
/** Keeps the dollar to naira rate about an hour old at most, so withdrawals do not stop for want of a visitor. A failure is tried again on the next tick. */
@Injectable()
export class ExchangeRateWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ExchangeRateWorker.name);
  private first?: ReturnType<typeof setTimeout>;
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  constructor(private readonly rates: ExchangeRateService) {}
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
    finally { this.busy = false; }
  }
}
