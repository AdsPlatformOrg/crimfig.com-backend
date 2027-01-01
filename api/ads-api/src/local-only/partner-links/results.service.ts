import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException, UnauthorizedException, UnprocessableEntityException } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { calculateRevenueDistribution } from '../../modules/billing/billing.constants';
import { DATABASE_TOKEN } from '../../modules/database/database.module';
import { openText, sealText } from './id-details';
import { APPROVED_AD, BAD_REPORTS_BEFORE_STOP, MONEY_LEFT, RUNNING, TRACKING_COLUMNS, tracking } from './offer-state';

export const SOURCES = ['website', 'app'] as const;
export type Source = (typeof SOURCES)[number];
type Db = { execute(query: SQL): Promise<unknown> };
export interface ReportHeaders { offer?: string; time?: string; signature?: string }
type Outcome = { result: string; message?: string };

const DAY = 86400000, CLOCK_DIFFERENCE = 5 * 60000;
export const VISIT_COUNTS_FOR_DAYS = 7;
const UUID = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

/** What the partner keeps, using the same split as website ads. A test value until JED approves the final one. */
export const partnerShare = (commissionUsdCents: number) => calculateRevenueDistribution(commissionUsdCents).publisherEarningsCents;

const FIELDS = ['event', 'id', 'visit', 'source', 'happenedAt', 'reason'] as const;
/** The exact text an advertiser's server signs: the time, then each field on its own line. A missing field is an empty line. */
export function reportText(time: string, body: Record<string, unknown>): string {
  return [time, ...FIELDS.map(field => typeof body[field] === 'string' ? body[field] : '')].join('\n');
}
export const signReport = (key: string, time: string, body: Record<string, unknown>) => createHmac('sha256', key).update(reportText(time, body)).digest('hex');

/** A mistake in a report that really came from the advertiser. */
class ReportMistake extends Error {}

@Injectable()
export class PartnerResultsService {
  constructor(@Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<any>) {}

  private async rows<T = any>(query: SQL, db: Db = this.db): Promise<T[]> { return ((await db.execute(query)) as { rows: T[] }).rows; }

  private async ownOffer(advertiserId: string, campaignId: string, db: Db = this.db) {
    const [offer] = await this.rows(sql`SELECT o.id, o.sources, o.signing_key AS "signingKey", cr.destination_url AS page, (${RUNNING} AND ${APPROVED_AD}) AS running
      FROM partner_links.offers o JOIN ads_campaigns c ON c.id = o.campaign_id JOIN ads_creatives cr ON cr.id = o.creative_id AND cr.campaign_id = c.id
      WHERE c.id = ${campaignId} AND c.advertiser_id = ${advertiserId} FOR UPDATE OF o`, db);
    if (!offer) throw new NotFoundException('Save the offer first.');
    return offer;
  }

  /** Makes a new key and shows it once. The old key stops working, so tracking must be tested again. */
  async newKey(advertiserId: string, campaignId: string) {
    const key = randomBytes(32).toString('hex');
    return this.db.transaction(async tx => {
      const offer = await this.ownOffer(advertiserId, campaignId, tx);
      await tx.execute(sql`UPDATE partner_links.offers SET signing_key = ${sealText('report-key', offer.id, key)}, active = false,
        website_tested_page = NULL, app_tested_page = NULL, unsigned_reports = 0, bad_reports = 0, updated_at = now() WHERE id = ${offer.id}`);
      return { offerId: offer.id as string, key };
    });
  }

  /** The approved page with a test visit code. Its next result proves that tracking works. */
  async startTest(advertiserId: string, campaignId: string, source: Source) {
    const offer = await this.ownOffer(advertiserId, campaignId);
    if (!offer.running) throw new ConflictException('Only an approved, running campaign can be tested.');
    if (!offer.signingKey) throw new ConflictException('Make a key first.');
    if (!offer.sources.includes(source)) throw new BadRequestException('This offer does not take results from there.');
    const code = newVisitCode();
    await this.db.execute(sql`INSERT INTO partner_links.tracking_tests (offer_id, source, code, page) VALUES (${offer.id}, ${source}, ${code}, ${offer.page})`);
    return { page: withVisit(offer.page, code) };
  }

