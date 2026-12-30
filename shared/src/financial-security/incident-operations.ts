import { randomUUID } from 'crypto';
import { AuthorityConnection, AuthorityPool, queueNotice } from './postgres-authority';
import { securityHistory,SecurityHistoryInput,securityStatus } from './security-log';
import { AdminActionProof,AdminDevice,adminActionDigest,adminActionQuorum,validAdminAction } from './admin-actions';

export type LiftProblem='cause_still_open'|'already_requested'|'changed';
export type AdminActionResult={state:'recorded'|'applied'}|{state:'refused';reason:LiftProblem};
class LiftRefused extends Error{constructor(readonly reason:LiftProblem){super(reason);}}
const OPEN="state NOT IN ('resolved','false_positive')";
/** Acknowledgement never changes a hold. Unfreeze is a distinct independently signed action. */
export class FinancialIncidentOperations {
  constructor(private readonly pool:AuthorityPool){}
  /** Records one signed vote. Runs the action once enough different people have signed the same request. */
  async submit(proof:AdminActionProof,now=Date.now()):Promise<AdminActionResult>{
    const db=await this.pool.connect();let proofs:AdminActionProof[];
    try{
      await db.query('BEGIN');await db.query("SET LOCAL lock_timeout='3s'");await db.query("SET LOCAL statement_timeout='5s'");
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended('financial-authority-global-allocation',0))");
      const row=(await db.query(`SELECT d.actor_id,d.person_id,d.public_key FROM financial_authority.admin_devices d
        JOIN financial_authority.platform_admins a ON a.actor_id=d.actor_id AND a.person_id=d.person_id
        WHERE d.key_id=$1 AND d.active=true AND d.usable_from<=clock_timestamp() AND a.active=true AND a.observed_at<=clock_timestamp() AND a.valid_until>clock_timestamp()`,[proof?.keyId])).rows[0];
      if(!row||!validAdminAction(proof,new Map([[proof.keyId,{actorId:row.actor_id,personId:row.person_id,publicKey:row.public_key,active:true}]]),now))throw new Error('Signed reviewer action required');
      await db.query('DELETE FROM financial_authority.pending_admin_actions WHERE expires_at<=$1',[new Date(now)]);
      const done=(await db.query("SELECT proofs->0->>'action' AS action,proofs->0->>'resource' AS resource FROM financial_authority.admin_action_receipts WHERE request_id=$1",[proof.requestId])).rows[0];
      if(done){
        if(done.action!==proof.action||done.resource!==proof.resource)throw new Error('Action replay mismatch');
        await db.query('COMMIT');return{state:'applied'};
      }
      const prior=await db.query('SELECT action,resource FROM financial_authority.pending_admin_actions WHERE request_id=$1',[proof.requestId]);
      if(prior.rows.some(r=>r.action!==proof.action||r.resource!==proof.resource))throw new Error('Action request mismatch');
      if(proof.action==='unfreeze'){
        const other=await db.query("SELECT 1 FROM financial_authority.pending_admin_actions WHERE action='unfreeze' AND resource=$1 AND request_id<>$2 LIMIT 1",[proof.resource,proof.requestId]);
        if(other.rows.length)throw new LiftRefused('already_requested');
        await this.assertCauseEnded(db,proof.resource);
        if(!prior.rows.length)await this.askOthers(db,proof);
      }
      await db.query(`INSERT INTO financial_authority.pending_admin_actions(request_id,person_id,action,resource,proof,expires_at) VALUES($1,$2,$3,$4,$5,$6)
        ON CONFLICT(request_id,person_id) DO UPDATE SET proof=EXCLUDED.proof,expires_at=EXCLUDED.expires_at`,[proof.requestId,proof.personId,proof.action,proof.resource,JSON.stringify(proof),new Date(proof.expiresAt)]);
      proofs=(await db.query('SELECT proof FROM financial_authority.pending_admin_actions WHERE request_id=$1 ORDER BY person_id',[proof.requestId])).rows.map(r=>r.proof);
      await db.query('COMMIT');
    }catch(error){await db.query('ROLLBACK');if(error instanceof LiftRefused)return{state:'refused',reason:error.reason};throw error;}finally{db.release();}
    if(proofs.length<(['unfreeze','resolve'].includes(proof.action)?2:1))return{state:'recorded'};
    try{await this.act(proofs,now,true);}catch(error){
      if(!(error instanceof LiftRefused))throw error;
      const cleanup=await this.pool.connect();
      try{await cleanup.query('DELETE FROM financial_authority.pending_admin_actions WHERE request_id=$1',[proof.requestId]);}finally{cleanup.release();}
      return{state:'refused',reason:error.reason};
    }
    return{state:'applied'};
  }
  /** An outage stop cannot be lifted while the checks are still not running. */
  private async assertCauseEnded(db:AuthorityConnection,resource:string){
    const open=await db.query(`SELECT 1 FROM financial_authority.holds h JOIN financial_authority.incidents i ON i.id=h.reason OR (h.scope='environment:'||(i.event->>'environment') AND i.state NOT IN ('resolved','false_positive'))
      WHERE h.scope=$1 AND h.active AND i.event->>'kind'='protection_outage'
      AND NOT EXISTS(SELECT 1 FROM financial_authority.service_heartbeats WHERE service='evidence' AND observed_at>clock_timestamp()-interval '30 seconds')`,[resource]);
    if(open.rows.length)throw new LiftRefused('cause_still_open');
  }
  /** Emails every other approver who could give the second approval. */
  private async askOthers(db:AuthorityConnection,proof:AdminActionProof){
    const others=await db.query(`SELECT DISTINCT a.actor_id FROM financial_authority.platform_admins a JOIN financial_authority.admin_devices d ON d.actor_id=a.actor_id AND d.person_id=a.person_id
      WHERE a.active AND a.valid_until>clock_timestamp() AND d.active AND d.usable_from<=clock_timestamp() AND a.person_id<>$1`,[proof.personId]);
    const detail=JSON.stringify({requestedBy:proof.actorId,requestId:proof.requestId,scope:proof.resource.split(':')[0]});
    for(const {actor_id} of others.rows)await db.query("INSERT INTO financial_authority.notices(id,kind,audience,actor_id,detail,created_at) VALUES($1,'withdrawals_lift_requested','actor',$2,$3,now())",[randomUUID(),actor_id,detail]);
  }
  /** What is stopped and why. Read-only, with no signatures, keys or bank details. */
  status(userId:string,since:string|null){return this.read(db=>securityStatus(db,userId,since));}
  history(input:SecurityHistoryInput){return this.read(db=>securityHistory(db,input));}
  private async read<T>(work:(db:AuthorityConnection)=>Promise<T>):Promise<T>{const db=await this.pool.connect();try{return await work(db);}finally{db.release();}}
  /** Read-only list for the reviewer screen. */
  async overview():Promise<{holds:unknown[];incidents:unknown[];pending:unknown[]}>{
    const db=await this.pool.connect();
    try{return{
      holds:(await db.query('SELECT scope,created_at FROM financial_authority.holds WHERE active=true ORDER BY created_at DESC LIMIT 50')).rows,
      incidents:(await db.query("SELECT id,severity,state,event->>'kind' AS kind,created_at FROM financial_authority.incidents WHERE state NOT IN ('resolved','false_positive') ORDER BY created_at DESC LIMIT 50")).rows,
      pending:(await db.query('SELECT request_id,action,resource,min(expires_at) AS expires_at,count(*)::integer AS signatures FROM financial_authority.pending_admin_actions WHERE expires_at>clock_timestamp() GROUP BY request_id,action,resource LIMIT 50')).rows,
    };}finally{db.release();}
  }
  async act(proofs:AdminActionProof[],now=Date.now(),submitted=false):Promise<void>{
    if(!Array.isArray(proofs)||!proofs.length||proofs.length>20)throw new Error('Signed action required');
    const first=proofs[0],db=await this.pool.connect();
    try{
      await db.query('BEGIN');await db.query("SET LOCAL lock_timeout='3s'");await db.query("SET LOCAL statement_timeout='5s'");
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended('financial-authority-global-allocation',0))");
      const keys=await db.query(`SELECT d.key_id,d.actor_id,d.person_id,d.public_key FROM financial_authority.admin_devices d
        JOIN financial_authority.platform_admins a ON a.actor_id=d.actor_id AND a.person_id=d.person_id
        WHERE d.active=true AND d.usable_from<=clock_timestamp() AND a.active=true AND a.observed_at<=clock_timestamp() AND a.valid_until>clock_timestamp()`);
      const devices=new Map<string,AdminDevice>(keys.rows.map(r=>[r.key_id,{actorId:r.actor_id,personId:r.person_id,publicKey:r.public_key,active:true}]));
      const excluded=await db.query('SELECT person_id FROM financial_authority.incident_subjects WHERE incident_id=$1 OR incident_id=(SELECT reason FROM financial_authority.holds WHERE scope=$1)',[first.resource]);
      if(!adminActionQuorum(proofs,devices,now,new Set(excluded.rows.map(r=>r.person_id))))throw new Error('Independent action quorum required');
      const prior=await db.query('SELECT digest FROM financial_authority.admin_action_receipts WHERE request_id=$1',[first.requestId]);
      const digest=adminActionDigest(first);
      if(prior.rows.length){if(prior.rows[0].digest!==digest)throw new Error('Action replay mismatch');await db.query('COMMIT');return;}
      if(first.action==='acknowledge'){
        const updated=await db.query(`UPDATE financial_authority.incidents SET acknowledged_by=COALESCE(acknowledged_by,$2),
          acknowledged_at=COALESCE(acknowledged_at,$3),state=CASE WHEN state='open' THEN 'acknowledged' ELSE state END WHERE id=$1 RETURNING id`,[first.resource,first.actorId,new Date(now)]);
        if(updated.rowCount!==1)throw new Error('Unknown incident');
      }else if(first.action==='freeze'){
        // A new stop cancels any request to lift the old one.
        await db.query("DELETE FROM financial_authority.pending_admin_actions WHERE action='unfreeze' AND resource=$1",[first.resource]);
        await db.query(`INSERT INTO financial_authority.holds AS h(scope,reason) VALUES($1,$2) ON CONFLICT(scope) DO UPDATE SET active=true,reason=EXCLUDED.reason,
          created_at=CASE WHEN h.active THEN h.created_at ELSE clock_timestamp() END`,[first.resource,first.requestId]);
      }else if(first.action==='unfreeze'){
        // A stop made after these approvals were saved has deleted them, and must win.
        if(submitted&&(await db.query('SELECT 1 FROM financial_authority.pending_admin_actions WHERE request_id=$1',[first.requestId])).rows.length<2)throw new LiftRefused('changed');
        await this.assertCauseEnded(db,first.resource);
        // Approvers sign for what they saw. Anything that happened after the first signature needs a new request.
        const seen=new Date(Math.min(...proofs.map(p=>p.issuedAt))),environment=first.resource.startsWith('environment:')?first.resource.slice(12):null;
        const newer=await db.query(`SELECT 1 FROM financial_authority.incidents WHERE event->>'environment'=$1 AND ${OPEN} AND created_at>$2 LIMIT 1`,[environment,seen]);
        if(newer.rows.length)throw new LiftRefused('changed');
        const result=await db.query('UPDATE financial_authority.holds SET active=false WHERE scope=$1 AND active RETURNING scope',[first.resource]);
        if(result.rowCount!==1)throw new Error('Unknown hold');
        // Lifting also closes the problems behind the stop, so nobody signs twice.
        const closed=await db.query(`UPDATE financial_authority.incidents SET state='resolved',acknowledged_by=COALESCE(acknowledged_by,$2),acknowledged_at=COALESCE(acknowledged_at,$3)
          WHERE event->>'environment'=$1 AND ${OPEN} RETURNING id`,[environment,first.actorId,new Date(now)]);
        for(const {id} of closed.rows)await db.query('INSERT INTO financial_authority.audit(reference,event) VALUES($1,$2)',[id,`admin_resolve:${first.requestId}`]);
      }else{
        const result=await db.query("UPDATE financial_authority.incidents SET state='resolved' WHERE id=$1 AND acknowledged_at IS NOT NULL RETURNING id",[first.resource]);
        if(result.rowCount!==1)throw new Error('Acknowledged incident required');
      }
      await db.query('DELETE FROM financial_authority.pending_admin_actions WHERE request_id=$1',[first.requestId]);
      await db.query('INSERT INTO financial_authority.admin_action_receipts(request_id,digest,proofs) VALUES($1,$2,$3)',[first.requestId,digest,JSON.stringify(proofs)]);
      if(first.action==='freeze'||first.action==='unfreeze')await queueNotice(db,first.action==='freeze'?'withdrawals_frozen':'withdrawals_unfrozen',first.actorId,{scope:first.resource.split(':')[0]});
      await db.query('INSERT INTO financial_authority.audit(reference,event) VALUES($1,$2)',[first.resource,`admin_${first.action}:${first.requestId}`]);
      await db.query('COMMIT');
    }catch(error){await db.query('ROLLBACK');throw error;}finally{db.release();}
  }
}
