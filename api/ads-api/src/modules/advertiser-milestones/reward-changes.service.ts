import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import type { RewardPot } from '@crimfig/database/schema';
import { rewardChangeParts, type RewardChange } from '@crimfig/shared';
import { DATABASE_TOKEN } from '../database/database.module';
import { ProgramControlsService, type ReserveBucket } from './program-controls.service';

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export const CHANGE_DAYS = 7;
const rows = (result: any): any[] => result?.rows ?? result ?? [];
const onStaging = () => process.env.RAILWAY_ENVIRONMENT_NAME === 'staging';
const names: Record<RewardPot, string> = { promotional_ad_reserve: 'Bonus ads', rewards_fund_available: 'Points', cfig_conversion_reserve: '$cfig', platform_operating_reserve: 'General reserve' };
/** One line an administrator sees: the value now and after the change. Null means no limit, or not known. */
export interface ImpactRow { label: string; before: number | null; after: number | null; unit: 'usd' | 'percent' | 'days' }
/** Days left move with the clock, so they are shown but are not part of what the approver must see unchanged. */
const fingerprint = (change: unknown, impact: ImpactRow[]) => createHash('sha256').update(JSON.stringify([change, impact.filter(row => row.unit !== 'days')])).digest('hex');
const reasonOf = (value: unknown) => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length > 500) throw new BadRequestException('Use at most 500 characters for the reason');
  return !text ? 'No reason given' : text.length < 3 ? `Note: ${text}` : text;
};

/**
 * PLAN-0234 phase 2. One Platform Admin asks for a change to the reward pots and a different one approves it, each with a code.
 * The server works out what a change costs, and the approver must have seen the numbers that are true at that moment.
 */
@Injectable()
export class RewardChangesService {
  constructor(@Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<typeof schema>, private readonly controls: ProgramControlsService) {}

  private work<T>(run: (tx: any) => Promise<T>) {
    return this.db.transaction(async (tx: any) => {
      await tx.execute(sql`set local lock_timeout = '5s'`);
      await tx.execute(sql`set local statement_timeout = '8s'`);
      await schema.lockRewardPots(tx);
      return run(tx);
    });
  }
  private async mustBePlatformAdmin(tx: any, userId: string) {
    if (!await schema.isAnyPlatformAdmin(tx, userId)) throw new ForbiddenException('Only a Platform Admin can do this.');
  }
  private async mustApprove(tx: any, userId: string) {
    if (!(await schema.rewardApproverIds(tx)).includes(userId)) throw new ForbiddenException('You need the Ads Finance or the Withdrawal approvals permission for this.');
  }
  /** Two accounts of one person count as the same administrator. */
  private async samePerson(tx: any, one: string, two: string) {
    if (one === two) return true;
    const people = rows(await tx.execute(sql`SELECT person_id FROM auth_financial_identities WHERE user_id IN (${one}::uuid, ${two}::uuid)`));
    return people.length === 2 && people[0].person_id === people[1].person_id;
  }
  private checked(value: unknown, problem = 'This change is not valid') {
    if (!rewardChangeParts(value)) throw new BadRequestException(problem);
    return value as RewardChange;
  }

  private async settings(tx: any) {
    const pots = rows(await tx.execute(sql`SELECT pot, target_cents, refills_paused, daily_limit_cents, monthly_limit_cents FROM reward_pots ORDER BY fill_order`));
    const [state] = rows(await tx.execute(sql`SELECT share_percent, all_paused, owed_microusd FROM reward_refill_state`));
    return { pots, state, pot: (pot: string) => pots.find((row: any) => row.pot === pot) };
  }
  private async crimfigShareLast30Days(tx: any) {
    const [row] = rows(await tx.execute(sql`SELECT coalesce(sum(crimfig_share_cents), 0)::bigint AS cents FROM reward_refill_items WHERE kind = 'refill' AND created_at >= now() - interval '30 days'`));
    return Number(row.cents);
  }
  private async claimCost(tx: any, days: number) {
    const [row] = rows(await tx.execute(sql`SELECT ceil(coalesce(sum(credit_cents), 0) * 0.55)::bigint AS cents FROM advertiser_bonus_credits WHERE claimed_at >= now() - make_interval(days => ${days}::int)`));
    return Number(row.cents);
  }
  private daysLeft(left: number, used30: number) { return used30 > 0 ? Math.floor(left * 30 / used30) : null; }

