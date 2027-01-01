import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const mockStagingId = 'made-up-staging-id';
const mockHash = createHash('sha256').update(mockStagingId).digest('hex');
/** The real lock, with a made-up staging ID in place of the real one. */
jest.mock('../../../shared/src/config/staging-only', () => {
  const real = jest.requireActual('../../../shared/src/config/staging-only');
  return { ...real, stagingOnlyLock: (name: string, env: any) => real.stagingOnlyLock(name, env, mockHash) };
});

import { adTypeOpen, openAdTypes } from '../../../shared/src/config/ad-types';
import { resolveSlotCreativeTypes } from '../../../api/billing-api/src/modules/ecosystem/creative-slot-policy';
import { CampaignsService } from '../../../api/ads-api/src/modules/campaigns/campaigns.service';
import { AdminHouseAdsController } from '../../../api/ads-api/src/modules/delivery/admin-house-ads.controller';
import { DeliveryService } from '../../../api/ads-api/src/modules/delivery/delivery.service';
import { UploadsService } from '../../../api/ads-api/src/modules/uploads/uploads.service';

type Env = Record<string, string | undefined>;
const switches = { ADS_PUBLISHER_TEXT_DELIVERY_ENABLED: 'true', CREATIVE_VIDEO_AUTHORING_ENABLED: 'true' };
const local: Env = { ...switches, NODE_ENV: 'development', DATABASE_URL: 'postgresql://u:p@localhost:5432/crimfig' };
const staging: Env = { ...switches, NODE_ENV: 'production', APP_ENV: 'staging', DATABASE_URL: 'postgresql://u:p@postgres.railway.internal:5432/railway',
  RAILWAY_ENVIRONMENT_NAME: 'staging', RAILWAY_ENVIRONMENT_ID: mockStagingId };
const production: Env = { ...staging, APP_ENV: 'production', RAILWAY_ENVIRONMENT_NAME: 'production', RAILWAY_ENVIRONMENT_ID: 'another-id' };
const saved = process.env;
const use = (env: Env) => { process.env = { ...env } as NodeJS.ProcessEnv; };
afterEach(() => { process.env = saved; });
const delivery = (billing?: unknown) => new (DeliveryService as any)({}, {}, {}, {}, billing);

describe('PLAN-0230 lock for text and video ads', () => {
  it.each([
    ['production with both switches on', production],
    ['production named staging by mistake', { ...production, APP_ENV: undefined, RAILWAY_ENVIRONMENT_NAME: 'staging' }],
    ['staging without its ID', { ...staging, RAILWAY_ENVIRONMENT_ID: undefined }],
    ['a local service on a remote database', { ...local, DATABASE_URL: production.DATABASE_URL }],
    ['staging with the switches off', { ...staging, ADS_PUBLISHER_TEXT_DELIVERY_ENABLED: undefined, CREATIVE_VIDEO_AUTHORING_ENABLED: 'false' }],
  ])('%s has pictures only', (_name, env) => expect(openAdTypes(env)).toEqual(['image']));

  it('opens on a developer computer and on staging, one type at a time', () => {
    expect(openAdTypes(local)).toEqual(['image', 'text', 'video']);
    expect(openAdTypes(staging)).toEqual(['image', 'text', 'video']);
    expect(openAdTypes({ ...staging, CREATIVE_VIDEO_AUTHORING_ENABLED: undefined })).toEqual(['image', 'text']);
    expect(adTypeOpen('audio', staging)).toBe(false);
  });

  it('is the only place that reads the two switches', () => {
    const root = resolve(__dirname, '../../..');
    for (const file of ['api/ads-api/src/modules/campaigns/campaigns.service.ts', 'api/ads-api/src/modules/delivery/delivery.service.ts',
      'api/ads-api/src/modules/delivery/admin-house-ads.controller.ts', 'api/billing-api/src/modules/ecosystem/ad-opportunity.service.ts',
      'api/billing-api/src/modules/ecosystem/creative-slot-policy.ts'])
      expect(readFileSync(join(root, file), 'utf8')).not.toMatch(/ADS_PUBLISHER_TEXT_DELIVERY_ENABLED|CREATIVE_VIDEO_AUTHORING_ENABLED/);
  });
});

