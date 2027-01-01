import { AUCTION_RULES, paidAdsSwitchedOn } from '@crimfig/shared';
import { OpportunityHttpError } from '../../../api/ads-api/src/modules/billing/opportunity-client';
import { paidAdsStatus } from '../../../api/ads-api/src/modules/delivery/paid-ads-status';
import { AdOpportunityService } from '../../../api/billing-api/src/modules/ecosystem/ad-opportunity.service';
import { AdOpportunityWorker } from '../../../api/billing-api/src/modules/ecosystem/ad-opportunity.worker';

const switchDb = (row?: object) => ({ execute: jest.fn(async () => ({ rows: row ? [row] : [] })), transaction: jest.fn() }) as any;
const on = () => switchDb({ enabled: true, is_locked_off: false });
const answer = (over: object = {}) => ({ status: async () => ({ ready: true, reasonCodes: [] as string[], rulesVersion: AUCTION_RULES.version as string, ...over }) });
const failing = (error: Error) => ({ status: async () => { throw error; } });
const codes = async (db: any, billing?: any) => (await paidAdsStatus(db, billing)).reasons.map((reason) => reason.code);

describe('PLAN-0205 one switch for paid ads, refusals first', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    Object.assign(process.env, { INTERNAL_ECOSYSTEM_KEY: 'plan0205-local-key', BILLING_API_URL: 'https://billing.example.test', ADS_EVIDENCE_HASH_SECRET: 'plan0205-local-evidence-secret-32-bytes' });
    delete process.env.ADS_EVIDENCE_HASH_KEY_ID;
  });
  afterEach(() => { process.env = { ...saved }; jest.useRealTimers(); });

  it.each([
    ['missing', switchDb()],
    ['off', switchDb({ enabled: false, is_locked_off: false })],
    ['locked', switchDb({ enabled: true, is_locked_off: true })],
    ['unreadable', { execute: async () => { throw new Error('no such table'); } }],
  ])('a %s switch means paid ads are off', async (_name, db) => {
    expect(await paidAdsSwitchedOn(db)).toBe(false);
    expect(await codes(db, answer())).toEqual(['PAID_ADS_OFF']);
  });

  it.each([
    ['BILLING_KEY_REJECTED', failing(new OpportunityHttpError(401))],
    ['BILLING_UNREACHABLE', failing(new OpportunityHttpError(503))],
    ['BILLING_UNREACHABLE', failing(new Error('timeout'))],
    ['BILLING_UNREACHABLE', undefined],
    ['BILLING_UNREACHABLE', answer({ ready: false })],
    ['BILLING_UNREACHABLE', answer({ ready: false, reasonCodes: ['SOMETHING_NEW'] })],
    ['AUCTION_RULES_MISMATCH', answer({ rulesVersion: 'auction-v0' })],
    ['EVIDENCE_KEY_MISSING', answer({ ready: false, reasonCodes: ['EVIDENCE_KEY_MISSING'] })],
  ])('reports %s and is not ready', async (code, billing) => {
    const status = await paidAdsStatus(on(), billing as any);
    expect(status.ready).toBe(false);
    expect(status.reasons.map((reason) => reason.code)).toEqual([code]);
    expect(status.reasons[0].message).toMatch(/\.$/);
  });

  it('names missing Ads settings without calling Billing or showing any setting value', async () => {
    delete process.env.BILLING_API_URL;
    process.env.ADS_EVIDENCE_HASH_SECRET = 'too-short';
    const billing = { status: jest.fn() };
    const status = await paidAdsStatus(on(), billing as any);
    expect(status.reasons.map((reason) => reason.code)).toEqual(['BILLING_NOT_CONFIGURED', 'EVIDENCE_KEY_MISSING']);
    expect(billing.status).not.toHaveBeenCalled();
    expect(JSON.stringify(status)).not.toMatch(/too-short|plan0205-local-key/);
  });

  it('Billing refuses to reserve before any money is touched when the switch is off or the rules differ', async () => {
    const off = switchDb(), different = on();
    await expect(new AdOpportunityService(off).reserve({ policyVersion: AUCTION_RULES.version } as any)).rejects.toMatchObject({ status: 409, response: { code: 'PAID_ADS_OFF' } });
    await expect(new AdOpportunityService(different).reserve({ policyVersion: 'auction-v0' } as any)).rejects.toMatchObject({ status: 409, response: { code: 'AUCTION_RULES_MISMATCH' } });
    expect(off.transaction).not.toHaveBeenCalled();
    expect(different.transaction).not.toHaveBeenCalled();
  });

  it('Billing reports its own missing evidence key', async () => {
    delete process.env.ADS_EVIDENCE_HASH_SECRET;
    expect(await new AdOpportunityService(on()).status()).toEqual({ ready: false, reasonCodes: ['EVIDENCE_KEY_MISSING'], rulesVersion: AUCTION_RULES.version, adTypes: ['image'] });
  });

  it('the charging job starts without any setting', () => {
    jest.useFakeTimers();
    delete process.env.ADS_OPPORTUNITY_WORKER_ENABLED;
    const worker = new AdOpportunityWorker({}, {} as any, {} as any, {} as any);
    const tick = jest.spyOn(worker, 'tick').mockResolvedValue(undefined as any);
    worker.onModuleInit();
    jest.advanceTimersByTime(30000);
    worker.onModuleDestroy();
    expect(tick).toHaveBeenCalledTimes(1);
  });

  it('changing an auction rule needs a new version', () => {
    expect(AUCTION_RULES).toEqual({ version: 'auction-v1', pricing: 'second_price', bidderGrouping: 'advertiser', floors: 'bid_and_clearing', eventWindowMs: 900000, ingestionToleranceMs: 60000, fractionalClosure: 'write_off_subcent', pctrBasisPoints: 150 });
    expect(Object.isFrozen(AUCTION_RULES)).toBe(true);
  });

  it('is ready when the switch is on and both services agree', async () => {
    expect(await paidAdsStatus(on(), answer())).toMatchObject({ ready: true, reasons: [], rulesVersion: 'auction-v1' });
  });
});
