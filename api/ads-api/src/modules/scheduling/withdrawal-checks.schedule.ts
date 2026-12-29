import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { createWithdrawalChecks, type WithdrawalChecks } from '../../../../billing-api/src/financial-security/withdrawal-checks';

type CheckName = 'evidence' | 'alerts' | 'notices';

/**
 * Runs the withdrawal checks, alerts and security notices. Each job locks its own work in the authority database, so a second replica is safe.
 * If a job stops, its evidence expires within 30 seconds and withdrawals stay held. Ad delivery is not affected.
 */
@Injectable()
export class WithdrawalChecksSchedule implements OnModuleDestroy {
  private readonly logger = new Logger(WithdrawalChecksSchedule.name);
  private readonly running = new Set<CheckName>();
  private checks: Promise<WithdrawalChecks> | null = null;
  private stopped = false;

  @Cron('*/10 * * * * *', { name: 'withdrawals.evidence', timeZone: 'UTC' })
  evidence() { return this.run('evidence'); }

  @Cron('*/5 * * * * *', { name: 'withdrawals.alerts', timeZone: 'UTC' })
  alerts() { return this.run('alerts'); }

  @Cron('*/15 * * * * *', { name: 'withdrawals.notices', timeZone: 'UTC' })
  notices() { return this.run('notices'); }

  protected create(): Promise<WithdrawalChecks> { return createWithdrawalChecks(); }

  private async run(name: CheckName): Promise<void> {
    // Off until this service has the checks' own database login.
    if (this.stopped || this.running.has(name) || !process.env.FINANCIAL_AUTHORITY_DATABASE_URL) return;
    this.running.add(name);
    try {
      // A failed start is tried again on the next run.
      this.checks ??= this.create().catch(error => { this.checks = null; throw error; });
      await (await this.checks)[name]();
    } catch { this.logger.error(`Withdrawal ${name} check failed; withdrawals stay held until it recovers.`); }
    finally { this.running.delete(name); }
  }

  async onModuleDestroy() {
    this.stopped = true;
    await this.checks?.then(checks => checks.close()).catch(() => undefined);
  }
}