  /** What a change does, worked out here and never taken from the browser. Throws when the pots cannot carry it. */
  private async impact(tx: any, change: RewardChange): Promise<ImpactRow[]> {
    const money = await schema.readRewardPots(tx), settings = await this.settings(tx), impact: ImpactRow[] = [];
    const moved = async (pot: RewardPot, by: number) => {
      const now = money[pot], used = await schema.rewardPotUse(tx, pot, 30), name = names[pot];
      // More money first covers what was promised beyond the pot, or what is still missing from the safety amount.
      const room = now.total - now.promised - (pot === 'rewards_fund_available' ? await this.floor(tx) : 0), after = Math.max(0, room + by);
      impact.push({ label: `${name}: total`, before: now.total, after: now.total + by, unit: 'usd' }, { label: `${name}: already promised`, before: now.promised, after: now.promised, unit: 'usd' },
        { label: `${name}: left to give`, before: now.left, after, unit: 'usd' });
      if (used > 0) impact.push({ label: `${name}: days left`, before: this.daysLeft(now.left, used), after: this.daysLeft(after, used), unit: 'days' });
    };
    if (change.type === 'add_money') await moved(change.pot as RewardPot, change.amountCents);
    if (change.type === 'move_money') {
      const from = change.from as RewardPot, missing = change.amountCents - money[from].left;
      if (missing > 0) throw new ConflictException(`${names[from]} has $${(money[from].left / 100).toFixed(2)} left to give. That is $${(missing / 100).toFixed(2)} too little.`);
      await moved(from, -change.amountCents); await moved(change.to as RewardPot, change.amountCents);
    }
    if (change.type === 'pot_target') {
      const pot = change.pot as RewardPot, old = Number(settings.pot(pot).target_cents), full = (target: number) => schema.fullAtCents(tx, pot, target, money[pot]);
      const before = await full(old), after = await full(change.targetCents);
      impact.push({ label: `${names[pot]}: target`, before: old, after: change.targetCents, unit: 'usd' }, { label: `${names[pot]}: refills stop at`, before, after, unit: 'usd' },
        { label: `${names[pot]}: still to refill`, before: Math.max(0, before - money[pot].total), after: Math.max(0, after - money[pot].total), unit: 'usd' });
    }
    if (change.type === 'refill_share') {
      const old = Number(settings.state.share_percent), share = await this.crimfigShareLast30Days(tx), part = (percent: number) => Math.floor(share * percent / 100);
      impact.push({ label: 'Part of CRIMFIG’s share that refills the pots', before: old, after: change.percent, unit: 'percent' },
        { label: 'Most it moves in a month, from the last 30 days', before: part(old), after: part(change.percent), unit: 'usd' },
        { label: 'CRIMFIG keeps in a month, from the last 30 days', before: share - part(old), after: share - part(change.percent), unit: 'usd' });
    }
    if (change.type === 'claim_limits') {
      const old = settings.pot('promotional_ad_reserve'), left = money.promotional_ad_reserve.left, value = (cents: any) => cents === null ? null : Number(cents);
      for (const limit of [change.dailyCents, change.monthlyCents]) if (limit !== null && limit > left) throw new ConflictException(`A limit cannot be more than the $${(left / 100).toFixed(2)} left to give in the bonus ads pot.`);
      impact.push({ label: 'Most new claims can cost in a day', before: value(old.daily_limit_cents), after: change.dailyCents, unit: 'usd' }, { label: 'Most new claims can cost in 30 days', before: value(old.monthly_limit_cents), after: change.monthlyCents, unit: 'usd' },
        { label: 'New claims cost in the last 30 days', before: await this.claimCost(tx, 30), after: await this.claimCost(tx, 30), unit: 'usd' }, { label: 'Bonus ads: left to give', before: left, after: left, unit: 'usd' });
    }
    return impact;
  }
  private async floor(tx: any) { return Number(rows(await tx.execute(sql`SELECT reserve_floor_usd_cents AS floor FROM rewards_fund WHERE currency = 'USD'`))[0]?.floor ?? 10_000); }
  /** They could gain from the change, so the other administrator is told. */
  private async hasRewards(tx: any, userId: string) {
    const [row] = rows(await tx.execute(sql`SELECT EXISTS (SELECT 1 FROM advertiser_bonus_credits WHERE advertiser_id = ${userId}::uuid AND remaining_credit_cents + reserved_credit_cents > 0)
      OR EXISTS (SELECT 1 FROM rewards_points_balances WHERE user_id = ${userId}::uuid AND available_points + pending_points > 0)
      OR coalesce((SELECT sum(l.available_delta + l.pending_delta) > 0 FROM cfig_ledger l JOIN ads_promoters p ON p.id = l.promoter_id WHERE p.user_id = ${userId}::uuid), false) AS has`));
    return row.has === true;
  }