  /** Pretend money. It can be added but never taken out, because results may still arrive. */
  async addTestMoney(advertiserId: string, campaignId: string, usdCents: number) {
    await this.db.transaction(async tx => {
      const offer = await this.ownOffer(advertiserId, campaignId, tx);
      await tx.execute(sql`INSERT INTO partner_links.test_money (offer_id, usd_cents) VALUES (${offer.id}, ${usdCents})`);
      await this.payWaiting(offer.id, tx);
    });
  }

  /** Gives free money to results that waited for it, oldest first. The offer row must be locked. */
  private async payWaiting(offerId: string, db: Db) {
    for (const waiting of await this.rows(sql`SELECT id, commission_usd_cents AS cents FROM partner_links.results
      WHERE offer_id = ${offerId} AND status = 'waiting_for_money' ORDER BY received_at, id`, db)) {
      const [offer] = await this.rows(sql`SELECT ${MONEY_LEFT} AS left FROM partner_links.offers o WHERE o.id = ${offerId}`, db);
      if (offer.left < waiting.cents) return;
      await this.move(waiting.id, 'held', db);
    }
  }

  private async move(resultId: string, status: string, db: Db, reason: string | null = null) {
    await db.execute(sql`UPDATE partner_links.results SET status = ${status}, reason = coalesce(${reason}, reason),
      released_at = CASE WHEN ${status} = 'released' THEN now() ELSE released_at END WHERE id = ${resultId}`);
    await db.execute(sql`INSERT INTO partner_links.result_events (result_id, status, reason) VALUES (${resultId}, ${status}, ${reason})`);
  }

  /** A signed message from the advertiser's own server. A browser or an app can never confirm a result. */
  async receive(headers: ReportHeaders, body: Record<string, unknown>): Promise<Outcome> {
    const refuse = () => new UnauthorizedException('Wrong offer, key or time.');
    if (!UUID.test(headers.offer ?? '') || !body || typeof body !== 'object') throw refuse();
    const offerId = headers.offer!.toLowerCase();
    const [saved] = await this.rows(sql`SELECT signing_key AS key FROM partner_links.offers WHERE id = ${offerId}`);
    if (!saved?.key) throw refuse();
    const sent = Buffer.from(/^[a-f0-9]{64}$/i.test(headers.signature ?? '') ? headers.signature! : '', 'hex');
    const expected = Buffer.from(signReport(openText('report-key', offerId, saved.key), headers.time ?? '', body), 'hex');
    const onTime = /^\d{10}$/.test(headers.time ?? '') && Math.abs(Number(headers.time) * 1000 - Date.now()) <= CLOCK_DIFFERENCE;
    if (sent.length !== expected.length || !timingSafeEqual(sent, expected) || !onTime) {
      // Anyone can send a badly signed message, so this only shows a warning and never stops an offer.
      await this.db.execute(sql`UPDATE partner_links.offers SET unsigned_reports = least(unsigned_reports + 1, 1000) WHERE id = ${offerId}`);
      throw refuse();
    }
    const outcome = await this.db.transaction(async (tx): Promise<Outcome | ReportMistake> => {
      const [offer] = await this.rows(sql`SELECT o.id, o.sources, o.bad_reports AS "badReports", c.advertiser_id AS "advertiserId"
        FROM partner_links.offers o JOIN ads_campaigns c ON c.id = o.campaign_id WHERE o.id = ${offerId} FOR UPDATE OF o`, tx);
      try {
        const done = await this.apply(offer, body, tx);
        await tx.execute(sql`UPDATE partner_links.offers SET bad_reports = 0, unsigned_reports = 0 WHERE id = ${offerId}`);
        return done;
      } catch (error) {
        if (!(error instanceof ReportMistake)) throw error;
        const stop = offer.badReports + 1 >= BAD_REPORTS_BEFORE_STOP;
        await tx.execute(sql`UPDATE partner_links.offers SET bad_reports = bad_reports + 1 WHERE id = ${offerId}`);
        if (stop) await tx.execute(sql`UPDATE partner_links.offers SET active = false, website_tested_page = NULL, app_tested_page = NULL,
          problem = 'Several results in a row had mistakes, so the offer stopped.', problem_by = 'system' WHERE id = ${offerId} AND problem IS NULL`);
        return error;
      }
    });
    if (outcome instanceof ReportMistake) throw new UnprocessableEntityException(outcome.message);
    return outcome;
  }

