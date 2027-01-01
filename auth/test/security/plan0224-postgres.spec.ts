jest.mock('../../src/config/config', () => ({ config: { JWT: { ACCESS_SECRET: 'plan0224-local-only-signing-key' }, ENCRYPTION: { KEY: 'ab'.repeat(32) }, FINANCIAL_AUTH: {} } }));
// The real one-time-code library, loaded by Node because Jest cannot parse its ESM dependency.
jest.mock('otplib', () => jest.requireActual('node:module').Module._load(require.resolve('otplib'), module, false));
import { ValidationPipe, VersioningType } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { spawnSync } from 'child_process';
import { createCipheriv, randomBytes, randomUUID } from 'crypto';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { Pool } from 'pg';
import * as schema from '@crimfig/database/schema';
import { AdsStaffGrants } from '../../../api/ads-api/src/modules/security/ads-staff-grants';
import { PostgresEvidenceSource } from '../../../api/billing-api/src/financial-security/evidence-source';
import { BillingStaffGrants } from '../../../api/billing-api/src/modules/security/billing-staff-grants';
import { WithdrawalApprovalsController } from '../../../api/billing-api/src/modules/withdrawals/withdrawal-approvals.controller';
import { MfaService } from '../../src/modules/mfa/mfa.service';
import { isAdministratorAnywhere, isPlatformAdministrator } from '../../src/modules/mfa/mfa.policy';
import { EmailTemplatesController } from '../../src/modules/email/email-templates.controller';
import { ErrorDiagnosticsController } from '../../src/modules/error-monitor/error-diagnostics.controller';
import { ErrorMonitorAdminController } from '../../src/modules/error-monitor/error-monitor.controller';
import { ActionConfirmationService } from '../../src/modules/platform-access/action-confirmation.service';
import { ApprovalComputersService } from '../../src/modules/platform-access/approval-computers.service';
import { PlatformAccessController } from '../../src/modules/platform-access/platform-access.controller';
import { PlatformAccessService } from '../../src/modules/platform-access/platform-access.service';
import { AuthStaffGrants } from '../../src/security/auth-staff-grants';
import { AuthStaffRoleGuard } from '../../src/security/auth-staff-role.guard';
import { JwtStrategy } from '../../src/strategies/jwt.strategy';
const { generateSecret, generateSync } = require('otplib');

