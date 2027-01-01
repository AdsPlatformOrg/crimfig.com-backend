import { DeliveryService } from '../../../api/ads-api/src/modules/delivery/delivery.service';
import { FraudRulesService } from '../../../api/ads-api/src/modules/verification/fraud-rules.service';

describe('PLAN0103 click redirect assessment ownership (mocked persistence)', () => {
  const claims = { campaignId: 'campaign', creativeId: 'creative', promoterId: 'publisher', placementId: 'placement', servedId: 'serve', timestamp: Date.now() - 1000 };
  function fixture({ tracking = false, destinationUrl = 'https://example.test/landing' } = {}) {
    const chain: any = { from: () => chain, where: () => chain, limit: async () => [{
      status: 'active', conversionTrackingEnabled: tracking, contentSnapshot: { destinationUrl },
    }] };
    const db: any = { select: () => chain, update: jest.fn(() => ({ set: () => ({ where: async () => undefined }) })), insert: jest.fn(() => ({ values: jest.fn(async () => undefined) })) };
    const fraud = new FraudRulesService();
    const validate = jest.spyOn(fraud, 'validateClick');
    const delivery = new DeliveryService(db, { verifyToken: () => claims } as any, {} as any, fraud);
    jest.spyOn(delivery as any, 'boundServe').mockResolvedValue(true);
    const log = jest.spyOn(delivery, 'logInteraction').mockImplementation(async (_params, recovery) => ({ id: 'event', ...recovery?.validation }) as any);
    return { delivery, db, validate, log };
  }

  test('mismatched serve never consumes dedupe state or writes a click', async () => {
    const f = fixture();
    (f.delivery as any).boundServe.mockResolvedValue(false);
    await expect(f.delivery.handleClick('signed',undefined,'Mozilla/5.0 Chrome/130')).rejects.toThrow('does not match');
    expect(f.validate).not.toHaveBeenCalled(); expect(f.log).not.toHaveBeenCalled(); expect(f.db.insert).not.toHaveBeenCalled();
  });

  test('event ingestion failure preserves a receipt and allows navigation', async () => {
    const f = fixture(); f.log.mockRejectedValue(new Error('storage unavailable'));
    await expect(f.delivery.handleClick('signed',undefined,'Mozilla/5.0 Chrome/130')).resolves.toBe('https://example.test/landing');
    expect(f.validate).toHaveBeenCalledTimes(1); expect(f.db.insert).toHaveBeenCalledTimes(1); expect(f.db.update).not.toHaveBeenCalled();
  });

  test('redirect assesses the first click once; a subsequent click remains a duplicate', async () => {
    const f = fixture();
    expect(await f.delivery.handleClick('signed',undefined,'Mozilla/5.0 Chrome/130')).toBe('https://example.test/landing');
    expect(f.validate).toHaveBeenCalledTimes(1);
    expect(await f.log.mock.results[0].value).toMatchObject({ isValid: true });
    await f.delivery.handleClick('signed',undefined,'Mozilla/5.0 Chrome/130');
    expect(f.validate).toHaveBeenCalledTimes(2);
    expect(await f.log.mock.results[1].value).toMatchObject({ isValid: false, reasonCode: 'DUP_CLICK' });
  });

  test.each([
    ['https://example.test/landing', /^https:\/\/example\.test\/landing\?cf_click=clk_[a-z0-9]+_[a-f0-9]{32}$/],
    ['https://example.test/?plan=pro', /^https:\/\/example\.test\/\?plan=pro&cf_click=clk_[a-z0-9]+_[a-f0-9]{32}$/],
    ['https://example.test/#pricing', /^https:\/\/example\.test\/\?cf_click=clk_[a-z0-9]+_[a-f0-9]{32}#pricing$/],
    ['https://example.test/?plan=pro#/a?b#c', /^https:\/\/example\.test\/\?plan=pro&cf_click=clk_[a-z0-9]+_[a-f0-9]{32}#\/a\?b#c$/],
  ])('only a campaign with conversion tracking adds the click ID to %s', async (destinationUrl, tracked) => {
    const click = (tracking: boolean) => fixture({ tracking, destinationUrl }).delivery.handleClick('signed',undefined,'Mozilla/5.0 Chrome/130');
    expect(await click(true)).toMatch(tracked);
    expect(await click(false)).toBe(destinationUrl);
  });

  test('a click is recorded the same way with conversion tracking off', async () => {
    const f = fixture();
    await f.delivery.handleClick('signed',undefined,'Mozilla/5.0 Chrome/130');
    expect(f.db.insert.mock.results[0].value.values).toHaveBeenCalledWith(expect.objectContaining({ clickId: expect.stringMatching(/^clk_/), campaignId: 'campaign' }));
    expect(f.log).toHaveBeenCalledTimes(1);
  });
});