  private async apply(offer: { id: string; sources: string[]; advertiserId: string }, body: Record<string, unknown>, tx: Db): Promise<Outcome> {
    const text = (field: (typeof FIELDS)[number]) => typeof body[field] === 'string' ? body[field] as string : '';
    const id = text('id');
    if (!/^[\w.:-]{1,100}$/.test(id)) throw new ReportMistake('id must be your order or event number, up to 100 letters, numbers or . : _ -');
    const [before] = await this.rows(sql`SELECT r.id, r.status, v.code AS visit FROM partner_links.results r JOIN partner_links.visits v ON v.id = r.visit_id
      WHERE r.offer_id = ${offer.id} AND r.external_id = ${id}`, tx);

    if (text('event') === 'cancelled') {
      const reason = text('reason').trim();
      if (reason.length < 5 || reason.length > 300) throw new ReportMistake('Give a reason of 5 to 300 letters. The partner sees it.');
      if (!before) throw new ReportMistake('No result with this id was received.');
      if (['cancelled', 'refunded', 'refused'].includes(before.status)) return { result: 'already_received' };
      await this.move(before.id, before.status === 'released' ? 'refunded' : 'cancelled', tx, reason);
      await this.payWaiting(offer.id, tx);
      return { result: 'cancelled' };
    }
    if (text('event') !== 'confirmed') throw new ReportMistake('event must be confirmed or cancelled.');

    const visitCode = text('visit'), source = text('source'), happenedAt = text('happenedAt');
    if (!offer.sources.includes(source)) throw new ReportMistake('source must be website or app, and chosen in the offer.');
    const happened = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(happenedAt) ? Date.parse(happenedAt) : NaN;
    if (Number.isNaN(happened) || happened > Date.now() + CLOCK_DIFFERENCE) throw new ReportMistake('happenedAt must be a past time with its time zone, such as 2026-12-31T10:00:00Z.');

    const [test] = await this.rows(sql`SELECT id, source, page, created_at > now() - interval '1 hour' AS fresh FROM partner_links.tracking_tests
      WHERE offer_id = ${offer.id} AND code = ${visitCode}`, tx);
    if (test) {
      if (!test.fresh) throw new ReportMistake('This test is more than an hour old. Start a new one.');
      if (test.source !== source) throw new ReportMistake(`This was a test for the ${test.source}, but the result says ${source}.`);
      await tx.execute(sql`UPDATE partner_links.tracking_tests SET passed_at = coalesce(passed_at, now()) WHERE id = ${test.id}`);
      const column = source === 'app' ? sql`app_tested_page` : sql`website_tested_page`;
      await tx.execute(sql`UPDATE partner_links.offers SET ${column} = ${test.page}, problem = CASE WHEN problem_by = 'staff' THEN problem END,
        problem_by = CASE WHEN problem_by = 'staff' THEN problem_by END WHERE id = ${offer.id}`);
      return { result: 'test_passed' };
    }

    const [visit] = await this.rows(sql`SELECT v.id, v.code, v.opened_at AS "openedAt", v.conversion, v.commission_usd_cents AS cents, v.hold_days AS "holdDays", l.partner_id AS "partnerId"
      FROM partner_links.visits v JOIN partner_links.links l ON l.id = v.link_id WHERE l.offer_id = ${offer.id} AND v.code = ${visitCode}`, tx);
    if (before) {
      if (before.visit !== visitCode) throw new ReportMistake('This id was already used for another visit.');
      return { result: 'already_received' };
    }
    if (!visit) throw new ReportMistake('This visit code is not from this offer. Check that your page keeps cf_visit.');
    const opened = new Date(visit.openedAt).getTime();
    if (happened < opened - CLOCK_DIFFERENCE) throw new ReportMistake('happenedAt is before the visit.');
    await tx.execute(sql`UPDATE partner_links.offers SET last_result_at = now() WHERE id = ${offer.id}`);
    if (happened > opened + VISIT_COUNTS_FOR_DAYS * DAY) return { result: 'not_counted', message: `It happened more than ${VISIT_COUNTS_FOR_DAYS} days after the visit.` };

    const samePerson = await this.samePerson(visit.partnerId, offer.advertiserId, tx);
    const [money] = await this.rows(sql`SELECT ${MONEY_LEFT} AS left FROM partner_links.offers o WHERE o.id = ${offer.id}`, tx);
    const status = samePerson ? 'refused' : money.left >= visit.cents ? 'held' : 'waiting_for_money';
    const [saved] = await this.rows(sql`INSERT INTO partner_links.results
      (offer_id, partner_id, visit_id, external_id, source, conversion, commission_usd_cents, partner_usd_cents, status, reason, happened_at, hold_until)
      VALUES (${offer.id}, ${visit.partnerId}, ${visit.id}, ${id}, ${source}, ${visit.conversion}, ${visit.cents}, ${partnerShare(visit.cents)}, ${status},
        ${samePerson ? 'The partner and the advertiser look like the same person.' : null}, ${new Date(happened).toISOString()}::timestamptz,
        ${new Date(happened + visit.holdDays * DAY).toISOString()}::timestamptz) RETURNING id`, tx);
    await tx.execute(sql`INSERT INTO partner_links.result_events (result_id, status) VALUES (${saved.id}, ${status})`);
    return samePerson ? { result: 'not_counted' } : { result: 'received' };
  }

