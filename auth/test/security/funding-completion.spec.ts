import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { PgDialect } from 'drizzle-orm/pg-core';
import * as schema from '@crimfig/database/schema';
import { ProviderRefusedError } from '@crimfig/shared';
import { fundingCallback } from '../../../api/billing-api/src/modules/wallet/funding-callback';
import { WalletService } from '../../../api/billing-api/src/modules/wallet/wallet.service';
import { WebhooksService } from '../../../api/billing-api/src/modules/webhooks/webhooks.service';
import { PaystackService } from '../../../api/billing-api/src/modules/providers/paystack.service';
import { fixedRate, fixedRates } from './crimfig-rate.fixture';
const owner = 'owner';
const requestId = '12345678-1234-4234-8234-123456789099';
const intent = { id: 'intent', userId: owner, reference: 'crimfig-fund-fixture', type: 'wallet_fund', provider: 'paystack', status: 'pending',
  amountUsdCents: 500, amountNgnKobo: 50000, idempotencyKey: null, createdAt: new Date(),
  metadata: JSON.stringify({ fundingVersion: 2, expectedEmail: 'owner@example.test', saveCard: false }) };
const proof = () => ({ reference: intent.reference, status: 'success', currency: 'NGN', domain: 'test', amount: 50000,
  metadata: { transactionId: intent.id, userId: owner }, customer: { email: 'owner@example.test' } });
const provider = () => ({ paymentDomain: () => 'test', assertFundingConfiguration:jest.fn(), verifyWebhookSignature: () => true,
  verifyTransaction: jest.fn(async () => proof()), initializeTransaction: jest.fn(), chargeAuthorization: jest.fn() });
const fx = fixedRates(fixedRate(100));
// Adapter asserts real Drizzle predicates, receipt states and rollback. It is not a PostgreSQL lock-manager test.
function database(balance = 0) {
  const dialect = new PgDialect();
  let state: any = { users: [{ id: owner, confirmed: true }], intents: [{ ...intent }], wallets: [{ id: 'wallet', userId: owner, balanceUsdCents: balance, lockedUsdCents: 0, version: 0 }], cards: [], events: [] };
  const tables = new Map<any, string>([[schema.users, 'users'], [schema.billingTransactions, 'intents'], [schema.billingWallets, 'wallets'], [schema.billingSavedCards, 'cards'], [schema.billingProviderEvents, 'events']]);
  const locks: string[] = [], queries: any[] = [];
  let tail = Promise.resolve();
  let fail: string | undefined;
  const match = (row: any, predicate: any) => {
    const query = dialect.sqlToQuery(predicate); queries.push(query);
    const fields: Record<string, string> = { id: 'id', campaign_id: 'campaignId', advertiser_id: 'advertiserId', user_id: 'userId', idempotency_key: 'idempotencyKey', reference: 'reference', provider: 'provider', type: 'type', signature: 'signature', status: 'status' };
    const names = [...query.sql.matchAll(/"([a-z_]+)" = \$[0-9]+/g)].map(found => fields[found[1]]);
    return names.every((name, index) => row[name] === query.params[index]);
  };
  const operations = () => ({
      execute: async (query: any) => { locks.push(dialect.sqlToQuery(query).sql); },
      select: (fields?: any) => {
        let table: any, predicate: any;
        // The daily total. Limits are tested on real PostgreSQL.
        const run = () => fields?.cents ? [{ cents: '0' }] : structuredClone(state[tables.get(table)!].filter((row: any) => match(row, predicate)));
        const chain: any = { from: (value: any) => { table = value; return chain; }, where: (value: any) => { predicate = value; return chain; },
          limit: async () => run(), for: async (mode: string) => { expect(mode).toBe('update'); return run(); }, then: (resolve: any, reject: any) => Promise.resolve(run()).then(resolve, reject) };
        return chain;
      },
      insert: (table: any) => ({ values: (values: any) => {
        const name = tables.get(table)!;
        const run = () => {
          if (fail === name) { fail = undefined; throw new Error('injected storage failure'); }
          const row = { id: `${name}-${state[name].length + 1}`, ...values }; state[name].push(row); return structuredClone([row]);
        };
        return { returning: async () => run(), onConflictDoNothing: async () => { if (!state[name].some((row: any) => name === 'wallets' ? row.userId === values.userId : row.reference === values.reference && row.provider === values.provider)) run(); }, then: (resolve: any, reject: any) => { try { return Promise.resolve(run()).then(resolve, reject); } catch (error) { return Promise.reject(error).then(resolve, reject); } } };
      } }),
      update: (table: any) => ({ set: (values: any) => ({ where: (predicate: any) => {
        const run = () => {
          const name = tables.get(table)!;
          if (fail === name) { fail = undefined; throw new Error('injected storage failure'); }
          const rows = state[name].filter((row: any) => match(row, predicate));
          for (const row of rows) Object.assign(row, { ...values, ...(name === 'wallets' ? { version: row.version + 1 } : {}) });
          return structuredClone(rows);
        };
        return { returning: async () => run(), then: (resolve: any, reject: any) => { try { return Promise.resolve(run()).then(resolve, reject); } catch (error) { return Promise.reject(error).then(resolve, reject); } } };
      } }) }),
  });
  const db: any = { ...operations(), transaction: async (work: any, options: any) => {
    expect(options.isolationLevel).toBe('read committed');
    const previous = tail; let release: () => void = () => {};
    tail = new Promise<void>(resolve => { release = resolve; }); await previous;
    const before = structuredClone(state);
    try { return await work(operations()); } catch (error) { state = before; throw error; } finally { release(); }
  } };
  return { db, state: () => state, locks, queries, fail: (name: string) => { fail = name; } };
}

