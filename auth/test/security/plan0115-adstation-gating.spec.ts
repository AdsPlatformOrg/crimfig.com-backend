import { DeliveryService } from '../../../api/ads-api/src/modules/delivery/delivery.service';
import { effectiveNetworkDeliveryMode, hasNetworkSupply, resolveNetworkDeliveryMode, shouldTryNetwork } from '../../../api/ads-api/src/modules/adstation/network-delivery-mode';
import { supportsPaidNetworkSupply } from '../../../api/billing-api/src/modules/ecosystem/adstation-supply';
import { BadRequestException, ForbiddenException, Get } from '@nestjs/common';
import {
  evaluateDirectSlotReadiness,
} from '../../../api/ads-api/src/modules/adstation/adstation-gating';
import { PublisherSlotsService } from '../../../api/ads-api/src/modules/publisher-inventory/publisher-slots.service';
import { AdstationService } from '../../../api/ads-api/src/modules/adstation/adstation.service';
import { AdsOperationsService } from '../../../api/ads-api/src/modules/ads-operations/ads-operations.service';
import { AdsOperationsController } from '../../../api/ads-api/src/modules/ads-operations/ads-operations.controller';
import { documentAdsController } from '../../../api/ads-api/src/contracts/ads-contract';
import { AnalyticsService } from '../../../api/ads-api/src/modules/analytics/analytics.service';

const futureDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

test('Network allocation respects overrides, availability, ratios, and Low pacing', () => {
  expect(effectiveNetworkDeliveryMode(null, 'full')).toBe('full');
  expect(effectiveNetworkDeliveryMode('off', 'full')).toBe('off');
  expect(effectiveNetworkDeliveryMode(null, null)).toBe('low');
  for (const [mode, expected] of [['off', 0], ['low', 15], ['medium', 40], ['high', 75], ['full', 100]] as const) {
    expect(Array.from({ length: 100 }, (_, bucket) => shouldTryNetwork(mode, true, false, bucket)).filter(Boolean)).toHaveLength(expected);
  }
  expect(shouldTryNetwork('low', true, true, 0)).toBe(false);
  expect(shouldTryNetwork('low', false, false, 99)).toBe(true);
  expect(shouldTryNetwork('off', false, false, 0)).toBe(false);
});

test('Billing accepts Direct supply unless Off applies or staff blocked the slot', async () => {
  const site = makeWebsite({ deliveryPreference: 'medium' });
  const slot = makeDirectSlot({ manualReviewStatus: 'approved', approvedRevision: 1 });
  const select = jest.fn(() => ({ from: () => ({ where: () => ({ for: async () => [makeNetworkSlot()] }) }) }));
  const tx = { select };
  await expect(supportsPaidNetworkSupply(tx, slot as any, site as any)).resolves.toBe(true);
  await expect(supportsPaidNetworkSupply(tx, { ...slot, slotDeliveryPreference: 'off' } as any, site as any)).resolves.toBe(false);
  await expect(supportsPaidNetworkSupply(tx, { ...slot, approvedRevision: 2 } as any, site as any)).resolves.toBe(true);
  await expect(supportsPaidNetworkSupply(tx, { ...slot, manualReviewStatus: 'rejected' } as any, site as any)).resolves.toBe(false);
  await expect(supportsPaidNetworkSupply(tx, { ...slot, slotType: 'hybrid', manualReviewStatus: 'rejected' } as any, site as any)).resolves.toBe(true);
  await expect(supportsPaidNetworkSupply(tx, { ...slot, slotType: 'consideration' } as any, site as any)).resolves.toBe(false);
});

function makeWebsite(overrides: Record<string, any> = {}) {
  return {
    id: 'site-1',
    isActive: true,
    isSuspended: false,
    verificationStatus: 'verified',
    verificationExpiresAt: futureDate,
    policyStatus: 'approved',
    ...overrides,
  };
}

function makeNetworkSlot(overrides: Record<string, any> = {}) {
  return {
    id: 'net-slot-1',
    websiteId: 'site-1',
    slotType: 'network',
    lifecycleStatus: 'active',
    isActive: true,
    installationStatus: 'verified',
    isConsiderationVerified: false,
    ...overrides,
  };
}

function makeDirectSlot(overrides: Record<string, any> = {}) {
  return {
    id: 'direct-slot-1',
    websiteId: 'site-1',
    slotType: 'direct',
    lifecycleStatus: 'testing',
    isActive: true,
    policyRevision: 1,
    manualReviewStatus: 'pending_review',
    approvedRevision: null as number | null,
    reviewReason: null as string | null,
    ...overrides,
  };
}