  /** The same ID or the same bank account. Sharing only an internet address proves nothing, so it is not used. */
  private async samePerson(partnerId: string, advertiserId: string, db: Db): Promise<boolean> {
    const [row] = await this.rows(sql`SELECT ${partnerId}::uuid = ${advertiserId}::uuid
      OR EXISTS (SELECT 1 FROM partner_links.partners a JOIN partner_links.partners b ON b.id_fingerprint = a.id_fingerprint WHERE a.user_id = ${partnerId} AND b.user_id = ${advertiserId})
      OR EXISTS (SELECT 1 FROM billing_bank_accounts a JOIN billing_bank_accounts b ON b.bank_code = a.bank_code AND b.account_number = a.account_number
        WHERE a.user_id = ${partnerId} AND b.user_id = ${advertiserId}) AS same`, db);
    return row.same;
  }

  /** What a partner earned, newest first, with the reason for anything cancelled. */
  async earnings(partnerId: string) {
    const [totals] = await this.rows(sql`SELECT coalesce(sum(partner_usd_cents) FILTER (WHERE status = 'held'), 0)::int AS "heldUsdCents",
        coalesce(sum(partner_usd_cents) FILTER (WHERE status = 'released'), 0)::int AS "releasedUsdCents",
        coalesce(sum(partner_usd_cents) FILTER (WHERE status = 'waiting_for_money'), 0)::int AS "waitingUsdCents"
      FROM partner_links.results WHERE partner_id = ${partnerId}`);
    const results = await this.rows(sql`SELECT r.id, c.title, r.conversion, r.partner_usd_cents AS "usdCents", r.status, r.reason, r.happened_at AS "happenedAt", r.hold_until AS "holdUntil"
      FROM partner_links.results r JOIN partner_links.offers o ON o.id = r.offer_id JOIN ads_campaigns c ON c.id = o.campaign_id
      WHERE r.partner_id = ${partnerId} ORDER BY r.received_at DESC, r.id LIMIT 50`);
    return { ...totals, results };
  }