  /** The pots, the settings and the changes, in plain words for the admin page. */
  async overview(actorId: string) {
    return this.db.transaction(async (tx: any) => {
      await tx.execute(sql`set local statement_timeout = '8s'`);
      const money = await schema.readRewardPots(tx), settings = await this.settings(tx), canApprove = (await schema.rewardApproverIds(tx)).includes(actorId);
      const pots: { pot: RewardPot; name: string; totalCents: number; [key: string]: unknown }[] = [];
      for (const row of settings.pots) {
        const pot = row.pot as RewardPot, used = await schema.rewardPotUse(tx, pot, 30);
        pots.push({ pot, name: names[pot], totalCents: money[pot].total, promisedCents: money[pot].promised, keptForSafetyCents: money[pot].keptForSafety, leftCents: money[pot].left,
          daysLeft: this.daysLeft(money[pot].left, used), targetCents: Number(row.target_cents), fullAtCents: await schema.fullAtCents(tx, pot, Number(row.target_cents), money[pot]), refillsPaused: row.refills_paused === true });
      }
      const promo = settings.pot('promotional_ad_reserve'), value = (cents: any) => cents === null ? null : Number(cents);
      const [waits] = rows(await tx.execute(sql`SELECT count(*)::int AS people, coalesce(sum(cost_cents), 0)::int AS cents FROM reward_claim_waits WHERE state = 'waiting'`));
      const list = rows(await tx.execute(sql`SELECT p.*, a.email AS asker_email, b.email AS approver_email FROM rewards_settings_proposals p JOIN users a ON a.id = p.proposer_id LEFT JOIN users b ON b.id = p.approver_id
        WHERE p.proposal_type = 'reward_pots' ORDER BY (p.status = 'pending') DESC, p.created_at DESC LIMIT 30`));
      const changes: unknown[] = [];
      for (const row of list) changes.push(await this.view(tx, row, actorId, canApprove));
      const moves = rows(await tx.execute(sql`SELECT id, kind, from_pot, to_pot, amount_cents, created_at FROM reward_pot_movements ORDER BY created_at DESC LIMIT 20`));
      const pauses = rows(await tx.execute(sql`SELECT h.request_id, h.pot, h.paused, h.reason, h.created_at, u.email FROM reward_refill_pauses h JOIN users u ON u.id = h.actor_id ORDER BY h.created_at DESC LIMIT 20`));
      return {
        pots, sharePercent: Number(settings.state.share_percent), allRefillsPaused: settings.state.all_paused === true, owedCents: Math.ceil(Number(settings.state.owed_microusd) / 10_000),
        limits: { dailyCents: value(promo.daily_limit_cents), monthlyCents: value(promo.monthly_limit_cents) }, waiting: { people: waits.people, costCents: waits.cents },
        // JED 2027-01-02: compare the pots with real money once they hold about 10 times the first $260.
        compareWithRealMoney: pots.reduce((sum, pot) => sum + pot.totalCents, 0) >= 260_000,
        can: { ask: await schema.isAnyPlatformAdmin(tx, actorId), approve: canApprove, pause: canApprove }, changes,
        moves: moves.map((m: any) => ({ id: m.id, kind: m.kind, from: m.from_pot && names[m.from_pot as RewardPot], to: m.to_pot && names[m.to_pot as RewardPot], amountCents: Number(m.amount_cents), createdAt: m.created_at })),
        pauses: pauses.map((h: any) => ({ id: h.request_id, pot: h.pot ? names[h.pot as RewardPot] : 'All pots', paused: h.paused, reason: h.reason, by: h.email, createdAt: h.created_at })),
      };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }
  private async view(tx: any, row: any, actorId: string, canApprove: boolean) {
    const ended = row.status === 'pending' && Date.now() >= new Date(row.created_at).getTime() + CHANGE_DAYS * 86_400_000, waiting = row.status === 'pending' && !ended, own = row.proposer_id === actorId;
    const payload = row.proposed_payload;
    let impact: ImpactRow[] | null = null, problem: string | null = null;
    if (waiting) try { impact = await this.impact(tx, payload.change); } catch (error) { if (!(error instanceof ConflictException)) throw error; problem = error.message; }
    return {
      id: row.id, change: payload.change, reason: payload.reason, status: ended ? 'ended' : row.status === 'executed' ? 'approved' : row.status, askedBy: row.asker_email, askedAt: row.created_at,
      endsAt: new Date(new Date(row.created_at).getTime() + CHANGE_DAYS * 86_400_000), decidedBy: row.approver_email ?? null, decidedAt: row.status === 'pending' ? null : row.updated_at, decisionReason: row.approver_note ?? null,
      // Old and new as they were when asked, and as they are now.
      askedImpact: payload.impact, impact, numbers: impact && fingerprint(payload.change, impact), numbersChanged: !!impact && fingerprint(payload.change, impact) !== fingerprint(payload.change, payload.impact), problem,
      approvedImpact: payload.approvedImpact ?? null, askerHasRewards: waiting ? await this.hasRewards(tx, row.proposer_id) : null,
      own, canApprove: waiting && canApprove && !await this.samePerson(tx, row.proposer_id, actorId),
    };
  }

  /** Old and new for a change that was not sent yet. */
  async preview(actorId: string, value: unknown) {
    const change = this.checked(value);
    return this.work(async tx => { await this.mustBePlatformAdmin(tx, actorId); return { change, impact: await this.impact(tx, change) }; });
  }

  async ask(actorId: string, input: { requestId: string; change: unknown; reason?: string }) {
    if (!UUID.test(input?.requestId ?? '')) throw new BadRequestException('requestId must be a UUID');
    const change = this.checked(input.change), reason = reasonOf(input.reason);
    return this.work(async tx => {
      await this.mustBePlatformAdmin(tx, actorId);
      const [done] = rows(await tx.execute(sql`SELECT proposer_id, proposed_payload, status FROM rewards_settings_proposals WHERE id = ${input.requestId}::uuid`));
      if (done) {
        if (done.proposer_id !== actorId || JSON.stringify(rewardChangeParts(done.proposed_payload.change)) !== JSON.stringify(rewardChangeParts(change)) || done.proposed_payload.reason !== reason) throw new ConflictException('This request was already used. Start again.');
        return { id: input.requestId, status: done.status };
      }
      const impact = await this.impact(tx, change), others: string[] = [];
      for (const id of await schema.rewardApproverIds(tx)) if (!await this.samePerson(tx, id, actorId)) others.push(id);
      if (!others.length) throw new ConflictException('No other Platform Admin can approve this yet. Give someone the Ads Finance or the Withdrawal approvals permission first.');
      await this.controls.useConfirmation(tx, actorId, input.requestId, 'reward_change_ask', { change, reason });
      await tx.execute(sql`INSERT INTO rewards_settings_proposals (id, proposal_type, proposed_payload, status, proposer_id, proposer_note) VALUES (${input.requestId}::uuid, 'reward_pots', ${JSON.stringify({ version: 1, change, reason, impact })}::jsonb, 'pending', ${actorId}::uuid, ${reason})`);
      if (!onStaging()) for (const userId of others) await schema.queueSecurityEmail(tx, { key: `reward-change-needed:${input.requestId}:${userId}`, kind: 'reward_change_needed', userId, detail: { days: CHANGE_DAYS } });
      return { id: input.requestId, status: 'pending' };
    });
  }

  private async waiting(tx: any, id: string) {
    if (!UUID.test(id ?? '')) throw new BadRequestException('This request is not valid');
    const [row] = rows(await tx.execute(sql`SELECT *, created_at <= clock_timestamp() - make_interval(days => ${CHANGE_DAYS}::int) AS ended FROM rewards_settings_proposals WHERE id = ${id}::uuid AND proposal_type = 'reward_pots' FOR UPDATE`));
    if (!row) throw new NotFoundException('Request not found');
    return row;
  }

  /** `numbers` names the exact old and new values the approver saw. If anything changed since, nothing happens and they look again. */
  async approve(actorId: string, id: string, input: { requestId: string; numbers: string }) {
    if (!UUID.test(input?.requestId ?? '')) throw new BadRequestException('requestId must be a UUID');
    return this.work(async tx => {
      const row = await this.waiting(tx, id);
      if (row.status === 'executed' && row.approver_id === actorId) return { id, status: 'approved' };
      await this.mustBePlatformAdmin(tx, actorId); await this.mustApprove(tx, actorId);
      if (await this.samePerson(tx, row.proposer_id, actorId)) throw new ForbiddenException('Another Platform Admin must approve this.');
      if (row.status !== 'pending' || row.ended) throw new ConflictException('This request is no longer waiting. Refresh the page.');
      if (!await schema.isAnyPlatformAdmin(tx, row.proposer_id)) throw new ConflictException('The person who asked is no longer a Platform Admin. Refuse it and ask again.');
      const change = this.checked(row.proposed_payload.change, 'This request cannot be used. Refuse it and ask again.'), impact = await this.impact(tx, change), numbers = fingerprint(change, impact);
      if (input.numbers !== numbers) throw new ConflictException({ statusCode: 409, code: 'NUMBERS_CHANGED', message: 'The numbers changed while you were reading. Look at the new ones, then approve again.' });
      await this.controls.useConfirmation(tx, actorId, input.requestId, 'reward_change_approve', { changeId: id, numbers });
      await this.apply(tx, actorId, id, change, row.proposed_payload.reason);
      await tx.execute(sql`UPDATE rewards_settings_proposals SET status = 'executed', approver_id = ${actorId}::uuid, executed_at = clock_timestamp(), updated_at = clock_timestamp(),
        proposed_payload = proposed_payload || ${JSON.stringify({ approvedImpact: impact })}::jsonb WHERE id = ${id}::uuid`);
      return { id, status: 'approved' };
    });
  }
  /** The approver's code already covers the exact change, so the move itself needs no second one. */
  private async apply(tx: any, actorId: string, id: string, change: RewardChange, reason: string) {
    const confirmed = async () => undefined;
    if (change.type === 'add_money') await this.controls.recordManualCommitmentTx(tx, actorId, { targetPool: change.pot as ReserveBucket, amountCents: change.amountCents, commitmentRef: 'two-admin-request', reason: reason.slice(0, 480), requestId: id }, confirmed);
    if (change.type === 'move_money') await this.controls.transferBetweenReservesTx(tx, actorId, { fromReserve: change.from as ReserveBucket, toReserve: change.to as ReserveBucket, amountCents: change.amountCents, reason, requestId: id }, confirmed);
    if (change.type === 'pot_target') await tx.execute(sql`UPDATE reward_pots SET target_cents = ${change.targetCents}, updated_at = clock_timestamp() WHERE pot = ${change.pot}`);
    if (change.type === 'refill_share') await tx.execute(sql`UPDATE reward_refill_state SET share_percent = ${change.percent}`);
    if (change.type === 'claim_limits') await tx.execute(sql`UPDATE reward_pots SET daily_limit_cents = ${change.dailyCents}::bigint, monthly_limit_cents = ${change.monthlyCents}::bigint, updated_at = clock_timestamp() WHERE pot = 'promotional_ad_reserve'`);
  }

  /** The person who asked can take a request back. Someone who could approve it can refuse it. Neither moves money, so no code is needed. */
  async close(actorId: string, id: string, reasonText?: string) {
    const reason = reasonOf(reasonText);
    return this.work(async tx => {
      const row = await this.waiting(tx, id), own = row.proposer_id === actorId, status = own ? 'cancelled' : 'rejected';
      await this.mustBePlatformAdmin(tx, actorId);
      if (!own) await this.mustApprove(tx, actorId);
      if (row.status === status && row.approver_id === actorId) return { id, status };
      if (row.status !== 'pending' || row.ended) throw new ConflictException('This request is no longer waiting. Refresh the page.');
      await tx.execute(sql`UPDATE rewards_settings_proposals SET status = ${status}::rewards_proposal_status, approver_id = ${actorId}::uuid, approver_note = ${reason}, updated_at = clock_timestamp() WHERE id = ${id}::uuid`);
      return { id, status };
    });
  }

  /** One administrator can stop or restart refills, because this only holds back an amount two of them already agreed. */
  async pauseRefills(actorId: string, input: { requestId: string; pot: string; paused: boolean; reason?: string }) {
    if (!UUID.test(input?.requestId ?? '')) throw new BadRequestException('requestId must be a UUID');
    if (input.pot !== 'all' && !schema.REWARD_POTS.includes(input.pot as RewardPot) || typeof input.paused !== 'boolean') throw new BadRequestException('Choose a pot to pause or start');
    const reason = reasonOf(input.reason), pot = input.pot === 'all' ? null : input.pot as RewardPot;
    return this.work(async tx => {
      await this.mustBePlatformAdmin(tx, actorId); await this.mustApprove(tx, actorId);
      const [done] = rows(await tx.execute(sql`SELECT pot, paused, actor_id FROM reward_refill_pauses WHERE request_id = ${input.requestId}::uuid`));
      if (done) {
        if (done.actor_id !== actorId || done.pot !== pot || done.paused !== input.paused) throw new ConflictException('This request was already used. Start again.');
        return { pot: input.pot, paused: input.paused };
      }
      await this.controls.useConfirmation(tx, actorId, input.requestId, 'reward_refills', { pot: input.pot, paused: input.paused, reason });
      if (pot) await tx.execute(sql`UPDATE reward_pots SET refills_paused = ${input.paused}, updated_at = clock_timestamp() WHERE pot = ${pot}`);
      else await tx.execute(sql`UPDATE reward_refill_state SET all_paused = ${input.paused}`);
      await tx.execute(sql`INSERT INTO reward_refill_pauses (request_id, pot, paused, reason, actor_id) VALUES (${input.requestId}::uuid, ${pot}, ${input.paused}, ${reason}, ${actorId}::uuid)`);
      if (!onStaging()) for (const userId of await schema.rewardApproverIds(tx)) if (userId !== actorId) await schema.queueSecurityEmail(tx, { key: `reward-refills:${input.requestId}:${userId}`, kind: 'reward_refills_changed', userId,
        detail: { pot: pot ? names[pot] : 'All pots', state: input.paused ? 'paused' : 'started' } });
      return { pot: input.pot, paused: input.paused };
    });
  }
}
