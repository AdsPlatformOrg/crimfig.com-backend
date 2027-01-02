import {Inject,Injectable} from '@nestjs/common';
import {randomUUID} from 'crypto';
import {sql} from 'drizzle-orm';
import type {ErrorMonitorSink} from './error-monitor.interceptor';
import type {SanitizedErrorMonitorEvent} from './error-monitor.contract';
import {resolveErrorMonitorConfig} from './error-alert.config';

/** Ads and Billing save each error in the shared database. Auth takes it from there. */
@Injectable()
export class DurableErrorMonitorSink implements ErrorMonitorSink {
  constructor(@Inject('DATABASE_CONNECTION') private readonly db:any,private readonly serviceName:string){}
  async recordEvent(event:SanitizedErrorMonitorEvent){
    const {captureEnabled,environment}=resolveErrorMonitorConfig();
    if(!captureEnabled)return {recorded:false,reason:'CAPTURE_DISABLED'};
    const id=randomUUID();
    if(event.service!==this.serviceName || event.environment!==environment)throw new Error('Monitor source scope mismatch');
    await this.db.execute(sql`INSERT INTO error_monitor_source_outbox(id,service,environment,payload) VALUES (${id},${event.service},${event.environment},${JSON.stringify(event)}::jsonb)`);
    return {queued:true,sourceEventId:id};
  }
}
