import { Injectable, Inject, NotFoundException, ForbiddenException, ConflictException, BadRequestException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { createHash, randomUUID } from 'crypto';
import { DATABASE_TOKEN } from '../database/database.module';
import { AuthStaffGrants } from '../../security/auth-staff-grants';
import { EmailService } from '../email/email.service';
import { CreateSupportDto, ReplySupportDto, UpdateSupportDto, SupportQueryDto } from './support.dto';
import { SUPPORT_ROLES, SUPPORT_STAFF_MAIL, UNCONFIRMED_LIMIT, checkSupportTransition, maskEmail, ticketReference } from './support-policy';
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ticketColumns = sql`t.id,t.ticket_number,t.category,t.subject,t.status,t.last_message_at,t.resolved_at,t.created_at,t.updated_at`;
const nameOf = (profile: string) => sql.raw(`coalesce(nullif(trim(${profile}.display_name),''),nullif(trim(${profile}.full_name),''))`);
/** The first customer message we have not answered. Empty when it is the customer's turn. */
const waitingSince = sql`CASE WHEN t.status IN ('open','in_progress') THEN coalesce((SELECT min(m.created_at) FROM support_messages m WHERE m.ticket_id=t.id AND NOT m.is_staff_reply AND NOT m.is_internal_note
 AND m.created_at>coalesce((SELECT max(r.created_at) FROM support_messages r WHERE r.ticket_id=t.id AND r.is_staff_reply AND NOT r.is_internal_note),'-infinity')),t.last_message_at) END`;
const staffColumns = sql`${ticketColumns},t.priority,t.assigned_to_staff_id,${nameOf('ap')} AS assigned_name,${nameOf('cp')} AS customer_name,u.email AS customer_email,u.is_email_verified AS email_updates,${waitingSince} AS waiting_since`;
const staffTables = sql`support_tickets t JOIN users u ON u.id=t.user_id LEFT JOIN individual_profiles cp ON cp.user_id=t.user_id LEFT JOIN individual_profiles ap ON ap.user_id=t.assigned_to_staff_id`;
/** Finds the item only if this person owns it. */
const ownedItem: Record<string, ((id: string, userId: string) => ReturnType<typeof sql>) | undefined> = {
 campaign: (id, userId) => sql`SELECT title AS name FROM ads_campaigns WHERE id=${id}::uuid AND advertiser_id=${userId}::uuid`,
 website: (id, userId) => sql`SELECT w.domain AS name FROM ads_promoter_websites w JOIN ads_promoters p ON p.id=w.promoter_id WHERE w.id=${id}::uuid AND p.user_id=${userId}::uuid`,
 slot: (id, userId) => sql`SELECT s.name FROM adstation_slots s JOIN ads_promoters p ON p.id=s.promoter_id WHERE s.id=${id}::uuid AND p.user_id=${userId}::uuid`,
 transaction: (id, userId) => sql`SELECT coalesce(reference,'') AS name FROM billing_transactions WHERE id=${id}::uuid AND user_id=${userId}::uuid`,
};
const forStaff = (ticket: any) => ({ ...ticket, customer_email: maskEmail(ticket.customer_email) });
@Injectable()
export class SupportService {
 constructor(@Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<typeof schema>, private readonly grants: AuthStaffGrants, private readonly email: EmailService) {}
 async requireStaff(userId: string, conn:any=this.db) {
  if (!(await this.grants.rolesFor(userId,conn)).some(role => role === 'super_admin' || role === 'platform_admin' || role === 'support_agent')) throw new ForbiddenException('Platform Support authorization required');
 }
 private async transaction<T>(run: (tx: any) => Promise<T>): Promise<T> {
  return this.db.transaction(async tx => { await tx.execute(sql`SET LOCAL lock_timeout = '3s'`); await tx.execute(sql`SET LOCAL statement_timeout = '8s'`); return run(tx); });
 }
 private async lock(tx: any, id: string, userId: string, staff: boolean) {
  if(staff) await this.requireStaff(userId,tx);
  const result = await tx.execute(sql`SELECT id,user_id,status,assigned_to_staff_id FROM support_tickets WHERE id=${id}::uuid AND (${staff} OR user_id=${userId}::uuid) FOR UPDATE`);
  if (!result.rows[0]) throw new NotFoundException('Request not found'); return result.rows[0];
 }
 private async about(conn: any, item: string | null, userId: string): Promise<{kind: string; name: string} | null> {
  const [kind,id]=(item??'').split(':'); const find=ownedItem[kind];
  const row=find ? (await conn.execute(find(id,userId))).rows[0] : null;
  return row ? {kind,name:row.name} : null;
 }
 async create(userId: string, dto: CreateSupportDto) {
  if (!dto.subject.trim() || dto.body.trim().length < 10) throw new BadRequestException('Enter a subject and description');
  const fingerprint=hash([dto.category,dto.subject,dto.body,...(dto.about?[dto.about]:[])]);
  return this.transaction(async tx => {
   // One message at a time for each person, so the limit below cannot be raced.
   const owner=(await tx.execute(sql`SELECT is_email_verified FROM users WHERE id=${userId}::uuid AND status IN ('ACTIVE','PENDING_VERIFICATION') FOR NO KEY UPDATE`)).rows[0];
   if(!owner) throw new ForbiddenException('An available account is required');
   const email_updates=owner.is_email_verified===true;
   const old=await tx.execute(sql`SELECT id,ticket_number,request_hash FROM support_tickets WHERE user_id=${userId}::uuid AND request_id=${dto.requestId}::uuid`);
   if(old.rows[0]) { if(old.rows[0].request_hash!==fingerprint) throw new ConflictException('Request key already used for different content'); return {id:old.rows[0].id,ticket_number:old.rows[0].ticket_number,email_updates}; }
   if(!email_updates) {
    const {rows}=await tx.execute(sql`SELECT count(*)::int AS count FROM support_tickets WHERE user_id=${userId}::uuid AND (status NOT IN ('resolved','closed') OR created_at>now()-interval '1 day')`);
    if(rows[0].count>=UNCONFIRMED_LIMIT) throw new ConflictException({statusCode:409,code:'SUPPORT_LIMIT',message:'Confirm your email to send more new messages, or write in one you already have.'});
   }
   const about=dto.about && await this.about(tx,dto.about,userId) ? dto.about : null;
   const sequence=await tx.execute(sql`SELECT nextval('support_ticket_reference_seq') value`);
   const reference=ticketReference(sequence.rows[0].value); const id=randomUUID(); const messageId=randomUUID();
   await tx.execute(sql`INSERT INTO support_tickets(id,ticket_number,user_id,app,related_entity_ref,category,subject,request_id,request_hash) VALUES(${id}::uuid,${reference},${userId}::uuid,${dto.app??'ads'},${about},${dto.category},${dto.subject.trim()},${dto.requestId}::uuid,${fingerprint})`);
   await tx.execute(sql`INSERT INTO support_messages(id,ticket_id,sender_id,body) VALUES(${messageId}::uuid,${id}::uuid,${userId}::uuid,${dto.body.trim()})`);
   await tx.execute(sql`INSERT INTO support_notification_outbox(ticket_id,message_id,kind,recipient_user_id) VALUES(${id}::uuid,${messageId}::uuid,'staff',NULL)`);
   // An unconfirmed address may belong to someone else, so nothing is sent to it.
   if(email_updates) await tx.execute(sql`INSERT INTO support_notification_outbox(ticket_id,message_id,kind,recipient_user_id) VALUES(${id}::uuid,${messageId}::uuid,'ack',${userId}::uuid)`);
   await tx.execute(sql`INSERT INTO support_ticket_audit(ticket_id,actor_id,action) VALUES(${id}::uuid,${userId}::uuid,'created')`);
   return {id,ticket_number:reference,email_updates};
  });
 }
 async list(userId: string, query: SupportQueryDto, staff=false, text?: string) {
  if(staff) await this.requireStaff(userId);
  const offset=Number(query.offset||0);if(!Number.isSafeInteger(offset)||offset<0||offset>100000) throw new BadRequestException('Invalid offset');
  if(!staff) return (await this.db.execute<any>(sql`SELECT ${ticketColumns} FROM support_tickets t WHERE t.user_id=${userId}::uuid ORDER BY t.last_message_at DESC,t.id LIMIT 50 OFFSET ${offset}`)).rows;
  const words=text?.trim();
  if(text!==undefined && !words) throw new BadRequestException('Enter a number, an email address or words from the title');
  const number=words && /^#?[0-9]{1,18}$/.test(words)?ticketReference(words.replace(/^#?0*(?=[0-9])/,'')):null;
  const found=!words?sql`true`:words.includes('@')?sql`lower(u.email)=lower(${words})`
   :sql`(t.ticket_number=${number} OR (${sql.join(words.split(/\s+/).slice(0,10).map(word=>sql`strpos(lower(t.subject),lower(${word}))>0`),sql` AND `)}))`;
  return (await this.db.execute<any>(sql`SELECT ${staffColumns} FROM ${staffTables} WHERE ${found}
   AND (${query.status??null}::text IS NULL OR t.status::text=${query.status??null})
   AND (${query.category??null}::text IS NULL OR t.category=${query.category??null})
   AND (${query.priority??null}::text IS NULL OR t.priority::text=${query.priority??null})
   AND (${query.search??null}::text IS NULL OR t.ticket_number=${query.search??null})
   AND (${query.queue??null}::text IS NULL OR (${query.queue??null}='new' AND t.status='open' AND t.assigned_to_staff_id IS NULL)
    OR (${query.queue??null}='needs_reply' AND t.status IN ('open','in_progress'))
    OR (${query.queue??null}='mine' AND t.assigned_to_staff_id=${userId}::uuid AND t.status NOT IN ('resolved','closed'))
    OR (${query.queue??null}='assigned' AND t.assigned_to_staff_id=${userId}::uuid)
    OR (${query.queue??null}='waiting' AND t.status='waiting_on_user') OR (${query.queue??null}='resolved' AND t.status IN ('resolved','closed')))
   ORDER BY waiting_since ASC NULLS LAST,t.last_message_at DESC,t.id LIMIT 50 OFFSET ${offset}`)).rows.map(forStaff);
 }
 /** People who can answer support. Names only, with a partly hidden email when there is no name. */
 async staff(userId: string) {
  await this.requireStaff(userId);
  const ids=await this.grants.accountsWith(SUPPORT_ROLES);
  if(!ids.length) return [];
  const {rows}=await this.db.execute<any>(sql`SELECT u.id,${nameOf('p')} AS name,u.email FROM users u LEFT JOIN individual_profiles p ON p.user_id=u.id WHERE u.id IN (${sql.join(ids.map(id=>sql`${id}::uuid`),sql`, `)})`);
  return rows.map((row:any)=>({id:row.id,name:row.name??maskEmail(row.email)})).sort((a:any,b:any)=>a.name.localeCompare(b.name));
 }
 async unreadCount(staffId: string) {
  await this.requireStaff(staffId);
  const { rows } = await this.db.execute<{ count: number }>(sql`
    SELECT count(*)::int AS count FROM support_messages AS message
    WHERE NOT message.is_staff_reply AND NOT message.is_internal_note
      AND NOT EXISTS (
        SELECT 1 FROM support_staff_message_reads AS receipt
        WHERE receipt.staff_id = ${staffId}::uuid AND receipt.message_id = message.id
      )
  `);
  return rows[0].count;
 }
 async markRead(staffId: string, ticketId: string, messageIds: string[]) {
  await this.requireStaff(staffId);
  await this.db.execute(sql`
    INSERT INTO support_staff_message_reads (staff_id, message_id)
    SELECT ${staffId}::uuid, message.id FROM support_messages AS message
    WHERE message.ticket_id = ${ticketId}::uuid
      AND message.id IN (${sql.join(messageIds.map(id => sql`${id}::uuid`), sql`, `)})
      AND NOT message.is_staff_reply AND NOT message.is_internal_note
    ON CONFLICT DO NOTHING
  `);
 }
 async detail(userId: string,id: string,staff=false): Promise<Record<string, any>> {
  if(staff) await this.requireStaff(userId);
  const ticket=(await this.db.execute<any>(staff?sql`SELECT ${staffColumns},t.user_id AS owner_id,t.related_entity_ref FROM ${staffTables} WHERE t.id=${id}::uuid`
   :sql`SELECT ${ticketColumns},t.user_id AS owner_id,t.related_entity_ref,u.is_email_verified AS email_updates FROM support_tickets t JOIN users u ON u.id=t.user_id WHERE t.id=${id}::uuid AND t.user_id=${userId}::uuid`)).rows[0];
  if(!ticket) throw new NotFoundException('Request not found');
  const {owner_id,related_entity_ref,...shown}=ticket; const about=await this.about(this.db,related_entity_ref,owner_id);
  const messages=(await this.db.execute<any>(staff?sql`SELECT m.id,m.body,m.is_staff_reply,m.is_internal_note,m.created_at,CASE WHEN m.is_staff_reply THEN ${nameOf('p')} END AS sender_name FROM support_messages m LEFT JOIN individual_profiles p ON p.user_id=m.sender_id WHERE m.ticket_id=${id}::uuid ORDER BY m.created_at,m.id`
   :sql`SELECT id,body,is_staff_reply,is_internal_note,created_at FROM support_messages WHERE ticket_id=${id}::uuid AND is_internal_note=false ORDER BY created_at,id`)).rows;
  const audit=staff?(await this.db.execute<any>(sql`SELECT a.actor_id,a.action,a.details,a.created_at,${nameOf('p')} AS actor_name FROM support_ticket_audit a LEFT JOIN individual_profiles p ON p.user_id=a.actor_id WHERE a.ticket_id=${id}::uuid ORDER BY a.created_at,a.id`)).rows:undefined;
  return {...(staff?forStaff(shown):shown),about,messages,...(staff?{audit}:{})};
 }
 async reply(userId: string,id: string,dto: ReplySupportDto,staff=false,internal=false,solve?:{lastSeenMessageId?:string}) {
  if(staff) await this.requireStaff(userId); else if(internal) throw new ForbiddenException();
  if(!dto.body.trim()) throw new BadRequestException('Enter a message');
  if(solve && (!staff || internal || !solve.lastSeenMessageId)) throw new BadRequestException('Only a reply can solve a request');
  return this.transaction(async tx=>{
   const ticket=await this.lock(tx,id,userId,staff); const fingerprint=hash(solve?[dto.body,internal,'solve']:[dto.body,internal]);
   const old=await tx.execute(sql`SELECT id,request_hash FROM support_messages WHERE ticket_id=${id}::uuid AND sender_id=${userId}::uuid AND request_id=${dto.requestId}::uuid`);
   if(old.rows[0]) {if(old.rows[0].request_hash!==fingerprint) throw new ConflictException('Request key already used');return {id:old.rows[0].id};}
   // Writing again reopens a solved request. One that staff closed stays closed.
   if(!staff && ticket.status==='closed') throw new ConflictException({statusCode:409,code:'SUPPORT_CLOSED',message:'This request is closed. Send a new message if you need more help.'});
   if(solve) {
    const newest=await tx.execute(sql`SELECT id FROM support_messages WHERE ticket_id=${id}::uuid AND NOT is_staff_reply AND NOT is_internal_note ORDER BY created_at DESC,id DESC LIMIT 1`);
    if(newest.rows[0]?.id!==solve.lastSeenMessageId) throw new ConflictException({statusCode:409,code:'SUPPORT_NEW_MESSAGE',message:'The customer has written again. Read the new message first.'});
   }
   const messageId=randomUUID();
   await tx.execute(sql`INSERT INTO support_messages(id,ticket_id,sender_id,body,is_staff_reply,is_internal_note,request_id,request_hash) VALUES(${messageId}::uuid,${id}::uuid,${userId}::uuid,${dto.body.trim()},${staff},${internal},${dto.requestId}::uuid,${fingerprint})`);
   if(!internal) {
    await tx.execute(sql`UPDATE support_tickets SET last_message_at=now(),updated_at=now(),status=${solve?'resolved':staff?'waiting_on_user':'in_progress'}::support_ticket_status,resolved_at=${solve?sql`now()`:sql`NULL`} WHERE id=${id}::uuid`);
    if(!staff) await tx.execute(sql`INSERT INTO support_notification_outbox(ticket_id,message_id,kind,recipient_user_id) VALUES(${id}::uuid,${messageId}::uuid,'staff',NULL)`);
    else await tx.execute(sql`INSERT INTO support_notification_outbox(ticket_id,message_id,kind,recipient_user_id) SELECT ${id}::uuid,${messageId}::uuid,'reply',id FROM users WHERE id=${ticket.user_id}::uuid AND is_email_verified`);
   }
   await tx.execute(sql`INSERT INTO support_ticket_audit(ticket_id,actor_id,action) VALUES(${id}::uuid,${userId}::uuid,${internal?'internal_note':solve?'reply_and_solved':'public_reply'})`);
   return {id:messageId};
  });
 }
 /** The customer says it is solved. */
 async solve(userId:string,id:string) {
  return this.transaction(async tx=>{
   const ticket=await this.lock(tx,id,userId,false);
   if(['resolved','closed'].includes(ticket.status)) return {id};
   await tx.execute(sql`UPDATE support_tickets SET status='resolved',resolved_at=now(),updated_at=now() WHERE id=${id}::uuid`);
   await tx.execute(sql`INSERT INTO support_ticket_audit(ticket_id,actor_id,action) VALUES(${id}::uuid,${userId}::uuid,'solved_by_customer')`);
   return {id};
  });
 }
 async update(userId:string,id:string,dto:UpdateSupportDto) {
  await this.requireStaff(userId);
  if([dto.unassign,dto.assignedTo,dto.take].filter(Boolean).length>1) throw new BadRequestException('Choose an assignee or unassign');
  if(dto.assignedTo) await this.requireStaff(dto.assignedTo);
  return this.transaction(async tx=>{
   const ticket=await this.lock(tx,id,userId,true);if(dto.status) checkSupportTransition(ticket.status,dto.status);
   if(dto.take && ticket.assigned_to_staff_id && ticket.assigned_to_staff_id!==userId) throw new ConflictException({statusCode:409,code:'SUPPORT_TAKEN',message:'Someone else has taken this request.'});
   const assignee=dto.take?userId:dto.assignedTo??null;
   await tx.execute(sql`UPDATE support_tickets SET status=coalesce(${dto.status??null}::support_ticket_status,status),priority=coalesce(${dto.priority??null}::support_ticket_priority,priority),
    assigned_to_staff_id=CASE WHEN ${dto.unassign===true} THEN NULL ELSE coalesce(${assignee}::uuid,assigned_to_staff_id) END,
    resolved_at=CASE WHEN ${dto.status??null}::text IN ('resolved','closed') THEN now() WHEN ${dto.status??null}::text IS NOT NULL THEN NULL ELSE resolved_at END,updated_at=now() WHERE id=${id}::uuid`);
   await tx.execute(sql`INSERT INTO support_ticket_audit(ticket_id,actor_id,action,details) VALUES(${id}::uuid,${userId}::uuid,'updated',${JSON.stringify(dto)}::jsonb)`);
   return {id};
  });
 }
 async dispatch() {
  const lease=randomUUID();
  const jobs=await this.transaction(async tx=>(await tx.execute(sql`WITH due AS (SELECT id FROM support_notification_outbox WHERE next_attempt_at<=now() AND (status='pending' OR (status='sending' AND lease_expires_at<now())) ORDER BY next_attempt_at LIMIT 10 FOR UPDATE SKIP LOCKED)
   UPDATE support_notification_outbox o SET status='sending',lease_id=${lease}::uuid,lease_expires_at=now()+interval '5 minutes',attempts=attempts+1 FROM due WHERE o.id=due.id RETURNING o.*`)).rows);
  for(const job of jobs) {
   try {
    const result=await this.db.execute<any>(sql`SELECT t.ticket_number,t.id,u.email,u.is_email_verified FROM support_tickets t JOIN users u ON u.id=coalesce(${job.recipient_user_id}::uuid,t.user_id) WHERE t.id=${job.ticket_id}::uuid`);
    const ticket=result.rows[0];if(!ticket || (job.kind!=='staff' && !ticket.is_email_verified)) throw new Error('VERIFIED_RECIPIENT_REQUIRED');
    const sent=await this.email.sendSupportEmail({to:job.kind==='staff'?SUPPORT_STAFF_MAIL.to:ticket.email,...(job.kind==='staff'?{bcc:SUPPORT_STAFF_MAIL.bcc}:{}),...this.email.buildSupportEmailContent(job.kind,ticket)});
    if(!sent.accepted) throw new Error('MAIL_NOT_ACCEPTED');
    await this.db.execute<any>(sql`UPDATE support_notification_outbox SET status='delivered',delivered_at=now(),lease_id=NULL,lease_expires_at=NULL,last_error=NULL WHERE id=${job.id}::uuid AND lease_id=${lease}::uuid`);
   } catch {
    await this.db.execute<any>(sql`UPDATE support_notification_outbox SET status='pending',next_attempt_at=now()+least(attempts*attempts,360)::int*interval '1 minute',lease_id=NULL,lease_expires_at=NULL,last_error='DELIVERY_FAILED' WHERE id=${job.id}::uuid AND lease_id=${lease}::uuid`);
   }
  }
  return jobs.length;
 }
}
