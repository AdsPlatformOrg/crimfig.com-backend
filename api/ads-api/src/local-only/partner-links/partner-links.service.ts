import { randomBytes } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { DATABASE_TOKEN } from '../../modules/database/database.module';
import { FraudRulesService } from '../../modules/verification/fraud-rules.service';

export type ConversionType = 'sale' | 'signup';
export interface OfferInput { creativeId: string; conversionType: ConversionType; commissionUsdCents: number; active: boolean }
export interface EnrolInput { dateOfBirth: string; country: string; testId: string; promisesLabels: boolean }

/** The only ID numbers the pretend check accepts, so nobody types a real one. */
export const TEST_IDS = { passes: 'TEST-PASS', fails: 'TEST-FAIL' };
const MINIMUM_AGE = 18;

/** Partners can send people to a campaign only while it runs exactly as it was approved. */
const RUNNING = sql`c.status = 'active' AND c.moderation_status = 'approved' AND c.current_submission_id IS NOT NULL
  AND c.current_submission_id = c.approved_submission_id AND c.content_revision = c.approved_revision AND c.submission_intent_id IS NULL`;
const APPROVED_AD = sql`cr.status = 'active' AND cr.review_status = 'approved'`;

/** The saved page, or null when it is not an ordinary web address. */
export function approvedPage(value: string | null | undefined): string | null {
  try {
    const url = new URL(value ?? '');
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

/** Age today in Nigeria, or null when the date is not real. */
export function ageInNigeria(dateOfBirth: string, now = new Date()): number | null {
  const born = new Date(`${dateOfBirth}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth) || Number.isNaN(born.getTime()) || born.toISOString().slice(0, 10) !== dateOfBirth) return null;
  const today = new Date(now.getTime() + 3600000).toISOString().slice(0, 10);
  return Number(today.slice(0, 4)) - Number(dateOfBirth.slice(0, 4)) - (today.slice(5) < dateOfBirth.slice(5) ? 1 : 0);
}

@Injectable()
export class PartnerLinksService {
  constructor(@Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<any>, private readonly traffic: FraudRulesService) {}

  private async rows<T>(query: SQL, db: { execute(query: SQL): Promise<unknown> } = this.db): Promise<T[]> {
    return ((await db.execute(query)) as { rows: T[] }).rows;
  }

  /** The advertiser's running campaigns, the approved pages in each, and any offer already made. */
  async campaigns(advertiserId: string) {
    const rows = await this.rows<any>(sql`
      SELECT c.id, c.title, (${RUNNING}) AS running, cr.id AS "creativeId", cr.destination_url AS page,
        o.creative_id AS "offerCreativeId", o.conversion_type AS "conversionType", o.commission_usd_cents AS "commissionUsdCents", o.active,
        (SELECT count(*)::int FROM partner_links.links l WHERE l.offer_id = o.id) AS partners
      FROM ads_campaigns c
      LEFT JOIN partner_links.offers o ON o.campaign_id = c.id
      LEFT JOIN ads_creatives cr ON cr.campaign_id = c.id AND ${APPROVED_AD}
      WHERE c.advertiser_id = ${advertiserId} AND ((${RUNNING}) OR o.id IS NOT NULL)
      ORDER BY c.created_at DESC, cr.created_at, cr.id`);
    const campaigns = new Map<string, any>();
    for (const row of rows) {
      const campaign = campaigns.get(row.id) ?? {
        id: row.id, title: row.title, running: row.running, pages: [],
        offer: row.offerCreativeId ? { creativeId: row.offerCreativeId, conversionType: row.conversionType,
          commissionUsdCents: row.commissionUsdCents, active: row.active, partners: row.partners } : null,
      };
      campaigns.set(row.id, campaign);
      const url = approvedPage(row.page);
      if (!url) continue;
      const same = campaign.pages.find((page: any) => page.url === url);
      // Several ads can share one page. Keep the one the offer already uses.
      if (!same) campaign.pages.push({ creativeId: row.creativeId, url });
      else if (row.creativeId === row.offerCreativeId) same.creativeId = row.creativeId;
    }
    return [...campaigns.values()];
  }

  async saveOffer(advertiserId: string, campaignId: string, input: OfferInput) {
    await this.db.transaction(async tx => {
      const [campaign] = await this.rows<any>(sql`SELECT c.id, (${RUNNING}) AS running FROM ads_campaigns c
        WHERE c.id = ${campaignId} AND c.advertiser_id = ${advertiserId} FOR UPDATE`, tx);
      if (!campaign) throw new NotFoundException('Campaign not found.');
      // Stopping an offer always works, whatever happened to the campaign.
      if (!input.active) {
        const stopped = await this.rows(sql`UPDATE partner_links.offers SET active = false, updated_at = now()
          WHERE campaign_id = ${campaignId} RETURNING id`, tx);
        if (!stopped.length) throw new NotFoundException('This campaign has no partner offer.');
        return;
      }
      if (!campaign.running) throw new ConflictException('Only an approved, running campaign can offer commission.');
      const [ad] = await this.rows<any>(sql`SELECT cr.destination_url AS page FROM ads_creatives cr
        WHERE cr.id = ${input.creativeId} AND cr.campaign_id = ${campaignId} AND ${APPROVED_AD}`, tx);
      if (!approvedPage(ad?.page)) throw new BadRequestException('Choose one of the approved pages in this campaign.');
      await tx.execute(sql`INSERT INTO partner_links.offers (campaign_id, creative_id, conversion_type, commission_usd_cents)
        VALUES (${campaignId}, ${input.creativeId}, ${input.conversionType}, ${input.commissionUsdCents})
        ON CONFLICT (campaign_id) DO UPDATE SET creative_id = excluded.creative_id, conversion_type = excluded.conversion_type,
          commission_usd_cents = excluded.commission_usd_cents, active = true, updated_at = now()`);
    });
    return (await this.campaigns(advertiserId)).find(campaign => campaign.id === campaignId);
  }

  async partner(userId: string) {
    const [row] = await this.rows<any>(sql`SELECT id_check AS "idCheck" FROM partner_links.partners WHERE user_id = ${userId}`);
    return { idCheck: (row?.idCheck ?? 'not_started') as 'not_started' | 'passed' | 'failed' };
  }

  /** A pretend ID check. A real provider is chosen before partner links open to customers. */
  async enrol(userId: string, input: EnrolInput) {
    if (input.promisesLabels !== true) throw new BadRequestException('Agree to mark every post as a paid promotion.');
    if (input.country !== 'NG') throw new BadRequestException('Partner links are only for people in Nigeria.');
    const age = ageInNigeria(input.dateOfBirth);
    if (age === null || age < 0 || age > 120) throw new BadRequestException('Enter a real date of birth.');
    if (age < MINIMUM_AGE) throw new ForbiddenException('You must be 18 or older.');
    if (!Object.values(TEST_IDS).includes(input.testId))
      throw new BadRequestException(`This is a pretend check. Use ${TEST_IDS.passes} or ${TEST_IDS.fails}, never a real ID number.`);
    const result = input.testId === TEST_IDS.passes ? 'passed' : 'failed';
    // Someone who already passed stays passed.
    await this.db.execute(sql`INSERT INTO partner_links.partners (user_id, id_check, provider, promised_labels_at)
      VALUES (${userId}, ${result}, 'test', now())
      ON CONFLICT (user_id) DO UPDATE SET id_check = excluded.id_check, promised_labels_at = now(), checked_at = now()
      WHERE partners.id_check <> 'passed'`);
    return this.partner(userId);
  }

  private async requirePartner(userId: string) {
    if ((await this.partner(userId)).idCheck !== 'passed') throw new ForbiddenException('Pass the ID check first.');
  }

  /** Offers a partner can share now, plus their own links whose offer has stopped. Never the advertiser's identity or budget. */
  async offers(userId: string) {
    await this.requirePartner(userId);
    const rows = await this.rows<any>(sql`
      SELECT o.id, c.title, cr.destination_url AS page, o.conversion_type AS "conversionType",
        o.commission_usd_cents AS "commissionUsdCents", (o.active AND ${RUNNING} AND ${APPROVED_AD}) AS available, l.code,
        (SELECT count(*)::int FROM partner_links.openings v WHERE v.link_id = l.id AND NOT v.automated) AS openings
      FROM partner_links.offers o
      JOIN ads_campaigns c ON c.id = o.campaign_id
      JOIN ads_creatives cr ON cr.id = o.creative_id AND cr.campaign_id = c.id
      LEFT JOIN partner_links.links l ON l.offer_id = o.id AND l.partner_id = ${userId}
      WHERE c.advertiser_id <> ${userId} AND ((o.active AND ${RUNNING} AND ${APPROVED_AD}) OR l.id IS NOT NULL)
      ORDER BY o.created_at DESC, o.id`);
    return rows.filter(row => approvedPage(row.page)).map(({ code, openings, page, ...offer }) => ({
      ...offer, page: approvedPage(page), link: code ? { path: `/api/v1/partner-links/open/${code}`, openings } : null,
    }));
  }

  /** One link per partner and offer. Asking again returns the same link. */
  async createLink(userId: string, offerId: string) {
    await this.requirePartner(userId);
    const [offer] = await this.rows<any>(sql`SELECT c.advertiser_id AS owner, cr.destination_url AS page,
        (o.active AND ${RUNNING} AND ${APPROVED_AD}) AS available
      FROM partner_links.offers o JOIN ads_campaigns c ON c.id = o.campaign_id
      JOIN ads_creatives cr ON cr.id = o.creative_id AND cr.campaign_id = c.id WHERE o.id = ${offerId}`);
    if (!offer) throw new NotFoundException('Offer not found.');
    if (offer.owner === userId) throw new ForbiddenException('You cannot earn from your own campaign.');
    if (!offer.available || !approvedPage(offer.page)) throw new ConflictException('This offer has stopped.');
    await this.db.execute(sql`INSERT INTO partner_links.links (offer_id, partner_id, code)
      VALUES (${offerId}, ${userId}, ${randomBytes(16).toString('base64url')}) ON CONFLICT (offer_id, partner_id) DO NOTHING`);
    return (await this.offers(userId)).find(item => item.id === offerId);
  }

  /** The approved page for a link that still works, or null. Openings are counted but never paid. */
  async open(code: string, visit: { method: string; userAgent?: string }): Promise<string | null> {
    if (!/^[\w-]{22}$/.test(code)) return null;
    const [link] = await this.rows<any>(sql`SELECT l.id, cr.destination_url AS page
      FROM partner_links.links l
      JOIN partner_links.partners p ON p.user_id = l.partner_id AND p.id_check = 'passed'
      JOIN users u ON u.id = l.partner_id AND u.status NOT IN ('SUSPENDED', 'DELETED')
      JOIN partner_links.offers o ON o.id = l.offer_id AND o.active
      JOIN ads_campaigns c ON c.id = o.campaign_id AND ${RUNNING}
      JOIN ads_creatives cr ON cr.id = o.creative_id AND cr.campaign_id = c.id AND ${APPROVED_AD}
      WHERE l.code = ${code}`);
    const page = approvedPage(link?.page);
    if (!page) return null;
    // Apps ask for a preview when someone pastes a link. That is not a person opening it.
    const automated = visit.method !== 'GET' || this.traffic.isKnownBot(visit.userAgent);
    await this.db.execute(sql`INSERT INTO partner_links.openings (link_id, automated) VALUES (${link.id}, ${automated})`);
    return page;
  }
}
