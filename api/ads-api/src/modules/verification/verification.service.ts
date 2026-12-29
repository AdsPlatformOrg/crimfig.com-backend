import { BadRequestException, HttpException, HttpStatus, Injectable, Inject, NotFoundException, Logger, ConflictException } from '@nestjs/common';
import { DATABASE_TOKEN } from '../database/database.module';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { adsPromoterWebsites, adsPromoterApps, adsPromoters, adsSupplyStateHistory, queueSecurityEmail } from '@crimfig/database/schema';
import { and, eq, isNull, lte, or, sql } from 'drizzle-orm';
import * as dns from 'dns/promises';
import { deadline, fetchWebsiteProof, hasVerificationMeta, websiteTarget } from './website-proof';
import { resolveTxtDnsProof } from './dns-proof-resolver';
import {proofTokenHash} from './ownership-method-status';

const DAY_MS = 86_400_000;
type RenewalCandidate = Pick<typeof adsPromoterWebsites.$inferSelect,
  'id' | 'promoterId' | 'verificationExpiresAt' | 'lastAutomaticVerificationAttemptAt'>;

@Injectable()
export class VerificationService {
  private readonly logger = new Logger(VerificationService.name);
  private readonly pendingRenewals = new Set<string>();

  requestWebsiteRenewal(site: RenewalCandidate): void {
    const now = Date.now();
    if (!site.verificationExpiresAt || site.verificationExpiresAt.getTime() > now + 7 * DAY_MS ||
      (site.lastAutomaticVerificationAttemptAt && now - site.lastAutomaticVerificationAttemptAt.getTime() < DAY_MS) ||
      this.pendingRenewals.has(site.id) || this.pendingRenewals.size >= 2) return;

    this.pendingRenewals.add(site.id);
    setImmediate(() => {
      void this.renewRequestedWebsite(site)
        .catch(error => {
          if (!(error instanceof ConflictException)) this.logger.warn('Automatic website ownership check could not be saved.');
        })
        .finally(() => this.pendingRenewals.delete(site.id));
    });
  }

  private async renewRequestedWebsite(site: RenewalCandidate): Promise<void> {
    const now = Date.now();
    const claimedAt = new Date(now);
    const [claim] = await this.db.update(adsPromoterWebsites)
      .set({ lastAutomaticVerificationAttemptAt: claimedAt })
      .where(and(
        eq(adsPromoterWebsites.id, site.id),
        eq(adsPromoterWebsites.promoterId, site.promoterId),
        eq(adsPromoterWebsites.verificationStatus, 'verified'),
        eq(adsPromoterWebsites.isActive, true),
        eq(adsPromoterWebsites.isSuspended, false),
        lte(adsPromoterWebsites.verificationExpiresAt, new Date(now + 7 * DAY_MS)),
        or(isNull(adsPromoterWebsites.lastAutomaticVerificationAttemptAt),
          lte(adsPromoterWebsites.lastAutomaticVerificationAttemptAt, new Date(now - DAY_MS))),
      )).returning({ id: adsPromoterWebsites.id });
    if (claim) await this.checkWebsite(site.promoterId, site.id, undefined, undefined, claimedAt);
  }

  constructor(
    @Inject(DATABASE_TOKEN)
    private readonly db: NodePgDatabase<typeof schema>,
  ) {}

  /**
   * Verify domain ownership via DNS TXT record or HTML meta tag / file
   */
  async verifyWebsite(promoterId: string, websiteId: string, method?: unknown) {
    if (method !== undefined && method !== 'dns_txt' && method !== 'html_meta') {
      throw new BadRequestException('Unsupported verification method');
    }
    return this.checkWebsite(promoterId, websiteId, undefined, method);
  }

  async retestWebsite(websiteId: string, method: unknown, actorId: string) {
    if (method !== 'dns_txt' && method !== 'html_meta') throw new BadRequestException('Unsupported verification method');
    const [row] = await this.db.select({ promoterId: adsPromoterWebsites.promoterId }).from(adsPromoterWebsites)
      .where(eq(adsPromoterWebsites.id, websiteId)).limit(1);
    if (!row) throw new NotFoundException('Website not found');
    return this.checkWebsite(row.promoterId, websiteId, { method, actorId });
  }

