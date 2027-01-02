import { Inject, Injectable, Logger, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { config } from '../../config/config';
import { DATABASE_TOKEN } from '../database/database.module';
import { EmailNewsController, MailchimpEventsController } from './email-news.controller';
import { copyUnsubscribes, sendWaitingChoices } from './email-news.store';
import { MailchimpError, mailchimpReady } from './mailchimp';

@Injectable()
export class EmailNewsWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EmailNewsWorker.name);
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  constructor(@Inject(DATABASE_TOKEN) private readonly db: any) {}
  onModuleInit() {
    if (config.NODE_ENV === 'test') return;
    this.timer = setInterval(() => void this.tick(), 30_000); this.timer.unref();
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try { await sendWaitingChoices(this.db); } catch { this.logger.warn('Email news choices could not be read; they stay saved and are tried again'); } finally { this.busy = false; }
  }
}

/** Turns the Settings switch off for people who unsubscribed in Mailchimp. Repeating it changes nothing, so a second replica is safe. */
@Injectable()
export class UnsubscribesSchedule {
  private readonly logger = new Logger(UnsubscribesSchedule.name);
  constructor(@Inject(DATABASE_TOKEN) private readonly db: any) {}

  /** Every 48 hours, and a day sooner when a month ends on an odd day. Looks back 30 days, so a failed run is made up by the next one. */
  @Cron('0 0 3 */2 * *', { name: 'auth.news.unsubscribes', timeZone: 'UTC' })
  async run(): Promise<void> {
    if (!mailchimpReady()) return;
    try {
      const changed = await copyUnsubscribes(this.db, new Date(Date.now() - 30 * 86_400_000));
      if (changed) this.logger.log(`Turned off news for ${changed} person(s) who unsubscribed in Mailchimp.`);
    } catch (error) { this.logger.warn(`Unsubscribes could not be read from Mailchimp (${error instanceof MailchimpError ? error.code : 'NEWS_CHECK_FAILED'}). They are read on the next run.`); }
  }
}

@Module({ controllers: [EmailNewsController, MailchimpEventsController], providers: [EmailNewsWorker, UnsubscribesSchedule] })
export class EmailNewsModule {}
