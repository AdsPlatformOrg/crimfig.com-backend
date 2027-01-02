import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { randomUUID } from 'crypto';
import { Test } from '@nestjs/testing';
import { ValidationPipe } from '@nestjs/common';
import { PassportModule } from '@nestjs/passport';
import { JwtService } from '@nestjs/jwt';
import { ThrottlerModule } from '@nestjs/throttler';
jest.mock('../../src/config/config',()=>({config:{JWT:{ACCESS_SECRET:'support-test-secret'},APP:{AUTH_WEB_URL:'https://auth.example.test'},EMAIL:{},SUPPORT:{OUTBOX_WORKER_ENABLED:false}}}));
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateSupportDto } from '../../src/modules/support/support.dto';
import { JwtStrategy } from '../../src/strategies/jwt.strategy';
import { SupportService } from '../../src/modules/support/support.service';
import { SupportController } from '../../src/modules/support/support.controller';
import { AuthStaffGrants } from '../../src/security/auth-staff-grants';
import { DATABASE_TOKEN } from '../../src/modules/database/database.module';
import { EmailService } from '../../src/modules/email/email.service';
const run=process.env.PLAN0009_PG_URL?describe:describe.skip;
run('PLAN0140 real PostgreSQL and authenticated HTTP support',()=>{
 let pool:Pool,service:SupportService,app:any,origin:string,owner:string,other:string,staff:string,staff2:string,unverified:string;
 const mail={buildSupportEmailContent:EmailService.prototype.buildSupportEmailContent,sendSupportEmail:jest.fn().mockResolvedValue({accepted:true})};const jwt=new JwtService({secret:'support-test-secret'});
 const grants={rolesFor:(id:string)=>id===staff||id===staff2?['support_agent']:[],accountsWith:async()=>[staff,staff2]};
 const call=async(user:string|undefined,path:string,method='GET',body?:any)=>fetch(origin+'/auth/support/'+path,{method,headers:{...(user?{Authorization:'Bearer '+jwt.sign({sub:user,type:'access'})}:{}),'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
 const createBody=()=>({requestId:randomUUID(),category:'technical',subject:'Need help',body:'Please help with this issue.'});
 beforeAll(async()=>{
  const u=new URL(process.env.PLAN0009_PG_URL!);if(u.hostname!=='127.0.0.1'||u.port!=='25440'||u.pathname!=='/plan0009_test'||u.username!=='plan0009test')throw Error('Refusing non-disposable database');
  pool=new Pool({connectionString:u.href,max:12,connectionTimeoutMillis:3000});await pool.query('CREATE TABLE users(id uuid PRIMARY KEY,email text,is_email_verified boolean,status text);CREATE TABLE individual_profiles(user_id uuid PRIMARY KEY,full_name text,display_name text);CREATE TABLE ads_campaigns(id uuid,advertiser_id uuid,title text);CREATE TABLE ads_promoters(id uuid,user_id uuid);CREATE TABLE ads_promoter_websites(id uuid,promoter_id uuid,domain text);CREATE TABLE adstation_slots(id uuid,promoter_id uuid,name text);CREATE TABLE billing_transactions(id uuid,user_id uuid,reference text)');
  await pool.query(readFileSync(resolve(__dirname,'../../../database/migrations/0050_support_center.sql'),'utf8'));
  await pool.query(readFileSync(resolve(__dirname,'../../../database/migrations/0058_support_staff_message_reads.sql'),'utf8'));
  // Real Nest controller, pipes, Passport JWT guard, staff policy, service and PostgreSQL. Only mail is fake.
  const module=await Test.createTestingModule({imports:[PassportModule.register({defaultStrategy:'jwt'}),ThrottlerModule.forRoot([{name:'medium',ttl:60000,limit:1000}])],controllers:[SupportController],providers:[SupportService,JwtStrategy,{provide:DATABASE_TOKEN,useValue:drizzle(pool)},{provide:AuthStaffGrants,useValue:grants},{provide:EmailService,useValue:mail}]}).compile();
  app=module.createNestApplication();app.useGlobalPipes(new ValidationPipe({whitelist:true,forbidNonWhitelisted:true,transform:true}));await app.listen(0,'127.0.0.1');origin=await app.getUrl();service=module.get(SupportService);
 });
 beforeEach(async()=>{await pool.query('TRUNCATE support_notification_outbox,support_ticket_audit,support_messages,support_tickets,individual_profiles,users CASCADE');owner=randomUUID();other=randomUUID();staff=randomUUID();staff2=randomUUID();unverified=randomUUID();for(const id of [owner,other,staff,staff2,unverified])await pool.query('INSERT INTO users VALUES($1,$2,$3,$4)',[id,id+'@example.test',id!==unverified,id===unverified?'PENDING_VERIFICATION':'ACTIVE']);await pool.query("INSERT INTO individual_profiles VALUES($1,'Ada Obi',NULL),($2,'Full Name','Sam')",[owner,staff]);mail.sendSupportEmail.mockReset().mockResolvedValue({accepted:true});});
 afterAll(async()=>{await app?.close();await pool?.end();});
 test('staff unread count excludes notes and marks only displayed customer messages once', async () => {
  const ticket = await service.create(owner, createBody());
  await service.reply(staff, ticket.id, { requestId: randomUUID(), body: 'Internal note' }, true, true);
  const displayed = (await service.detail(staff, ticket.id, true)).messages;
  await service.reply(owner, ticket.id, { requestId: randomUUID(), body: 'Arrived after opening' });
  const count = async () => (await (await call(staff, 'admin/unread')).json() as { data: { count: number } }).data.count;
  expect(await count()).toBe(2);
  const route = 'admin/tickets/' + ticket.id + '/read';
  const receipt = { messageIds: displayed.map((message: { id: string }) => message.id) };
  expect((await call(owner, 'admin/unread')).status).toBe(403);
  expect((await call(owner, route, 'POST', receipt)).status).toBe(403);
  expect((await call(staff, route, 'POST', receipt)).status).toBe(201);
  expect((await call(staff, route, 'POST', receipt)).status).toBe(201);
  expect(await count()).toBe(1);
  expect((await pool.query('SELECT 1 FROM support_staff_message_reads')).rowCount).toBe(1);
 });
 test('unauthenticated, invalid input and ungranted access fail without writes',async()=>{
  expect((await call(undefined,'tickets','POST',createBody())).status).toBe(401);expect((await call(owner,'tickets','POST',{...createBody(),userId:other})).status).toBe(400);expect((await call(owner,'admin/tickets')).status).toBe(403);expect((await pool.query('SELECT * FROM support_tickets')).rowCount).toBe(0);
 });
 test('known UUID stays owner scoped, notes never enter user responses, replies persist',async()=>{
  const t=await service.create(owner,createBody());expect((await call(other,'tickets/'+t.id)).status).toBe(404);expect((await call(other,'tickets/'+t.id+'/replies','POST',{requestId:randomUUID(),body:'wrong owner'})).status).toBe(404);expect(await service.list(other,{})).toEqual([]);
  await service.reply(staff,t.id,{requestId:randomUUID(),body:'private staff note'},true,true);await service.reply(staff,t.id,{requestId:randomUUID(),body:'public answer'},true,false);
  const detail:any=await (await call(owner,'tickets/'+t.id)).json();expect(JSON.stringify(detail)).not.toContain('private staff note');expect(detail.data.audit).toBeUndefined();expect(detail.data.messages).toHaveLength(2);expect(detail.data.messages[1].body).toBe('public answer');
  expect((await service.detail(staff,t.id,true)).messages).toHaveLength(3);await service.reply(owner,t.id,{requestId:randomUUID(),body:'Thank you'});expect((await service.detail(owner,t.id)).status).toBe('in_progress');
 });
 test('concurrent replay creates one ticket, message and two jobs; conflicting replay rejected',async()=>{
  const dto=createBody();const results=await Promise.all(Array.from({length:6},()=>service.create(owner,dto)));expect(new Set(results.map(t=>t.id)).size).toBe(1);expect((await pool.query('SELECT * FROM support_messages')).rowCount).toBe(1);expect((await pool.query('SELECT * FROM support_notification_outbox')).rowCount).toBe(2);await expect(service.create(owner,{...dto,body:'Different content'})).rejects.toThrow();
  const more=await Promise.all(Array.from({length:4},()=>service.create(owner,createBody())));expect(new Set(more.map(t=>t.ticket_number)).size).toBe(4);
 });
 test('reply replay, status transitions, assignment and audit remain atomic',async()=>{
  const t=await service.create(owner,createBody());const reply={requestId:randomUUID(),body:'More context'};await Promise.all([service.reply(owner,t.id,reply),service.reply(owner,t.id,reply)]);expect((await service.detail(owner,t.id)).messages).toHaveLength(2);
  await expect(service.update(staff,t.id,{assignedTo:other})).rejects.toThrow();await service.update(staff,t.id,{assignedTo:staff,status:'closed'});await expect(service.reply(owner,t.id,{requestId:randomUUID(),body:'closed reply'})).rejects.toThrow();await service.update(staff,t.id,{status:'in_progress'});expect((await service.detail(staff,t.id,true)).audit?.length).toBeGreaterThan(2);
 });
 test('first-message failure rolls back ticket, audit and notification jobs',async()=>{
  await pool.query("CREATE FUNCTION reject_support_message() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture failure'; END $$; CREATE TRIGGER reject_support_message BEFORE INSERT ON support_messages FOR EACH ROW EXECUTE FUNCTION reject_support_message()");
  try{await expect(service.create(owner,createBody())).rejects.toThrow();expect((await pool.query('SELECT * FROM support_tickets')).rowCount).toBe(0);expect((await pool.query('SELECT * FROM support_notification_outbox')).rowCount).toBe(0);}finally{await pool.query('DROP TRIGGER reject_support_message ON support_messages; DROP FUNCTION reject_support_message()');}
 });
 test('fake mail proves independent routing, retry and concurrent job leasing',async()=>{
  const t=await service.create(owner,createBody());mail.sendSupportEmail.mockResolvedValueOnce({accepted:false});await Promise.all([service.dispatch(),service.dispatch()]);expect(mail.sendSupportEmail).toHaveBeenCalledTimes(2);const sent=mail.sendSupportEmail.mock.calls.map(c=>c[0]);expect(sent.find(x=>x.to===owner+'@example.test').bcc).toBeUndefined();expect(sent.find(x=>x.to==='support@crimfig.com').bcc).toBe('jedaccthree@gmail.com');expect(sent.every(x=>!x.textContent.includes('Please help with this issue'))).toBe(true);
  expect((await pool.query("SELECT * FROM support_notification_outbox WHERE status='pending'")).rowCount).toBe(1);await pool.query("UPDATE support_notification_outbox SET next_attempt_at=now() WHERE status='pending'");await service.dispatch();expect((await pool.query("SELECT * FROM support_notification_outbox WHERE status='delivered'")).rowCount).toBe(2);expect((await pool.query('SELECT * FROM support_tickets')).rowCount).toBe(1);
  await service.reply(staff,t.id,{requestId:randomUUID(),body:'Ready to review'},true);await service.dispatch();expect(mail.sendSupportEmail.mock.calls.at(-1)?.[0].to).toBe(owner+'@example.test');expect(mail.sendSupportEmail.mock.calls.at(-1)?.[0].bcc).toBeUndefined();
 });
 const post=async(user:string|undefined,path:string,body:any={})=>{const r=await call(user,path,'POST',body);return {status:r.status,body:await r.json() as any};};
 const jobs=async(ticket:string)=>(await pool.query('SELECT kind FROM support_notification_outbox WHERE ticket_id=$1 ORDER BY kind',[ticket])).rows.map(r=>r.kind);
 const newest=async(ticket:string)=>(await service.detail(staff,ticket,true)).messages.filter((m:any)=>!m.is_staff_reply&&!m.is_internal_note).at(-1).id;
 const replyBody=(body:string)=>({requestId:randomUUID(),body});
 test('PLAN0228 refuses new routes to signed-out people, customers and other owners without changes',async()=>{
  const t=await service.create(owner,createBody());
  for(const [path,body] of [['tickets/'+t.id+'/solved',{}],['admin/tickets/search',{text:'help'}]] as const) expect((await post(undefined,path,body)).status).toBe(401);
  expect((await call(undefined,'admin/staff')).status).toBe(401);
  expect((await call(owner,'admin/staff')).status).toBe(403);expect((await post(owner,'admin/tickets/search',{text:'help'})).status).toBe(403);
  expect((await post(other,'tickets/'+t.id+'/solved')).status).toBe(404);
  expect((await post(owner,'tickets/'+t.id+'/replies',{...replyBody('x'),solve:true})).status).toBe(400);
  expect((await post(staff,'admin/tickets/'+t.id+'/replies',{...replyBody('note'),internal:true,solve:true,lastSeenMessageId:await newest(t.id)})).status).toBe(400);
  expect((await post(staff,'admin/tickets/'+t.id+'/replies',{...replyBody('no message id'),internal:false,solve:true})).status).toBe(400);
  expect((await service.detail(owner,t.id)).status).toBe('open');expect((await service.detail(owner,t.id)).messages).toHaveLength(1);
 });
 test('PLAN0228 an unconfirmed email can write three times, races included, and is never emailed',async()=>{
  const first=(await post(unverified,'tickets',createBody())).body.data;expect(first.email_updates).toBe(false);
  const all=await Promise.all(Array.from({length:5},()=>post(unverified,'tickets',createBody())));expect(all.filter(r=>r.status===201)).toHaveLength(2);
  const refused=all.filter(r=>r.status===409);expect(refused).toHaveLength(3);expect(refused[0].body.code).toBe('SUPPORT_LIMIT');
  expect((await post(unverified,'tickets/'+first.id+'/solved')).status).toBe(201);expect((await post(unverified,'tickets',createBody())).status).toBe(409);
  await service.reply(staff,first.id,{requestId:randomUUID(),body:'Our answer'},true);expect(await jobs(first.id)).toEqual(['staff']);
  await service.dispatch();expect(mail.sendSupportEmail).toHaveBeenCalledTimes(3);expect(mail.sendSupportEmail.mock.calls.every(c=>c[0].to==='support@crimfig.com')).toBe(true);
  await pool.query("UPDATE users SET is_email_verified=true,status='ACTIVE' WHERE id=$1",[unverified]);expect((await post(unverified,'tickets',createBody())).body.data.email_updates).toBe(true);
  await service.reply(staff,first.id,{requestId:randomUUID(),body:'Second answer'},true);expect(await jobs(first.id)).toEqual(['reply','staff']);
 });
 test('PLAN0228 a suspended account cannot write',async()=>{await pool.query("UPDATE users SET status='SUSPENDED' WHERE id=$1",[owner]);expect((await post(owner,'tickets',createBody())).status).toBe(401);await expect(service.create(owner,createBody())).rejects.toThrow();});
 test('PLAN0228 the customer can solve and reopen, but a request staff closed stays closed',async()=>{
  const t=await service.create(owner,createBody());await post(owner,'tickets/'+t.id+'/solved');await post(owner,'tickets/'+t.id+'/solved');
  let d=await service.detail(staff,t.id,true);expect(d.status).toBe('resolved');expect(d.audit.filter((a:any)=>a.action==='solved_by_customer')).toHaveLength(1);expect(d.audit.at(-1).actor_name).toBe('Ada Obi');
  expect((await post(owner,'tickets/'+t.id+'/replies',replyBody('Still broken'))).status).toBe(201);d=await service.detail(staff,t.id,true);expect(d.status).toBe('in_progress');expect(d.resolved_at).toBeNull();
  await service.update(staff,t.id,{status:'closed'});const r=await post(owner,'tickets/'+t.id+'/replies',replyBody('Again'));expect(r.status).toBe(409);expect(r.body.code).toBe('SUPPORT_CLOSED');
  await post(owner,'tickets/'+t.id+'/solved');expect((await service.detail(owner,t.id)).status).toBe('closed');
 });
 test('PLAN0228 send and solve saves both once, and never buries a newer message',async()=>{
  const t=await service.create(owner,createBody());const seen=await newest(t.id);await service.reply(owner,t.id,replyBody('One more thing'));
  const late=await post(staff,'admin/tickets/'+t.id+'/replies',{...replyBody('Fixed'),internal:false,solve:true,lastSeenMessageId:seen});expect(late.body.code).toBe('SUPPORT_NEW_MESSAGE');expect((await service.detail(owner,t.id)).messages).toHaveLength(2);
  const body={...replyBody('Fixed'),internal:false,solve:true,lastSeenMessageId:await newest(t.id)};const both=await Promise.all([post(staff,'admin/tickets/'+t.id+'/replies',body),post(staff,'admin/tickets/'+t.id+'/replies',body)]);
  expect(both.map(r=>r.status)).toEqual([201,201]);const d=await service.detail(owner,t.id);expect(d.status).toBe('resolved');expect(d.messages).toHaveLength(3);expect((await jobs(t.id)).filter(k=>k==='reply')).toHaveLength(1);
 });
 test('PLAN0228 longest wait first, and a private note changes nothing',async()=>{
  const make=async(hours:number,by=owner)=>{const t=await service.create(by,createBody());await pool.query("UPDATE support_messages SET created_at=now()-$2*interval '1 hour' WHERE ticket_id=$1",[t.id,hours]);await pool.query("UPDATE support_tickets SET last_message_at=now()-$2*interval '1 hour',updated_at=now()-$2*interval '1 hour' WHERE id=$1",[t.id,hours]);return t.id;};
  const old=await make(9),mid=await make(5),fresh=await make(1),replied=await make(20);await service.reply(staff,replied,{requestId:randomUUID(),body:'Answer'},true);
  await service.reply(owner,old,replyBody('Hello?'));const order=async(queue?:string)=>(await service.list(staff,{queue},true)).map((t:any)=>t.id);
  expect(await order('needs_reply')).toEqual([old,mid,fresh]);expect(await order()).toEqual([old,mid,fresh,replied]);expect(await order('waiting')).toEqual([replied]);
  const before=(await service.detail(owner,mid)).updated_at;await service.reply(staff,mid,{requestId:randomUUID(),body:'note'},true,true);expect(await order('needs_reply')).toEqual([old,mid,fresh]);expect((await service.detail(owner,mid)).updated_at).toEqual(before);
 });
 test('PLAN0228 take, give to someone else, names and search stay with staff',async()=>{
  const t=await service.create(owner,{...createBody(),subject:'Ad slot 100% empty'});await service.create(other,createBody());
  const patch=async(user:string,body:any)=>{const r=await call(user,'admin/tickets/'+t.id,'PATCH',body);return {status:r.status,body:await r.json() as any};};
  expect((await patch(owner,{take:true})).status).toBe(403);expect((await patch(staff,{take:true})).status).toBe(200);expect((await patch(staff2,{take:true})).body.code).toBe('SUPPORT_TAKEN');expect((await patch(staff,{take:true,unassign:true})).status).toBe(400);
  const mine:any=(await (await call(staff,'admin/tickets?queue=mine')).json() as any).data;expect(mine).toHaveLength(1);expect(mine[0]).toMatchObject({customer_name:'Ada Obi',assigned_name:'Sam',customer_email:owner[0]+'•••@example.test'});
  expect((await patch(staff,{assignedTo:staff2})).status).toBe(200);expect((await (await call(staff,'admin/tickets?queue=mine')).json() as any).data).toEqual([]);
  const people:any=(await (await call(staff,'admin/staff')).json() as any).data;expect(people).toHaveLength(2);expect(people.map((p:any)=>p.name)).toContain('Sam');expect(JSON.stringify(people)).not.toContain(staff2+'@example.test');
  const find=async(text:string)=>{const r=await post(staff,'admin/tickets/search',{text});expect(r.status).toBe(200);return r.body.data.map((x:any)=>x.id);};
  for(const text of [t.ticket_number,t.ticket_number.slice(1),owner.toUpperCase()+'@example.test','SLOT ad','100%']) expect(await find(text)).toEqual([t.id]);
  for(const text of ['%','_','nothing like this',"' OR 1=1 --",'@example.test']) expect((await find(text)).filter((id:string)=>text!=='%'||id!==t.id)).toEqual([]);
  expect((await post(staff,'admin/tickets/search',{text:'   '})).status).toBe(400);
  const seen=JSON.stringify([(await (await call(owner,'tickets')).json()),(await (await call(owner,'tickets/'+t.id)).json())]);for(const secret of [staff,staff2,'Sam','assigned','priority','customer_email','audit','sender_name']) expect(seen).not.toContain(secret);
 });
 test('PLAN0228 a message carries the item it is about, only when the person owns it',async()=>{
  const items:Record<string,string>={campaign:'Rainy sale',website:'shop.example.test',slot:'Header',transaction:'ref_123'};const ids=Object.fromEntries(Object.keys(items).map(kind=>[kind,randomUUID()]));const publisher=randomUUID();
  await pool.query('INSERT INTO ads_promoters VALUES($1,$2)',[publisher,owner]);await pool.query('INSERT INTO ads_campaigns VALUES($1,$2,$3)',[ids.campaign,owner,items.campaign]);
  await pool.query('INSERT INTO ads_promoter_websites VALUES($1,$2,$3)',[ids.website,publisher,items.website]);await pool.query('INSERT INTO adstation_slots VALUES($1,$2,$3)',[ids.slot,publisher,items.slot]);await pool.query('INSERT INTO billing_transactions VALUES($1,$2,$3)',[ids.transaction,owner,items.transaction]);
  const read=async(user:string,path:string)=>((await (await call(user,path)).json()) as any).data;
  for(const [kind,name] of Object.entries(items)){
   const about=kind+':'+ids[kind];const mine=await service.create(owner,{...createBody(),app:'billing',about});
   expect((await read(owner,'tickets/'+mine.id)).about).toEqual({kind,name});expect((await read(staff,'admin/tickets/'+mine.id)).about).toEqual({kind,name});
   const theirs=await service.create(other,{...createBody(),about});
   const seen=await read(other,'tickets/'+theirs.id);expect(seen.about).toBeNull();expect(JSON.stringify(seen)).not.toContain(name);expect(JSON.stringify(seen)).not.toContain('owner_id');
   expect((await pool.query('SELECT app,related_entity_ref FROM support_tickets WHERE id=ANY($1) ORDER BY app',[[mine.id,theirs.id]])).rows).toEqual([{app:'ads',related_entity_ref:null},{app:'billing',related_entity_ref:about}]);
  }
  const wrong=async(extra:any)=>(await validate(plainToInstance(CreateSupportDto,{...createBody(),...extra}))).length;
  for(const bad of [{about:'campaign:1'},{about:'user:'+owner},{about:'campaign:'+ids.campaign+"' OR 1=1"},{app:'shop'}]) expect(await wrong(bad)).toBe(1);
  expect(await wrong({app:'ads',about:'slot:'+ids.slot})).toBe(0);expect(await wrong({})).toBe(0);
  // A lost answer can be sent again, and the same key never covers a different item.
  const body={...createBody(),about:'campaign:'+ids.campaign};const first=await service.create(owner,body);expect((await service.create(owner,body)).id).toBe(first.id);
  await expect(service.create(owner,{...body,about:'slot:'+ids.slot})).rejects.toMatchObject({status:409});
  // Once the item is gone, the message still opens.
  await pool.query('DELETE FROM ads_campaigns');expect((await read(owner,'tickets/'+first.id)).about).toBeNull();
 });
});
