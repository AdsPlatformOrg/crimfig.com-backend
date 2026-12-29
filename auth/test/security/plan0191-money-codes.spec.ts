jest.mock('../../src/config/config', () => ({ config: { ENCRYPTION: { KEY: 'ab'.repeat(32) }, JWT: {}, EMAIL: {}, APP: {} } }));
jest.mock('otplib', () => ({ generateSecret: jest.fn(), generateURI: jest.fn(), verifySync: jest.fn() }));
import 'reflect-metadata';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { MONEY_ACTION_POLICY, moneyActionDigest } from '@crimfig/shared';
import { PgDialect } from 'drizzle-orm/pg-core';
import { ADS_ROLES_KEY } from '../../../api/ads-api/src/modules/security/ads-staff-grants';
import { AdminRewardsControlsController } from '../../../api/ads-api/src/modules/advertiser-milestones/admin-rewards-controls.controller';
import { ProgramControlsService } from '../../../api/ads-api/src/modules/advertiser-milestones/program-controls.service';
import { safeApiError } from '../../../api/ads-api/src/contracts/api-error';
import { ValidationPipe } from '@nestjs/common';
import { PlatformAccessController } from '../../src/modules/platform-access/platform-access.controller';
import { LocationsService } from '../../../api/ads-api/src/modules/locations/locations.service';

const actor = '00000000-0000-4000-8000-000000000001', requestId = '00000000-0000-4000-8000-000000000101';
const transfer = { fromReserve: 'platform_operating_reserve', toReserve: 'promotional_ad_reserve', amountCents: 100, reason: 'Fund promo' } as const;
const service = (rows: (sql: string) => any[]) => {
  const writes: string[] = [], dialect = new PgDialect();
  const execute = jest.fn(async (q: any) => { const { sql } = dialect.sqlToQuery(q); if (/^(insert|update|delete)/i.test(sql.trim())) writes.push(sql); return { rows: rows(sql) }; });
  return { writes, execute, controls: new ProgramControlsService({ execute, transaction: async (work: any) => work({ execute }) } as any) };
};

describe('PLAN-0191 money action fingerprint', () => {
  it('changes with every detail and ignores outer spaces', () => {
    const base = moneyActionDigest('reserve_transfer', transfer);
    expect(base).toMatch(/^[a-f0-9]{64}$/);
    expect(moneyActionDigest('reserve_transfer', { ...transfer, reason: ' Fund promo ' })).toBe(base);
    for (const change of [{ amountCents: 101 }, { toReserve: 'rewards_fund_available' }, { fromReserve: 'cfig_conversion_reserve' }, { reason: 'Other reason' }])
      expect(moneyActionDigest('reserve_transfer', { ...transfer, ...change })).not.toBe(base);
  });
  it('refuses incomplete or invalid details', () => {
    for (const change of [{ amountCents: 0 }, { amountCents: 1.5 }, { amountCents: '100' }, { toReserve: 'elsewhere' }, { toReserve: transfer.fromReserve }, { reason: 'no' }])
      expect(moneyActionDigest('reserve_transfer', { ...transfer, ...change })).toBeNull();
    expect(moneyActionDigest('switch_on', null)).toBeNull();
    expect(moneyActionDigest('anything' as any, transfer)).toBeNull();
  });
});

describe('PLAN-0191 money actions', () => {
  it('keeps the approved limits in code', () => {
    expect(MONEY_ACTION_POLICY).toEqual({ perActionUsdCents: 50_000, perDayUsdCents: 100_000, confirmationMinutes: 5 });
    expect(Object.isFrozen(MONEY_ACTION_POLICY)).toBe(true);
  });
  it('refuses every action without a confirmation and moves nothing', async () => {
    const t = service(sql => sql.includes('AS moved_cents') ? [{ moved_cents: 0 }] : sql.includes('FROM program_feature_switches') ? [{ key: 'bonus_ad_delivery', enabled: false, is_locked_off: false }] : []);
    const refused = { response: { code: 'CONFIRMATION_REQUIRED' } };
    await expect(t.controls.transferBetweenReserves(actor, { ...transfer, requestId })).rejects.toMatchObject(refused);
    await expect(t.controls.recordManualCommitment(actor, { targetPool: 'promotional_ad_reserve', amountCents: 100, commitmentRef: 'seed-1', reason: 'Seed', requestId })).rejects.toMatchObject(refused);
    await expect(t.controls.recordOperatingProceeds(actor, { amountCents: 100, sourceRef: 'batch-1', reason: 'Proceeds', requestId })).rejects.toMatchObject(refused);
    await expect(t.controls.toggleSwitch(actor, 'bonus_ad_delivery', { enabled: true, reason: 'Turn on', requestId }, true)).rejects.toMatchObject(refused);
    expect(t.writes.every(sql => sql.includes('admin_action_confirmations'))).toBe(true);
  });
  it('refuses one cent over the limit before opening a transaction', async () => {
    const t = service(() => []);
    await expect(t.controls.transferBetweenReserves(actor, { ...transfer, amountCents: 50_001, requestId })).rejects.toThrow('at most $500');
    await expect(t.controls.recordManualCommitment(actor, { targetPool: 'promotional_ad_reserve', amountCents: 50_001, commitmentRef: 'seed-1', reason: 'Seed', requestId })).rejects.toThrow('at most $500');
    expect(t.execute).not.toHaveBeenCalled();
  });
  it('stops when the 24-hour total cannot be read', async () => {
    const t = service(() => []);
    await expect(t.controls.transferBetweenReserves(actor, { ...transfer, requestId })).rejects.toThrow('could not be checked');
    expect(t.writes).toEqual([]);
  });
  it('lets finance staff turn a switch off without a code, but not on', async () => {
    const row = { key: 'bonus_ad_delivery', enabled: true, is_locked_off: false };
    const t = service(sql => /FROM program_feature_switches|UPDATE program_feature_switches/.test(sql) ? [row] : []);
    const controller = new AdminRewardsControlsController(t.controls), finance = { user: { sub: actor }, platformRoles: ['ads_finance'] };
    await expect(controller.toggleSwitch(finance, 'bonus_ad_delivery', { enabled: true, reason: 'Turn on', requestId })).rejects.toThrow('Only a super admin');
    expect(t.execute).not.toHaveBeenCalled();
    await expect(controller.toggleSwitch(finance, 'bonus_ad_delivery', { enabled: false, reason: 'Stop it', requestId })).resolves.toMatchObject({ status: 'success' });
    expect(t.writes.some(sql => sql.includes('admin_action_confirmations'))).toBe(false);
    for (const name of ['transferReserves', 'recordManualCommitment', 'recordOperatingProceeds'] as const)
      expect(Reflect.getMetadata(ADS_ROLES_KEY, AdminRewardsControlsController.prototype[name])).toEqual(['super_admin']);
  });
});