describe('PLAN-0115 / PLAN-0182: AdStation slot eligibility', () => {
  describe('Negative / Rejection Cases First', () => {
    it('rejects sponsor ads when the website is not approved or staff blocked the slot', () => {
      const pendingSite = evaluateDirectSlotReadiness(makeDirectSlot(), makeWebsite({ policyStatus: 'pending_approval' }));
      expect(pendingSite).toMatchObject({ liveEligible: false, displayStatus: 'Website Approval Needed' });
      expect(evaluateDirectSlotReadiness(makeDirectSlot(), makeWebsite({ isSuspended: true })).liveEligible).toBe(false);
      const blocked = evaluateDirectSlotReadiness(
        makeDirectSlot({ manualReviewStatus: 'rejected', reviewReason: 'Prohibited creative layout' }), makeWebsite());
      expect(blocked).toMatchObject({ liveEligible: false, displayStatus: 'Rejected' });
      expect(blocked.blockerReasons.join(' ')).toContain('Prohibited creative layout');
    });

    it('does not count other websites, inactive, retired, uninstalled or Off slots as Network supply', () => {
      const website = makeWebsite({ deliveryPreference: 'off' });
      for (const patch of [{ websiteId: 'site-2' }, { isActive: false }, { retiredAt: new Date() }, { lifecycleStatus: 'testing' },
        { installationStatus: 'missing' }, { slotType: 'hybrid' }, { slotType: 'hybrid', slotDeliveryPreference: 'off' }]) {
        expect(hasNetworkSupply(website, [makeNetworkSlot(patch)])).toBe(false);
      }
      expect(hasNetworkSupply(website, [makeNetworkSlot()], 'net-slot-1')).toBe(false);
      expect(hasNetworkSupply(website, [makeNetworkSlot({ slotType: 'hybrid', slotDeliveryPreference: 'low' })])).toBe(true);
    });

    it('applies Low instead of Off when no other slot supplies the Network', () => {
      const website = makeWebsite({ deliveryPreference: 'off' });
      const slot = makeDirectSlot({ lifecycleStatus: 'active' });
      expect(resolveNetworkDeliveryMode(slot, website, [])).toBe('low');
      expect(resolveNetworkDeliveryMode(slot, website, [makeNetworkSlot()])).toBe('off');
      expect(resolveNetworkDeliveryMode({ ...slot, slotType: 'hybrid', lifecycleStatus: 'testing' }, website, [makeNetworkSlot()])).toBe('low');
      expect(resolveNetworkDeliveryMode({ ...slot, slotDeliveryPreference: 'full' }, website, [])).toBe('full');
    });

    it('blocks PublisherSlotsService.updateSlot from transitioning a direct slot to active on an unapproved website', async () => {
      const slotRow = {
        id: 'direct-slot-1',
        promoterId: 'prom-1',
        websiteId: 'site-1',
        name: 'Header Direct',
        slotType: 'direct',
        format: 'banner',
        slotDeliveryPreference: null,
        width: 728,
        height: 90,
        responsive: true,
        lifecycleStatus: 'testing',
        isActive: true,
        policyRevision: 1,
        manualReviewStatus: 'pending_review',
        approvedRevision: null,
        installationStatus: 'unchecked',
        isConsiderationVerified: false,
      };
      const websiteRow = makeWebsite({ policyStatus: 'pending_approval' });

      let updateCalled = false;
      const selectQueue: any[] = [[slotRow], [websiteRow]];
      const txMock: any = {
        execute: jest.fn().mockResolvedValue(undefined),
        select: jest.fn(() => ({
          from: jest.fn(() => ({
            where: jest.fn(() => {
              const next = selectQueue.shift() ?? [];
              return {
                for: jest.fn(() => ({ limit: jest.fn().mockResolvedValue(next) })),
                limit: jest.fn().mockResolvedValue(next),
                then: (resolve: any) => resolve(next),
              };
            }),
          })),
        })),
        update: jest.fn(() => {
          updateCalled = true;
          return { set: jest.fn(() => ({ where: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([]) })) })) };
        }),
        insert: jest.fn(),
      };
      const dbMock: any = { transaction: jest.fn(async (fn: any) => fn(txMock)) };
      const svc = new PublisherSlotsService(dbMock);

      await expect(
        svc.updateSlot('prom-1', 'direct-slot-1', { lifecycleStatus: 'active' }),
      ).rejects.toThrow(ForbiddenException);
      expect(updateCalled).toBe(false);
    });

    it('blocks AdstationService.recordDirectEvent when the bound direct slot is not Live / eligible', async () => {
      const campaignRow = { id: 'dc-1', promoterId: 'prom-1', websiteId: 'site-1' };
      const slotRow = makeDirectSlot({
        lifecycleStatus: 'testing',
        manualReviewStatus: 'pending_review',
      });
      const websiteRow = makeWebsite({ policyStatus: 'pending_approval' });
      const selectQueue: any[] = [[campaignRow], [slotRow], [websiteRow], []];
      let insertCalled = false;

      const dbMock: any = {
        select: jest.fn(() => ({
          from: jest.fn(() => ({
            where: jest.fn(() => {
              const next = selectQueue.shift() ?? [];
              return {
                limit: jest.fn().mockResolvedValue(next),
                then: (resolve: any) => resolve(next),
              };
            }),
          })),
        })),
        insert: jest.fn(() => {
          insertCalled = true;
          return { values: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([]) })) };
        }),
      };

      const svc = new AdstationService(dbMock);
      await expect(
        svc.recordDirectEvent({
          promoterId: 'prom-1',
          directCampaignId: 'dc-1',
          websiteId: 'site-1',
          slotId: 'direct-slot-1',
          eventType: 'impression',
          idempotencyKey: 'idem-1',
        }),
      ).rejects.toThrow(ForbiddenException);
      expect(insertCalled).toBe(false);
    });

    it('refuses to reject a direct slot without a reason, or to accept an unknown decision', async () => {
      const transaction = jest.fn();
      const svc = new AdsOperationsService({ transaction } as any);
      for (const [decision, reason] of [['rejected', undefined], ['rejected', '   '], ['maybe', 'A reason']] as const) {
        await expect(svc.adminReviewDirectSlot('direct-slot-1', decision as 'rejected', reason, 'admin-1'))
          .rejects.toThrow(BadRequestException);
      }
      expect(transaction).not.toHaveBeenCalled();
    });
  });

  describe('Positive Cases', () => {
    it('allows sponsor ads on an approved website without a second slot or a slot review', () => {
      for (const manualReviewStatus of ['not_submitted', 'pending_review', 'approved']) {
        expect(evaluateDirectSlotReadiness(makeDirectSlot({ lifecycleStatus: 'active', manualReviewStatus }), makeWebsite()))
          .toMatchObject({ liveEligible: true, displayStatus: 'Live', blockerReasons: [] });
      }
      expect(evaluateDirectSlotReadiness(makeDirectSlot(), makeWebsite()).displayStatus).toBe('Ready to Go Live');
    });

    it('AnalyticsService.getDashboardSummary uses authoritative net settled spend and separates validClicks from observed clicks', async () => {
      const campaigns = [{ id: 'camp-1', status: 'active', budgetUsdCents: 5000, remainingBudgetUsdCents: 4930 }];
      const creatives = [{ status: 'approved' }];
      const interactionCounts = [
        { type: 'impression', count: 36 },
        { type: 'click', count: 7 },
      ];
      const spendRow = [{ grossSpendCents: 120, reversalCents: 50 }];
      const selectQueue = [campaigns, creatives, interactionCounts, spendRow];

      const dbMock: any = {
        select: jest.fn(() => ({
          from: jest.fn(() => {
            const next = selectQueue.shift() ?? [];
            const chain: any = {
              leftJoin: jest.fn(() => chain),
              where: jest.fn(() => chain),
              groupBy: jest.fn(() => Promise.resolve(next)),
              then: (resolve: any) => resolve(next),
            };
            return chain;
          }),
        })),
        execute: jest.fn().mockResolvedValue({
          rows: [{ day: '2026-11-15', source: 'embed', observed: 13, billed: 7 }],
        }),
      };

      const svc = new AnalyticsService(dbMock);
      const summary = await svc.getDashboardSummary('adv-1', '30d');
      expect(summary.financials.netSettledSpendUsd).toBe(0.7);
      expect(summary.performance.impressions).toBe(36);
      expect(summary.performance.validClicks).toBe(7);
      expect(summary.performance.clicks).toBe(13);
      expect(summary.performance.billedClicks).toBe(7);
    });

    it('AdsOperationsController loads and passes documentAdsController contract registration (including adminReviewDirectSlot)', () => {
      class UncontractedController {
        @Get('undocumented')
        undocumentedMethod() {}
      }
      expect(() => documentAdsController(UncontractedController)).toThrow(
        /Missing API response contract/,
      );
      expect(() => documentAdsController(AdsOperationsController)).not.toThrow();
    });
  });
});