test('duplicate and concurrent confirmations credit once and store balance audit snapshots', async () => {
  const store = database(); const service = new WalletService(store.db, fx as any, provider() as any);
  await Promise.all([service.completeSuccessfulFunding(intent.id, proof()), service.completeSuccessfulFunding(intent.id, proof())]);
  await service.completeSuccessfulFunding(intent.id, proof());
  expect(store.state().wallets[0]).toMatchObject({ balanceUsdCents: 500, version: 1 });
  expect(store.state().intents[0]).toMatchObject({ status: 'completed', idempotencyKey: 'wallet-fund:v2:intent', balanceBeforeUsdCents: 0, balanceAfterUsdCents: 500 });
  expect(store.locks.some(query => query.includes('pg_advisory_xact_lock'))).toBe(true);
});
test.each(['wallets', 'intents'])('failure writing %s rolls back credit and completed receipt; retry is safe', async table => {
  const store = database(); const service = new WalletService(store.db, fx as any, provider() as any); store.fail(table);
  await expect(service.completeSuccessfulFunding(intent.id, proof())).rejects.toThrow('injected');
  expect(store.state().wallets[0].balanceUsdCents).toBe(0); expect(store.state().intents[0].status).toBe('pending');
  await service.completeSuccessfulFunding(intent.id, proof()); expect(store.state().wallets[0].balanceUsdCents).toBe(500);
});
test.each([
  { reference: 'foreign' }, { currency: 'USD' }, { domain: 'live' }, { amount: 49999 }, { amount: '50000' },
  { status: 'pending' }, { metadata: { userId: 'other', transactionId: intent.id } },
  { metadata: { userId: owner, transactionId: 'other' } }, { metadata: null }, { customer: { email: 'other@example.test' } },
])('mismatched proof cannot complete or credit: %j', async change => {
  const store = database();
  await expect(new WalletService(store.db, fx as any, provider() as any).completeSuccessfulFunding(intent.id, { ...proof(), ...change })).rejects.toBeInstanceOf(ConflictException);
  expect(store.state().wallets[0].balanceUsdCents).toBe(0); expect(store.state().intents[0].status).toBe('pending');
});
test('wallet overflow, wrong intent type and legacy pending rows require reconciliation', async () => {
  for (const reason of ['overflow', 'type', 'legacy', 'failed']) {
    const store = database(reason === 'overflow' ? 2147483647 : 0);
    if (reason === 'type') store.state().intents[0].type = 'subscription_charge';
    if (reason === 'legacy') store.state().intents[0].metadata = '{}';
    if (reason === 'failed') store.state().intents[0].status = 'failed';
    await expect(new WalletService(store.db, fx as any, provider() as any).completeSuccessfulFunding(intent.id, proof())).rejects.toBeInstanceOf(ConflictException);
    expect(store.state().wallets[0].balanceUsdCents).toBe(reason === 'overflow' ? 2147483647 : 0);
  }
});
test('missing wallet created atomically rather than completing without a credit', async () => {
  const store = database(); store.state().wallets = [];
  await new WalletService(store.db, fx as any, provider() as any).completeSuccessfulFunding(intent.id, proof());
  expect(store.state().wallets[0].balanceUsdCents).toBe(500);
});
test('owner verification and signed callbacks converge on the same receipt', async () => {
  const store = database(), paystack = provider();
  const wallet = new WalletService(store.db, fx as any, paystack as any);
  const webhook = new WebhooksService(store.db, paystack as any, wallet);
  const payload = JSON.stringify({ event: 'charge.success', data: proof() });
  await Promise.all([wallet.verifyFunding(intent.reference, owner), webhook.handlePaystackWebhook(payload, 'fixture')]);
  await webhook.handlePaystackWebhook(payload, 'fixture');
  expect(store.state().wallets[0]).toMatchObject({ balanceUsdCents: 500, version: 1 });
  expect(store.state().events).toHaveLength(1); expect(store.state().events[0].processed).toBe(true);
});
test('callback acknowledgement storage failure after commit retries without another wallet credit', async () => {
  const store = database(), paystack = provider();
  const wallet = new WalletService(store.db, fx as any, paystack as any);
  const webhook = new WebhooksService(store.db, paystack as any, wallet);
  store.state().events.push({ provider: 'paystack', reference: `charge.success:${intent.reference}`, processed: false });
  store.fail('events'); const payload = JSON.stringify({ event: 'charge.success', data: proof() });
  await expect(webhook.handlePaystackWebhook(payload, 'fixture')).rejects.toThrow('injected');
  expect(store.state().wallets[0].balanceUsdCents).toBe(500);
  await webhook.handlePaystackWebhook(payload, 'fixture');
  expect(store.state().wallets[0]).toMatchObject({ balanceUsdCents: 500, version: 1 }); expect(store.state().events[0].processed).toBe(true);
});
test('unknown intent and subscription charge are not silently acknowledged or activated', async () => {
  const store = database(), paystack = provider(); const wallet = new WalletService(store.db, fx as any, paystack as any);
  const webhook = new WebhooksService(store.db, paystack as any, wallet);
  await expect(webhook.handlePaystackWebhook(JSON.stringify({ event: 'charge.success', data: { ...proof(), reference: 'unknown' } }), 'fixture')).rejects.toBeInstanceOf(ServiceUnavailableException);
  store.state().intents[0].type = 'subscription_charge';
  await expect(webhook.handlePaystackWebhook(JSON.stringify({ event: 'charge.success', data: proof() }), 'fixture')).rejects.toBeInstanceOf(ServiceUnavailableException);
  expect(store.state().wallets[0].balanceUsdCents).toBe(0); expect(store.state().events).toHaveLength(0);
});
test('non-success verification is pending and cannot overwrite a concurrent completed receipt', async () => {
  const store = database(), paystack = provider(); const wallet = new WalletService(store.db, fx as any, paystack as any);
  paystack.verifyTransaction.mockImplementation(async () => { await wallet.completeSuccessfulFunding(intent.id, proof()); return { ...proof(), status: 'pending' }; });
  expect((await wallet.verifyFunding(intent.reference, owner)).status).toBe('pending');
  expect(store.state().intents[0].status).toBe('completed'); expect(store.state().wallets[0].balanceUsdCents).toBe(500);
});
const card = { reusable: true, channel: 'card', authorization_code: 'fixture-only-token', signature: 'fixture-fingerprint', last4: '1234', exp_month: '12', exp_year: '2030', brand: 'visa' };
test('card storage requires explicit consent, and retry deduplicates independently of wallet credit', async () => {
  const store = database(), wallet = new WalletService(store.db, fx as any, provider() as any);
  await wallet.completeSuccessfulFunding(intent.id, { ...proof(), authorization: card }); expect(store.state().cards).toHaveLength(0);
  store.state().intents[0].metadata = JSON.stringify({ ...JSON.parse(store.state().intents[0].metadata), saveCard: true });
  await wallet.completeSuccessfulFunding(intent.id, { ...proof(), authorization: card });
  await wallet.completeSuccessfulFunding(intent.id, { ...proof(), authorization: card });
  expect(store.state().cards).toHaveLength(1); expect(store.state().wallets[0].balanceUsdCents).toBe(500);
});
test('optional card storage failure cannot undo or repeat a committed credit', async () => {
  const store = database(); store.state().intents[0].metadata = JSON.stringify({ fundingVersion: 2, expectedEmail: 'owner@example.test', saveCard: true }); store.fail('cards');
  const wallet = new WalletService(store.db, fx as any, provider() as any);
  await wallet.completeSuccessfulFunding(intent.id, { ...proof(), authorization: card });
  expect(store.state().wallets[0].balanceUsdCents).toBe(500); expect(store.state().cards).toHaveLength(0);
  await wallet.completeSuccessfulFunding(intent.id, { ...proof(), authorization: card });
  expect(store.state().wallets[0].version).toBe(1); expect(store.state().cards).toHaveLength(1);
});
test('funding intent exists with final reference before provider initialization or early callback', async () => {
  const store = database(), paystack = provider(); const wallet = new WalletService(store.db, fx as any, paystack as any);
  paystack.initializeTransaction.mockImplementation(async (params: any) => {
    const saved = store.state().intents.find((row: any) => row.reference === params.reference);
    expect(saved).toMatchObject({ status: 'pending', amountNgnKobo: 50000 });
    await wallet.completeSuccessfulFunding(saved.id, { ...proof(), reference: saved.reference, metadata: params.metadata });
    return { reference: params.reference, authorization_url: 'https://checkout.paystack.com/fixture', access_code: 'fixture' };
  });
  const result = await wallet.initializeFunding({ requestId, userId: owner, userEmail: 'owner@example.test', amountUsd: 5 });
  expect(result.reference).toMatch(/^crimfig-fund-/); expect(store.state().wallets[0].balanceUsdCents).toBe(500);
  expect(result).toMatchObject({ status: 'completed', checkoutReady: false });
  expect(JSON.parse(store.state().intents.at(-1).metadata).initialization.state).toBe('ready');
  expect(await wallet.recoverFundingRequest(owner, requestId)).toMatchObject({ status: 'completed', checkoutReady: false });
  expect(store.state().wallets[0].version).toBe(1);
});
test('ambiguous initialization stays pending; no saved-card fallback or automatic payment retry', async () => {
  const store = database(), paystack = provider(); const wallet = new WalletService(store.db, fx as any, paystack as any);
  paystack.initializeTransaction.mockRejectedValue(new Error('network timeout'));
  await expect(wallet.initializeFunding({ requestId, userId: owner, userEmail: 'owner@example.test', amountUsd: 5 })).rejects.toBeInstanceOf(ServiceUnavailableException);
  expect(store.state().intents.at(-1).status).toBe('pending'); expect(paystack.initializeTransaction).toHaveBeenCalledTimes(1);
  await expect(wallet.initializeFunding({ requestId, userId: owner, userEmail: 'owner@example.test', amountUsd: 5, savedCardId: '12345678-1234-4234-8234-1234567890aa' })).rejects.toBeInstanceOf(ConflictException);
  expect(paystack.chargeAuthorization).not.toHaveBeenCalled(); expect(store.state().wallets[0].balanceUsdCents).toBe(0);
});
test.each([NaN, Infinity, -1, 0.99, 1.001, 21474836.48])('invalid USD amount %s never initializes a payment', async amountUsd => {
  const store = database(), paystack = provider();
  await expect(new WalletService(store.db, fx as any, paystack as any).initializeFunding({ requestId, userId: owner, userEmail: 'owner@example.test', amountUsd })).rejects.toThrow();
  expect(paystack.initializeTransaction).not.toHaveBeenCalled(); expect(store.state().intents).toHaveLength(1);
});
test('provider transport sends stored reference/NGN through the isolated broker and enforces explicit mode', async () => {
  const previous={...process.env};
  try {
    delete process.env.PAYSTACK_SECRET_KEY;delete process.env.PAYSTACK_MODE;expect(()=>new PaystackService().paymentDomain()).toThrow();
    process.env.NODE_ENV='production';process.env.RAILWAY_ENVIRONMENT_NAME='production';process.env.PAYSTACK_MODE='test';expect(()=>new PaystackService().paymentDomain()).toThrow();
    process.env.RAILWAY_ENVIRONMENT_NAME='staging';
    const service=new PaystackService();const request=jest.spyOn((service as any).broker,'request').mockResolvedValue(new Response(JSON.stringify({status:true,data:{reference:intent.reference}}),{status:200}));
    await service.initializeTransaction({email:'owner@example.test',amountKobo:50000,reference:intent.reference});
    expect(request).toHaveBeenCalledTimes(1);const options=(request.mock.calls as any)[0][1];expect(options).toMatchObject({redirect:'error',signal:expect.any(AbortSignal)});expect(JSON.parse(options.body)).toMatchObject({currency:'NGN',reference:intent.reference,amount:50000});expect(process.env.PAYSTACK_SECRET_KEY).toBeUndefined();
  } finally {for(const key of Object.keys(process.env))if(!(key in previous))delete process.env[key];Object.assign(process.env,previous);jest.restoreAllMocks();}
});

