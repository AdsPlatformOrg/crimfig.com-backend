import {Injectable,Logger,OnModuleInit,OnModuleDestroy} from '@nestjs/common';
import {resolveErrorMonitorConfig} from '@crimfig/shared';
import {ErrorMonitorService} from './error-monitor.service';
/** Every 10 seconds: take the errors that Ads and Billing saved, then send the emails that are due, if emails are on. */
@Injectable()
export class ErrorMonitorWorker implements OnModuleInit,OnModuleDestroy {
  private timer?:ReturnType<typeof setInterval>;
  private busy=false;
  private readonly logger=new Logger('ErrorMonitorWorker');
  constructor(private readonly monitor:ErrorMonitorService) {}
  onModuleInit(){
    if(!resolveErrorMonitorConfig().captureEnabled)return;
    this.timer=setInterval(()=>{void this.tick();},10000);this.timer.unref();
  }
  async tick(){
    if(this.busy)return;this.busy=true;
    try{
      try{const {failed}=await this.monitor.takeSourceErrors();if(failed)this.logger.warn(`${failed} saved errors could not be added to the monitor; they will be tried again.`);}
      catch{this.logger.warn('Saved errors could not be read; they stay saved and will be tried again.');}
      try{await this.monitor.processDueOutbox();}catch{this.logger.warn('Error monitor outbox dispatch failed; pending leases will be reconciled.');}
    }finally{this.busy=false;}
  }
  onModuleDestroy(){if(this.timer)clearInterval(this.timer);this.timer=undefined;}
}
