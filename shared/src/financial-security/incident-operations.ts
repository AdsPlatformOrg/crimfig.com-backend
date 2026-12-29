import { AuthorityPool, queueNotice } from './postgres-authority';
import { AdminActionProof,AdminDevice,adminActionDigest,adminActionQuorum,validAdminAction } from './admin-actions';

/** Acknowledgement never changes a hold. Unfreeze is a distinct independently signed action. */
export class FinancialIncidentOperations {
  constructor(private readonly pool:AuthorityPool){}
  /** Records one signed vote. Runs the action once enough different people have signed the same request. */
  async submit(proof:AdminActionProof,now=Date.now()):Promise<{state:'recorded'|'applied'}>{
    const db=await this.pool.connect();let proofs:AdminActionProof[];
    try{
      await db.query('BEGIN');await db.query("SET LOCAL lock_timeout='3s'");await db.query("SET LOCAL statement_timeout='5s'");
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended('financial-authority-global-allocation',0))");
      const row=(await db.query(`SELECT d.actor_id,d.person_id,d.public_key FROM financial_authority.admin_devices d
        JOIN financial_authority.platform_admins a ON a.actor_id=d.actor_id AND a.person_id=d.person_id
        WHERE d.key_id=$1 AND d.active=true AND d.usable_from<=clock_timestamp() AND a.active=true AND a.observed_at<=clock_timestamp() AND a.valid_until>clock_timestamp()`,[proof?.keyId])).rows[0];
      if(!row||!validAdminAction(proof,new Map([[proof.keyId,{actorId:row.actor_id,personId:row.person_id,publicKey:row.public_key,active:true}]]),now))throw new Error('Signed reviewer action required');
      await db.query('DELETE FROM financial_authority.pending_admin_actions WHERE expires_at<=$1',[new Date(now)]);
      const prior=await db.query('SELECT action,resource FROM financial_authority.pending_admin_actions WHERE request_id=$1',[proof.requestId]);
      if(prior.rows.some(r=>r.action!==proof.action||r.resource!==proof.resource))throw new Error('Action request mismatch');
      await db.query(`INSERT INTO financial_authority.pending_admin_actions(request_id,person_id,action,resource,proof,expires_at) VALUES($1,$2,$3,$4,$5,$6)
        ON CONFLICT(request_id,person_id) DO UPDATE SET proof=EXCLUDED.proof,expires_at=EXCLUDED.expires_at`,[proof.requestId,proof.personId,proof.action,proof.resource,JSON.stringify(proof),new Date(proof.expiresAt)]);
      proofs=(await db.query('SELECT proof FROM financial_authority.pending_admin_actions WHERE request_id=$1 ORDER BY person_id',[proof.requestId])).rows.map(r=>r.proof);
      await db.query('COMMIT');
    }catch(error){await db.query('ROLLBACK');throw error;}finally{db.release();}
    if(proofs.length<(['unfreeze','resolve'].includes(proof.action)?2:1))return{state:'recorded'};
    await this.act(proofs,now);return{state:'applied'};
  }
  /** Read-only list for the reviewer screen. */
  async overview():Promise<{holds:unknown[];incidents:unknown[];pending:unknown[]}>{
    const db=await this.pool.connect();
    try{return{
      holds:(await db.query('SELECT scope,created_at FROM financial_authority.holds WHERE active=true ORDER BY created_at DESC LIMIT 50')).rows,
      incidents:(await db.query("SELECT id,severity,state,event->>'kind' AS kind,created_at FROM financial_authority.incidents WHERE state NOT IN ('resolved','false_positive') ORDER BY created_at DESC LIMIT 50")).rows,
      pending:(await db.query('SELECT request_id,action,resource,min(expires_at) AS expires_at,count(*)::integer AS signatures FROM financial_authority.pending_admin_actions WHERE expires_at>clock_timestamp() GROUP BY request_id,action,resource LIMIT 50')).rows,
    };}finally{db.release();}
  }
  async act(proofs:AdminActionProof[],now=Date.now()):Promise<void>{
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
        await db.query('INSERT INTO financial_authority.holds(scope,reason) VALUES($1,$2) ON CONFLICT(scope) DO UPDATE SET active=true,reason=EXCLUDED.reason',[first.resource,first.requestId]);
      }else if(first.action==='unfreeze'){
        const result=await db.query('UPDATE financial_authority.holds SET active=false WHERE scope=$1 RETURNING scope',[first.resource]);
        if(result.rowCount!==1)throw new Error('Unknown hold');
      }else{
        const result=await db.query("UPDATE financial_authority.incidents SET state='resolved' WHERE id=$1 AND acknowledged_at IS NOT NULL RETURNING id",[first.resource]);
        if(result.rowCount!==1)throw new Error('Acknowledged incident required');
      }
      await db.query('INSERT INTO financial_authority.admin_action_receipts(request_id,digest,proofs) VALUES($1,$2,$3)',[first.requestId,digest,JSON.stringify(proofs)]);
      if(first.action==='freeze'||first.action==='unfreeze')await queueNotice(db,first.action==='freeze'?'withdrawals_frozen':'withdrawals_unfrozen',first.actorId,{scope:first.resource.split(':')[0]});
      await db.query('INSERT INTO financial_authority.audit(reference,event) VALUES($1,$2)',[first.resource,`admin_${first.action}:${first.requestId}`]);
      await db.query('COMMIT');
    }catch(error){await db.query('ROLLBACK');throw error;}finally{db.release();}
  }
}
