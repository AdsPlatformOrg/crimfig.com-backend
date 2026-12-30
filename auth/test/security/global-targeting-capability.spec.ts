import { BadRequestException } from '@nestjs/common';
import { safeApiError } from '../../../api/ads-api/src/contracts/api-error';
import { CampaignsService } from '../../../api/ads-api/src/modules/campaigns/campaigns.service';

describe('Global-only campaign authoring', () => {
  afterEach(() => { delete process.env.GEO_TARGETING_ENABLED; delete process.env.TRUST_PROXY_GEO; delete process.env.CLOUDFLARE_EDGE_SECRET; });
  const service = () => new CampaignsService({} as any, {} as any, { resolveTargetsByIds: async () => [] } as any);

  it('defaults to advertising Global-only capability without enabling dormant targeting', () => {
    expect(service().creationCapabilities()).toMatchObject({ geoTargetingEnabled: false });
    process.env.GEO_TARGETING_ENABLED = 'true';
    expect(service().creationCapabilities()).toMatchObject({ geoTargetingEnabled: false });
    process.env.TRUST_PROXY_GEO = 'true';
    expect(service().creationCapabilities()).toMatchObject({ geoTargetingEnabled: false });
    process.env.CLOUDFLARE_EDGE_SECRET = 'too-short';
    expect(service().creationCapabilities()).toMatchObject({ geoTargetingEnabled: false });
    process.env.CLOUDFLARE_EDGE_SECRET = 'plan0199-made-up-test-secret-value-1';
    expect(service().creationCapabilities()).toMatchObject({ geoTargetingEnabled: true });
  });

  it('allows Global and inherited stack settings while rejecting location targeting', async () => {
    const s = service() as any;
    await expect(s.resolveGeo('global', [])).resolves.toEqual({ mode: 'global', targets: [] });
    await expect(s.resolveGeo('inherit', [])).resolves.toEqual({ mode: 'inherit', targets: [] });
    await expect(s.resolveGeo('targeted', ['country:NG'])).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects legacy country targeting before creating a campaign or reserving its budget', async () => {
    const db = { transaction: jest.fn() }, escrow = { lockCampaignBudget: jest.fn() };
    const s = new CampaignsService(db as any, escrow as any, { resolveTargetsByIds: async () => [] } as any);
    await expect(s.createCampaign({ advertiserId: 'owner', title: 'Test', budgetUsd: 5, targetCountries: ['NG'] })).rejects.toBeInstanceOf(BadRequestException);
    expect(db.transaction).not.toHaveBeenCalled(); expect(escrow.lockCampaignBudget).not.toHaveBeenCalled();
  });

  it('says why countries were refused, in one fixed sentence, and keeps other refusals general', async () => {
    const reply = async (work: Promise<unknown>) => { const e: any = await work.catch((error) => error); return safeApiError(e.getStatus(), e.getResponse()); };
    const s = service() as any;
    expect(await reply(s.resolveGeo('targeted', ['country:NG']))).toMatchObject({
      statusCode: 400, code: 'LOCATION_TARGETING_UNAVAILABLE', message: 'Choosing countries is not available yet. Select all countries.',
    });
    expect(await reply(s.resolveGeo('global', ['country:NG']))).toMatchObject({ statusCode: 400, code: 'VALIDATION_FAILED', message: 'Check the supplied values.' });
    const code = 'LOCATION_TARGETING_UNAVAILABLE';
    expect(safeApiError(400, { code, message: 'Database host secret' }).message).toBe('Choosing countries is not available yet. Select all countries.');
    expect(safeApiError(409, { code, message: 'Database host secret' }).code).toBe('CONFLICT');
    expect(safeApiError(400, { code: 'SOMETHING_ELSE', message: 'Database host secret' })).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Check the supplied values.' });
  });
});
