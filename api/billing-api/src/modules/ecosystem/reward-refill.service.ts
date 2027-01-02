import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as s from '@crimfig/database/schema';
import { DATABASE_TOKEN } from '../database/database.module';

const CENT = 10_000;
const rows = (result: any): any[] => result?.rows ?? result ?? [];
/** Staging never emails administrators about made-up money. */
const onStaging = () => process.env.RAILWAY_ENVIRONMENT_NAME === 'staging';
type Tx = Parameters<Parameters<NodePgDatabase<typeof s>['transaction']>[0]>[0];

/**
 * PLAN-0234 phase 2. Moves part of CRIMFIG's own share of cleared ad spend into the reward pots, once for each payment.
 * It runs after publishers are paid and never touches their money, so a problem here cannot delay or change a payment.
 */
@Injectable()
export class RewardRefillService {
  constructor(@Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<typeof s>) {}

  private work<T>(run: (tx: Tx) => Promise<T>) {
    return this.db.transaction(async tx => {
      await tx.execute(sql`set local lock_timeout = '5s'`);
      await tx.execute(sql`set local statement_timeout = '8s'`);
      await s.lockRewardPots(tx);
      return run(tx);
    });
  }
  private async state(tx: Tx) {
    const [row] = rows(await tx.execute(sql`SELECT share_percent, all_paused, carry_microusd, owed_microusd, started_at::text AS started_at FROM reward_refill_state FOR UPDATE`));
    if (!row) throw new Error('Refill settings are missing');
    return { share: Number(row.share_percent), paused: row.all_paused === true, carry: Number(row.carry_microusd), owed: Number(row.owed_microusd), startedAt: String(row.started_at) };
  }
  /** The pots that can take money now, in order, with the room each one has. */
  private async open(tx: Tx, allPaused: boolean) {
    if (allPaused) return [];
    const money = await s.readRewardPots(tx), open: { pot: s.RewardPot; room: number }[] = [];
    for (const row of rows(await tx.execute(sql`SELECT pot, target_cents FROM reward_pots WHERE NOT refills_paused ORDER BY fill_order`))) {
      const pot = row.pot as s.RewardPot;
      if (pot === 'rewards_fund_available' && !rows(await tx.execute(sql`SELECT 1 FROM rewards_fund WHERE currency = 'USD'`)).length) continue;
      const room = await s.fullAtCents(tx, pot, Number(row.target_cents), money[pot]) - money[pot].total;
      if (room > 0) open.push({ pot, room });
    }
    return open;
  }