  /** For staff: every offer that has been tested or started, problems first. */
  async trackingChecks() {
    const rows = await this.rows(sql`SELECT o.id, c.title, u.email, o.active, ${TRACKING_COLUMNS},
        (SELECT count(*)::int FROM partner_links.results r WHERE r.offer_id = o.id AND r.status <> 'refused') AS results,
        (SELECT count(*)::int FROM partner_links.results r WHERE r.offer_id = o.id AND r.status IN ('cancelled', 'refunded')) AS cancelled,
        (SELECT count(*)::int FROM partner_links.results r WHERE r.offer_id = o.id AND r.status = 'waiting_for_money') AS "waitingForMoney",
        (SELECT count(*)::int FROM partner_links.results r WHERE r.offer_id = o.id AND r.status = 'refused') AS "samePerson"
      FROM partner_links.offers o JOIN ads_campaigns c ON c.id = o.campaign_id JOIN users u ON u.id = c.advertiser_id
      JOIN ads_creatives cr ON cr.id = o.creative_id WHERE o.signing_key IS NOT NULL ORDER BY o.created_at DESC LIMIT 200`);
    const order = { problem: 0, check: 1, not_set_up: 2, working: 3 };
    return rows.map(({ id, title, email, active, problemBy, results, cancelled, waitingForMoney, samePerson, ...state }) => ({
      id, title, email, active, results, cancelled, waitingForMoney, samePerson, stoppedByStaff: problemBy === 'staff', tracking: tracking(state as any),
      // A placeholder rule until the real one is set outside this public code.
      manyCancelled: cancelled >= 3 && cancelled * 2 >= results,
    })).sort((a, b) => order[a.tracking.status] - order[b.tracking.status]);
  }

  /** Staff confirmed a fault or suspect cheating. Only staff can open the offer again. */
  async stopForProblem(offerId: string, staffId: string, reason: string) {
    const changed = await this.rows(sql`UPDATE partner_links.offers SET active = false, problem = ${reason}, problem_by = 'staff', problem_staff_id = ${staffId}, updated_at = now()
      WHERE id = ${offerId} RETURNING id`);
    if (!changed.length) throw new NotFoundException('Offer not found.');
  }

  /** The advertiser must pass a new test before starting again. */
  async clearProblem(offerId: string, staffId: string) {
    const changed = await this.rows(sql`UPDATE partner_links.offers SET problem = NULL, problem_by = NULL, problem_staff_id = ${staffId},
      website_tested_page = NULL, app_tested_page = NULL, bad_reports = 0, unsigned_reports = 0, updated_at = now() WHERE id = ${offerId} AND problem IS NOT NULL RETURNING id`);
    if (!changed.length) throw new NotFoundException('This offer has no problem to clear.');
  }

  /** Releases earnings whose hold has ended. Kept apart from the 72-hour release for website ads. */
  async releaseDue() {
    return this.db.transaction(async tx => {
      const due = await this.rows(sql`SELECT r.id FROM partner_links.results r JOIN partner_links.offers o ON o.id = r.offer_id
        JOIN partner_links.partners p ON p.user_id = r.partner_id AND p.id_check = 'passed' JOIN users u ON u.id = r.partner_id AND u.status NOT IN ('SUSPENDED', 'DELETED')
        WHERE r.status = 'held' AND r.hold_until <= now() ORDER BY o.id, r.id FOR UPDATE OF o, r`, tx);
      for (const result of due) await this.move(result.id, 'released', tx);
      return { released: due.length };
    });
  }
}

export const newVisitCode = () => randomBytes(16).toString('base64url');
/** The approved page with the visit code the advertiser sends back with a result. */
export function withVisit(page: string, code: string): string {
  const url = new URL(page);
  url.searchParams.set('cf_visit', code);
  return url.href;
}
