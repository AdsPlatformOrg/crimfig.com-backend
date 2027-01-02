jest.mock('../../src/config/config', () => ({ config: { NODE_ENV: 'test', ENCRYPTION: { KEY: 'ab'.repeat(32) }, JWT: {}, EMAIL: {}, APP: {}, FINANCIAL_AUTH: {} } }));
// The real library, loaded by Node because Jest cannot parse its ESM dependency.
jest.mock('otplib', () => jest.requireActual('node:module').Module._load(require.resolve('otplib'), module, false));
import { generateKeyPairSync, randomUUID, sign } from 'crypto';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import * as schema from '@crimfig/database/schema';
import { adminActionMessage, computerKey, computerRequestMessage, financialKeyId, FINANCIAL_SECURITY_POLICY as policy, FinancialIncidentOperations, PostgresFinancialAuthority } from '@crimfig/shared';
import { assertRegistrarRole, ComputerRegistrar } from '../../../api/billing-api/src/financial-security/computer-registration';
import { PostgresEvidenceSource } from '../../../api/billing-api/src/financial-security/evidence-source';
import { requireCardReturns, requireComputerWait, requireSafeSending } from '../../../api/billing-api/src/financial-security-main';
import { config } from '../../src/config/config';
import { MfaService } from '../../src/modules/mfa/mfa.service';
import { ApprovalComputersService } from '../../src/modules/platform-access/approval-computers.service';
const { generateSync } = require('otplib');
const setup = require('../../../scripts/financial-reviewer-setup.cjs'), prepare = require('../../../scripts/approval-computers-setup.cjs');