  async refill(limit = 200) {
    return this.work(async tx => {
      const state = await this.state(tx), open = await this.open(tx, state.paused);
      const due = rows(await tx.execute(sql`SELECT i.id, i.billed_usd_cents, i.earned_usd_cents, c.advertiser_id FROM ads_promoter_settlement_items i
        JOIN ads_campaigns c ON c.id = i.campaign_id JOIN billing_transactions r ON r.id = i.billing_transaction_id
        WHERE i.clearance_status = 'cleared' AND i.cleared_at >= ${state.startedAt}::timestamptz AND r.type = 'ads_earning' AND r.status = 'completed' AND r.idempotency_key = 'ads-earning:v3:' || i.id::text
          AND NOT EXISTS (SELECT 1 FROM reward_refill_items done WHERE done.settlement_item_id = i.id AND done.kind = 'refill')
          -- An administrator already added this batch by hand.
          AND NOT EXISTS (SELECT 1 FROM platform_reserve_transfers t WHERE t.from_reserve = 'realized_platform_proceeds' AND t.source_ref = 'settlement-batch:' || i.batch_id::text)
        ORDER BY i.cleared_at, i.id LIMIT ${Math.min(500, Math.max(1, Math.trunc(limit)))}`));
      const added = new Map<s.RewardPot, number>(), rewardMoney = new Map<string, number>();
      let { carry, owed } = state;
      for (const item of due) {
        const billed = Number(item.billed_usd_cents), kept = billed - Number(item.earned_usd_cents), advertiser = String(item.advertiser_id);
        if (!Number.isSafeInteger(kept) || kept < 0) throw new Error('A cleared payment does not add up');
        // Money from points brings CRIMFIG nothing new. It counts as spent before the advertiser's own money.
        if (!rewardMoney.has(advertiser)) rewardMoney.set(advertiser, await this.rewardMoneyLeft(tx, advertiser));
        const fromRewards = Math.min(billed, rewardMoney.get(advertiser)!);
        rewardMoney.set(advertiser, rewardMoney.get(advertiser)! - fromRewards);
        let amount = billed > 0 && open.length ? Math.floor(kept * CENT * (billed - fromRewards) / billed * state.share / 100) : 0;
        const repay = Math.min(owed, amount); owed -= repay; carry += amount - repay;
        let whole = Math.floor(carry / CENT); carry %= CENT;
        while (whole > 0 && open.length) {
          const put = Math.min(whole, open[0].room);
          added.set(open[0].pot, (added.get(open[0].pot) ?? 0) + put); whole -= put; open[0].room -= put;
          if (!open[0].room) open.shift();
        }
        // Every pot is full, so CRIMFIG keeps the rest.
        if (whole > 0) { amount = Math.max(0, amount - whole * CENT); }
        if (!open.length) { amount = Math.max(0, amount - carry); carry = 0; }
        await tx.execute(sql`INSERT INTO reward_refill_items (settlement_item_id, kind, advertiser_id, crimfig_share_cents, reward_money_cents, amount_microusd)
          VALUES (${item.id}::uuid, 'refill', ${advertiser}::uuid, ${kept}, ${fromRewards}, ${amount})`);
      }
      for (const [pot, cents] of added) {
        const [move] = rows(await tx.execute(sql`INSERT INTO reward_pot_movements (kind, to_pot, amount_cents) VALUES ('refill', ${pot}, ${cents}) RETURNING id`));
        await s.changeRewardPot(tx, pot, cents, { ref: `reward-refill:${move.id}`, text: 'Automatic refill from CRIMFIG’s share', refill: true });
      }
      if (due.length) await tx.execute(sql`UPDATE reward_refill_state SET carry_microusd = ${carry}, owed_microusd = ${owed}`);
      return { counted: due.length, addedCents: [...added.values()].reduce((sum, cents) => sum + cents, 0) };
    });
  }
  private async rewardMoneyLeft(tx: Tx, advertiserId: string) {
    const [row] = rows(await tx.execute(sql`SELECT (SELECT coalesce(sum(usd_cents_amount), 0) FROM rewards_redemptions WHERE user_id = ${advertiserId}::uuid AND status = 'completed')::bigint
      - (SELECT coalesce(sum(reward_money_cents), 0) FROM reward_refill_items WHERE advertiser_id = ${advertiserId}::uuid AND kind = 'refill')::bigint AS cents`));
    return Math.max(0, Number(row?.cents ?? 0));
  }

  /** Spend that was refunded after it refilled a pot. The next refills pay it back, or free general reserve money while refills are paused. */
  async takeBack() {
    return this.work(async tx => {
      const state = await this.state(tx);
      const refunded = rows(await tx.execute(sql`INSERT INTO reward_refill_items (settlement_item_id, kind, advertiser_id, crimfig_share_cents, amount_microusd)
        SELECT r.settlement_item_id, 'take_back', r.advertiser_id, r.crimfig_share_cents, r.amount_microusd FROM reward_refill_items r JOIN ads_promoter_settlement_items i ON i.id = r.settlement_item_id
        WHERE r.kind = 'refill' AND r.amount_microusd > 0 AND i.clearance_status IN ('recovery_pending', 'clawed_back', 'penalized')
          AND NOT EXISTS (SELECT 1 FROM reward_refill_items b WHERE b.settlement_item_id = r.settlement_item_id AND b.kind = 'take_back')
        RETURNING amount_microusd`));
      let owed = state.owed + refunded.reduce((sum, row) => sum + Number(row.amount_microusd), 0), taken = 0;
      const [running] = rows(await tx.execute(sql`SELECT 1 FROM reward_pots WHERE NOT refills_paused LIMIT 1`));
      if (owed >= CENT && (state.paused || !running)) {
        taken = Math.min(Math.floor(owed / CENT), (await s.readRewardPots(tx)).platform_operating_reserve.left);
        if (taken > 0) {
          const [move] = rows(await tx.execute(sql`INSERT INTO reward_pot_movements (kind, from_pot, amount_cents) VALUES ('take_back', 'platform_operating_reserve', ${taken}) RETURNING id`));
          await s.changeRewardPot(tx, 'platform_operating_reserve', -taken, { ref: `reward-take-back:${move.id}`, text: 'Refill taken back after a refund' });
          owed -= taken * CENT;
        }
      }
      if (owed !== state.owed) await tx.execute(sql`UPDATE reward_refill_state SET owed_microusd = ${owed}`);
      return { refunded: refunded.length, takenCents: taken };
    });
  }