const sqlFile = (name: string) => readFileSync(resolve(__dirname, '../../../database/migrations', name), 'utf8');
const DAY = 86_400_000;
const run = process.env.PLAN0009_PG_URL ? describe : describe.skip;
run('PLAN0224 one-step Platform Admin on real PostgreSQL', () => {
  let pool: Pool, db: any, service: PlatformAccessService, computers: ApprovalComputersService, mfa: MfaService, app: any, origin: string;
  const jwt = new JwtService({ secret: 'plan0224-local-only-signing-key' }), secrets = new Map<string, string>();
  const q = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;

  beforeAll(async () => {
    const url = new URL(process.env.PLAN0009_PG_URL!);
    if (url.hostname !== '127.0.0.1' || url.port !== '25456' || url.pathname !== '/plan0009_test' || url.username !== 'plan0009test') throw Error('Disposable PostgreSQL required');
    pool = new Pool({ connectionString: url.href, max: 8, statement_timeout: 10000 }); db = drizzle(pool, { schema });
    await q(`CREATE TABLE users(id uuid PRIMARY KEY,status text NOT NULL,mfa_enabled boolean NOT NULL DEFAULT false,email text,created_at timestamptz DEFAULT now());
      CREATE TABLE individual_profiles(user_id uuid UNIQUE REFERENCES users(id),full_name text,display_name text);
      CREATE TABLE mfa_devices(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),user_id uuid REFERENCES users(id),type text,nickname text,credential_id text UNIQUE,counter text DEFAULT '0',is_primary boolean DEFAULT false,is_verified boolean,revoked_at timestamptz,created_at timestamptz,last_used_at timestamptz,confirmed_at timestamptz,secret_or_public_key text);
      CREATE TABLE auth_financial_totp_uses(device_id uuid REFERENCES mfa_devices(id),step bigint,used_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(device_id,step));
      CREATE TABLE auth_mfa_attempts(id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,user_id uuid NOT NULL REFERENCES users(id),failed_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE auth_financial_identities(user_id uuid PRIMARY KEY REFERENCES users(id),person_id text NOT NULL,active boolean NOT NULL DEFAULT true,recovery_cleared_at timestamptz NOT NULL)`);
    // The services read whole rows, so the columns these tests do not use must exist too.
    for (const table of [schema.users, schema.mfaDevices]) for (const column of Object.values(getTableColumns(table)) as any[])
      await q(`ALTER TABLE ${getTableName(table)} ADD COLUMN IF NOT EXISTS "${column.name}" text`);
    for (const name of ['0054_platform_access.sql', '0082_access_requests_three_days.sql']) await q(sqlFile(name));
    await q(sqlFile('0070_withdrawal_requests.sql').match(/CREATE TABLE IF NOT EXISTS security_email_outbox \([\s\S]*?\n\);/)![0]);
    // Access that existed before the migration, to compare afterwards.
    const before = randomUUID(); await q("INSERT INTO users VALUES($1,'ACTIVE',true,'before@example.test')", [before]);
    await q("INSERT INTO platform_user_role_grants(user_id,role_key,scope,state,source,valid_from) SELECT $1,'super_admin',s,'active','old',now()-interval '9 days' FROM unnest(ARRAY['auth','auth_finance']) s", [before]);
    const all = 'SELECT * FROM platform_user_role_grants ORDER BY id', old = await q(all);
    for (const statement of sqlFile('0086_one_step_platform_admin.sql').split('--> statement-breakpoint')) await q(statement);
    expect(await q(all)).toEqual(old);
    await q("DELETE FROM platform_user_role_grants"); await q('DELETE FROM users');

    mfa = new MfaService(db, {} as any); service = new PlatformAccessService(db, mfa); computers = new ApprovalComputersService(db, mfa);
    const testing = await Test.createTestingModule({
      imports: [PassportModule.register({ defaultStrategy: 'jwt' }), ThrottlerModule.forRoot([{ name: 'short', ttl: 60000, limit: 10000 }, { name: 'medium', ttl: 60000, limit: 10000 }])],
      controllers: [PlatformAccessController],
      providers: [JwtStrategy, { provide: 'DATABASE', useValue: db }, { provide: ActionConfirmationService, useValue: {} }, { provide: PlatformAccessService, useValue: service }, { provide: ApprovalComputersService, useValue: computers }],
    }).overrideGuard(ThrottlerGuard).useValue({ canActivate: () => true }).compile();
    app = testing.createNestApplication({ logger: false }); app.setGlobalPrefix('api'); app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0, '127.0.0.1'); origin = await app.getUrl();
  }, 30000);
  afterAll(async () => { await app?.close(); await pool?.end(); });
  beforeEach(async () => { await q('DELETE FROM security_email_outbox'); });

  const give = (id: string, role: string, scope: string, more: { expires?: Date | null; state?: string; from?: string } = {}) =>
    q("INSERT INTO platform_user_role_grants(user_id,role_key,scope,state,source,valid_from,expires_at) VALUES($1,$2,$3,$4,'fixture',now()-$5::interval,$6)", [id, role, scope, more.state ?? 'active', more.from ?? '30 days', more.expires ?? null]);
  async function user(...rows: string[]) {
    const id = randomUUID(), secret = generateSecret(), iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', Buffer.from('ab'.repeat(32), 'hex'), iv);
    const sealed = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    await q("INSERT INTO users(id,status,mfa_enabled,email) VALUES($1,'ACTIVE',true,$2)", [id, `${id}@example.test`]);
    await q("INSERT INTO mfa_devices(user_id,type,is_verified,created_at,confirmed_at,secret_or_public_key) VALUES($1,'TOTP',true,now()-interval '30 days',now()-interval '30 days',$2)", [id, Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString('base64')]);
    secrets.set(id, secret);
    for (const row of rows) await give(id, ...(row.split(':') as [string, string]));
    return id;
  }
  const FULL = ['super_admin:ads', 'super_admin:billing', 'platform_admin:auth'], MANAGER = [...FULL, 'super_admin:auth'];
  const code = (id: string) => generateSync({ secret: secrets.get(id), epoch: Math.floor(Date.now() / 1000) });
  const has = async (id: string) => (await q("SELECT role_key||':'||scope AS row FROM platform_user_role_grants WHERE user_id=$1 AND state='active' AND (expires_at IS NULL OR expires_at>now()) ORDER BY 1", [id])).map(r => r.row);
  const ask = (actor: string, target: string, choices: string[], more: object = {}) => ({ requestId: randomUUID(), targetUserId: target, action: 'grant', choices, code: code(actor), ...more }) as any;
  /** Each code works once, so every change gets its own two admins. */
  async function change(target: string, choices: string[], more: object = {}) {
    const actor = await user(...MANAGER), reviewer = await user(...MANAGER), input = ask(actor, target, choices, more);
    await service.change(actor, input);
    return { actor, reviewer, input, result: await service.decideChange(reviewer, input.requestId, { decision: 'approve', code: code(reviewer) }) };
  }
  const http = (actor: string | null, path: string, body?: object) => fetch(`${origin}/api/v1/auth/platform-access${path}`, { method: body ? 'POST' : 'GET',
    headers: { ...(actor ? { Authorization: `Bearer ${jwt.sign({ sub: actor, type: 'access' }, { expiresIn: '10m' })}` } : {}), 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });

  it('gives Platform Admin in one request and never adds an Advanced power by itself', async () => {
    const target = await user(), { result, input } = await change(target, ['platform_admin']);
    expect(result).toEqual({ id: input.requestId, state: 'approved', choices: ['platform_admin'] });
    expect(await has(target)).toEqual([...FULL].sort());
    expect(await new AdsStaffGrants(db).rolesFor(target)).toEqual(['super_admin']);
    expect(await new BillingStaffGrants(db).rolesFor(target)).toEqual(['super_admin']);
    expect(await new AuthStaffGrants(db).rolesFor(target)).toEqual(['platform_admin']);
    const emails = await q('SELECT kind,user_id,detail FROM security_email_outbox ORDER BY user_id NULLS LAST');
    expect(emails).toEqual([{ kind: 'admin_access_given', user_id: target, detail: { access: 'Platform Admin', audience: 'account' } }, { kind: 'admin_access_given', user_id: null, detail: { access: 'Platform Admin', audience: 'security' } }]);
    expect((await q("SELECT count(*)::int AS n FROM platform_role_audit WHERE target_user_id=$1 AND action='approved'", [target]))[0].n).toBe(3);
  });
  it('gives both Advanced powers in the same request', async () => {
    const target = await user(); await change(target, ['approve_withdrawals', 'platform_admin', 'manage_access']);
    expect(await has(target)).toEqual([...MANAGER, 'super_admin:auth_finance'].sort());
    expect((await q('SELECT detail FROM security_email_outbox WHERE user_id IS NULL'))[0].detail.access).toBe('Manage admin access, Approve withdrawals, Platform Admin');
  });
  it('refuses an Advanced power for someone who is not a Platform Admin, and uses no code', async () => {
    const actor = await user(...MANAGER), target = await user('super_admin:ads', 'super_admin:billing');
    await expect(service.change(actor, ask(actor, target, ['approve_withdrawals']))).rejects.toThrow('Only a Platform Admin');
    await give(target, 'platform_admin', 'auth');
    expect((await service.change(actor, ask(actor, target, ['approve_withdrawals']))).state).toBe('pending');
  });
  it('saves every row or none when one part changed while the request waited', async () => {
    const actor = await user(...MANAGER), reviewer = await user(...MANAGER), target = await user(), input = ask(actor, target, ['platform_admin']);
    await service.change(actor, input); await give(target, 'super_admin', 'billing', { state: 'revoked' });
    await expect(service.decideChange(reviewer, input.requestId, { decision: 'approve', code: code(reviewer) })).rejects.toThrow('Assignment changed');
    expect(await has(target)).toEqual([]); expect(await q("SELECT 1 FROM platform_role_change_requests WHERE group_id=$1 AND state<>'pending'", [input.requestId])).toEqual([]);
  });
  it('a retry uses no second code, and a reused request with other details is refused', async () => {
    const actor = await user(...MANAGER), target = await user(), input = ask(actor, target, ['platform_admin']);
    await service.change(actor, input);
    expect(await service.change(actor, { ...input, code: '000000' })).toEqual({ id: input.requestId, state: 'pending', choices: ['platform_admin'] });
    await expect(service.change(actor, { ...input, choices: ['platform_admin', 'manage_access'] })).rejects.toThrow('already used');
    expect((await q('SELECT count(*)::int AS n FROM platform_role_change_requests WHERE group_id=$1', [input.requestId]))[0].n).toBe(3);
  });
  it('two approvals at the same moment count once', async () => {
    const actor = await user(...MANAGER), reviewer = await user(...MANAGER), target = await user(), input = ask(actor, target, ['platform_admin']), answer = code(reviewer);
    await service.change(actor, input);
    const done = await Promise.all([1, 2, 3].map(() => service.decideChange(reviewer, input.requestId, { decision: 'approve', code: answer })));
    expect(done.every((d: any) => d.state === 'approved')).toBe(true);
    expect((await q("SELECT count(*)::int AS n FROM platform_role_audit WHERE target_user_id=$1 AND action='approved'", [target]))[0].n).toBe(3);
    expect((await q('SELECT count(*)::int AS n FROM security_email_outbox'))[0].n).toBe(2);
  });
  it('refuses your own request, your own access, and a second account of the same person', async () => {
    const actor = await user(...MANAGER), second = await user(...MANAGER), target = await user(...MANAGER);
    const input = ask(actor, target, ['approve_withdrawals']); await service.change(actor, input);
    const approve = (who: string) => service.decideChange(who, input.requestId, { decision: 'approve', code: code(who) });
    await expect(approve(actor)).rejects.toThrow('different Platform Admin');
    await expect(approve(target)).rejects.toThrow('for yourself');
    for (const id of [actor, second]) await q("INSERT INTO auth_financial_identities VALUES($1,'one-person',true,now())", [id]);
    await expect(approve(second)).rejects.toThrow('different person');
    expect(await has(target)).not.toContain('super_admin:auth_finance');
    // The older single requests follow the same rules.
    const single = { requestId: randomUUID(), targetUserId: target, roleKey: 'ads_support', scope: 'ads', action: 'grant', reason: 'Single request', code: code(second) } as any;
    await service.propose(second, single);
    await expect(service.decide(target, single.requestId, { decision: 'approve', code: code(target) })).rejects.toThrow('for yourself');
  });
  it('refuses a missing, wrong or new authenticator', async () => {
    const actor = await user(...MANAGER), target = await user();
    await expect(service.change(actor, ask(actor, target, ['platform_admin'], { code: '000000' }))).rejects.toThrow('fresh eligible');
    await q("UPDATE mfa_devices SET confirmed_at=now()-interval '47 hours' WHERE user_id=$1", [actor]);
    await expect(service.change(actor, ask(actor, target, ['platform_admin']))).rejects.toThrow('fresh eligible');
    await q('UPDATE users SET mfa_enabled=false WHERE id=$1', [actor]);
    await expect(service.change(actor, ask(actor, target, ['platform_admin']))).rejects.toThrow('MFA');
  });
  it('rejecting gives nothing, and a group cannot be decided one row at a time or edited', async () => {
    const actor = await user(...MANAGER), reviewer = await user(...MANAGER), target = await user(), input = ask(actor, target, ['platform_admin']);
    await service.change(actor, input); const [row] = await q('SELECT id FROM platform_role_change_requests WHERE group_id=$1', [input.requestId]);
    await expect(service.decide(reviewer, row.id, { decision: 'approve', code: code(reviewer) })).rejects.toThrow('not found');
    await expect(q('UPDATE platform_role_change_requests SET group_id=gen_random_uuid() WHERE id=$1', [row.id])).rejects.toThrow('immutable');
    await expect(q("UPDATE platform_role_change_requests SET choices='{manage_access}' WHERE id=$1", [row.id])).rejects.toThrow('immutable');
    expect((await service.decideChange(reviewer, input.requestId, { decision: 'reject', code: code(reviewer) }) as any).state).toBe('rejected');
    expect(await has(target)).toEqual([]); expect(await q('SELECT 1 FROM security_email_outbox')).toEqual([]);
  });
  it('removing Platform Admin removes the Advanced powers too and stops open sessions at once', async () => {
    const target = await user(...MANAGER, 'super_admin:auth_finance', 'ads_support:ads'), spare = await user('super_admin:auth_finance');
    expect((await http(target, '')).status).toBe(200);
    await change(target, ['platform_admin'], { action: 'revoke' });
    expect(await has(target)).toEqual(['ads_support:ads']); expect((await http(target, '')).status).toBe(403); expect(await has(spare)).toHaveLength(1);
  });
  it('removing one Advanced power keeps Platform Admin', async () => {
    const target = await user(...MANAGER); await change(target, ['manage_access'], { action: 'revoke' });
    expect(await has(target)).toEqual([...FULL].sort());
    const older = await user('super_admin:ads', 'super_admin:billing', 'super_admin:auth'), actor = await user(...MANAGER);
    await expect(service.change(actor, ask(actor, older, ['manage_access'], { action: 'revoke' }))).rejects.toThrow('Give them Platform Admin again first');
  });
  it('always keeps two people who can give access', async () => {
    await q("UPDATE platform_user_role_grants SET state='revoked' WHERE role_key='super_admin' AND scope='auth'");
    const a = await user(...MANAGER), b = await user(...MANAGER), c = await user(...MANAGER);
    const remove = ask(a, c, ['manage_access'], { action: 'revoke' }); await service.change(a, remove);
    await service.decideChange(b, remove.requestId, { decision: 'approve', code: code(b) });
    expect(await has(c)).toEqual([...FULL].sort());
    // Codes are single use, so clear them for the next steps of this small group.
    const again = () => q('DELETE FROM auth_financial_totp_uses');
    await again(); const last = ask(a, a, ['manage_access'], { action: 'revoke' }); await service.change(a, last);
    await expect(service.decideChange(b, last.requestId, { decision: 'approve', code: code(b) })).rejects.toThrow('Two people');
    await again(); const ending = ask(a, a, ['platform_admin', 'manage_access'], { grantExpiresAt: new Date(Date.now() + DAY).toISOString() }); await service.change(a, ending);
    await expect(service.decideChange(b, ending.requestId, { decision: 'approve', code: code(b) })).rejects.toThrow('Two people');
    expect(await has(a)).toContain('super_admin:auth');
  });
  it('Advanced never ends later than Platform Admin, and extending keeps the 48-hour start', async () => {
    const soon = new Date(Date.now() + 5 * DAY), target = await user(), actor = await user(...MANAGER);
    for (const row of FULL) await give(target, ...(row.split(':') as [string, string]), { expires: soon });
    await expect(service.change(actor, ask(actor, target, ['approve_withdrawals']))).rejects.toThrow('cannot end later');
    await give(target, 'super_admin', 'auth_finance', { expires: soon, from: '9 days' });
    await change(target, ['platform_admin', 'approve_withdrawals']);
    expect(await q("SELECT expires_at,now()-valid_from>interval '8 days' AS kept FROM platform_user_role_grants WHERE user_id=$1 AND scope='auth_finance'", [target])).toEqual([{ expires_at: null, kept: true }]);
    await change(target, ['platform_admin'], { grantExpiresAt: soon.toISOString() });
    expect((await q('SELECT DISTINCT expires_at FROM platform_user_role_grants WHERE user_id=$1', [target])).map(r => r.expires_at.toISOString())).toEqual([soon.toISOString()]);
  });

  it('API: who is refused, and which bodies are refused', async () => {
    const plain = await user(), admin = await user(...FULL), finance = await user(...FULL, 'super_admin:auth_finance'), manager = await user(...MANAGER);
    const body = (actor: string, more: object = {}) => ask(actor, plain, ['platform_admin'], more);
    expect((await http(null, '/changes', body(plain))).status).toBe(401);
    for (const who of [plain, admin, finance]) {
      expect((await http(who, '/changes', body(who))).status).toBe(403);
      expect((await http(who, `/changes/${randomUUID()}/decision`, { decision: 'approve', code: '123456' })).status).toBe(403);
      expect((await http(who, '')).status).toBe(403); expect((await http(who, '/mfa-resets')).status).toBe(403);
    }
    for (const bad of [{ choices: [] }, { choices: ['ads_support'] }, { choices: ['platform_admin', 'platform_admin'] }, { choices: 'platform_admin' }, { action: 'delete' }, { reason: 'x' }, { grantExpiresAt: 'soon' }])
      expect((await http(manager, '/changes', body(manager, bad))).status).toBe(400);
    const sent = await http(manager, '/changes', body(manager)); expect(sent.status).toBe(201);
    const { data } = await sent.json() as any; expect(Object.keys(data).sort()).toEqual(['choices', 'id', 'state']);
    const overview = (await (await http(manager, '')).json() as any).data, listed = overview.requests.filter((r: any) => r.group_id === data.id);
    expect(overview.audit.filter((a: any) => a.group_id === data.id).map((a: any) => a.action)).toEqual(['proposed', 'proposed', 'proposed']);
    expect(listed).toHaveLength(3); expect(listed[0].choices).toEqual(['platform_admin']);
  });
  it('a plain Platform Admin gets the everyday Accounts pages but cannot confirm computers or approve money', async () => {
    const admin = await user(...FULL), support = await user('support_agent:auth'), guard = new AuthStaffRoleGuard(new Reflector(), new AuthStaffGrants(db));
    const open = (type: any, id: string) => guard.canActivate({ getHandler: () => type, getClass: () => type, switchToHttp: () => ({ getRequest: () => ({ user: { sub: id } }) }) } as any);
    for (const page of [EmailTemplatesController, ErrorMonitorAdminController, ErrorDiagnosticsController]) { await expect(open(page, admin)).resolves.toBe(true); await expect(open(page, support)).rejects.toThrow('Access denied'); }
    expect(await isAdministratorAnywhere(db, admin)).toBe(true); expect(await isPlatformAdministrator(db, admin)).toBe(false);
    await expect(mfa.confirmAdminAction(admin, code(admin), 0, async () => ({}))).rejects.toThrow('Only a Platform Admin');
    await expect(mfa.confirmMoneyAction(admin, code(admin), async () => ({ ok: true }))).resolves.toEqual({ ok: true });
    await expect(mfa.confirmMoneyAction(support, code(support), async () => ({}))).rejects.toThrow('Only a Platform Admin');
    const refuse = jest.fn().mockResolvedValue({}), billing = new WithdrawalApprovalsController(new BillingStaffGrants(db), {} as any, { refuse } as any);
    const withdraw = (id: string) => billing.refuse({ user: { sub: id } }, 'wd_' + 'a'.repeat(40), { reason: 'Made-up reason' });
    await expect(withdraw(admin)).rejects.toThrow('Withdrawal approvals'); expect(refuse).not.toHaveBeenCalled();
    await give(admin, 'super_admin', 'auth_finance'); await withdraw(admin); expect(refuse).toHaveBeenCalledTimes(1);
  });

  it('tells each person what they can open, and names who can give the rest to staff only', async () => {
    const me = async (id: string) => (await (await http(id, '/me')).json() as any).data;
    expect((await http(null, '/me')).status).toBe(401);
    expect(await me(await user())).toEqual({ staff: false, open: [], needs: {}, givers: [] });
    await q("UPDATE platform_user_role_grants SET state='revoked' WHERE role_key='super_admin' AND scope='auth'");
    const ada = await user(...MANAGER), ben = await user(...MANAGER), gone = await user(...MANAGER), admin = await user(...FULL), support = await user('ads_support:ads');
    await q("INSERT INTO individual_profiles(user_id,full_name) VALUES($1,'Ada'),($2,' '),($3,'Gone')", [ada, ben, gone]);
    await q("UPDATE individual_profiles SET display_name='Ben' WHERE user_id=$1", [ben]); await q("UPDATE users SET status='SUSPENDED' WHERE id=$1", [gone]);
    const plain = await me(admin);
    expect(plain.givers).toEqual(['Ada', 'Ben']); expect((await me(ada)).givers).toEqual(['Ben']);
    for (const open of ['admin_overview', 'billing_admin', 'admin_support', 'error_monitor', 'email_templates', 'report_access']) expect(plain.open).toContain(open);
    expect(plain.needs).toEqual({ report_contact_reveal: 'Report Contact Reviewer', platform_access: 'Manage admin access', approve_withdrawals: 'Approve withdrawals' });
    // Ads Support alone does not open the support requests. Account answers those.
    const ads = await me(support);
    expect(ads.open).toContain('moderation'); expect(ads.open).not.toContain('admin_support'); expect(ads.needs.admin_support).toBe('Platform Admin or Support Agent');
    await q("UPDATE platform_user_role_grants SET state='revoked' WHERE user_id=$1", [support]);
    expect((await me(support)).staff).toBe(false);
  });

  const script = (...args: string[]) => {
    const r = spawnSync(process.execPath, [resolve(__dirname, '../../../scripts/complete-platform-admins.cjs'), ...args], { encoding: 'utf8', env: { ...process.env, DATABASE_URL: process.env.PLAN0009_PG_URL, DB_SSL: 'false' } });
    expect(r.stderr).toBe(''); return JSON.parse(r.stdout);
  };
  it('completes only people with part of Platform Admin, changes no approver, and can be undone', async () => {
    await q("UPDATE platform_user_role_grants SET state='revoked'"); await q("DELETE FROM platform_user_role_grants WHERE source='fixture'");
    const ends = new Date(Date.now() + 9 * DAY), ads = await user('super_admin:ads'), old = await user('super_admin:ads', 'super_admin:billing', 'super_admin:auth'), full = await user(...FULL);
    const money = await user('super_admin:ads', 'super_admin:auth_finance'), worker = await user('super_admin:auth_finance'), support = await user('ads_support:ads'), both = await user('super_admin:billing', 'super_admin:auth_finance');
    const removed = await user('super_admin:ads'); await give(removed, 'super_admin', 'billing', { state: 'revoked' });
    const demoted = await user('super_admin:ads'); await give(demoted, 'super_admin', 'auth', { state: 'revoked' });
    const dated = await user(); await give(dated, 'super_admin', 'billing', { expires: ends });
    const stopped = await user('super_admin:ads'); await q("UPDATE users SET status='SUSPENDED' WHERE id=$1", [stopped]);
    for (const id of [money, worker, both]) await q("INSERT INTO auth_financial_identities VALUES($1,$2,true,now()-interval '9 days')", [id, `account:${id}`]);
    const gateway = async () => (await new PostgresEvidenceSource(pool).platformAdmins()).map(a => a.actorId).sort();
    /** Approving works only with both the gateway's permission and Billing. */
    const canApprove = async () => { const out: string[] = []; for (const id of await gateway()) if ((await new BillingStaffGrants(db).rolesFor(id)).includes('super_admin')) out.push(id); return out; };
    const snapshot = () => q('SELECT user_id,role_key,scope,state,valid_from,expires_at FROM platform_user_role_grants ORDER BY user_id,role_key,scope'), before = await snapshot(), approvers = await canApprove(), listed = await gateway();
    const counts = { completed: 4, alreadyComplete: 1, skippedWithdrawalsWithoutBilling: 1, skippedRemovedBefore: 2 };
    expect(script()).toEqual({ saved: false, ...counts }); expect(await snapshot()).toEqual(before);
    expect(script('--apply')).toEqual({ saved: true, ...counts });
    expect(await has(ads)).toEqual([...FULL].sort()); expect(await has(old)).toEqual([...MANAGER].sort()); expect(await has(both)).toEqual([...FULL, 'super_admin:auth_finance'].sort());
    expect(await has(money)).toEqual(['super_admin:ads', 'super_admin:auth_finance']); expect(await has(worker)).toEqual(['super_admin:auth_finance']);
    expect(await has(support)).toEqual(['ads_support:ads']); expect(await has(removed)).toEqual(['super_admin:ads']); expect(await has(demoted)).toEqual(['super_admin:ads']); expect(await has(stopped)).toEqual(['super_admin:ads']); expect(await has(full)).toHaveLength(3);
    expect((await q('SELECT DISTINCT expires_at FROM platform_user_role_grants WHERE user_id=$1', [dated])).map(r => r.expires_at.toISOString())).toEqual([ends.toISOString()]);
    expect(await canApprove()).toEqual(approvers); expect(await gateway()).toEqual(listed); expect(approvers).toEqual([both]);
    const after = await snapshot(); for (const row of before) expect(after).toContainEqual(row);
    expect((await q('SELECT count(*)::int AS n FROM security_email_outbox'))[0].n).toBe(6);
    expect(script('--apply')).toEqual({ saved: true, ...counts, completed: 0, alreadyComplete: 5 }); expect(await snapshot()).toEqual(after);
    script('--undo'); for (const row of before) expect(await snapshot()).toContainEqual(row); expect(await has(ads)).toEqual(['super_admin:ads']); expect(await has(old)).toHaveLength(3);
  }, 30000);
  it('the old backend would give a new Platform Admin no extra power', async () => {
    const admin = await user(...FULL), known = ['super_admin', 'auth_admin', 'security_admin', 'compliance_officer', 'support_agent'];
    expect((await schema.readPlatformRoles(db, admin, 'auth')).filter(role => known.includes(role))).toEqual([]);
  });
});
