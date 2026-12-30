import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DATABASE_TOKEN } from '../database/database.module';
import { createComputerRegistration, type ComputerRegistration } from '../../../../billing-api/src/financial-security/computer-registration';

/** PLAN-0194. Registers approved computers. Requests are locked one by one, so a second replica is safe. */
@Injectable()
export class ApprovalComputersSchedule implements OnModuleDestroy {
  private readonly logger = new Logger(ApprovalComputersSchedule.name);
  private registration: Promise<ComputerRegistration> | null = null;
  private running = false;
  private stopped = false;
  constructor(@Inject(DATABASE_TOKEN) private readonly db: unknown) {}

  protected create(): Promise<ComputerRegistration> { return createComputerRegistration(this.db); }

  @Cron('*/15 * * * * *', { name: 'withdrawals.computers', timeZone: 'UTC' })
  async run(): Promise<void> {
    // Off until this service has the separate login that registers computers.
    if (this.stopped || this.running || !process.env.FINANCIAL_PROVISIONER_DATABASE_URL) return;
    this.running = true;
    try {
      // A failed start is tried again on the next run.
      this.registration ??= this.create().catch(error => { this.registration = null; throw error; });
      await (await this.registration).tick();
    } catch { this.logger.error('Approval computers could not be updated. Requests stay saved and are tried again.'); }
    finally { this.running = false; }
  }
  async onModuleDestroy() {
    this.stopped = true;
    await this.registration?.then(registration => registration.close()).catch(() => undefined);
  }
}
