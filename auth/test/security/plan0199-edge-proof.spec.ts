import { DeliveryController } from '../../../api/ads-api/src/modules/delivery/delivery.controller';
import { DeliveryService } from '../../../api/ads-api/src/modules/delivery/delivery.service';
import { edgeProofConfigured, hasEdgeProof } from '../../../api/ads-api/src/modules/delivery/edge-proof';
import { captureDiagnostics } from '../../../shared/src/monitoring/request-diagnostics';

// Made-up values, used only in this file.
const CURRENT = 'plan0199-made-up-current-secret-value';
const PREVIOUS = 'plan0199-made-up-previous-secret-value';
const request = (headers: Record<string, string | string[]>) =>
  ({ headers, socket: { remoteAddress: '10.0.0.9' } }) as any;
const proof = (value: string | string[]) => request({ 'x-crimfig-edge-proof': value });

describe('PLAN-0199 edge proof', () => {
  it('refuses a missing, empty, wrong, partial or repeated secret', () => {
    const env = { CLOUDFLARE_EDGE_SECRET: CURRENT };
    expect(hasEdgeProof(request({}), env)).toBe(false);
    for (const value of ['', 'wrong', CURRENT.slice(0, -1), `${CURRENT}x`, `${CURRENT}, ${CURRENT}`, [CURRENT]]) {
      expect(hasEdgeProof(proof(value), env)).toBe(false);
    }
  });

  it('refuses everything when the secret is not set or too short', () => {
    for (const env of [{}, { CLOUDFLARE_EDGE_SECRET: '' }, { CLOUDFLARE_EDGE_SECRET: 'short' }]) {
      expect(edgeProofConfigured(env)).toBe(false);
      expect(hasEdgeProof(proof(''), env)).toBe(false);
      expect(hasEdgeProof(proof('short'), env)).toBe(false);
    }
  });

  it('is left out of error reports', () => {
    const report = captureDiagnostics(
      { method: 'GET', path: '/', headers: { origin: 'https://example.com', 'x-crimfig-edge-proof': CURRENT } },
      { statusCode: 500 },
      new Error('failed'),
    );
    expect(JSON.stringify(report)).toContain('example.com');
    expect(JSON.stringify(report)).not.toContain(CURRENT);
  });

  it('accepts the new and old secrets during a change, and only the new one afterwards', () => {
    const changing = { CLOUDFLARE_EDGE_SECRET: CURRENT, CLOUDFLARE_EDGE_SECRET_PREVIOUS: PREVIOUS };
    expect(hasEdgeProof(proof(CURRENT), changing)).toBe(true);
    expect(hasEdgeProof(proof(PREVIOUS), changing)).toBe(true);
    expect(hasEdgeProof(proof(PREVIOUS), { CLOUDFLARE_EDGE_SECRET: CURRENT })).toBe(false);
  });
});

describe('PLAN-0199 visitor country at delivery', () => {
  const names = ['TRUST_PROXY_GEO', 'CLOUDFLARE_EDGE_SECRET'] as const;
  const saved = names.map((name) => process.env[name]);
  beforeEach(() => {
    process.env.TRUST_PROXY_GEO = 'true';
    process.env.CLOUDFLARE_EDGE_SECRET = CURRENT;
  });
  afterEach(() => {
    names.forEach((name, i) => {
      if (saved[i] === undefined) delete process.env[name];
      else process.env[name] = saved[i];
    });
    jest.restoreAllMocks();
  });

  /** The visitor location the controller hands to delivery. */
  async function geoFor(headers: Record<string, string>) {
    const getAdForPlacement = jest.fn().mockResolvedValue(null);
    const controller = new DeliveryController({ getAdForPlacement } as any);
    await controller.getAd('slot', 'example.com', undefined, undefined, undefined, request(headers));
    return getAdForPlacement.mock.calls[0][6];
  }

  /** Whether a campaign can be shown to a visitor in that location. */
  async function shown(campaignGeoMode: 'targeted' | 'global', geo: any) {
    const rows = campaignGeoMode === 'targeted'
      ? [{ ownerType: 'campaign', ownerId: 'campaign-1', resolvedCountries: ['NG'], resolvedSubdivisions: [], resolvedCities: [] }]
      : [];
    const db = { select: () => ({ from: () => ({ where: async () => rows }) }) };
    const service = new DeliveryService(db as any, {} as any, {} as any, {} as any) as any;
    const result = await service.filterEligibleCandidates([{
      campaignId: 'campaign-1', creativeId: 'creative-1', adStackId: 'stack-1', campaignGeoMode, stackGeoMode: 'inherit',
      targetCountries: null, targetStates: null, targetDevices: null, targetHours: null,
    }], geo);
    return result.length === 1;
  }

  it('ignores a made-up country without the right secret, or with the switch off', async () => {
    expect(await geoFor({ 'cf-ipcountry': 'NG' })).toBeUndefined();
    expect(await geoFor({ 'cf-ipcountry': 'NG', 'x-crimfig-edge-proof': 'wrong' })).toBeUndefined();
    delete process.env.TRUST_PROXY_GEO;
    expect(await geoFor({ 'cf-ipcountry': 'NG', 'x-crimfig-edge-proof': CURRENT })).toBeUndefined();
  });

  it('treats unknown countries as no country and ignores a region sent by the visitor', async () => {
    for (const country of ['XX', 'T1', 'unknown', 'Nigeria']) {
      expect(await geoFor({ 'cf-ipcountry': country, 'x-crimfig-edge-proof': CURRENT })).toBeUndefined();
    }
    const geo = await geoFor({ 'cf-ipcountry': 'ng', 'cf-region-code': 'LA', 'x-crimfig-edge-proof': CURRENT });
    expect(geo).toEqual({ country: 'NG', region: undefined, city: undefined });
  });

  it.each([
    ['Nigeria', { 'cf-ipcountry': 'NG', 'x-crimfig-edge-proof': CURRENT }, true],
    ['the United Kingdom', { 'cf-ipcountry': 'GB', 'x-crimfig-edge-proof': CURRENT }, false],
    ['an unknown country', { 'cf-ipcountry': 'XX', 'x-crimfig-edge-proof': CURRENT }, false],
    ['a made-up Nigeria with no secret', { 'cf-ipcountry': 'NG' }, false],
  ])('for %s, a Nigeria-only ad follows the country and a Global ad always shows', async (_name, headers, nigeriaOnly) => {
    const geo = await geoFor(headers as Record<string, string>);
    expect(await shown('targeted', geo)).toBe(nigeriaOnly);
    expect(await shown('global', geo)).toBe(true);
  });

  it('never writes the secret to the console', async () => {
    const written: unknown[] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      jest.spyOn(console, method).mockImplementation((...args) => { written.push(...args); });
    }
    await geoFor({ 'cf-ipcountry': 'NG', 'x-crimfig-edge-proof': CURRENT });
    await geoFor({ 'cf-ipcountry': 'NG', 'x-crimfig-edge-proof': `${CURRENT}x` });
    expect(JSON.stringify(written)).not.toContain(CURRENT);
  });
});