describe('PLAN-0191 answers and input', () => {
  const answer = async (work: Promise<unknown>) => { const e: any = await work.catch((error) => error); return safeApiError(e.getStatus(), e.getResponse()); };
  it('tells the administrator why a money action was refused, and still hides unknown text', async () => {
    const t = service(sql => sql.includes('AS moved_cents') ? [{ moved_cents: 99_950 }] : []);
    expect(await answer(t.controls.transferBetweenReserves(actor, { ...transfer, requestId }))).toMatchObject({ statusCode: 409, message: 'This passes the $1000 limit for 24 hours. $0.50 is left.' });
    expect(await answer(t.controls.transferBetweenReserves(actor, { ...transfer, amountCents: 50_001, requestId }))).toMatchObject({ statusCode: 400, message: 'One entry can be at most $500.' });
    expect(await answer(t.controls.transferBetweenReserves(actor, { ...transfer, amountCents: 50, requestId }))).toMatchObject({ statusCode: 403, code: 'CONFIRMATION_REQUIRED', message: expect.stringContaining('new code') });
    expect(safeApiError(409, 'Database host secret').message).toContain('conflicts with the current state');
  });
  it('accepts the details object and refuses other fields', async () => {
    const type = Reflect.getMetadata('design:paramtypes', PlatformAccessController.prototype, 'confirmAction')[1];
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: true } });
    const body = { requestId, kind: 'reserve_transfer', details: { ...transfer }, code: '012345' }, meta = { type: 'body', metatype: type } as const;
    expect(await pipe.transform(body, meta)).toMatchObject({ code: '012345', details: transfer });
    for (const bad of [{ code: '12345' }, { kind: 'other' }, { details: 'x' }, { requestId: 'x' }, { userId: actor }]) await expect(pipe.transform({ ...body, ...bad }, meta)).rejects.toThrow();
  });
});

describe('PLAN-0191 no backup secrets', () => {
  const env = { ...process.env };
  afterEach(() => { process.env = { ...env }; });
  const locations = () => new LocationsService({} as any);
  const check = (token: string, user = 'user-1') => (locations() as any).verifySession(token, user);
  it('has no built-in secret in the two services', () => {
    for (const file of ['placements/placements.service.ts', 'locations/locations.service.ts'])
      expect(readFileSync(resolve(__dirname, '../../../api/ads-api/src/modules', file), 'utf8')).not.toMatch(/HMAC_SECRET|LOCATION_SESSION_SECRET|hmac-secret|SECRET\s*\|\|/);
  });
  it('signs location sessions with a key made from the sign-in secret', () => {
    process.env.JWT_ACCESS_SECRET = 'a'.repeat(40);
    const { sessionToken } = locations().createSession('user-1');
    expect(() => check(sessionToken)).not.toThrow();
    expect(() => check(sessionToken, 'user-2')).toThrow('another account');
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 601_000);
    expect(() => check(sessionToken)).toThrow('expired');
    jest.restoreAllMocks();
    process.env.JWT_ACCESS_SECRET = 'b'.repeat(40);
    expect(() => check(sessionToken)).toThrow('Invalid');
    delete process.env.JWT_ACCESS_SECRET;
    expect(() => locations().createSession('user-1')).toThrow('JWT_ACCESS_SECRET');
  });
});