describe('PLAN-0230 slots', () => {
  it('a slot with no saved choice shows pictures only, even where text is open', () => {
    use(local);
    expect(resolveSlotCreativeTypes(null)).toEqual({ source: 'default', types: ['image'] });
  });
  it('a saved choice never opens a locked type', () => {
    use(production);
    expect(resolveSlotCreativeTypes('["image","text","video"]').types).toEqual(['image']);
    use(staging);
    expect(resolveSlotCreativeTypes('["image","text"]').types).toEqual(['image', 'text']);
  });
});

describe('PLAN-0230 Ads and Billing agree', () => {
  const billing = (adTypes?: string[]) => ({ status: jest.fn(async () => ({ ready: true, reasonCodes: [], rulesVersion: 'x', adTypes })) });
  it('never asks Billing on production', async () => {
    use(production);
    const client = billing(['image', 'text', 'video']);
    expect(await delivery(client).paidAdTypes()).toEqual(['image']);
    expect(client.status).not.toHaveBeenCalled();
  });
  it('uses only what Billing also has open, and asks once a minute', async () => {
    use(local);
    const client = billing(['image', 'text']), service = delivery(client);
    expect(await service.paidAdTypes()).toEqual(['image', 'text']);
    expect(await service.paidAdTypes()).toEqual(['image', 'text']);
    expect(client.status).toHaveBeenCalledTimes(1);
  });
  it.each([['an older Billing release', billing()], ['no answer', { status: async () => { throw new Error('down'); } }], ['no Billing', undefined]])(
    '%s means pictures only', async (_name, client) => {
      use(local);
      expect(await delivery(client).paidAdTypes()).toEqual(['image']);
    });
});

describe('PLAN-0230 writing', () => {
  const live = (creative: object) => {
    const update = jest.fn(() => ({ set: (value: object) => ({ where: () => ({ returning: async () => [value] }) }) }));
    const tx = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [creative] }) }) }), update };
    const service = new (CampaignsService as any)({}, {}, {});
    Object.defineProperty(service, 'workflow', { value: { mutate: (...args: any[]) => args[5](tx) } });
    return { service, update };
  };
  it.each(['headline', 'bodyText', 'ctaText'])('a live text ad cannot change its %s without a review', async field => {
    const { service, update } = live({ adType: 'text', status: 'active', reviewStatus: 'approved' });
    await expect(service.updateLiveCreativeContent('c', 'a', 'o', { [field]: 'New words' })).rejects.toThrow('needs a review');
    expect(update).not.toHaveBeenCalled();
  });
  it('the words beside a picture still change at once', async () => {
    const { service } = live({ adType: 'image', status: 'active', reviewStatus: 'approved' });
    expect(await service.updateLiveCreativeContent('c', 'a', 'o', { headline: 'New words' })).toMatchObject({ headline: 'New words' });
  });
  it('a CrimFig ad cannot become text or video, or be switched on as one, while locked', async () => {
    use(production);
    const update = jest.fn();
    const controller = (adType: string) => new AdminHouseAdsController({ update, select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ adType, videoUrl: 'v', imageUrl: 'i' }] }) }) }) } as any);
    const request = { user: { sub: 'staff' } };
    await expect(controller('image').updateHouseCreative('a', { adType: 'text' } as any, request)).rejects.toThrow('Only picture House Ads');
    await expect(controller('video').updateHouseCreative('a', { isActive: true } as any, request)).rejects.toThrow('Only picture House Ads');
    await expect(controller('image').createHouseCreative({ adType: 'text', headline: 'a', bodyText: 'b' } as any, request)).rejects.toThrow('coming soon');
    expect(update).not.toHaveBeenCalled();
    // An old one can still be switched off, even when the form sends its type again.
    await expect(controller('video').updateHouseCreative('a', { adType: 'video', isActive: false } as any, request)).rejects.toThrow(TypeError);
    expect(update).toHaveBeenCalledTimes(1);
  });
  it('a video file is refused while locked and a picture is not', () => {
    const check = (type: string) => (UploadsService.prototype as any).validateRestrictions.call({}, type, 1000);
    use(production);
    expect(() => check('video/mp4')).toThrow('coming soon');
    expect(check('image/png').resolvedType).toBe('image');
    use(local);
    expect(check('video/mp4').resolvedType).toBe('video');
  });
});

