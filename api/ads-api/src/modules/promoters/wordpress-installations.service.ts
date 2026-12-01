import { HttpException, HttpStatus, Inject, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type * as schema from '@crimfig/database/schema';
import { DATABASE_TOKEN } from '../database/database.module';
import { normalizePromoterWebsiteInput } from './promoters.service';

const digest = (secret: string) => createHash('sha256').update(secret).digest('hex');
const newSecret = () => randomBytes(24).toString('base64url');

export function requireWordPressToken(authorization?: string) {
  const match = /^Bearer ([A-Za-z0-9_-]{32})$/.exec(authorization ?? '');
  if (!match) throw new UnauthorizedException('WordPress connection credential required');
  return match[1];
}

@Injectable()
export class WordPressInstallationsService {
  private windowEndsAt = 0;
  private exchangeCount = 0;
  private readonly exchangesByIp = new Map<string, number>();

  constructor(@Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<typeof schema>) {}

  limitExchange(ip: string) {
    const now = Date.now();
    if (now >= this.windowEndsAt) {
      this.windowEndsAt = now + 60_000;
      this.exchangeCount = 0;
      this.exchangesByIp.clear();
    }
    const attempts = this.exchangesByIp.get(ip) ?? 0;
    if (attempts >= 10 || this.exchangeCount >= 300) {
      throw new HttpException('Too many pairing attempts. Try again shortly.', HttpStatus.TOO_MANY_REQUESTS);
    }
    this.exchangesByIp.set(ip, attempts + 1);
    this.exchangeCount += 1;
  }

  async issue(userId: string, websiteId: string) {
    const code = newSecret();
    const { rows } = await this.db.execute<{ expiresAt: Date }>(sql`
      INSERT INTO ads_wordpress_installations (website_id, promoter_id, pairing_digest, pairing_expires_at)
      SELECT w.id, w.promoter_id, ${digest(code)}, now() + interval '10 minutes'
      FROM ads_promoter_websites w
      JOIN ads_promoters p ON p.id = w.promoter_id
      WHERE w.id = ${websiteId} AND p.user_id = ${userId}
      ON CONFLICT (website_id) DO UPDATE SET
        pairing_digest = EXCLUDED.pairing_digest,
        pairing_expires_at = EXCLUDED.pairing_expires_at,
        connection_digest = CASE WHEN ads_wordpress_installations.promoter_id = EXCLUDED.promoter_id
          THEN ads_wordpress_installations.connection_digest END,
        connected_at = CASE WHEN ads_wordpress_installations.promoter_id = EXCLUDED.promoter_id
          THEN ads_wordpress_installations.connected_at END,
        promoter_id = EXCLUDED.promoter_id
      RETURNING pairing_expires_at AS "expiresAt"
    `);
    if (!rows[0]) throw new NotFoundException('Website not found');
    return { code, expiresAt: rows[0].expiresAt };
  }

  async exchange(code: string, siteUrl: string) {
    const { domain } = normalizePromoterWebsiteInput(siteUrl);
    const connectionToken = newSecret();
    const { rows } = await this.db.execute<{ websiteId: string; domain: string; verificationToken: string }>(sql`
      UPDATE ads_wordpress_installations i
      SET connection_digest = ${digest(connectionToken)}, connected_at = now(),
          pairing_digest = NULL, pairing_expires_at = NULL
      FROM ads_promoter_websites w
      JOIN ads_promoters p ON p.id = w.promoter_id
      JOIN users u ON u.id = p.user_id AND u.status NOT IN ('SUSPENDED', 'DELETED')
      WHERE i.pairing_digest = ${digest(code)} AND i.pairing_expires_at > now()
        AND w.id = i.website_id AND w.promoter_id = i.promoter_id AND w.domain = ${domain}
      RETURNING w.id AS "websiteId", w.domain, w.verification_token AS "verificationToken"
    `);
    if (!rows[0]) throw new UnauthorizedException('Pairing code is invalid or expired for this website');
    return { ...rows[0], connectionToken };
  }

  async status(userId: string, websiteId: string) {
    const { rows } = await this.db.execute<{ connectedAt: Date | null }>(sql`
      SELECT i.connected_at AS "connectedAt" FROM ads_promoter_websites w
      JOIN ads_promoters p ON p.id = w.promoter_id
      LEFT JOIN ads_wordpress_installations i ON i.website_id = w.id AND i.promoter_id = w.promoter_id
      WHERE w.id = ${websiteId} AND p.user_id = ${userId}
    `);
    if (!rows[0]) throw new NotFoundException('Website not found');
    return rows[0];
  }

  async revoke(userId: string, websiteId: string) {
    const { rows } = await this.db.execute<{ id: string }>(sql`
      DELETE FROM ads_wordpress_installations i USING ads_promoter_websites w, ads_promoters p
      WHERE i.website_id = w.id AND w.promoter_id = p.id
        AND w.id = ${websiteId} AND p.user_id = ${userId}
      RETURNING i.website_id AS id
    `);
    if (!rows[0]) await this.status(userId, websiteId);
  }

  async readConnection(connectionToken: string) {
    const { rows } = await this.db.execute<{
      websiteId: string;
      promoterId: string;
      domain: string;
      verificationToken: string;
      verificationStatus: string;
      policyStatus: string;
      slots: unknown[];
    }>(sql`
      SELECT w.id AS "websiteId", w.promoter_id AS "promoterId", w.domain,
             w.verification_token AS "verificationToken", w.verification_status AS "verificationStatus",
             w.policy_status AS "policyStatus", COALESCE((
               SELECT jsonb_agg(to_jsonb(slot)) FROM (
                 SELECT s.id, s.slot_tag_id AS "tag", s.name, s.format, s.height, s.responsive,
                        s.slot_type AS "type", s.lifecycle_status AS "lifecycleStatus",
                        s.installation_status AS "installationStatus"
                 FROM adstation_slots s
                 WHERE s.website_id = w.id AND s.promoter_id = w.promoter_id AND s.retired_at IS NULL
                   AND s.lifecycle_status NOT IN ('disabled', 'suspended')
                 ORDER BY s.name, s.id
                 LIMIT 250
               ) slot
             ), '[]'::jsonb) AS slots
      FROM ads_wordpress_installations i
      JOIN ads_promoter_websites w ON w.id = i.website_id AND w.promoter_id = i.promoter_id
      JOIN ads_promoters p ON p.id = w.promoter_id
      JOIN users u ON u.id = p.user_id AND u.status NOT IN ('SUSPENDED', 'DELETED')
      WHERE i.connection_digest = ${digest(connectionToken)}
    `);
    if (!rows[0]) throw new UnauthorizedException('WordPress connection is invalid or revoked');
    return rows[0];
  }

  async disconnect(connectionToken: string) {
    await this.db.execute(sql`
      UPDATE ads_wordpress_installations
      SET connection_digest = NULL, connected_at = NULL
      WHERE connection_digest = ${digest(connectionToken)}
    `);
  }

  async slotDiagnostics(connectionToken: string, slotId: string) {
    const { rows } = await this.db.execute<{
      installationStatus: string;
      deliveryObserved: boolean;
      firstValidPaidImpressionAt: Date | null;
    }>(sql`
      SELECT s.installation_status AS "installationStatus",
             EXISTS (
               SELECT 1 FROM ads_serves delivery
               WHERE delivery.slot_handle = s.slot_tag_id AND delivery.website_id = w.id
                 AND delivery.promoter_id = w.promoter_id AND delivery.served_at >= i.connected_at
                 AND delivery.delivery_mode = 'normal'
             ) AS "deliveryObserved",
             (
               SELECT event.created_at FROM ads_interactions event
               JOIN ads_serves delivery ON delivery.id = event.serve_id
               WHERE event.slot_id = s.id AND event.promoter_id = s.promoter_id
                 AND event.type = 'viewable_impression' AND event.is_valid
                 AND delivery.slot_handle = s.slot_tag_id AND delivery.website_id = w.id
                 AND delivery.promoter_id = w.promoter_id AND delivery.served_at >= i.connected_at
                 AND delivery.inventory_class = 'paid' AND delivery.delivery_mode = 'normal'
               ORDER BY event.created_at LIMIT 1
             ) AS "firstValidPaidImpressionAt"
      FROM ads_wordpress_installations i
      JOIN ads_promoter_websites w ON w.id = i.website_id AND w.promoter_id = i.promoter_id
      JOIN ads_promoters p ON p.id = w.promoter_id
      JOIN users u ON u.id = p.user_id AND u.status NOT IN ('SUSPENDED', 'DELETED')
      JOIN adstation_slots s ON s.website_id = w.id AND s.promoter_id = w.promoter_id AND s.retired_at IS NULL
      WHERE i.connection_digest = ${digest(connectionToken)} AND s.id = ${slotId}
    `);
    if (!rows[0]) throw new NotFoundException('No diagnostics are available for this connection and slot');
    return rows[0];
  }
}
