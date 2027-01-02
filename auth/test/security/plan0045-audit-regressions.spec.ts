process.env.DB_HOST ||= '127.0.0.1';process.env.DB_NAME ||= 'crimfig_test';process.env.DB_USER ||= 'postgres';process.env.DB_PASSWORD ||= 'postgres';
process.env.JWT_ACCESS_SECRET ||= 'unit-access-secret';process.env.JWT_REFRESH_SECRET ||= 'unit-refresh-secret';process.env.REDIS_URL ||= 'redis://127.0.0.1:6379';process.env.BREVO_API_KEY ||= 'unit-brevo-key';process.env.ENCRYPTION_KEY ||= '0123456789abcdef0123456789abcdef';
import {ErrorMonitorService} from '../../src/modules/error-monitor/error-monitor.service';
import {ErrorMonitorWorker} from '../../src/modules/error-monitor/error-monitor.worker';
import {ErrorMonitorIngestionController} from '../../src/modules/error-monitor/error-monitor.controller';
import {PgDialect} from 'drizzle-orm/pg-core';
const env={RAILWAY_ENVIRONMENT_NAME:'production'};
describe('PLAN-0045 monitor wiring and outbox regressions — failures first',()=>{
  it('browser reports cannot impersonate backend service identities or reach persistence',async()=>{
    const monitor:any={ingestRawEvent:jest.fn()};const controller=new ErrorMonitorIngestionController(monitor);
    for(const service of ['ads-api','billing-api','auth-api','unregistered-web'])await expect(controller.ingestBrowserEvent({user:{sub:'owner'}},{service,route:'/campaigns'})).rejects.toThrow('registered browser');
    expect(monitor.ingestRawEvent).not.toHaveBeenCalled();
  });
  it('emails switched off prevents leasing or sending even for already queued work',async()=>{
    for(const rows of [[],[{emailsOn:false}]]){
      const q:any={from:()=>q,limit:async()=>rows};const db:any={select:()=>q,update:jest.fn()},email:any={sendErrorAlertEmail:jest.fn()};
      await expect(new ErrorMonitorService(db,email).processDueOutbox(new Date(),10,env)).resolves.toEqual({processedCount:0,results:[]});
      expect(db.update).not.toHaveBeenCalled();expect(email.sendErrorAlertEmail).not.toHaveBeenCalled();
    }
  });
  it('a lost outbox lease cannot send an email or mark success',async()=>{
    const item={emailsOn:true,id:'outbox',attempts:0,maxAttempts:4};
    const q:any={from:()=>q,where:()=>q,orderBy:()=>q,limit:async()=>[item]};
    const db:any={select:()=>q,update:()=>({set:()=>({where:()=>({returning:async()=>[]})})})};
    const email:any={sendErrorAlertEmail:jest.fn()};const service=new ErrorMonitorService(db,email);
    expect((await service.processDueOutbox(new Date(),10,env)).processedCount).toBe(0);expect(email.sendErrorAlertEmail).not.toHaveBeenCalled();
  });
  it('a worker that loses its lease while awaiting the provider cannot overwrite the new owner or mark a group sent',async()=>{
    let reads=0;const groups:any[]=[];
    const item={emailsOn:true,id:'outbox',groupId:'group',kind:'initial',attempts:0,maxAttempts:4,recipients:['unit@example.com'],subject:'Safe',htmlBody:'Safe'};
    const q:any={from:()=>q,where:()=>q,orderBy:()=>q,limit:async()=>[item]};
    const db:any={select:()=>q,update:(table:any)=>({set:()=>{if(table[Symbol.for('drizzle:Name')]==='error_monitor_groups')groups.push('updated');return {where:()=>({returning:async()=>reads++===0?[{...item,attempts:1}]:[]})};}})};
    const email:any={sendErrorAlertEmail:jest.fn(async()=>({accepted:true,providerMessageId:'accepted-after-lease-loss'}))};
    const result=await new ErrorMonitorService(db,email).processDueOutbox(new Date(),10,env);
    expect(result.processedCount).toBe(0);expect(groups).toHaveLength(0);
  });
  it('worker does nothing in development and tests',()=>{
    jest.useFakeTimers();try{
      const service:any={takeSourceErrors:jest.fn(),processDueOutbox:jest.fn()};const worker=new ErrorMonitorWorker(service);
      worker.onModuleInit();jest.advanceTimersByTime(60000);expect(service.takeSourceErrors).not.toHaveBeenCalled();expect(service.processDueOutbox).not.toHaveBeenCalled();worker.onModuleDestroy();
    }finally{jest.useRealTimers();}
  });
  it('reclaims expired processing work with bounded attempts and records provider acceptance',async()=>{
    const predicates:any[]=[],patches:any[]=[];
    const item={emailsOn:true,id:'outbox',groupId:'group',kind:'initial',status:'processing',attempts:1,maxAttempts:4,recipients:['unit@example.com'],subject:'Failure',htmlBody:'Safe',textBody:'Safe'};
    const q:any={from:()=>q,where:(p:any)=>{predicates.push(p);return q;},orderBy:()=>q,limit:async()=>[item]};
    let first=true;
    const db:any={select:()=>q,update:()=>({set:(patch:any)=>{patches.push(patch);return {where:(p:any)=>{predicates.push(p);const res:any={returning:async()=>first?(first=false,[{...item,attempts:2}]):[{id:item.id}]};res.then=(resolve:any)=>Promise.resolve().then(resolve);return res;}};}})};
    const email:any={sendErrorAlertEmail:jest.fn(async()=>({accepted:true,providerMessageId:'provider-message'}))};
    const result=await new ErrorMonitorService(db,email).processDueOutbox(new Date(),10,env);
    expect(result.processedCount).toBe(1);expect(patches.some(p=>p.status==='provider_accepted'&&p.attempts===2)).toBe(true);
    const sql=new PgDialect().sqlToQuery(predicates[0]);expect(sql.params).toContain('processing');expect(sql.sql).toContain('attempts');expect(sql.sql).toContain('lease_expires_at');
  });
  it('worker prevents overlapping dispatches and clears its timer on shutdown',async()=>{
    jest.useFakeTimers();const previous={...process.env};let complete!:()=>void;
    try{Object.assign(process.env,env);
      const pending=new Promise<void>(r=>{complete=r;});const service:any={takeSourceErrors:jest.fn(()=>pending.then(()=>({taken:0,failed:0}))),processDueOutbox:jest.fn(async()=>undefined)};const worker=new ErrorMonitorWorker(service);
      worker.onModuleInit();jest.advanceTimersByTime(60000);expect(service.takeSourceErrors).toHaveBeenCalledTimes(1);
      complete();worker.onModuleDestroy();jest.advanceTimersByTime(60000);expect(service.takeSourceErrors).toHaveBeenCalledTimes(1);
    }finally{complete?.();process.env=previous;jest.useRealTimers();}
  });
});