describe('PLAN-0230 a video view needs real playing', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  function watch(adType: string, video: any) {
    const script: string = delivery().getEmbedScript();
    const source = script.slice(script.indexOf('function trackViewability'), script.indexOf('function slotContentWidth'));
    const sent: any[] = [];
    const container: any = { tagName: 'DIV', isConnected: true, contains: () => true, querySelector: () => video,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 300, height: 250 }) };
    let report: (entries: object[]) => void = () => undefined;
    class IntersectionObserver { constructor(callback: typeof report) { report = callback; } observe() {} disconnect() {} }
    const events = { addEventListener() {}, removeEventListener() {} };
    const document = { ...events, visibilityState: 'visible', elementFromPoint: () => container };
    const window = { ...events, IntersectionObserver, innerWidth: 400, innerHeight: 800 };
    const track = new Function('window', 'document', 'sendBeaconPost', 'withClaims', 'eventIdentity', 'apiBase', `${source}; return trackViewability;`)(
      window, document, (_url: string, body: object) => sent.push(body), (_ad: object, body: object) => body, () => 'event', 'https://ads.example.test');
    track(container, { impToken: 'token', adType }, adType === 'video' ? 2 : 1);
    report([{ intersectionRatio: 1 }]);
    return sent;
  }
  /** Moves time on, with the video playing at the given speed. */
  const run = (ms: number, video?: any, speed = 1) => {
    for (let passed = 0; passed < ms; passed += 50) {
      if (video && !video.paused) video.currentTime += 0.05 * speed;
      jest.advanceTimersByTime(50);
    }
  };
  const player = (over = {}) => ({ paused: false, ended: false, error: null, readyState: 4, currentTime: 0, ...over });

  it.each([['paused', { paused: true }], ['broken', { error: {} }], ['not loaded', { readyState: 1 }], ['finished', { ended: true }]])(
    'a %s video is never counted', (_name, state) => {
      const video = player(state), sent = watch('video', video);
      run(10_000);
      expect(sent).toEqual([]);
    });
  it('a video stuck on one frame is never counted', () => {
    const video = player(), sent = watch('video', video);
    run(10_000, video, 0);
    expect(sent).toEqual([]);
  });
  it('a missing video is never counted', () => {
    const sent = watch('video', null);
    run(10_000);
    expect(sent).toEqual([]);
  });
  it('a playing video counts once, after 2 seconds of playing', () => {
    const video = player(), sent = watch('video', video);
    run(1_900, video);
    expect(sent).toEqual([]);
    run(600, video);
    run(5_000, video);
    expect(sent).toHaveLength(1);
    expect(sent[0].durationSeconds).toBeGreaterThanOrEqual(2);
  });
  it('a pause starts the 2 seconds again', () => {
    const video = player(), sent = watch('video', video);
    run(1_500, video); video.paused = true; run(1_000, video); video.paused = false;
    run(1_500, video);
    expect(sent).toEqual([]);
    run(1_000, video);
    expect(sent).toHaveLength(1);
  });
  it('a picture still counts after 1 second', () => {
    const sent = watch('image', null);
    run(1_100);
    expect(sent).toHaveLength(1);
  });
});