const run = process.env.PLAN0009_PG_URL ? describe : describe.skip;
run('PLAN-0194 approval computers on real PostgreSQL with the real roles', () => {
  const ada = '11111111-1111-4111-8111-111111111111', ben = '22222222-2222-4222-8222-222222222222', cat = '33333333-3333-4333-8333-333333333333', dan = '44444444-4444-4444-8444-444444444444';
  const model = 'plan0194_model', secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
  const pair = () => { const k = generateKeyPairSync('ed25519'), der = k.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    return { key: k.privateKey, private: k.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), public: k.publicKey.export({ type: 'spki', format: 'pem' }).toString(), der, id: computerKey(der).keyId }; };
  const auth = pair(), pools: Record<string, Pool> = {};
  let admin: Pool, db: any, mfa: MfaService, computers: ApprovalComputersService, registrar: ComputerRegistrar, laptop: ReturnType<typeof pair>;
  const q = async (text: string, values: unknown[] = []) => (await admin.query(text, values)).rows;
  const one = async (text: string, values: unknown[] = []) => (await q(text, values))[0];
  const force = (text: string) => q(`SET session_replication_role=replica; ${text}; RESET session_replication_role`);
  const code = async () => { await q('DELETE FROM auth_financial_totp_uses'); return generateSync({ secret, epoch: Math.floor(Date.now() / 1000), period: 30, digits: 6 }) as string; };
  const ending = (keyId: string) => keyId.slice(-8);
  const ask = async (user = ada, device = laptop, requestId = randomUUID(), key = device.key) =>
    (await computers.request(user, { requestId, publicKey: device.der, signature: sign(null, computerRequestMessage(requestId, user, device.id), key).toString('base64url') })).id;
  const approve = async (id: string, by = ben, device = laptop) => computers.decide(by, id, { decision: 'approve', code: await code(), keyIdEnding: ending(device.id) });
  const state = async (id: string) => (await one('SELECT state FROM approval_computer_requests WHERE id=$1', [id])).state;
  const device = (id: string) => one('SELECT * FROM financial_authority.admin_devices WHERE key_id=$1', [id]);
  const emails = async () => (await q('SELECT kind,user_id FROM security_email_outbox ORDER BY kind,user_id')).map(r => `${r.kind}:${r.user_id?.[0]}`);
  const nothingRegistered = async () => { await registrar.tick(); for (const table of ['admin_devices', 'device_audit', 'notices']) expect((await one(`SELECT count(*)::int AS n FROM financial_authority.${table}`)).n).toBe(0); };

  beforeAll(async () => {
    const url = new URL(process.env.PLAN0009_PG_URL!);
    if (url.hostname !== '127.0.0.1' || !['25432', '25444', '25452'].includes(url.port) || url.pathname !== '/plan0009_test' || url.username !== 'plan0009test') throw Error('Refusing non-disposable database');
    admin = new Pool({ connectionString: url.href, max: 8, options: `-c search_path=${model}` }); db = drizzle(admin, { schema });
    const folder = resolve(__dirname, '../../../shared/src/financial-security');
    for (const file of ['authority-schema.sql', 'authority-schema-002-pilot.sql']) await admin.query(readFileSync(resolve(folder, file), 'utf8'));
    // A computer registered before this change.
    await q("INSERT INTO financial_authority.admin_devices VALUES('device-old','old','old','old',true)");
    // The order of a real environment: permissions are already there when the wait is added.
    await expect(requireSafeSending(admin)).rejects.toThrow('approval-computers-setup');
    await admin.query('CREATE ROLE crimfig_gateway NOLOGIN; CREATE ROLE crimfig_worker NOLOGIN'); expect(await prepare.inspectSafeSending(admin)).toEqual({ schema: false, grants: false });
    await admin.query(readFileSync(resolve(folder, 'authority-schema-004-safe-sending.sql'), 'utf8')); expect(await prepare.inspectSafeSending(admin)).toEqual({ schema: true, grants: false }); // stopped part way
    await prepare.addSafeSending(admin); await prepare.addSafeSending(admin); expect(await prepare.inspectSafeSending(admin)).toEqual({ schema: true, grants: true }); await requireSafeSending(admin);
    expect(await prepare.inspectCardReturns(admin)).toEqual({ schema: false, grants: false }); await expect(requireCardReturns(admin)).rejects.toThrow('approval-computers-setup');
    await prepare.addCardReturns(admin); await prepare.addCardReturns(admin); expect(await prepare.inspectCardReturns(admin)).toEqual({ schema: true, grants: true }); await requireCardReturns(admin);
    expect((await prepare.inspectAuthority(admin)).wait).toBe(false); await expect(requireComputerWait(admin)).rejects.toThrow('approval-computers-setup');
    await prepare.addWait(admin); expect((await prepare.inspectAuthority(admin)).wait).toBe(true); await requireComputerWait(admin);
    await q(`CREATE SCHEMA ${model}`);
    const tables = [schema.users, schema.individualProfiles, schema.mfaDevices, schema.billingBankAccounts] as any[], known = tables.map(getTableName);
    const enums = new Map(tables.flatMap(t => Object.values(getTableColumns(t)) as any[]).filter(c => c.enum).map(c => [c.enum.enumName, c.enum.enumValues]));
    for (const [name, values] of enums) await q(`CREATE TYPE "${name}" AS ENUM (${values.map((v: string) => `'${v}'`).join(',')})`);
    const literal = (value: any) => value?.queryChunks ? new PgDialect().sqlToQuery(value).sql : typeof value === 'object' ? `'${JSON.stringify(value)}'` : typeof value === 'string' ? `'${value}'` : String(value);
    for (const table of tables) {
      const info = getTableConfig(table), parts = info.columns.map((c: any) => `"${c.name}" ${c.getSQLType()}${c.primary ? ' PRIMARY KEY' : ''}${c.notNull ? ' NOT NULL' : ''}${c.isUnique ? ' UNIQUE' : ''}${c.default === undefined ? '' : ` DEFAULT ${literal(c.default)}`}`);
      for (const fk of info.foreignKeys) { const r = fk.reference(); if (known.includes(getTableName(r.foreignTable))) parts.push(`FOREIGN KEY ("${r.columns[0].name}") REFERENCES "${getTableName(r.foreignTable)}"("${r.foreignColumns[0].name}")`); }
      await q(`CREATE TABLE "${info.name}" (${parts.join(',')})`);
    }
    await q(`CREATE TABLE platform_roles(key text PRIMARY KEY,scopes text[]);
      CREATE TABLE platform_user_role_grants(user_id uuid,role_key text,scope text,state text DEFAULT 'active',valid_from timestamptz DEFAULT now()-interval '30 days',expires_at timestamptz,version integer DEFAULT 1)`);
    const attempts = getTableConfig(schema.mfaAttempts as any);
    for (const file of ['0027_financial_auth_challenges.sql', '0070_withdrawal_requests.sql', '0073_approval_computer_requests.sql', '0073_approval_computer_requests.sql'])
      await q(readFileSync(resolve(__dirname, '../../../database/migrations', file), 'utf8').replace(/public\./g, `${model}.`));
    await q(`CREATE TABLE IF NOT EXISTS "${attempts.name}" (${attempts.columns.map((c: any) => `"${c.name}" ${c.getSQLType()}${c.default === undefined ? '' : ` DEFAULT ${literal(c.default)}`}`).join(',')})`);
    for (const name of ['gateway', 'worker', 'provisioner']) {
      await q(`DROP ROLE IF EXISTS p194_${name}; CREATE ROLE p194_${name} LOGIN; GRANT crimfig_${name} TO p194_${name}`);
      const login = new URL(url.href); login.username = `p194_${name}`; pools[name] = new Pool({ connectionString: login.href, max: 4 });
    }
    expect((await device('device-old')).usable_from.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
  }, 30_000);
  afterAll(async () => {
    jest.restoreAllMocks();
    for (const pool of Object.values(pools)) await pool.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${model} CASCADE; DROP SCHEMA IF EXISTS financial_authority CASCADE`);
    for (const role of ['p194_gateway', 'p194_worker', 'p194_provisioner', 'crimfig_gateway', 'crimfig_worker', 'crimfig_provisioner']) await admin?.query(`DROP ROLE IF EXISTS ${role}`);
    await admin?.end();
  });
  beforeEach(async () => {
    jest.restoreAllMocks();
    await force(`TRUNCATE ${['admin_devices', 'device_audit', 'notices', 'platform_admins', 'holds', 'audit', 'admin_action_receipts', 'pending_admin_actions'].map(t => `financial_authority.${t}`).join(',')} CASCADE;
      TRUNCATE users,platform_roles,platform_user_role_grants,security_email_outbox,approval_computer_requests,approval_computer_job,${getTableName(schema.mfaAttempts as any)} CASCADE`);
    Object.assign(config.FINANCIAL_AUTH, { SIGNING_PRIVATE_KEY: auth.private });
    mfa = new MfaService(db, {} as any); computers = new ApprovalComputersService(db, mfa); laptop = pair();
    registrar = new ComputerRegistrar(db, pools.provisioner, { [financialKeyId(auth.public)]: auth.public });
    await q('INSERT INTO approval_computer_job VALUES(true,now())');
    await q("INSERT INTO platform_roles VALUES('super_admin','{auth,auth_finance,billing}')");
    for (const user of [ada, ben, cat, dan]) {
      await q("INSERT INTO users(id,email,status,is_email_verified,mfa_enabled,created_at) VALUES($1,$2,'ACTIVE',true,true,now()-interval '90 days')", [user, `${user[0]}@example.test`]);
      await q("INSERT INTO mfa_devices(user_id,type,is_verified,confirmed_at,secret_or_public_key) VALUES($1,'TOTP',true,now()-interval '30 days',$2)", [user, (mfa as any).encryptSecret(secret)]);
    }
    // Ada and Cat approve withdrawals, Ben manages accounts, Dan is only a Billing admin.
    for (const [user, scope] of [[ada, 'auth_finance'], [cat, 'auth_finance'], [ben, 'auth'], [ada, 'billing'], [ben, 'billing'], [cat, 'billing'], [dan, 'billing']]) await q("INSERT INTO platform_user_role_grants VALUES($1,'super_admin',$2)", [user, scope]);
  });

  test('a request is approved by another admin, registered once, and cannot be used for 48 hours', async () => {
    const id = await ask(); expect(await emails()).toEqual(['computer_waiting:2', 'computer_waiting:3']);
    expect(await approve(id)).toEqual({ id, state: 'approved' }); expect(await device(laptop.id)).toBeUndefined();
    await Promise.all([registrar.tick(), registrar.tick()]); await registrar.tick();
    const saved = await device(laptop.id); expect(saved).toMatchObject({ actor_id: ada, person_id: `account:${ada}`, active: true });
    expect(saved.usable_from.getTime() - Date.now()).toBeGreaterThan(policy.recoveryCooldownMs - 60_000);
    expect(await state(id)).toBe('registered');
    expect(await q('SELECT action,operator,verified_by FROM financial_authority.device_audit')).toEqual([{ action: 'registered', operator: `request:${id}`, verified_by: `account:${ben}` }]);
    expect((await q('SELECT kind,audience FROM financial_authority.notices ORDER BY audience')).map(r => `${r.kind}:${r.audience}`)).toEqual(['device_registered:actor', 'device_registered:security']);
    const store = new PostgresFinancialAuthority(pools.gateway), found = () => store.transaction(async tx => ({ key: await tx.devicePublicKey(laptop.id, ada, `account:${ada}`), keys: Object.keys(await tx.reviewKeys()), computers: await tx.computers(ada) }));
    expect(await found()).toEqual({ key: null, keys: [], computers: { keyIds: [], waiting: [{ keyId: laptop.id, usableFrom: saved.usable_from.toISOString() }] } });
    await force("UPDATE financial_authority.admin_devices SET usable_from=now()-interval '1 second'");
    expect(await found()).toEqual({ key: laptop.public, keys: [laptop.id], computers: { keyIds: [laptop.id], waiting: [] } });
    // Approval also starts Ada's own 48-hour wait, because she had no identity record.
    const identity = await one('SELECT person_id,active,recovery_cleared_at FROM auth_financial_identities WHERE user_id=$1', [ada]);
    expect(identity).toMatchObject({ person_id: `account:${ada}`, active: true }); expect(identity.recovery_cleared_at.getTime() - Date.now()).toBeGreaterThan(policy.recoveryCooldownMs - 60_000);
  });
  test('a computer cannot freeze withdrawals during its wait, and can after', async () => {
    await approve(await ask()); await registrar.tick();
    await q("INSERT INTO financial_authority.platform_admins VALUES($1,$2,true,now(),now()+interval '30 seconds')", [ada, `account:${ada}`]);
    const freeze = () => { const now = Date.now(), proof: any = { keyId: laptop.id, actorId: ada, personId: `account:${ada}`, action: 'freeze', resource: 'global', requestId: randomUUID(), issuedAt: now - 1000, expiresAt: now + 200_000, signature: '' };
      proof.signature = sign(null, adminActionMessage(proof), laptop.key).toString('base64url'); return new FinancialIncidentOperations(pools.gateway).submit(proof); };
    await expect(freeze()).rejects.toThrow('Signed reviewer action required');
    await force("UPDATE financial_authority.admin_devices SET usable_from=now()-interval '1 second'"); expect(await freeze()).toEqual({ state: 'applied' });
  });
  test('you cannot approve your own request, and neither can your other account', async () => {
    const id = await ask(); await expect(approve(id, ada)).rejects.toThrow('different person');
    for (const user of [ada, cat]) await q("INSERT INTO auth_financial_identities VALUES($1,'one-person',true,now()-interval '9 days')", [user]);
    await expect(approve(id, cat)).rejects.toThrow('different person'); expect((await computers.list(cat)).waiting[0].samePerson).toBe(true);
    expect(await state(id)).toBe('waiting'); await nothingRegistered();
  });
  test('only the right admins can ask, see, or approve', async () => {
    const eve = '55555555-5555-4555-8555-555555555555'; await q("INSERT INTO users(id,email,status,is_email_verified,mfa_enabled) VALUES($1,'5@example.test','ACTIVE',true,false)", [eve]);
    const outsider = async () => { await expect(ask(eve)).rejects.toThrow('Only a Platform Admin'); await expect(computers.list(eve)).rejects.toThrow('Platform Admin required'); };
    await outsider(); await q("INSERT INTO platform_user_role_grants(user_id,role_key,scope) VALUES($1,'billing_support','billing')", [eve]); await outsider();
    await q("INSERT INTO platform_user_role_grants(user_id,role_key,scope,state) VALUES($1,'super_admin','billing','revoked')", [eve]); await outsider();
    await q("UPDATE platform_user_role_grants SET state='active',expires_at=now()-interval '1 minute' WHERE user_id=$1 AND role_key='super_admin'", [eve]); await outsider();
    await q("UPDATE platform_user_role_grants SET expires_at=NULL WHERE user_id=$1", [eve]); await q("UPDATE users SET status='SUSPENDED' WHERE id=$1", [eve]); await outsider();
    const id = await ask(); await expect(approve(id, dan)).rejects.toThrow('Platform Admin'); await expect(computers.decide(dan, id, { decision: 'refuse' })).rejects.toThrow('Platform Admin');
    // PLAN-0220: Dan is only a Billing admin. He can register his own computer, and sees nobody else's.
    expect(await computers.list(dan)).toMatchObject({ canRequest: true, withdrawalAccess: { given: false, readyFrom: null }, own: [], waiting: [], registered: [] }); await nothingRegistered();
    // The response the Billing screen reads. A confirming admin gets the same fields, with other people's computers but never their key IDs.
    const fields = ['actorId', 'authenticator', 'authenticatorReadyFrom', 'canRequest', 'otherApprovers', 'own', 'registered', 'registrationRunning', 'waiting', 'withdrawalAccess'];
    const forDan = await computers.list(dan), forBen = await computers.list(ben); for (const shape of [forDan, forBen]) expect(Object.keys(shape).sort()).toEqual(fields);
    expect(forDan.otherApprovers).toBe(1); expect(Object.keys(forBen.waiting[0]).sort()).toEqual(['email', 'expiresAt', 'id', 'name', 'requestedAt', 'samePerson']); expect(JSON.stringify([forDan, forBen])).not.toContain(laptop.id);
    await q('INSERT INTO auth_financial_identities VALUES($1,$2,false,now())', [cat, 'cat']); await expect(ask(cat, pair())).rejects.toThrow('stopped');
  });
  test('a wrong, reused or too new code approves nothing', async () => {
    const id = await ask(), good = await code(); await expect(computers.decide(ben, id, { decision: 'approve', code: good === '000000' ? '000001' : '000000', keyIdEnding: ending(laptop.id) })).rejects.toThrow('not accepted');
    const other = pair(), second = await ask(cat, other); await computers.decide(ben, second, { decision: 'approve', code: good, keyIdEnding: ending(other.id) });
    await expect(computers.decide(ben, id, { decision: 'approve', code: good, keyIdEnding: ending(laptop.id) })).rejects.toThrow('not accepted');
    // Approving a device needs an authenticator that is at least 5 minutes old.
    await q("UPDATE mfa_devices SET confirmed_at=now()-interval '4 minutes' WHERE user_id=$1", [ben]); await expect(approve(id)).rejects.toThrow('5 minutes');
    expect((await computers.list(ben)).authenticator).toBe('waiting'); expect((await computers.list(ada)).otherApprovers).toBe(1);
    await q('DELETE FROM mfa_devices WHERE user_id=$1', [ben]); await expect(approve(id)).rejects.toThrow('Set up an authenticator');
    expect(await state(id)).toBe('waiting'); await registrar.tick(); expect(await device(laptop.id)).toBeUndefined();
  });
  test('the wrong key ID ending approves nothing, and the fifth try closes the request', async () => {
    const id = await ask(), wrong = async () => computers.decide(ben, id, { decision: 'approve', code: await code(), keyIdEnding: laptop.id.endsWith('00000000') ? '11111111' : '00000000' });
    await expect(computers.decide(ben, id, { decision: 'approve', code: await code() })).rejects.toThrow('last 8 characters');
    for (let i = 0; i < 4; i++) await expect(wrong()).rejects.toThrow('does not match'); expect(await state(id)).toBe('waiting');
    await expect(wrong()).rejects.toThrow('closed'); expect(await state(id)).toBe('refused'); await expect(approve(id)).rejects.toThrow('already decided');
    expect(await emails()).toContain('computer_refused:1'); await nothingRegistered(); expect(await state(await ask())).toBe('waiting');
  });
  test('expired, cancelled and refused requests cannot be approved', async () => {
    const old = await ask(); await force("UPDATE approval_computer_requests SET expires_at=now()-interval '1 second'");
    await expect(approve(old)).rejects.toThrow('expired'); expect((await computers.list(ada)).own[0].state).toBe('expired'); await registrar.tick(); expect(await state(old)).toBe('expired'); expect(await emails()).toContain('computer_expired:1');
    const cancelled = await ask(); await expect(computers.cancel(ben, cancelled)).rejects.toThrow('no longer'); await computers.cancel(ada, cancelled); await expect(approve(cancelled)).rejects.toThrow('already decided');
    const refused = await ask(); await computers.decide(cat, refused, { decision: 'refuse', code: await code() }); await expect(approve(refused)).rejects.toThrow('already decided');
    await expect(q("UPDATE approval_computer_requests SET state='waiting' WHERE id=$1", [refused])).rejects.toThrow('already decided'); await nothingRegistered();
  });
  test('a request must be signed by its own key, for the same person', async () => {
    await expect(ask(ada, laptop, randomUUID(), pair().key)).rejects.toThrow('could not be checked');
    const requestId = randomUUID(), signature = sign(null, computerRequestMessage(requestId, ada, laptop.id), laptop.key).toString('base64url');
    await expect(computers.request(cat, { requestId, publicKey: laptop.der, signature })).rejects.toThrow('could not be checked');
    await ask(ada, laptop, requestId); expect(await ask(ada, laptop, requestId)).toBe(requestId); await expect(ask()).rejects.toThrow('already have a request');
    await expect(ask(cat)).rejects.toThrow('already'); expect((await one('SELECT count(*)::int AS n FROM approval_computer_requests')).n).toBe(1);
  });
  test('a forged, changed, swapped or old approval registers nothing', async () => {
    const attempt = async (change: (order: any) => any) => {
      laptop = pair(); const id = await ask(); await approve(id); const { approval } = await one('SELECT approval FROM approval_computer_requests WHERE id=$1', [id]);
      await admin.query(`SET session_replication_role=replica; UPDATE approval_computer_requests SET approval='${JSON.stringify(change(approval))}' WHERE id='${id}'; RESET session_replication_role`);
      await registrar.tick(); expect(await state(id)).toBe('failed'); expect(await device(laptop.id)).toBeUndefined();
    };
    await attempt(o => ({ ...o, deciderId: cat })); await attempt(o => ({ ...o, signature: 'A'.repeat(86) })); await attempt(o => ({ ...o, issuedAt: o.issuedAt - 1, expiresAt: o.expiresAt - 1 }));
    await attempt(o => ({ ...o, kind: 'remove' })); expect(await emails()).toContain('computer_failed:1');
    laptop = pair(); const id = await ask(); await approve(id); const real = Date.now(); jest.spyOn(Date, 'now').mockReturnValue(real + 25 * 3_600_000); await registrar.tick(); expect(await state(id)).toBe('failed');
  });
  test('access removed after the approval stops the registration', async () => {
    const lose = async (change: () => Promise<unknown>) => { laptop = pair(); const id = await ask(); await approve(id); await change(); await registrar.tick(); expect(await state(id)).toBe('failed'); expect(await device(laptop.id)).toBeUndefined(); };
    await lose(() => q("UPDATE platform_user_role_grants SET state='revoked' WHERE user_id=$1", [ben])); await q("UPDATE platform_user_role_grants SET state='active'");
    await lose(() => q("UPDATE platform_user_role_grants SET state='revoked' WHERE user_id=$1", [ada])); await q("UPDATE platform_user_role_grants SET state='active'");
    await lose(() => q('UPDATE auth_financial_identities SET active=false WHERE user_id=$1', [ada])); await q('UPDATE auth_financial_identities SET active=true');
    await lose(() => q("UPDATE users SET status='SUSPENDED' WHERE id=$1", [ada])); await q("UPDATE users SET status='ACTIVE'");
    // Losing only Withdrawal approvals does not: Ada is still a Platform Admin, and the computer gives her no power.
    laptop = pair(); const id = await ask(); await approve(id); await q("UPDATE platform_user_role_grants SET state='revoked' WHERE user_id=$1 AND scope='auth_finance'", [ada]); await registrar.tick(); expect(await state(id)).toBe('registered');
  });
  test('PLAN-0220: any Platform Admin can register early, and access given later still waits 48 hours', async () => {
    const early = async (user: string) => { laptop = pair(); const id = await ask(user); expect(await approve(id, user === ben ? cat : ben)).toMatchObject({ state: 'approved' }); await registrar.tick(); expect(await state(id)).toBe('registered'); return id; };
    const source = new PostgresEvidenceSource(admin as any), accepted = async () => (await source.platformAdmins()).map(a => a.actorId), access = async () => (await computers.list(dan)).withdrawalAccess;
    await early(ben); await early(dan); await force("UPDATE financial_authority.admin_devices SET usable_from=now()-interval '9 days'; UPDATE auth_financial_identities SET recovery_cleared_at=now()-interval '9 days'");
    expect((await computers.list(ben)).withdrawalAccess).toEqual({ given: false, readyFrom: null }); expect(await accepted()).toEqual([]);
    const give = (ago: string) => q(`INSERT INTO platform_user_role_grants(user_id,role_key,scope,valid_from) VALUES($1,'super_admin','auth_finance',now()-interval '${ago}')`, [dan]), at = (ago: string) => q(`UPDATE platform_user_role_grants SET state='active',valid_from=now()-interval '${ago}' WHERE user_id=$1 AND scope='auth_finance'`, [dan]);
    await give('0 hours'); expect(await accepted()).toEqual([]); const shown = await access(); expect(shown.given).toBe(true); expect(Math.abs(Date.parse(shown.readyFrom!) - Date.now() - policy.recoveryCooldownMs)).toBeLessThan(60_000);
    await at('47 hours 59 minutes'); expect(await accepted()).toEqual([]); await at('48 hours 1 minute'); expect(await accepted()).toEqual([dan]); expect(Date.parse((await access()).readyFrom!)).toBeLessThan(Date.now());
    // Removed and given again: the wait starts again.
    await q("UPDATE platform_user_role_grants SET state='revoked' WHERE user_id=$1 AND scope='auth_finance'", [dan]); expect(await accepted()).toEqual([]); expect(await access()).toEqual({ given: false, readyFrom: null }); await at('1 hour'); expect(await accepted()).toEqual([]);
    // The latest of the other waits is shown, and a missing step gives no date.
    await at('9 days'); await q("UPDATE mfa_devices SET confirmed_at=now()-interval '1 hour' WHERE user_id=$1", [dan]); expect(Date.parse((await access()).readyFrom!) - Date.now()).toBeGreaterThan(46 * 3_600_000);
    await q('DELETE FROM mfa_devices WHERE user_id=$1', [dan]); expect(await access()).toEqual({ given: true, readyFrom: null });
  });
  test('two admins deciding at once make one decision', async () => {
    const id = await ask(), shared = await code();
    const results = await Promise.allSettled([computers.decide(ben, id, { decision: 'approve', code: shared, keyIdEnding: ending(laptop.id) }), computers.decide(cat, id, { decision: 'refuse', code: shared })]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1); expect(['approved', 'refused']).toContain(await state(id));
  });
  test('a failed registration leaves nothing behind, and a lost result is finished without registering twice', async () => {
    const id = await ask(); await approve(id);
    await q("ALTER TABLE financial_authority.notices ADD CONSTRAINT broken CHECK(audience<>'security') NOT VALID");
    try { await expect(registrar.tick()).rejects.toThrow(); expect(await state(id)).toBe('approved'); for (const table of ['admin_devices', 'device_audit', 'notices']) expect((await one(`SELECT count(*)::int AS n FROM financial_authority.${table}`)).n).toBe(0); }
    finally { await q('ALTER TABLE financial_authority.notices DROP CONSTRAINT broken'); }
    await registrar.tick(); await force(`UPDATE approval_computer_requests SET state='approved',usable_from=NULL WHERE id='${id}'`);
    await registrar.tick(); expect(await state(id)).toBe('registered'); expect((await one('SELECT count(*)::int AS n FROM financial_authority.device_audit')).n).toBe(1); expect((await one('SELECT count(*)::int AS n FROM financial_authority.notices')).n).toBe(2);
  });
  test('any Platform Admin can remove a computer, at any time, and its key never works again', async () => {
    const id = await ask(); await approve(id); await registrar.tick(); await expect(computers.remove(dan, id, await code())).rejects.toThrow('Platform Admin');
    await expect(computers.remove(cat, id, 'abcdef')).rejects.toThrow('not accepted'); expect(await computers.remove(cat, id, await code())).toEqual({ id, state: 'removing' });
    await registrar.tick(); await registrar.tick(); expect((await device(laptop.id)).active).toBe(false); expect(await state(id)).toBe('removed');
    expect((await q('SELECT kind FROM financial_authority.notices')).filter(r => r.kind === 'device_revoked')).toHaveLength(2); await expect(ask()).rejects.toThrow('cannot be used again');
    await expect(q('UPDATE financial_authority.admin_devices SET active=true')).rejects.toThrow('only be removed');
  });
  test('nothing is accepted while the registration job is not running, but removing still works', async () => {
    const id = await ask(), stop = () => q("UPDATE approval_computer_job SET seen_at=now()-interval '6 minutes'"); await stop();
    await expect(approve(id)).rejects.toThrow('cannot be registered right now'); await expect(ask(cat, pair())).rejects.toThrow('cannot be registered right now'); expect(await state(id)).toBe('waiting'); expect((await computers.list(ada)).registrationRunning).toBe(false);
    await registrar.tick(); expect((await computers.list(ada)).registrationRunning).toBe(true); await approve(id); await registrar.tick();
    await stop(); expect((await computers.remove(ben, id, await code())).state).toBe('removing');
  });
  test('admins who cannot open the Billing screen are not emailed or counted', async () => {
    await q("DELETE FROM platform_user_role_grants WHERE user_id=$1 AND scope='billing'", [ben]); await ask(); expect(await emails()).toEqual(['computer_waiting:3']); expect((await computers.list(ada)).otherApprovers).toBe(1);
  });
  test('the setup command makes a login that can only register computers, and never sends its password', async () => {
    // Opened before CONNECT is taken away, so the check below reaches the server however long the pool has been idle.
    const gateway = await pools.gateway.connect(), client = await admin.connect(), stored = async () => (await one("SELECT rolpassword FROM pg_authid WHERE rolname='crimfig_registrar'")).rolpassword as string;
    try {
      await q('REVOKE CONNECT ON DATABASE plan0009_test FROM PUBLIC');
      const seen: string[] = [], real = client.query.bind(client); (client as any).query = (text: any, values?: any) => { seen.push(JSON.stringify([text, values])); return real(text, values); };
      await prepare.saveLogin(client, 'made-up-one'); await prepare.saveLogin(client, 'made-up-two'); expect(seen.join()).not.toContain('made-up'); delete (client as any).query;
      await q("ALTER ROLE crimfig_registrar PASSWORD 'made-up-three'"); const salt = Buffer.from((await stored()).split(/[:$]/)[2], 'base64'); expect(prepare.storedPassword('made-up-three', salt)).toBe(await stored());
      const url = new URL(process.env.PLAN0009_PG_URL!); url.username = 'crimfig_registrar'; const login = new Pool({ connectionString: url.href, max: 1 });
      try { await prepare.checkLogin(login); await assertRegistrarRole(login); } finally { await login.end(); }
      await expect(prepare.checkLogin(gateway)).rejects.toThrow('wrong permissions');
      await q('GRANT crimfig_gateway TO crimfig_registrar'); await expect(prepare.saveLogin(client, 'x')).rejects.toThrow('another group');
    } finally { gateway.release(); client.release(); await q('GRANT CONNECT ON DATABASE plan0009_test TO PUBLIC; REVOKE CONNECT ON DATABASE plan0009_test FROM crimfig_registrar; DROP ROLE crimfig_registrar'); }
  });
  test('a wrong key ID keeps the code, and stopping needs no code', async () => {
    const id = await ask(), kept = await code(), wrong = laptop.id.endsWith('00000000') ? '11111111' : '00000000';
    await expect(computers.decide(ben, id, { decision: 'approve', code: kept, keyIdEnding: wrong })).rejects.toThrow('does not match');
    await expect(computers.decide(ben, id, { decision: 'approve', keyIdEnding: ending(laptop.id) })).rejects.toThrow('authenticator app');
    expect((await computers.decide(ben, id, { decision: 'approve', code: kept, keyIdEnding: ending(laptop.id) })).state).toBe('approved'); await registrar.tick();
    await expect(computers.remove(ben, id)).rejects.toThrow('authenticator app'); expect(await state(id)).toBe('registered');
    expect(await computers.remove(ada, id)).toEqual({ id, state: 'removing' }); await registrar.tick(); expect((await device(laptop.id)).active).toBe(false);
    const next = pair(), again = await ask(ada, next); await expect(computers.decide(ada, again, { decision: 'refuse' })).rejects.toThrow('different person'); await expect(computers.decide(dan, again, { decision: 'refuse' })).rejects.toThrow('Platform Admin');
    expect(await computers.decide(ben, again, { decision: 'refuse' })).toEqual({ id: again, state: 'refused' });
  });
  test('a removal signed with an old Auth key can be signed again', async () => {
    const id = await ask(); await approve(id); await registrar.tick(); const old = pair(); Object.assign(config.FINANCIAL_AUTH, { SIGNING_PRIVATE_KEY: old.private }); await computers.remove(ben, id, await code());
    await expect(registrar.tick()).rejects.toThrow('Removal order rejected'); expect((await device(laptop.id)).active).toBe(true); expect((await computers.list(ada)).registrationRunning).toBe(true);
    Object.assign(config.FINANCIAL_AUTH, { SIGNING_PRIVATE_KEY: auth.private }); await computers.remove(ben, id, await code()); await registrar.tick(); expect((await device(laptop.id)).active).toBe(false);
  });
  test('asking again and again stops after five requests in a day', async () => {
    for (let i = 0; i < 5; i++) await computers.cancel(ada, await ask()); await expect(ask()).rejects.toThrow('too many times');
  });
  test('computers changed with the setup script also wait, and appear in the app', async () => {
    const script = async (input: object) => { const c = await pools.provisioner.connect(); try { return await setup.device(c, { operator: 'Ada', verifiedBy: 'Ben', ...input }); } finally { c.release(); } };
    const made = await script({ command: 'device', userId: ada, personId: 'ada', publicKey: laptop.der }); expect(Date.parse(made.usableFrom) - Date.now()).toBeGreaterThan(policy.recoveryCooldownMs - 60_000);
    await registrar.tick(); await registrar.tick(); const { registered } = await computers.list(ben); expect(registered).toHaveLength(1); expect(registered[0]).toMatchObject({ email: '1@example.test', state: 'registered' });
    await script({ command: 'device-off', keyId: laptop.id }); await registrar.tick(); expect((await computers.list(ben)).registered).toEqual([]);
  });
  test('another admin is never shown the key ID, and nobody else sees the list', async () => {
    const id = await ask(), hidden = [laptop.id, ending(laptop.id), laptop.der], seen = async () => JSON.stringify([await computers.list(ben), await computers.list(cat), await q('SELECT kind,detail FROM security_email_outbox')]);
    const text = await seen(); expect(text).toContain('1@example.test'); for (const value of hidden) expect(text).not.toContain(value);
    await approve(id); await registrar.tick(); const after = await seen(); for (const value of hidden) expect(after).not.toContain(value);
    const own = await computers.list(ada); expect(own.own[0]).toMatchObject({ id, keyId: laptop.id, state: 'registered' }); expect(own).toMatchObject({ canRequest: true, otherApprovers: 2, authenticator: 'ready' });
  });
  test('each database login can do only its own job', async () => {
    await assertRegistrarRole(pools.provisioner); for (const name of ['gateway', 'worker']) await expect(assertRegistrarRole(pools[name])).rejects.toThrow(); await expect(assertRegistrarRole(admin)).rejects.toThrow('Privileged');
    const insert = "INSERT INTO financial_authority.admin_devices(key_id,actor_id,person_id,public_key,active,usable_from) VALUES('device-x','x','x','x',true,now()-interval '9 days')";
    for (const name of ['gateway', 'worker']) { await expect(pools[name].query(insert)).rejects.toThrow('permission denied'); await expect(pools[name].query('UPDATE financial_authority.admin_devices SET active=false')).rejects.toThrow('permission denied'); }
    await expect(pools.provisioner.query('SELECT * FROM financial_authority.intents')).rejects.toThrow('permission denied');
    // Even the login that registers computers cannot shorten the wait.
    await pools.provisioner.query(insert); expect((await device('device-x')).usable_from.getTime() - Date.now()).toBeGreaterThan(policy.recoveryCooldownMs - 60_000);
    await expect(pools.provisioner.query("UPDATE financial_authority.admin_devices SET usable_from=now()")).rejects.toThrow('permission denied');
  });
  test('a 6-minute-old authenticator approves a device, and nothing else gets the shorter wait', async () => {
    expect([policy.recoveryCooldownMs, policy.adminAuthenticatorWaitMs]).toEqual([48 * 3_600_000, 48 * 3_600_000]);
    const id = await ask(); await q("UPDATE mfa_devices SET confirmed_at=now()-interval '6 minutes' WHERE user_id=$1", [ben]);
    expect((await computers.list(ben)).authenticator).toBe('ready'); expect((await computers.list(ada)).otherApprovers).toBe(2);
    await approve(id); await registrar.tick(); expect(await state(id)).toBe('registered');
    expect((await device(laptop.id)).usable_from.getTime() - Date.now()).toBeGreaterThan(policy.recoveryCooldownMs - 60_000);
    await expect(computers.remove(ben, id, await code())).rejects.toThrow('48 hours');
    await expect(mfa.confirmMoneyAction(ben, await code(), async () => ({}))).rejects.toThrow('48 hours');
  });
  test('the approver check uses the central 48-hour setting', async () => {
    await q("INSERT INTO auth_financial_identities VALUES($1,'ada',true,now()-interval '9 days')", [ada]); const source = new PostgresEvidenceSource(admin as any), found = async () => (await source.platformAdmins()).map(a => a.actorId);
    expect(policy.recoveryCooldownMs).toBe(48 * 3_600_000); await q("UPDATE mfa_devices SET confirmed_at=now()-interval '47 hours' WHERE user_id=$1", [ada]); expect(await found()).toEqual([]);
    await q("UPDATE mfa_devices SET confirmed_at=now()-interval '49 hours' WHERE user_id=$1", [ada]); expect(await found()).toEqual([ada]);
  });
});