  private async checkWebsite(promoterId: string, websiteId: string, staff?: { method: 'dns_txt' | 'html_meta'; actorId: string }, ownerMethod?: 'dns_txt' | 'html_meta', automaticClaim?: Date) {
    const [website] = await this.db
      .select()
      .from(adsPromoterWebsites)
      .where(and(eq(adsPromoterWebsites.id, websiteId), eq(adsPromoterWebsites.promoterId, promoterId)))
      .limit(1);

    if (!website) {
      throw new NotFoundException('Website not found');
    }

    const automatic = automaticClaim !== undefined;
    if (automatic) {
      const now = Date.now();
      const expires = website.verificationExpiresAt?.getTime() ?? NaN;
      if (!website.isActive || website.isSuspended || website.verificationStatus !== 'verified' ||
        !Number.isFinite(expires) || expires > now + 7 * DAY_MS ||
        website.lastAutomaticVerificationAttemptAt?.getTime() !== automaticClaim.getTime()) {
        throw new ConflictException('Website is no longer due for renewal.');
      }
    }

    // Rate-limiting safeguard: enforce 10-second cooldown between consecutive verification attempts
    if (!automatic && website.lastVerificationAttemptAt) {
      const elapsedMs = Date.now() - new Date(website.lastVerificationAttemptAt).getTime();
      if (elapsedMs < 10000) {
        const remainingSec = Math.ceil((10000 - elapsedMs) / 1000);
        throw new HttpException(
          `Verification was attempted recently. Please wait ${remainingSec} second${remainingSec === 1 ? '' : 's'} before retrying.`,
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }

    const token = website.verificationToken;
    const requestedMethod = staff?.method ?? ownerMethod;
    const method = requestedMethod === 'html_meta' ? 'html_file_and_meta_tag' : requestedMethod ?? website.verificationMethod;
    let isVerified = false;
    let proofAbsent = false;
    let errorMessage: string | null = null;

    try {
      const target = websiteTarget(website.domain, website.url);
      if (!token || !/^[a-zA-Z0-9_-]{16,256}$/.test(token)) {
        throw new Error('Invalid verification token; re-register this website');
      }
      if (method === 'dns_txt') {
        const expected = `crimfig-site-verification=${token}`;
        // First try local resolver
        try {
          const records = await deadline(dns.resolveTxt(target.hostname), 2000);
          isVerified = records.some(record => record.join('') === expected);
        } catch {
          isVerified = false;
        }

        // If not verified locally, query public DoH resolvers (Cloudflare primary, Google fallback) per PLAN-0054
        if (!isVerified) {
          const dohResult = await resolveTxtDnsProof(target.hostname, token);
          isVerified = dohResult.isVerified;
          if (!isVerified) {
            proofAbsent = dohResult.status === 'proof_absent';
            errorMessage = automatic
              ? proofAbsent
                ? 'We could not find the verification record. Check that it is still in place with your domain provider.'
                : 'We could not check your domain provider records. You can check again now.'
              : dohResult.errorMessage || 'Exact DNS TXT verification record was not found.';
          }
        }
      } else if (method === 'html_file_and_meta_tag') {
        isVerified = hasVerificationMeta(await fetchWebsiteProof(target), token);
        proofAbsent = !isVerified;
        if (!isVerified) errorMessage = 'Exact crimfig-site-verification meta tag was not found.';
      } else {
        throw new Error('Unsupported website verification method');
      }
    } catch {
      // Do not expose resolver/network internals to dashboard clients.
      errorMessage = automatic
        ? 'We could not reach your website to verify ownership. You can check again now.'
        : 'Website verification failed. Check the HTTPS domain, public DNS and verification record.';
    }
    if (automatic && proofAbsent && method === 'html_file_and_meta_tag') {
      errorMessage = 'We could not find the verification tag on your public homepage. Check that the tag is still in place.';
    }

    const updated=await this.db.transaction(async tx=>{
      await tx.execute(sql`set local lock_timeout='5s'`);await tx.execute(sql`set local statement_timeout='8s'`);
      const [current]=await tx.select().from(adsPromoterWebsites).where(and(eq(adsPromoterWebsites.id,websiteId),eq(adsPromoterWebsites.promoterId,promoterId))).for('update').limit(1);
      if(!current||current.domain!==website.domain||current.url!==website.url||current.verificationToken!==token||current.verificationMethod!==website.verificationMethod)throw new ConflictException('Website details changed. Run verification again.');
      if (current.lastVerificationAttemptAt?.getTime() !== website.lastVerificationAttemptAt?.getTime() ||
        current.verificationStatus !== website.verificationStatus ||
        current.verificationExpiresAt?.getTime() !== website.verificationExpiresAt?.getTime()) {
        throw new ConflictException('Another verification attempt finished. Reload and try again.');
      }
      if (automatic && (!current.isActive || current.isSuspended || current.verificationStatus !== 'verified' ||
        current.lastAutomaticVerificationAttemptAt?.getTime() !== automaticClaim.getTime())) {
        throw new ConflictException('Website is no longer eligible for automatic renewal.');
      }
      const alternateMethod = method !== current.verificationMethod;
      const preserveProof = Boolean(!isVerified && current.verificationStatus === 'verified' &&
        current.verificationExpiresAt && (!proofAbsent || alternateMethod));
      // Ownership proof cannot erase a concurrent staff rejection or suspension.
      // The first proof sends the website to staff. They still decide.
      const sendToStaff = !automatic && isVerified && current.policyStatus === 'unverified' && !current.isSuspended;
      const nextPolicyStatus = sendToStaff ? 'pending_approval' : current.policyStatus;
      const now=new Date();
      const proofHash = proofTokenHash(token);
      // Legacy proofs live on the website row until a successful check switches methods.
      if (isVerified && method !== current.verificationMethod &&
          current.verificationStatus === 'verified' && current.verificationExpiresAt) {
        const priorMethod = current.verificationMethod === 'dns_txt' ? 'dns_txt' : 'html_meta';
        const dimension = `ownership_check_${priorMethod}`;
        const [existing] = await tx.select({ id: adsSupplyStateHistory.id })
          .from(adsSupplyStateHistory)
          .where(and(
            eq(adsSupplyStateHistory.entityType, 'website'),
            eq(adsSupplyStateHistory.entityId, websiteId),
            eq(adsSupplyStateHistory.dimension, dimension),
            eq(adsSupplyStateHistory.reason, proofHash),
          )).limit(1);
        if (!existing) {
          await tx.insert(adsSupplyStateHistory).values({
            entityType: 'website',
            entityId: websiteId,
            dimension,
            toState: 'verified',
            reason: proofHash,
            // History expires 30 days after createdAt, so keep the legacy expiration.
            createdAt: new Date(current.verificationExpiresAt.getTime() - 30 * 86400000),
          });
        }
      }
      const [saved]=await tx.update(adsPromoterWebsites).set({
        verificationStatus:isVerified?'verified':preserveProof?'verified':'failed',verifiedAt:isVerified?now:preserveProof?current.verifiedAt:null,
        ...(requestedMethod && isVerified ? { verificationMethod: method } : {}),
        verificationExpiresAt:isVerified?new Date(now.getTime()+30*86400000):preserveProof?current.verificationExpiresAt:null,
        policyStatus:nextPolicyStatus,
        ...(sendToStaff ? { policyRevision: (current.policyRevision || 1) + 1 } : {}),
        ...(!automatic ? { lastVerificationAttemptAt: now } : {}),
        verificationErrorMessage:errorMessage,
        verificationFailures:isVerified?0:(current.verificationFailures||0)+1,updatedAt:now,
      }).where(eq(adsPromoterWebsites.id,websiteId)).returning();
      const actorRole = automatic ? 'system' : staff ? 'ads_staff' : 'owner';
      const reason = automatic ? (isVerified ? 'OWNERSHIP_RENEWED' : proofAbsent ? 'OWNERSHIP_PROOF_REMOVED' : 'OWNERSHIP_RENEWAL_INCONCLUSIVE')
        : staff ? (isVerified ? 'OWNERSHIP_RETEST_CONFIRMED_' : 'OWNERSHIP_RETEST_FAILED_') + staff.method.toUpperCase()
        : isVerified ? 'OWNERSHIP_PROOF_CONFIRMED' : 'OWNERSHIP_PROOF_FAILED';
      await tx.insert(adsSupplyStateHistory).values({entityType:'website',entityId:websiteId,dimension:'ownership_status',fromState:current.verificationStatus,toState:saved.verificationStatus,actorRole,actorId:staff?.actorId,reason});
      if (sendToStaff) {
        await tx.insert(adsSupplyStateHistory).values({ entityType: 'website', entityId: websiteId, dimension: 'policy_status', fromState: 'unverified', toState: 'pending_approval',
          actorRole, actorId: staff?.actorId, reason: 'Sent for approval when ownership was confirmed' });
      }
      // An owner who ran the check already sees the result on the page.
      if ((automatic || staff) && current.verificationStatus === 'verified' && saved.verificationStatus === 'failed') {
        const [owner] = await tx.select({ userId: adsPromoters.userId }).from(adsPromoters).where(eq(adsPromoters.id, promoterId)).limit(1);
        if (owner) await queueSecurityEmail(tx, { key: `website-proof-lost:${websiteId}:${now.getTime()}`, kind: 'website_proof_lost', userId: owner.userId,
          detail: { websiteId, domain: current.domain } });
      }
      if (isVerified || proofAbsent || !preserveProof) {
        await tx.insert(adsSupplyStateHistory).values({entityType:'website',entityId:websiteId,dimension:`ownership_check_${method==='dns_txt'?'dns_txt':'html_meta'}`,toState:isVerified?'verified':'not_verified',actorRole,actorId:staff?.actorId,reason:proofHash});
      }
      return saved;
    });

    return {
      isVerified,
      status: updated.verificationStatus,
      errorMessage,
      website: updated,
    };
  }

  /**
   * Verify mobile app registration
   */
  async verifyMobileApp(promoterId: string, appId: string) {
    const [app] = await this.db
      .select()
      .from(adsPromoterApps)
      .where(and(eq(adsPromoterApps.id, appId), eq(adsPromoterApps.promoterId, promoterId)))
      .limit(1);

    if (!app) {
      throw new NotFoundException('App not found');
    }

    const [updated] = await this.db
      .update(adsPromoterApps)
      .set({
        verificationStatus: 'verified',
        verifiedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(adsPromoterApps.id, appId))
      .returning();

    return { isVerified: true, status: 'verified', app: updated };
  }
}
