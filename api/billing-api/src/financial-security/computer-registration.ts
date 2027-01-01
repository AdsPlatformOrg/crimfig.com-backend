/** PLAN-0194. Registers and removes approval computers that Auth signed for. The Ads API runs it on its NestJS schedule.
 * Its database login can do nothing else: it cannot read or change a withdrawal. */
import { createPublicKey } from 'crypto';
import { sql } from 'drizzle-orm';
import { Pool, PoolClient } from 'pg';
import { isAnyPlatformAdmin, queueSecurityEmail, readPlatformRoles } from '@crimfig/database/schema';
import { ComputerOrder, queueNotice, verifyComputerOrder } from '@crimfig/shared';
import { assertLimitedRole, requiredSetting } from './worker-runtime';

const WRITE = 'INSERT,UPDATE,DELETE,TRUNCATE', BATCH = 20;
const rows = (r: any): any[] => r.rows ?? r;
class Refused extends Error {}

export class ComputerRegistrar {
  constructor(private readonly db: any, private readonly authority: Pool, private readonly authKeys: Readonly<Record<string, string>>) {}

  async tick(): Promise<void> {
    await this.expire();
    const pending = rows(await this.db.execute(sql`SELECT id FROM approval_computer_requests WHERE state IN ('approved','removing') ORDER BY updated_at LIMIT ${BATCH}`));
    let failure: unknown;
    // One request that cannot finish must not hold up the others.
    for (const { id } of pending) try { await this.process(id); } catch (error) { failure = error; }
    await this.mirror();
    await this.db.execute(sql`INSERT INTO approval_computer_job(id,seen_at) VALUES(true,clock_timestamp()) ON CONFLICT(id) DO UPDATE SET seen_at=EXCLUDED.seen_at`);
    if (failure) throw failure;
  }
  private async expire() {
    await this.db.transaction(async (tx: any) => {
      for (const row of rows(await tx.execute(sql`UPDATE approval_computer_requests SET state='expired',updated_at=clock_timestamp()
        WHERE state='waiting' AND expires_at<=clock_timestamp() RETURNING id,user_id`)))
        await queueSecurityEmail(tx, { key: `computer-expired:${row.id}`, kind: 'computer_expired', userId: row.user_id });
    });
  }
  /** The authority database is changed first. If this stops halfway, the next run finds that change and finishes the record. */
  private async process(id: string) {
    await this.db.transaction(async (tx: any) => {
      const [request] = rows(await tx.execute(sql`SELECT * FROM approval_computer_requests WHERE id=${id}::uuid AND state IN ('approved','removing') FOR UPDATE SKIP LOCKED`));
      if (!request) return;
      const registering = request.state === 'approved', order = (registering ? request.approval : request.removal) as ComputerOrder;
      const matches = order?.kind === (registering ? 'register' : 'remove') && order.requestId === id && order.keyId === request.key_id && order.publicKey === request.public_key
        && order.actorId === request.user_id && order.deciderId === (registering ? request.decided_by : request.removed_by);
      if (!registering) {
        if (!matches || !verifyComputerOrder(order, this.authKeys, Date.now())) throw new Error('Removal order rejected');
        await this.isolated(client => this.remove(client, order));
        await tx.execute(sql`UPDATE approval_computer_requests SET state='removed',updated_at=clock_timestamp() WHERE id=${id}::uuid`);
        return;
      }
      try {
        const usableFrom = await this.isolated(async client => {
          const done = await this.registered(client, order, id); if (done) return done;
          if (!matches || !verifyComputerOrder(order, this.authKeys, Date.now()) || !await this.stillAllowed(tx, order)) throw new Refused();
          return this.register(client, order);
        });
        await tx.execute(sql`UPDATE approval_computer_requests SET state='registered',usable_from=${usableFrom.toISOString()}::timestamptz,updated_at=clock_timestamp() WHERE id=${id}::uuid`);
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        await tx.execute(sql`UPDATE approval_computer_requests SET state='failed',updated_at=clock_timestamp() WHERE id=${id}::uuid`);
        await queueSecurityEmail(tx, { key: `computer-failed:${id}`, kind: 'computer_failed', userId: request.user_id });
      }
    });
  }
  /** Both people are checked again here, so access removed after the approval still counts. Any Platform Admin may have a computer (PLAN-0220). */
  private async stillAllowed(tx: any, order: ComputerOrder): Promise<boolean> {
    const people = new Map(rows(await tx.execute(sql`SELECT user_id,person_id,active FROM auth_financial_identities WHERE user_id IN (${order.actorId}::uuid,${order.deciderId}::uuid)`)).map(r => [r.user_id, r]));
    const actor = people.get(order.actorId), deciderPerson = people.get(order.deciderId)?.person_id ?? `account:${order.deciderId}`;
    if (!actor?.active || actor.person_id !== order.personId || deciderPerson !== order.deciderPersonId || deciderPerson === actor.person_id) return false;
    if (!(await isAnyPlatformAdmin(tx, order.actorId))) return false;
    for (const scope of ['auth', 'auth_finance'] as const) if ((await readPlatformRoles(tx, order.deciderId, scope)).includes('super_admin')) return true;
    return false;
  }
  private async isolated<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.authority.connect();
    try {
      await client.query('BEGIN'); await client.query("SET LOCAL lock_timeout='3s'");
      const result = await work(client); await client.query('COMMIT'); return result;
    } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; } finally { client.release(); }
  }
  private async registered(client: PoolClient, order: ComputerOrder, id: string): Promise<Date | null> {
    return (await client.query(`SELECT d.usable_from FROM financial_authority.admin_devices d JOIN financial_authority.device_audit a ON a.key_id=d.key_id AND a.action='registered'
      WHERE d.key_id=$1 AND a.operator=$2`, [order?.keyId, `request:${id}`])).rows[0]?.usable_from ?? null;
  }
  private async register(client: PoolClient, order: ComputerOrder): Promise<Date> {
    const pem = createPublicKey({ key: Buffer.from(order.publicKey, 'base64'), format: 'der', type: 'spki' }).export({ type: 'spki', format: 'pem' }).toString();
    const added = await client.query(`INSERT INTO financial_authority.admin_devices(key_id,actor_id,person_id,public_key,active) VALUES($1,$2,$3,$4,true)
      ON CONFLICT DO NOTHING RETURNING usable_from`, [order.keyId, order.actorId, order.personId, pem]);
    if (added.rowCount !== 1) throw new Refused();
    await this.audit(client, order, 'registered'); await queueNotice(client, 'device_registered', order.actorId, {});
    return added.rows[0].usable_from;
  }
  private async remove(client: PoolClient, order: ComputerOrder): Promise<void> {
    const removed = await client.query('UPDATE financial_authority.admin_devices SET active=false WHERE key_id=$1 AND actor_id=$2 AND active RETURNING person_id', [order.keyId, order.actorId]);
    if (!removed.rowCount) return; // Already removed, by an earlier run or by the setup script.
    await this.audit(client, { ...order, personId: removed.rows[0].person_id }, 'revoked'); await queueNotice(client, 'device_revoked', order.actorId, {});
  }
  private async audit(client: PoolClient, order: ComputerOrder, action: 'registered' | 'revoked') {
    await client.query('INSERT INTO financial_authority.device_audit(key_id,actor_id,person_id,action,operator,verified_by) VALUES($1,$2,$3,$4,$5,$6)',
      [order.keyId, order.actorId, order.personId, action, `request:${order.requestId}`, `account:${order.deciderId}`]);
  }
  /** Computers changed with the setup script appear in the app too, so an admin can remove them there. */
  private async mirror() {
    const { rows: devices } = await this.authority.query('SELECT key_id,actor_id,public_key,active,usable_from FROM financial_authority.admin_devices');
    const known = new Map(rows(await this.db.execute(sql`SELECT key_id,state FROM approval_computer_requests WHERE state IN ('approved','registered','removing','removed')`)).map(r => [r.key_id, r.state]));
    for (const device of devices) {
      if (device.active && !known.has(device.key_id)) {
        const der = createPublicKey(device.public_key).export({ type: 'spki', format: 'der' }).toString('base64');
        await this.db.execute(sql`INSERT INTO approval_computer_requests(id,user_id,key_id,public_key,state,expires_at,usable_from)
          SELECT gen_random_uuid(),u.id,${device.key_id},${der},'registered',clock_timestamp(),${device.usable_from.toISOString()}::timestamptz FROM users u WHERE u.id::text=${device.actor_id} ON CONFLICT DO NOTHING`);
      } else if (!device.active && known.get(device.key_id) === 'registered')
        await this.db.execute(sql`UPDATE approval_computer_requests SET state='removed',updated_at=clock_timestamp() WHERE key_id=${device.key_id} AND state='registered'`);
    }
  }
}

