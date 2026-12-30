import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { DATABASE_TOKEN } from '../database/database.module';
import { confirmInstalledSlots } from '../publisher-inventory/confirm-installed-slots';

/** PLAN-0216. Confirms ad slots that are already showing ads. Slots are locked one by one, so a second replica is safe. */
@Injectable()
export class InstalledSlotsSchedule implements OnModuleDestroy {
  private readonly logger = new Logger(InstalledSlotsSchedule.name);
  private running = false;
  private stopped = false;
  constructor(@Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<typeof schema>) {}

  @Cron('30 */5 * * * *', { name: 'ads.slots.confirm', timeZone: 'UTC' })
  async run(): Promise<void> {
    if (this.stopped || this.running) return;
    this.running = true;
    try {
      const { confirmed, failed } = await confirmInstalledSlots(this.db);
      if (confirmed) this.logger.log(`Confirmed ${confirmed} ad slot(s) that are showing ads.`);
      if (failed) this.logger.warn(`${failed} ad slot(s) could not be confirmed. They are tried again on the next run.`);
    } catch { this.logger.error('Ad slots could not be confirmed. They are tried again on the next run.'); }
    finally { this.running = false; }
  }
  onModuleDestroy() { this.stopped = true; }
}
