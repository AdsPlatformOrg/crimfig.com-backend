import { Inject, Injectable, Logger, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { config } from '../../config/config';
import { DATABASE_TOKEN } from '../database/database.module';
import { EmailNewsController, MailchimpEventsController } from './email-news.controller';
import { sendWaitingChoices } from './email-news.store';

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

@Module({ controllers: [EmailNewsController, MailchimpEventsController], providers: [EmailNewsWorker] })
export class EmailNewsModule {}