/** Refuses to run if its login can do anything beyond registering and removing computers. */
export async function assertRegistrarRole(pool: Pool) {
  const tables = ['intents', 'assessments', 'platform_admins', 'used_nonces', 'workload_nonces', 'admin_action_receipts', 'pending_admin_actions', 'allocations', 'holds', 'incidents', 'audit', 'runtime_readiness', 'service_heartbeats'];
  await assertLimitedRole(pool, tables.map(table => [`financial_authority.${table}`, WRITE] as const));
  const { rows: [access] } = await pool.query(`SELECT has_any_column_privilege(current_user,'financial_authority.intents','SELECT') AS reads,
    has_table_privilege(current_user,'financial_authority.admin_devices','DELETE,TRUNCATE') OR has_table_privilege(current_user,'financial_authority.device_audit','UPDATE,DELETE,TRUNCATE') AS erases`);
  if (access?.reads !== false || access.erases !== false) throw new Error('Unexpected permission for registering computers');
}
export interface ComputerRegistration { tick(): Promise<void>; close(): Promise<unknown> }
export async function createComputerRegistration(db: unknown): Promise<ComputerRegistration> {
  const keys = JSON.parse(requiredSetting('FINANCIAL_AUTH_PUBLIC_KEYS'));
  if (!keys || Array.isArray(keys) || !Object.keys(keys).length || Object.values(keys).some(key => typeof key !== 'string' || createPublicKey(key).asymmetricKeyType !== 'ed25519')) throw new Error('Valid trust keys are required');
  const pool = new Pool({ connectionString: requiredSetting('FINANCIAL_PROVISIONER_DATABASE_URL'), max: 2, statement_timeout: 5000, connectionTimeoutMillis: 3000 });
  try { await assertRegistrarRole(pool); } catch (error) { await pool.end(); throw error; }
  const registrar = new ComputerRegistrar(db, pool, keys);
  return { tick: () => registrar.tick(), close: () => pool.end() };
}
