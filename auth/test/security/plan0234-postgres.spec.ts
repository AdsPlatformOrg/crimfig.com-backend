jest.mock('../../../api/ads-api/src/modules/advertiser-milestones/milestone-evidence', () => ({
  ...jest.requireActual('../../../api/ads-api/src/modules/advertiser-milestones/milestone-evidence'),
  readMilestoneEvidence: jest.fn(async () => ({ totalCampaigns: 1, fundingVerified: true, tenureMonths: 12, complianceClean: true, underInvestigation: false, confirmedFraud: false,
    campaigns: [{ id: 'c1', completed: true, qualifying: true, eligible: true, clearedSpendCents: 500 }] })),
}));
import { randomUUID } from 'crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from '@crimfig/database/schema';
import { AdvertiserMilestonesService } from '../../../api/ads-api/src/modules/advertiser-milestones/advertiser-milestones.service';
import { ProgramControlsService } from '../../../api/ads-api/src/modules/advertiser-milestones/program-controls.service';
import { RewardChangesService } from '../../../api/ads-api/src/modules/advertiser-milestones/reward-changes.service';
import { RewardRefillService } from '../../../api/billing-api/src/modules/ecosystem/reward-refill.service';
import { confirmAction } from './fixtures/confirmed-controls';

// Opt-in only: scripts/plan0190-postgres-test.cjs --plan0234. Real migrations on a disposable local database.
(process.env.PLAN0234_PG_URL ? describe : describe.skip)('PLAN-0234 reward pots on real PostgreSQL', () => {
  const PROMO = 'promotional_ad_reserve', POINTS = 'rewards_fund_available', CFIG = 'cfig_conversion_reserve', GENERAL = 'platform_operating_reserve';
  let pool: Pool, db: any;
  const refills = () => new RewardRefillService(db), changes = () => new RewardChangesService(db, new ProgramControlsService(db)), milestones = () => new AdvertiserMilestonesService(db, new ProgramControlsService(db));
  const one = async (text: string, values: any[] = []) => (await pool.query(text, values)).rows[0];
  const count = async (table: string) => Number((await one(`SELECT count(*) AS n FROM ${table}`)).n);
  const pots = () => schema.readRewardPots(db);
  const state = () => one('SELECT share_percent,all_paused,carry_microusd::int AS carry,owed_microusd::int AS owed FROM reward_refill_state');
  async function person(email = `${randomUUID()}@example.test`) {
    const id = randomUUID(); await pool.query("INSERT INTO users(id,email,status) VALUES($1,$2,'ACTIVE')", [id, email]); return id;
  }
  async function admin(...grants: [string, string][]) {
    const id = await person();
    for (const [role, scope] of [['super_admin', 'ads'], ...grants]) await pool.query("INSERT INTO platform_user_role_grants(user_id,role_key,scope,state,source,valid_from) VALUES($1,$2,$3,'active','test',now()-interval '1 day')", [id, role, scope]);
    return id;
  }
  const approver = () => admin(['super_admin', 'auth_finance']);
  /** Ad spend that was cleared and paid to the publisher. */
  async function cleared(billed: number, options: { advertiser?: string; at?: string; earned?: number } = {}) {
    const advertiser = options.advertiser ?? await person(), publisher = await person(), item = randomUUID(), batch = randomUUID(), campaign = randomUUID(), receipt = randomUUID(), earned = options.earned ?? Math.floor(billed * 0.55);
    await db.insert(schema.adsCampaigns).values({ id: campaign, advertiserId: advertiser, title: 'Test', budgetUsdCents: billed, remainingBudgetUsdCents: 0 });
    const [promoter] = await db.insert(schema.adsPromoters).values({ userId: publisher, type: 'INDIVIDUAL' }).returning();
    await db.insert(schema.adsSettlementBatches).values({ id: batch, batchNumber: batch, periodStart: new Date(), periodEnd: new Date(), status: 'completed', totalDebitedUsdCents: billed, totalCreditedUsdCents: earned, idempotencyKey: batch });
    await db.insert(schema.billingTransactions).values({ id: receipt, userId: publisher, type: 'ads_earning', provider: 'internal', status: 'completed', amountUsdCents: earned, idempotencyKey: 'ads-earning:v3:' + item });
    await db.insert(schema.adsPromoterSettlementItems).values({ id: item, batchId: batch, promoterId: promoter.id, campaignId: campaign, earnedUsdCents: earned, billedUsdCents: billed, billingTransactionId: receipt, clearanceStatus: 'cleared', clearedAt: new Date() });
    if (options.at) await pool.query(`UPDATE ads_promoter_settlement_items SET cleared_at=${options.at} WHERE id=$1`, [item]);
    return { item, batch, advertiser };
  }
  const claim = (advertiserId: string, milestoneId = 'A1_FIRST_CAMPAIGN') => milestones().claimMilestoneBonus(advertiserId, { milestoneId, requestId: randomUUID(), acceptTerms: true });
  const waiting = { response: { code: 'CLAIM_WAITING' } }, needsCode = { response: { code: 'CONFIRMATION_REQUIRED' } };
  async function ask(actor: string, change: any, reason = 'Test change') {
    const requestId = randomUUID(); await confirmAction(db, actor, requestId, 'reward_change_ask', { change, reason }); await changes().ask(actor, { requestId, change, reason }); return requestId;
  }
  const seen = async (actor: string, id: string): Promise<any> => (await changes().overview(actor)).changes.find((c: any) => c.id === id);
  async function approve(actor: string, id: string, numbers?: string) {
    const requestId = randomUUID(); numbers ??= (await seen(actor, id)).numbers as string;
    await confirmAction(db, actor, requestId, 'reward_change_approve', { changeId: id, numbers }); return changes().approve(actor, id, { requestId, numbers });
  }
  async function pause(actor: string, pot: string, paused: boolean) {
    const requestId = randomUUID(); await confirmAction(db, actor, requestId, 'reward_refills', { pot, paused, reason: 'No reason given' }); return changes().pauseRefills(actor, { requestId, pot, paused });
  }

  beforeAll(async () => {
    const url = new URL(process.env.PLAN0234_PG_URL!);
    if (url.hostname !== '127.0.0.1' || url.port !== '25491' || url.pathname !== '/plan0009_test' || url.username !== 'plan0009test') throw Error('Refusing non-disposable database');
    pool = new Pool({ connectionString: url.href, max: 12 }); db = drizzle(pool, { schema });
    await pool.query("UPDATE program_feature_switches SET enabled=true WHERE key IN ('advertiser_bonus_credit','bonus_ad_delivery')");
  }, 30_000);
  beforeEach(async () => {
    // History cannot be edited, so each test starts clean with the triggers off on one connection.
    const client = await pool.connect();
    try {
      await client.query("SET session_replication_role='replica'");
      for (const table of ['reward_refill_items', 'reward_pot_movements', 'reward_refill_pauses', 'reward_claim_waits', 'rewards_settings_proposals', 'platform_reserve_transfers', 'admin_action_confirmations', 'advertiser_bonus_ledger', 'advertiser_bonus_credits', 'advertiser_promo_budget',
        'rewards_fund_ledger', 'rewards_fund', 'cfig_conversion_reserve', 'platform_operating_reserve', 'rewards_redemptions', 'security_email_outbox', 'platform_user_role_grants', 'platform_admin_silent_alerts', 'ads_promoter_settlement_items']) await client.query(`DELETE FROM ${table}`);
      await client.query("UPDATE reward_pots SET refills_paused=pot IN ('rewards_fund_available','cfig_conversion_reserve'),daily_limit_cents=NULL,monthly_limit_cents=NULL,target_cents=CASE pot WHEN 'promotional_ad_reserve' THEN 5000 WHEN 'rewards_fund_available' THEN 20000 WHEN 'cfig_conversion_reserve' THEN 2000 ELSE 10000 END");
      await client.query("UPDATE reward_refill_state SET share_percent=25,all_paused=false,carry_microusd=0,owed_microusd=0,started_at=now()-interval '1 hour'");
    } finally { await client.query("SET session_replication_role='origin'"); client.release(); }
    await pool.query('INSERT INTO advertiser_promo_budget(total_allocated_cents,remaining_promo_budget_cents) VALUES(0,0)');
    await pool.query("INSERT INTO platform_operating_reserve(currency,available_cents) VALUES('USD',0)");
  });
  afterAll(async () => { await pool?.end(); });
  const fund = async (pot: string, cents: number) => db.transaction((tx: any) => schema.changeRewardPot(tx, pot as any, cents, { ref: randomUUID(), text: 'Test money' }));
  const openPoints = (cents: number) => pool.query("INSERT INTO rewards_fund(currency,cash_balance_usd_cents,available_usd_cents,reserve_floor_usd_cents) VALUES('USD',$1,$1,10000)", [cents]);

  test('the migrated database has everything the services require, and history cannot be changed', async () => {
    for (const service of ['ads', 'billing', 'auth'] as const) await schema.requireServiceSchema(db, service);
    await cleared(1000); await refills().refill();
    for (const table of ['reward_refill_items', 'reward_pot_movements', 'reward_refill_pauses']) await expect(pool.query(`DELETE FROM ${table}`)).rejects.toThrow();
  });

  describe('refills', () => {
    test('spend from before the start, held spend and batches added by hand refill nothing', async () => {
      await cleared(10_000, { at: "now()-interval '2 hours'" });
      const held = await cleared(10_000); await pool.query("UPDATE ads_promoter_settlement_items SET clearance_status='pending' WHERE id=$1", [held.item]);
      const byHand = await cleared(10_000), actor = await person();
      await pool.query("INSERT INTO platform_reserve_transfers(request_id,from_reserve,to_reserve,amount_cents,source_ref,reason,actor_id) VALUES($1,'realized_platform_proceeds',$2,100,$3,'By hand',$4)", [randomUUID(), GENERAL, 'settlement-batch:' + byHand.batch, actor]);
      expect(await refills().refill()).toEqual({ counted: 0, addedCents: 0 });
      expect((await pots())[PROMO].total).toBe(0);
    });
    test('25% of CRIMFIG’s share is added once, also when two servers run together and run again', async () => {
      await cleared(10_000); // CRIMFIG keeps $45, so $11.25 refills.
      await Promise.all([refills().refill(), refills().refill(), refills().refill()]); await refills().refill();
      expect((await pots())[PROMO].total).toBe(1125); expect(await count('reward_refill_items')).toBe(1); expect(await count('reward_pot_movements')).toBe(1);
    });
    test('parts of a cent are kept for the next refill', async () => {
      await cleared(3); // Keeps 2 cents, so half a cent.
      await refills().refill(); expect((await pots())[PROMO].total).toBe(0); expect((await state()).carry).toBe(5000);
      await cleared(3); await refills().refill(); expect((await pots())[PROMO].total).toBe(1); expect((await state()).carry).toBe(0);
    });
    test('pots fill in order, paused ones are passed over, and CRIMFIG keeps the rest', async () => {
      await openPoints(10_000); await pool.query('UPDATE reward_pots SET refills_paused=false WHERE pot=$1', [CFIG]);
      await cleared(200_000); await refills().refill(); // $225 for pots that need $50 + $20 + $100.
      const money = await pots();
      expect([money[PROMO].total, money[POINTS].total, money[CFIG].total, money[GENERAL].total]).toEqual([5000, 10_000, 2000, 10_000]);
      expect((await one("SELECT amount_microusd FROM reward_refill_items")).amount_microusd).toBe('170000000');
      await cleared(10_000); await refills().refill(); expect((await pots())[GENERAL].total).toBe(10_000); expect((await state()).carry).toBe(0);
    });
    test('the points pot is filled with a matching ledger line, and is skipped before it is opened', async () => {
      await pool.query('UPDATE reward_pots SET refills_paused=(pot<>$1)', [POINTS]);
      await cleared(1000); await refills().refill(); expect(await count('rewards_fund_ledger')).toBe(0);
      await openPoints(10_000); await cleared(10_000); await refills().refill();
      expect((await pots())[POINTS]).toMatchObject({ total: 11_125, left: 1125, keptForSafety: 10_000 });
      expect(await one('SELECT type,amount_cents::int,cash_balance_after_cents::int FROM rewards_fund_ledger')).toEqual({ type: 'sweep_in', amount_cents: 1125, cash_balance_after_cents: 11_125 });
    });
    test('a restart does not make up for paused time', async () => {
      const boss = await approver(); await pause(boss, 'all', true);
      await cleared(10_000); await refills().refill(); expect((await pots())[PROMO].total).toBe(0);
      await pause(boss, 'all', false); await refills().refill(); expect((await pots())[PROMO].total).toBe(0);
      await cleared(1000); await refills().refill(); expect((await pots())[PROMO].total).toBe(112);
    });
    test('money that came from points refills nothing and counts as spent first', async () => {
      const advertiser = await person();
      await pool.query("INSERT INTO rewards_redemptions(user_id,type,status,points_redeemed,usd_cents_amount,idempotency_key) VALUES($1,(enum_range(NULL::rewards_redemption_type))[1],'completed',50000,500,$2)", [advertiser, randomUUID()]);
      await cleared(1000, { advertiser }); await refills().refill(); expect((await pots())[PROMO].total).toBe(56); // Half of 112.5
      await cleared(1000, { advertiser }); await refills().refill(); expect((await pots())[PROMO].total).toBe(168);
    });
    test('a refund is taken back once from the next refills', async () => {
      const spend = await cleared(10_000); await refills().refill();
      await pool.query("UPDATE ads_promoter_settlement_items SET clearance_status='recovery_pending' WHERE id=$1", [spend.item]);
      await Promise.all([refills().takeBack(), refills().takeBack()]);
      expect((await pots())[PROMO].total).toBe(1125); expect((await state()).owed).toBe(11_250_000);
      await cleared(4000); await refills().refill(); expect((await pots())[PROMO].total).toBe(1125); expect((await state()).owed).toBe(6_750_000);
      await cleared(10_000); await refills().refill(); expect((await pots())[PROMO].total).toBe(1575); expect((await state()).owed).toBe(0);
    });
    test('while refills are paused a refund only takes free general reserve money, and the rest waits', async () => {
      const spend = await cleared(10_000); await refills().refill(); await fund(GENERAL, 500);
      await pause(await approver(), 'all', true);
      await pool.query("UPDATE ads_promoter_settlement_items SET clearance_status='clawed_back' WHERE id=$1", [spend.item]);
      expect(await refills().takeBack()).toEqual({ refunded: 1, takenCents: 500 });
      const money = await pots(); expect([money[GENERAL].total, money[PROMO].total]).toEqual([0, 1125]); expect((await state()).owed).toBe(6_250_000);
      expect(await refills().takeBack()).toEqual({ refunded: 0, takenCents: 0 });
    });
  });

  describe('claims', () => {
    test('without enough money nothing is claimed, the person keeps one place, and no words name a pot', async () => {
      const advertiser = await person(); await fund(PROMO, 274);
      const refused: any = await claim(advertiser).catch(e => e); expect(refused).toMatchObject(waiting); await expect(claim(advertiser)).rejects.toMatchObject(waiting);
      expect(JSON.stringify(refused.getResponse())).not.toMatch(/pot|reserve|fund|budget|money|limit/i);
      expect(await count('advertiser_bonus_credits')).toBe(0); expect(await count('reward_claim_waits')).toBe(1);
      const view: any = await milestones().getAdvertiserAchievements(advertiser);
      expect(view.definitions.find((d: any) => d.tier === 'A1_FIRST_CAMPAIGN').state).toBe('WAITING');
      expect(JSON.stringify(view)).not.toMatch(/reserve_|cost_cents|waitingPeople/i);
    });
    test('two people who claim together cannot both get money for one', async () => {
      await fund(PROMO, 275); const people = [await person(), await person()];
      const results = await Promise.allSettled(people.map(id => claim(id)));
      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1); expect((await pots())[PROMO]).toMatchObject({ total: 275, promised: 275, left: 0 }); expect(await count('reward_claim_waits')).toBe(1);
    });
    test('the missing part comes from the general reserve in the same step', async () => {
      await fund(PROMO, 100); await fund(GENERAL, 200); await claim(await person());
      const money = await pots(); expect(money[PROMO]).toMatchObject({ total: 275, promised: 275, left: 0 }); expect(money[GENERAL].total).toBe(25);
      expect(await one('SELECT kind,amount_cents::int FROM reward_pot_movements')).toEqual({ kind: 'claim_top_up', amount_cents: 175 });
    });
    test('credit claimed before this rule is covered first', async () => {
      const old = await person(); await fund(PROMO, 275); await claim(old);
      await pool.query('UPDATE advertiser_promo_budget SET remaining_promo_budget_cents=0,total_allocated_cents=0'); await fund(GENERAL, 300);
      const next = await person(); await expect(claim(next)).rejects.toMatchObject(waiting); expect((await pots())[GENERAL].total).toBe(300);
      expect(await refills().tellReadyClaims()).toEqual({ ready: 0 });
      await fund(GENERAL, 250); expect(await refills().tellReadyClaims()).toEqual({ ready: 1 }); await claim(next); expect((await pots())[PROMO].total).toBe(550); expect((await pots())[GENERAL].total).toBe(0);
    });
    test('people who asked first come first and are told once when it is ready', async () => {
      const first = await person(), second = await person(), third = await person();
      await expect(claim(first)).rejects.toMatchObject(waiting); await expect(claim(second)).rejects.toMatchObject(waiting);
      await refills().tellReadyClaims(); expect(await count('security_email_outbox')).toBe(0);
      await fund(PROMO, 275);
      for (const late of [third, second]) await expect(claim(late)).rejects.toMatchObject(waiting);
      await Promise.all([refills().tellReadyClaims(), refills().tellReadyClaims()]);
      expect((await pool.query('SELECT user_id,kind FROM security_email_outbox')).rows).toEqual([{ user_id: first, kind: 'reward_ready' }]);
      await claim(first); expect((await pots())[PROMO].left).toBe(0);
    });
    test('a place is kept 30 days after the notice, then the next person can claim', async () => {
      const first = await person(), second = await person(); await expect(claim(first)).rejects.toMatchObject(waiting); await fund(PROMO, 275); await refills().tellReadyClaims();
      await expect(claim(second)).rejects.toMatchObject(waiting);
      await pool.query("UPDATE reward_claim_waits SET ready_at=now()-interval '31 days' WHERE advertiser_id=$1", [first]); await refills().tellReadyClaims();
      await claim(second); await expect(claim(first)).rejects.toMatchObject(waiting); // The reward is not lost.
    });
    test('the agreed limit holds and money for claimed credit cannot be moved out', async () => {
      await fund(PROMO, 1000); await pool.query('UPDATE reward_pots SET daily_limit_cents=300 WHERE pot=$1', [PROMO]);
      await claim(await person()); await expect(claim(await person())).rejects.toMatchObject(waiting);
      const actor = await admin(), input = { fromReserve: PROMO, toReserve: GENERAL, amountCents: 726, reason: 'Too much', requestId: randomUUID() } as any;
      await confirmAction(db, actor, input.requestId, 'reserve_transfer', input);
      await expect(new ProgramControlsService(db).transferBetweenReserves(actor, input)).rejects.toThrow('already promised');
      await expect(fund(PROMO, -726)).rejects.toThrow('enough left');
    });
  });

  describe('changes by two administrators', () => {
    const add = (amountCents = 1000, pot = PROMO) => ({ type: 'add_money', pot, amountCents });
    test('wrong or widened changes are refused', async () => {
      const a = await admin(); await approver();
      for (const change of [null, {}, { type: 'nothing' }, add(0), add(-1), add(1.5), add(50_001), add(100, 'other'), { ...add(), cost: 1 }, { type: 'move_money', from: PROMO, to: PROMO, amountCents: 1 }, { type: 'refill_share', percent: 101 }, { type: 'pot_target', pot: PROMO, targetCents: -1 }, { type: 'claim_limits', dailyCents: 200, monthlyCents: 100 }])
        await expect(changes().ask(a, { requestId: randomUUID(), change })).rejects.toThrow('not valid');
      await expect(changes().preview(a, { type: 'move_money', from: PROMO, to: GENERAL, amountCents: 100 })).rejects.toThrow('too little');
      await expect(changes().preview(a, { type: 'claim_limits', dailyCents: 100, monthlyCents: null })).rejects.toThrow('left to give');
      expect(await count('rewards_settings_proposals')).toBe(0);
    });
    test('asking needs a Platform Admin, a code for that exact change, and someone else who can approve', async () => {
      const a = await admin(), requestId = randomUUID();
      await expect(changes().ask(await person(), { requestId, change: add() })).rejects.toThrow('Platform Admin');
      await expect(changes().ask(a, { requestId, change: add() })).rejects.toThrow('No other Platform Admin');
      await approver(); await expect(changes().ask(a, { requestId, change: add() })).rejects.toMatchObject(needsCode);
      await confirmAction(db, a, requestId, 'reward_change_ask', { change: add(), reason: 'No reason given' });
      await expect(changes().ask(a, { requestId, change: add(1001) })).rejects.toMatchObject(needsCode);
      await changes().ask(a, { requestId, change: add() }); await changes().ask(a, { requestId, change: add() });
      expect(await count('rewards_settings_proposals')).toBe(1); expect((await pots())[PROMO].total).toBe(0);
      expect((await pool.query("SELECT kind FROM security_email_outbox")).rows).toEqual([{ kind: 'reward_change_needed' }]);
    });
    test('the asker, a second account of the same person and an admin without the permission cannot approve', async () => {
      const a = await approver(), b = await approver(), plain = await admin(), id = await ask(a, add());
      await expect(approve(a, id)).rejects.toThrow('Another Platform Admin'); await expect(approve(plain, id)).rejects.toThrow('permission');
      await pool.query('UPDATE auth_financial_identities SET person_id=$1 WHERE user_id=ANY($2)', ['same', [a, b]]);
      for (const user of [a, b]) await pool.query("INSERT INTO auth_financial_identities(user_id,person_id,active,recovery_cleared_at) VALUES($1,'same',true,now()) ON CONFLICT (user_id) DO UPDATE SET person_id='same'", [user]);
      expect((await seen(b, id)).canApprove).toBe(false); await expect(approve(b, id)).rejects.toThrow('Another Platform Admin');
      expect((await pots())[PROMO].total).toBe(0);
    });
    test('an approval uses the numbers that were shown, once, and keeps the whole story', async () => {
      const a = await admin(), b = await approver(), c = await approver(), id = await ask(a, add()), old = (await seen(b, id)).numbers;
      await fund(PROMO, 5); await expect(approve(b, id, old)).rejects.toMatchObject({ response: { code: 'NUMBERS_CHANGED' } }); expect((await pots())[PROMO].total).toBe(5);
      const now = await seen(b, id); expect(now).toMatchObject({ numbersChanged: true, own: false, canApprove: true, askerHasRewards: false });
      await expect(changes().approve(b, id, { requestId: randomUUID(), numbers: now.numbers })).rejects.toMatchObject(needsCode);
      const results = await Promise.allSettled([approve(b, id, now.numbers), approve(c, id, now.numbers)]); expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
      expect((await pots())[PROMO].total).toBe(1005);
      expect(await seen(a, id)).toMatchObject({ status: 'approved', reason: 'Test change', approvedImpact: [{ label: 'Bonus ads: total', before: 5, after: 1005, unit: 'usd' }, expect.anything(), expect.anything()] });
    });
    test('the daily limit still holds, and a request ends after 7 days', async () => {
      const a = await admin(), b = await approver(), ids = [await ask(a, add(50_000)), await ask(a, add(50_000, CFIG)), await ask(a, add(1))];
      await approve(b, ids[0]); await approve(b, ids[1]); await expect(approve(b, ids[2])).rejects.toThrow('24 hours');
      await pool.query("UPDATE rewards_settings_proposals SET created_at=now()-interval '7 days' WHERE id=$1", [ids[2]]);
      expect(await seen(b, ids[2])).toMatchObject({ status: 'ended', canApprove: false });
      await expect(approve(b, ids[2], 'a'.repeat(64))).rejects.toThrow('no longer waiting'); await expect(changes().close(b, ids[2])).rejects.toThrow('no longer waiting');
    });
    test('a closed request cannot be approved, and only the asker or an approver can close it', async () => {
      const a = await admin(), b = await approver(), plain = await admin(), id = await ask(a, add()), numbers = (await seen(b, id)).numbers;
      await expect(changes().close(plain, id)).rejects.toThrow('permission'); await changes().close(b, id);
      expect(await seen(a, id)).toMatchObject({ status: 'rejected', decisionReason: 'No reason given' }); await expect(approve(b, id, numbers)).rejects.toThrow('no longer waiting');
      const own = await ask(a, add()); await changes().close(a, own); expect(await seen(a, own)).toMatchObject({ status: 'cancelled' });
    });
    test('targets, the refill share, limits and moves change only what was asked', async () => {
      const a = await admin(), b = await approver(); await fund(PROMO, 1000);
      for (const change of [{ type: 'pot_target', pot: PROMO, targetCents: 7000 }, { type: 'refill_share', percent: 10 }, { type: 'claim_limits', dailyCents: 300, monthlyCents: 900 }, { type: 'move_money', from: PROMO, to: GENERAL, amountCents: 50 }]) await approve(b, await ask(a, change));
      const view: any = await changes().overview(a);
      expect(view).toMatchObject({ sharePercent: 10, limits: { dailyCents: 300, monthlyCents: 900 }, can: { ask: true, approve: false, pause: false } });
      expect(view.pots.find((p: any) => p.pot === PROMO)).toMatchObject({ targetCents: 7000, totalCents: 950 }); expect(view.pots.find((p: any) => p.pot === GENERAL).totalCents).toBe(50);
    });
    test('pausing one pot needs the permission and a code, tells the others and leaves the rest running', async () => {
      const a = await approver(), b = await approver(), requestId = randomUUID();
      await expect(changes().pauseRefills(await admin(), { requestId, pot: PROMO, paused: true })).rejects.toThrow('permission');
      await expect(changes().pauseRefills(a, { requestId, pot: PROMO, paused: true })).rejects.toMatchObject(needsCode);
      await pause(a, PROMO, true); await cleared(1000); await refills().refill();
      const money = await pots(); expect([money[PROMO].total, money[GENERAL].total]).toEqual([0, 112]);
      expect((await pool.query('SELECT user_id FROM security_email_outbox')).rows).toEqual([{ user_id: b }]);
    });
    test('admins get one warning a week while people wait', async () => {
      const a = await approver(); await expect(claim(await person())).rejects.toMatchObject(waiting);
      await refills().warnAdmins(); await refills().warnAdmins();
      expect(await count('platform_admin_silent_alerts')).toBe(1); expect((await pool.query('SELECT user_id,kind FROM security_email_outbox')).rows).toEqual([{ user_id: a, kind: 'reward_pots_low' }]);
    });
    test('refills, claims, approvals and pauses at the same moment never block each other or lose a cent', async () => {
      const a = await admin(), b = await approver(); await fund(PROMO, 2000); await fund(GENERAL, 1000); await cleared(10_000);
      const id = await ask(a, { type: 'move_money', from: GENERAL, to: PROMO, amountCents: 100 }), people = await Promise.all([1, 2, 3, 4].map(() => person()));
      const results = await Promise.allSettled([refills().refill(), ...people.map(p => claim(p)), pause(b, CFIG, true), refills().takeBack(), refills().tellReadyClaims(), refills().warnAdmins()]);
      expect(results.filter(r => r.status === 'rejected')).toEqual([]);
      await approve(b, id); const money = await pots(); expect(money[PROMO].total + money[GENERAL].total).toBe(4125); expect(money[PROMO].promised).toBe(1100);
    });
  });
});