const initializeInput = { requestId, userId: owner, userEmail: 'owner@example.test', amountUsd: 5, saveCard: false };
const checkoutSession = (reference: string) => ({ reference, authorization_url: 'https://checkout.paystack.com/fixture', access_code: 'fixture' });
test('concurrent or repeated initialization requests create one intent and one provider call', async () => {
  const store = database(), paystack = provider();
  paystack.initializeTransaction.mockImplementation(async (input: any) => checkoutSession(input.reference));
  const wallet = new WalletService(store.db, fx as any, paystack as any);
  const results = await Promise.all([wallet.initializeFunding(initializeInput), wallet.initializeFunding(initializeInput)]);
  expect(paystack.initializeTransaction).toHaveBeenCalledTimes(1); expect(results[0].reference).toBe(results[1].reference);
  const recovered = await wallet.initializeFunding(initializeInput);
  expect(recovered.checkoutReady).toBe(true); expect(recovered.authorizationUrl).toBe('https://checkout.paystack.com/fixture');
  expect(paystack.initializeTransaction).toHaveBeenCalledTimes(1); expect(store.state().intents).toHaveLength(2);
});
test('recovery is owner-scoped, does not requote or call provider, and preserves original checkout', async () => {
  const store = database(), paystack = provider(); paystack.initializeTransaction.mockImplementation(async (input: any) => checkoutSession(input.reference));
  const wallet = new WalletService(store.db, fx as any, paystack as any);
  const first = await wallet.initializeFunding(initializeInput);
  const restored = new WalletService(store.db, { forPayer: () => { throw Error('must not requote'); } } as any, paystack as any);
  expect((await restored.recoverFundingRequest(owner, requestId)).reference).toBe(first.reference);
  expect((await restored.initializeFunding(initializeInput)).amountNgn).toBe(first.amountNgn);
  await expect(restored.recoverFundingRequest('another-owner', requestId)).rejects.toThrow('not found');
  expect(paystack.initializeTransaction).toHaveBeenCalledTimes(1);
});
test('same request ID rejects changed amount, consent or email rather than creating another payment', async () => {
  const store = database(), paystack = provider(); paystack.initializeTransaction.mockImplementation(async (input: any) => checkoutSession(input.reference));
  const wallet = new WalletService(store.db, fx as any, paystack as any); await wallet.initializeFunding(initializeInput);
  for (const change of [{amountUsd:6}, {saveCard:true}, {userEmail:'new@example.test'}]) await expect(wallet.initializeFunding({...initializeInput,...change})).rejects.toBeInstanceOf(ConflictException);
  expect(paystack.initializeTransaction).toHaveBeenCalledTimes(1);
});
test('ambiguous provider response is durable and never automatically re-initialized', async () => {
  const store = database(), paystack = provider(); paystack.initializeTransaction.mockRejectedValue(new Error('lost response'));
  const wallet = new WalletService(store.db, fx as any, paystack as any);
  await expect(wallet.initializeFunding(initializeInput)).rejects.toBeInstanceOf(ServiceUnavailableException);
  const restored = await wallet.recoverFundingRequest(owner, requestId);
  expect(restored.checkoutReady).toBe(false); expect(restored.status).toBe('pending');
  const repeated = await wallet.initializeFunding(initializeInput); expect(repeated.reference).toBe(restored.reference);
  expect(paystack.initializeTransaction).toHaveBeenCalledTimes(1);
});
test('checkout storage failure after provider acceptance retains claim and prevents provider replay', async () => {
  const store = database(), paystack = provider(); paystack.initializeTransaction.mockImplementation(async (input: any) => { store.fail('intents'); return checkoutSession(input.reference); });
  const wallet = new WalletService(store.db, fx as any, paystack as any);
  await expect(wallet.initializeFunding(initializeInput)).rejects.toBeInstanceOf(ServiceUnavailableException);
  expect((await wallet.initializeFunding(initializeInput)).checkoutReady).toBe(false); expect(paystack.initializeTransaction).toHaveBeenCalledTimes(1);
});
test('invalid request identity is rejected before provider or quote work', async () => {
  const store = database(), paystack = provider(); const wallet = new WalletService(store.db, fx as any, paystack as any);
  for (const request of ['', 'not-a-uuid', undefined]) await expect(wallet.initializeFunding({...initializeInput,requestId:request as any})).rejects.toThrow('UUID');
  expect(paystack.initializeTransaction).not.toHaveBeenCalled(); expect(store.state().intents).toHaveLength(1);
});