test('PLAN0136 a Direct slot stays empty when the AdStation service is unavailable', async () => {
  const slot = makeDirectSlot({
    lifecycleStatus: 'active', manualReviewStatus: 'approved', approvedRevision: 1,
  });
  const website = makeWebsite({ domain: 'publisher.example.test' });
  const rows = [{ slot, website, promoter: { isActive: true, isSuspended: false } }];
  const db = {
    select: jest.fn()
      .mockReturnValueOnce({ from: () => ({ innerJoin: () => ({ innerJoin: () => ({
        where: () => ({ limit: async () => rows }),
      }) }) }) }),
    update: jest.fn(),
    transaction: jest.fn(),
  };
  const auction = { runAuction: jest.fn() };
  const delivery = new DeliveryService(db as any, { assertConfigured: jest.fn() } as any, auction as any, {} as any);
  await expect(delivery.getAdForPlacement('cf-slot-direct-fixture', undefined, undefined, 'publisher.example.test'))
    .resolves.toBeNull();
  expect(auction.runAuction).not.toHaveBeenCalled();
  expect(db.update).not.toHaveBeenCalled();
  expect(db.transaction).not.toHaveBeenCalled();
});

test.each(['off', 'low', 'full'])('public delivery handles a prepared Direct image in %s mode', async mode => {
  const slot = makeDirectSlot({
    lifecycleStatus: 'active', manualReviewStatus: 'approved', approvedRevision: 1,
    format: 'general', slotDeliveryPreference: mode, installationStatus: 'unchecked',
    allowedPresetIds: '["medium_rectangle"]',
  });
  const website = makeWebsite({ domain: 'publisher.example.test' });
  const promoter = { id: 'promoter-1', userId: 'owner-1', isActive: true, isSuspended: false };
  const asset = { id: 'asset-1', cdnUrl: 'https://cdn.example.test/image.webp', width: 300, height: 250, bytes: 2000 };
  const deals = {
    from: () => deals, innerJoin: () => deals, where: () => deals, orderBy: () => deals,
    limit: async () => [{ campaign: { id: 'deal-1', destinationUrl: 'https://sponsor.example.test' }, asset }],
  };
  const db = {
    select: jest.fn()
      .mockReturnValueOnce({ from: () => ({ innerJoin: () => ({ innerJoin: () => ({
        where: () => ({ limit: async () => [{ slot, website, promoter }] }),
      }) }) }) })
      .mockReturnValueOnce({ from: () => ({ where: async () => [makeNetworkSlot()] }) })
      .mockReturnValueOnce(deals),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    execute: async () => ({ rows: [] }),
  };
  const auction = { runAuction: jest.fn() };
  const tokens = { assertConfigured: jest.fn(), generateDirectToken: jest.fn(() => 'direct_signed'), hashIp: () => 'unknown' };
  const risk = { assessSupplyRequestRisk: () => ({ trafficRiskStatus: 'normal' }) };
  const delivery = new DeliveryService(db as any, tokens as any, auction as any, risk as any, undefined, undefined, {} as any);
  const house = jest.spyOn(delivery as any, 'serveHouseOrShadowAd').mockResolvedValue({ isHouseAd: true });
  const ad = await delivery.getAdForPlacement('cf-slot-direct-fixture', undefined, undefined, 'publisher.example.test',
    undefined, undefined, undefined, { containerWidth: 320 });
  if (mode === 'full') {
    expect(ad).toEqual({ isHouseAd: true });
    expect(house).toHaveBeenCalledWith(expect.objectContaining({ fallbackReasonCode: 'SLOT_INSTALLATION_PENDING' }));
    expect(tokens.generateDirectToken).not.toHaveBeenCalled();
  } else {
    expect(ad).toMatchObject({ adType: 'image', imageUrl: asset.cdnUrl, width: 300, height: 250, ratingEligible: false });
    expect(tokens.generateDirectToken).toHaveBeenCalledWith(expect.objectContaining({ campaignId: 'deal-1', placementId: slot.id }));
  }
  expect(auction.runAuction).not.toHaveBeenCalled();
});