  /** Tells people in the waiting list, in order, when the money for their reward is there. */
  async tellReadyClaims() {
    return this.work(async tx => {
      await tx.execute(sql`UPDATE reward_claim_waits SET state = 'lapsed' WHERE state = 'waiting' AND ready_at < now() - make_interval(days => ${s.CLAIM_PLACE_DAYS}::int)`);
      const [on] = rows(await tx.execute(sql`SELECT 1 FROM program_feature_switches WHERE key = 'advertiser_bonus_credit' AND enabled AND NOT is_locked_off`));
      if (!on) return { ready: 0 };
      const money = await s.readRewardPots(tx), pot = money.promotional_ad_reserve;
      // Credit promised beyond the pot is covered first, exactly as when someone claims.
      let left = Math.min(pot.total - pot.promised + money.platform_operating_reserve.left, await s.claimLimitLeft(tx)), ready = 0;
      for (const wait of rows(await tx.execute(sql`SELECT id, advertiser_id, cost_cents, ready_at FROM reward_claim_waits WHERE state = 'waiting' ORDER BY asked_at, id LIMIT 200`))) {
        left -= Number(wait.cost_cents);
        if (left < 0) break;
        if (wait.ready_at) continue;
        await tx.execute(sql`UPDATE reward_claim_waits SET ready_at = clock_timestamp() WHERE id = ${wait.id}::uuid`);
        await s.queueSecurityEmail(tx, { key: `reward-ready:${wait.id}`, kind: 'reward_ready', userId: wait.advertiser_id, detail: { days: s.CLAIM_PLACE_DAYS } });
        ready++;
      }
      return { ready };
    });
  }

  /** One open notice for each problem, and at most one email a week about it. */
  async warnAdmins() {
    return this.work(async tx => {
      const money = await s.readRewardPots(tx), problems: { pot: s.RewardPot; kind: 'low' | 'waiting'; summary: string }[] = [];
      for (const [pot, name] of [['promotional_ad_reserve', 'bonus ads'], ['rewards_fund_available', 'points']] as const) {
        const used = await s.rewardPotUse(tx, pot, 30);
        if (used > 0 && money[pot].left < used) problems.push({ pot, kind: 'low', summary: `The ${name} pot has less than 30 days left.` });
      }
      const [waiting] = rows(await tx.execute(sql`SELECT count(*)::int AS people FROM reward_claim_waits WHERE state = 'waiting' AND ready_at IS NULL`));
      if (waiting.people > 0) problems.push({ pot: 'promotional_ad_reserve', kind: 'waiting', summary: 'People are waiting to claim ad credit because the bonus ads pot does not have enough left.' });
      const people = problems.length && !onStaging() ? await s.rewardApproverIds(tx) : [], week = Math.floor(Date.now() / (7 * 86_400_000));
      for (const { pot, kind, summary } of problems) {
        await tx.execute(sql`INSERT INTO platform_admin_silent_alerts (category, severity, summary, details) SELECT ${'reward_pot_' + kind}, 'warning', ${summary}, ${JSON.stringify({ pot })}::jsonb
          WHERE NOT EXISTS (SELECT 1 FROM platform_admin_silent_alerts WHERE category = ${'reward_pot_' + kind} AND status = 'open' AND details->>'pot' = ${pot})`);
        for (const userId of people) await s.queueSecurityEmail(tx, { key: `reward-pots-low:${kind}:${pot}:${week}:${userId}`, kind: 'reward_pots_low', userId, detail: { summary } });
      }
      return { problems: problems.length };
    });
  }
}