test('PLAN0076 independent new deposit does not replay an earlier uncertain request',async()=>{
 const store=database(),paystack=provider();paystack.initializeTransaction.mockRejectedValueOnce(Error('lost response')).mockImplementation(async(input:any)=>checkoutSession(input.reference));const service=new WalletService(store.db,fx as any,paystack as any);
 await expect(service.initializeFunding(initializeInput)).rejects.toBeInstanceOf(ServiceUnavailableException);
 const next=await service.initializeFunding({...initializeInput,requestId:'12345678-1234-4234-8234-123456789098'});const previous=await service.recoverFundingRequest(owner,requestId);
 expect(next.reference).not.toBe(previous.reference);expect(paystack.initializeTransaction).toHaveBeenCalledTimes(2);expect(store.state().wallets[0].balanceUsdCents).toBe(0);
});
test.each([[false], [undefined]])('PLAN0210 a new deposit needs a confirmed email (%s), and nothing is saved or sent to the provider', async confirmed => {
  const store = database(), paystack = provider(); store.state().users = confirmed === undefined ? [] : [{ id: owner, confirmed }];
  const quote = jest.fn(), wallet = new WalletService(store.db, { ...fx, forPayer: quote } as any, paystack as any);
  await expect(wallet.initializeFunding(initializeInput)).rejects.toMatchObject({ status: 403, response: { code: 'EMAIL_NOT_CONFIRMED', fundingOutcome: 'not_started' } });
  expect(store.state().intents).toHaveLength(1); expect(quote).not.toHaveBeenCalled(); expect(paystack.initializeTransaction).not.toHaveBeenCalled();
});
test('PLAN0210 a payment already started can still be found and finished without a confirmed email', async () => {
  const store = database(), paystack = provider(); paystack.initializeTransaction.mockImplementation(async (input: any) => checkoutSession(input.reference));
  const wallet = new WalletService(store.db, fx as any, paystack as any), first = await wallet.initializeFunding(initializeInput);
  store.state().users[0].confirmed = false;
  expect((await wallet.initializeFunding(initializeInput)).reference).toBe(first.reference);
  expect((await wallet.recoverFundingRequest(owner, requestId)).checkoutReady).toBe(true);
  await wallet.completeSuccessfulFunding(intent.id, proof()); expect(store.state().wallets[0].balanceUsdCents).toBe(500);
});

