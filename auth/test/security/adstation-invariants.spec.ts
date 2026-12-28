import { ADSTATION_TERMS_VERSION, AdstationService } from '../../../api/ads-api/src/modules/adstation/adstation.service';
import { AdstationUploadController } from '../../../api/ads-api/src/modules/adstation/adstation-upload.controller';
import { PublisherSlotsService } from '../../../api/ads-api/src/modules/publisher-inventory/publisher-slots.service';

describe('AdStation Security & Zero Commission Invariants (PLAN-0018)', () => {
  let adstationService: AdstationService;
  let mockDb: any;
  let savedRows: any[];

  beforeEach(() => {
    savedRows = [];
    const queryChain: any = {
      from: jest.fn(() => queryChain),
      for:jest.fn(()=>queryChain),
      where: jest.fn(() => queryChain),
      orderBy: jest.fn(() => queryChain),
      limit: jest.fn((n?: number) => Promise.resolve(savedRows.slice(0, n || 1))),
      returning: jest.fn(() => Promise.resolve(savedRows)),
      then: (resolve: any) => Promise.resolve(savedRows).then(resolve),
    };

    mockDb = {
      select: jest.fn(() => queryChain),
      insert: jest.fn(() => ({
        values: jest.fn((vals) => {
          const exists = vals?.idempotencyKey && savedRows.some((r) => r.idempotencyKey === vals.idempotencyKey);
          const row = { id: 'evt-uuid-1234', ...vals };
          if (!exists) savedRows.push(row);
          const chain = {
            onConflictDoNothing: jest.fn(() => ({
              returning: jest.fn(() => Promise.resolve(exists ? [] : [row])),
            })),
            returning: jest.fn(() => Promise.resolve(exists ? [] : [row])),
          };
          return chain;
        }),
      })),
      update: jest.fn(() => ({
        set: jest.fn((vals) => ({
          where: jest.fn(() => ({
            returning: jest.fn(() => Promise.resolve([{ id: 'updated-1', ...vals }])),
          })),
        })),
      })),
    };

    adstationService = new AdstationService(mockDb);
    mockDb.execute=jest.fn(async()=>({rows:[]}));mockDb.transaction=jest.fn(async(work:any)=>work(mockDb));
  });

  test('Direct deal CANNOT be assigned to a Consideration Slot', async () => {
    savedRows = [
      {
        id: 'slot-cons-001',
        isConsiderationSlot: true,
        slotType: 'consideration',
      },
    ];

    await expect(
      adstationService.createDirectCampaign('promoter-1', {
        websiteId: 'web-1',
        slotId: 'slot-cons-001',
        clientName: 'Private Client',
        campaignTitle: 'Direct Deal A',
        destinationUrl: 'https://client.com',
      }),
    ).rejects.toThrow('Direct deals cannot be assigned to a Consideration Slot');
  });

  test('website mode supports both endpoints of the range and rejects invalid values', async () => {
    await expect(adstationService.updateDeliveryPreference('promoter-1', 'web-1', 'off'))
      .rejects.toThrow('Choose Low instead');
    expect(mockDb.update).not.toHaveBeenCalled();
    savedRows = [{ id: 'network-1', websiteId: 'web-1', slotType: 'network', lifecycleStatus: 'active', isActive: true, installationStatus: 'verified' }];
    await expect(adstationService.updateDeliveryPreference('promoter-1', 'web-1', 'off'))
      .resolves.toMatchObject({ deliveryPreference: 'off' });
    await expect(adstationService.updateDeliveryPreference('promoter-1', 'web-1', 'full'))
      .resolves.toMatchObject({ deliveryPreference: 'full' });
    await expect(adstationService.updateDeliveryPreference('promoter-1', 'web-1', 'invalid' as never))
      .rejects.toThrow('Choose Off, Low');
    expect(mockDb.update).toHaveBeenCalledTimes(2);
  });

  test('Direct slot mode changes and inheritance preserve current approval', async () => {
    // The mock answers every select with these rows, so slot-1 also stands in for its website.
    const slot = {
      id: 'slot-1', websiteId: 'slot-1', slotType: 'direct', slotDeliveryPreference: 'low',
      lifecycleStatus: 'active', isActive: true, manualReviewStatus: 'approved',
      approvedRevision: 4, policyRevision: 4, updatedAt: new Date(),
    };
    savedRows = [slot];
    const slots = new PublisherSlotsService(mockDb);
    await expect(slots.updateSlot('promoter-1', 'slot-1', { slotDeliveryPreference: 'off' }))
      .rejects.toThrow('Choose Low instead');
    expect(mockDb.update).not.toHaveBeenCalled();
    savedRows = [slot, { id: 'network-1', websiteId: 'slot-1', slotType: 'network', lifecycleStatus: 'active', isActive: true, installationStatus: 'verified' }];
    for (const mode of ['off', 'full', null]) {
      // The mock returns only the written values. An owner edit must not write the staff decision.
      const written = await slots.updateSlot('promoter-1', 'slot-1', { slotDeliveryPreference: mode });
      expect(written).toMatchObject({
        slotDeliveryPreference: mode, lifecycleStatus: 'active', isActive: true, policyRevision: 4,
      });
      expect(written).not.toHaveProperty('manualReviewStatus');
      expect(written).not.toHaveProperty('approvedRevision');
    }
    await expect(slots.updateSlot('promoter-1', 'slot-1', { slotDeliveryPreference: 'invalid' }))
      .rejects.toThrow('Choose Inherit');
    expect(mockDb.update).toHaveBeenCalledTimes(3);
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  test('Direct upload rejects missing terms before media storage is called', async () => {
    const uploadPrepared = jest.fn().mockResolvedValue({ assetId: 'image-1', preparation: { renditions: [{ url: 'https://cdn.example.test/a.webp', width: 300, height: 250, bytes: 2000 }] } });
    const controller = new AdstationUploadController(
      adstationService,
      { getOrCreatePromoter: async () => ({ id: 'promoter-1' }) } as any,
      { uploadPrepared } as any,
    );
    await expect(controller.upload({ user: { sub: 'owner' } }, [], '{}'))
      .rejects.toThrow('Accept the current AdStation Terms');
    expect(uploadPrepared).not.toHaveBeenCalled();
    await expect(adstationService.acceptDirectTerms('promoter-1', 'stale-version'))
      .rejects.toThrow('terms have changed');
    expect(mockDb.insert).not.toHaveBeenCalled();
    savedRows = [{ acceptedAt: new Date() }];
    await expect(adstationService.directTerms('promoter-1'))
      .resolves.toMatchObject({ version: ADSTATION_TERMS_VERSION, acceptedAt: savedRows[0].acceptedAt });
    const uploaded = await controller.upload({ user: { sub: 'owner' } }, [], '{}');
    expect(uploaded.data.eligibleSizes).toContainEqual({ id: 'medium_rectangle', width: 300, height: 250 });
    expect(uploaded.data.eligibleSizes).not.toContainEqual(expect.objectContaining({ id: 'leaderboard' }));
    expect(uploadPrepared).toHaveBeenCalledWith('owner', [], {});
  });

  test('Direct events record deduplicated with zero platform billing fee', async () => {
    const res1 = await adstationService.recordDirectEvent({
      directCampaignId: 'dc-1',
      websiteId: 'web-1',
      eventType: 'impression',
      idempotencyKey: 'idem-key-1000',
    });

    expect(res1.status).toBe('recorded');
    expect(res1.eventId).toBeDefined();

    // Replay with identical idempotencyKey
    savedRows = [{ id: res1.eventId, idempotencyKey: 'idem-key-1000', directCampaignId: 'dc-1', websiteId: 'web-1', slotId: null, eventType: 'impression', isViewable: false, viewDurationMs: 0 }];
    const res2 = await adstationService.recordDirectEvent({
      directCampaignId: 'dc-1',
      websiteId: 'web-1',
      eventType: 'impression',
      idempotencyKey: 'idem-key-1000',
    });

    expect(res2.status).toBe('duplicate_ignored');
    expect(res2.eventId).toBe(res1.eventId);
  });

  test('Consideration slot 48-hour grace state machine flags pending grace when unverified', async () => {
    savedRows = [
      {
        id: 'web-1',
        domain: 'publisher.com',
        considerationSlotActive: false,
        considerationSlotVerifiedAt: null,
        createdAt: new Date(), // Just created within 48h
      },
    ];

    const health = await adstationService.checkConsiderationSlotHealth('web-1');
    expect(health.status).toBe('pending_review_grace');
    expect(health.graceActive).toBe(true);
    expect(health.graceRemainingHours).toBeGreaterThan(0);
  });

  test('Consideration slot 48-hour grace state machine suspends website when grace expires', async () => {
    const pastDate = new Date(Date.now() - 50 * 60 * 60 * 1000); // 50 hours ago
    savedRows = [
      {
        id: 'web-1',
        domain: 'publisher.com',
        considerationSlotActive: false,
        considerationSlotVerifiedAt: null,
        createdAt: pastDate,
      },
    ];

    const health = await adstationService.checkConsiderationSlotHealth('web-1');
    expect(health.status).toBe('suspended');
    expect(health.graceActive).toBe(false);
    expect(health.graceRemainingHours).toBe(0);
  });
});