const cardId = '12345678-1234-4234-8234-1234567890aa', code = 'AUTH_fixture_only';
const savedCard = { id: cardId, userId: owner, provider: 'paystack', providerToken: code, signature: 'fixture-fingerprint', last4: '4081', expMonth: '12', expYear: '2099', cardBrand: 'visa', billingEmail: 'old@example.test' };
const cardInput = { ...initializeInput, savedCardId: cardId };
/** Stands in for Paystack: remembers each charge, and answers lookups with `status`. */
function cardProvider(status: string, charge: (input: any) => any = input => ({ reference: input.reference, status })) {
  const paystack: any = provider(); let sent: any;
  paystack.chargeAuthorization.mockImplementation(async (input: any) => { sent = input; return charge(input); });
  paystack.verifyTransaction.mockImplementation(async (reference: string) => ({ reference, status, currency: 'NGN', domain: 'test', amount: sent.amountKobo, metadata: sent.metadata, customer: { email: sent.email }, gateway_response: 'Declined' }));
  return paystack;
}
function cardStore(patch: any = {}) { const store = database(); store.state().intents = []; store.state().cards = [{ ...savedCard, ...patch }]; return store; }
const busyId = '12345678-1234-4234-8234-123456789077';

test('PLAN0219 a saved card pays once for repeated and concurrent clicks, and its code is never kept or returned', async () => {
  const store = cardStore(), paystack = cardProvider('success'), wallet = new WalletService(store.db, fx as any, paystack);
  const results = await Promise.all([1, 2, 3].map(() => wallet.initializeFunding({ ...cardInput, saveCard: true, cardReturnTerms: '2026-12-31' })));
  results.push(await wallet.initializeFunding(cardInput));
  expect(paystack.chargeAuthorization).toHaveBeenCalledTimes(1); expect(paystack.initializeTransaction).not.toHaveBeenCalled();
  expect(paystack.chargeAuthorization.mock.calls[0][0]).toMatchObject({ email: 'old@example.test', amountKobo: 50000, authorizationCode: code });
  expect(results.at(-1)).toMatchObject({ status: 'completed', savedCard: true, checkoutReady: false, bankCheck: false });
  expect(store.state().wallets[0]).toMatchObject({ balanceUsdCents: 500, version: 1 });
  expect(JSON.parse(store.state().intents[0].metadata)).toMatchObject({ cardReturnTerms: '2026-12-31', saveCard: false });
  expect(JSON.stringify([results, store.state().intents])).not.toContain(code);
});
test.each([['someone else', { userId: 'other' }, 'SAVED_CARD_UNAVAILABLE'], ['no email', { billingEmail: null }, 'SAVED_CARD_UNAVAILABLE'], ['another provider', { provider: 'stripe' }, 'SAVED_CARD_UNAVAILABLE'], ['expired', { expMonth: '11', expYear: '2026' }, 'SAVED_CARD_EXPIRED']])('PLAN0219 a card that is not usable (%s) saves and charges nothing', async (_name, patch, expected) => {
  const store = cardStore(patch), paystack = cardProvider('success');
  await expect(new WalletService(store.db, fx as any, paystack).initializeFunding(cardInput)).rejects.toMatchObject({ response: { code: expected, fundingOutcome: 'not_started' } });
  expect(store.state().intents).toHaveLength(0); expect(paystack.chargeAuthorization).not.toHaveBeenCalled();
});
test('PLAN0219 a missing or malformed card ID gets the same answer as another person\'s card', async () => {
  for (const savedCardId of [busyId, 'saved', '']) await expect(new WalletService(cardStore().db, fx as any, cardProvider('success')).initializeFunding({ ...cardInput, savedCardId })).rejects.toMatchObject({ response: { code: 'SAVED_CARD_UNAVAILABLE' } });
});
test('PLAN0219 the deposit limits and confirmed email still apply to saved cards', async () => {
  const store = cardStore(), paystack = cardProvider('success'), wallet = new WalletService(store.db, fx as any, paystack);
  await expect(wallet.initializeFunding({ ...cardInput, amountUsd: 1000.01 })).rejects.toMatchObject({ response: { code: 'FUNDING_LIMIT' } });
  store.state().users[0].confirmed = false;
  await expect(wallet.initializeFunding(cardInput)).rejects.toMatchObject({ response: { code: 'EMAIL_NOT_CONFIRMED' } });
  expect(paystack.chargeAuthorization).not.toHaveBeenCalled(); expect(store.state().intents).toHaveLength(0);
});
test('PLAN0219 a saved card is not charged while the CrimFig rate is stopped', async () => {
  const store = cardStore(), paystack = cardProvider('success');
  await expect(new WalletService(store.db, fixedRates(null), paystack).initializeFunding(cardInput)).rejects.toMatchObject({ response: { code: 'FUNDING_QUOTE_UNAVAILABLE', fundingOutcome: 'not_started' } });
  expect(store.state().intents).toHaveLength(0); expect(paystack.chargeAuthorization).not.toHaveBeenCalled();
});
test('PLAN0219 a declined card is failed, credits nothing, is not sent again, and another try can follow', async () => {
  const store = cardStore(), paystack = cardProvider('failed'), wallet = new WalletService(store.db, fx as any, paystack);
  const first = await wallet.initializeFunding(cardInput);
  expect(first).toMatchObject({ status: 'failed', message: expect.stringContaining('did not accept') });
  expect(await wallet.initializeFunding(cardInput)).toMatchObject({ status: 'failed' });
  expect(await wallet.verifyFunding(first.reference, owner)).toMatchObject({ status: 'failed' });
  expect(paystack.chargeAuthorization).toHaveBeenCalledTimes(1); expect(store.state().wallets[0].balanceUsdCents).toBe(0);
  await wallet.initializeFunding({ ...cardInput, requestId: busyId }); expect(paystack.chargeAuthorization).toHaveBeenCalledTimes(2);
});
test('PLAN0219 an unclear answer stays pending, is only looked up, and blocks that card until it is known', async () => {
  const store = cardStore(), paystack = cardProvider('success', () => { throw new Error('timeout'); }), wallet = new WalletService(store.db, fx as any, paystack);
  const answer = paystack.verifyTransaction.getMockImplementation();
  paystack.verifyTransaction.mockRejectedValue(new Error('timeout'));
  const first = await wallet.initializeFunding(cardInput);
  expect(first).toMatchObject({ status: 'pending', checkoutReady: false });
  expect(await wallet.initializeFunding(cardInput)).toMatchObject({ status: 'pending' });
  await expect(wallet.initializeFunding({ ...cardInput, requestId: busyId })).rejects.toMatchObject({ response: { code: 'SAVED_CARD_BUSY', fundingOutcome: 'not_started' } });
  paystack.verifyTransaction.mockImplementation(answer);
  expect((await wallet.verifyFunding(first.reference, owner)).status).toBe('completed'); await wallet.verifyFunding(first.reference, owner);
  expect(paystack.chargeAuthorization).toHaveBeenCalledTimes(1); expect(store.state().wallets[0]).toMatchObject({ balanceUsdCents: 500, version: 1 });
});
test('PLAN0219 a clear refusal is failed even without a lookup, but a lookup that found the money wins', async () => {
  for (const found of [false, true]) {
    const store = cardStore(), paystack = cardProvider('success', () => { throw new ProviderRefusedError('no'); });
    if (!found) paystack.verifyTransaction.mockRejectedValue(new Error('not found'));
    expect(await new WalletService(store.db, fx as any, paystack).initializeFunding(cardInput)).toMatchObject({ status: found ? 'completed' : 'failed' });
    expect(store.state().wallets[0].balanceUsdCents).toBe(found ? 500 : 0);
  }
});
test('PLAN0219 a bank check keeps the Paystack page and stays open after a failed try there', async () => {
  const store = cardStore(), paystack = cardProvider('failed', input => ({ reference: input.reference, paused: true, authorization_url: 'https://checkout.paystack.com/resume/fixture' }));
  const wallet = new WalletService(store.db, fx as any, paystack), first = await wallet.initializeFunding(cardInput);
  expect(first).toMatchObject({ status: 'pending', bankCheck: true, authorizationUrl: 'https://checkout.paystack.com/resume/fixture' });
  expect(paystack.chargeAuthorization.mock.calls[0][0].callbackUrl).toBe(fundingCallback());
  expect(await wallet.verifyFunding(first.reference, owner)).toMatchObject({ status: 'pending' });
  expect(await wallet.recoverFundingRequest(owner, requestId)).toMatchObject({ bankCheck: true });
});
test('PLAN0219 a bank check page outside Paystack is never offered', async () => {
  const store = cardStore(), paystack = cardProvider('failed', input => ({ reference: input.reference, paused: true, authorization_url: 'https://checkout.paystack.com.example.test/x' }));
  expect(await new WalletService(store.db, fx as any, paystack).initializeFunding(cardInput)).toMatchObject({ status: 'pending', checkoutReady: false });
});
test('PLAN0219 one request ID cannot move to another card or to checkout', async () => {
  const store = cardStore(), paystack = cardProvider('success'), wallet = new WalletService(store.db, fx as any, paystack);
  await wallet.initializeFunding(cardInput);
  for (const savedCardId of [busyId, undefined]) await expect(wallet.initializeFunding({ ...cardInput, savedCardId })).rejects.toBeInstanceOf(ConflictException);
  expect(paystack.chargeAuthorization).toHaveBeenCalledTimes(1);
});
test('PLAN0219 proof that the money arrived after a failed result still credits once', async () => {
  const store = cardStore(), paystack = cardProvider('failed'), wallet = new WalletService(store.db, fx as any, paystack);
  const first = await wallet.initializeFunding(cardInput), data = { ...await paystack.verifyTransaction(first.reference), status: 'success' };
  await wallet.completeSuccessfulFunding(first.transactionId, data); await wallet.completeSuccessfulFunding(first.transactionId, data);
  expect(store.state().wallets[0]).toMatchObject({ balanceUsdCents: 500, version: 1 }); expect(store.state().intents[0]).toMatchObject({ status: 'completed', failureReason: null });
});
test('PLAN0219 saving a card again updates it, and an older notice does not', async () => {
  for (const [updatedAt, expected] of [[new Date(0), '2030'], [new Date(Date.now() + 60_000), '2020']] as const) {
    const store = database(); store.state().cards = [{ ...savedCard, expYear: '2020', updatedAt }];
    store.state().intents[0].metadata = JSON.stringify({ fundingVersion: 2, expectedEmail: 'owner@example.test', saveCard: true });
    await new WalletService(store.db, fx as any, provider() as any).completeSuccessfulFunding(intent.id, { ...proof(), authorization: card });
    expect(store.state().cards).toHaveLength(1); expect(store.state().cards[0].expYear).toBe(expected);
  }
});
test('PLAN0219 a saved card charge tells Paystack to return to Billing after a bank check', async () => {
  const mode = process.env.PAYSTACK_MODE, node = process.env.RAILWAY_ENVIRONMENT_NAME; process.env.PAYSTACK_MODE = 'test'; process.env.RAILWAY_ENVIRONMENT_NAME = 'staging';
  try {
    const service = new PaystackService(), callbackUrl = 'https://staging-billing.crimfig.com/';
    const request = jest.spyOn((service as any).broker, 'request').mockResolvedValue(new Response(JSON.stringify({ status: true, data: {} }), { status: 200 }));
    await service.chargeAuthorization({ email: 'a@example.test', amountKobo: 100, authorizationCode: code, reference: 'crimfig-fund-x', callbackUrl });
    expect(request).toHaveBeenCalledTimes(1); expect(JSON.stringify(request.mock.calls[0])).toContain('callback_url'); expect(JSON.stringify(request.mock.calls[0])).toContain(callbackUrl);
  } finally { jest.restoreAllMocks(); for (const [key, value] of [['PAYSTACK_MODE', mode], ['RAILWAY_ENVIRONMENT_NAME', node]] as const) if (value === undefined) delete process.env[key]; else process.env[key] = value; }
});
test('PLAN0219 only a clear Paystack refusal counts as refused', async () => {
  const mode = process.env.PAYSTACK_MODE, node = process.env.RAILWAY_ENVIRONMENT_NAME; process.env.PAYSTACK_MODE = 'test'; process.env.RAILWAY_ENVIRONMENT_NAME = 'staging';
  try {
    const service = new PaystackService(), input = { email: 'a@example.test', amountKobo: 100, authorizationCode: code, reference: 'crimfig-fund-x' };
    for (const [status, body, refused] of [[400, { status: false, message: 'Invalid authorization' }, true], [400, { status: false, message: 'Duplicate Transaction Reference' }, false], [500, { status: false }, false], [429, { status: false }, false]] as const) {
      jest.spyOn((service as any).broker, 'request').mockResolvedValue(new Response(JSON.stringify(body), { status }));
      const error = await service.chargeAuthorization(input).catch(e => e);
      expect(error).toBeInstanceOf(Error); expect(error instanceof ProviderRefusedError).toBe(refused);
    }
  } finally { jest.restoreAllMocks(); for (const [key, value] of [['PAYSTACK_MODE', mode], ['RAILWAY_ENVIRONMENT_NAME', node]] as const) if (value === undefined) delete process.env[key]; else process.env[key] = value; }
});
