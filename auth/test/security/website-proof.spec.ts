import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import * as dns from 'dns/promises';
import * as https from 'https';
import { deadline, fetchWebsiteProof, hasVerificationMeta, publicIpv4, websiteTarget } from '../../../api/ads-api/src/modules/verification/website-proof';

jest.mock('dns/promises', () => ({ lookup: jest.fn(), resolveTxt: jest.fn() }));
jest.mock('https', () => ({ request: jest.fn() }));
const lookup = dns.lookup as jest.Mock;
const requestMock = https.request as jest.Mock;
const target = new URL('https://example.com/');
const token = 'cf_verify_1234567890123456';

beforeEach(() => { jest.clearAllMocks(); lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]); });

test.each(['127.0.0.1', '10.0.0.1', '169.254.169.254', '100.100.100.200', '172.16.0.1', '192.168.1.1', '198.18.0.1', '203.0.113.1', '224.0.0.1', '255.255.255.255', '::1', '::ffff:127.0.0.1', '2001:4860:4860::8888'])(
  'fails closed for unsupported/reserved address %s', address => expect(publicIpv4(address)).toBe(false));
test('allows public IPv4', () => expect(publicIpv4('93.184.216.34')).toBe(true));
test.each(['http://example.com', 'https://other.com', 'https://example.com:8443', 'https://user@example.com', 'https://example.com/path', 'https://example.com/?url=x', 'https://example.com/#x'])(
  'rejects unsafe or mismatched URL %s', url => expect(() => websiteTarget('example.com', url)).toThrow());
test('canonical domain root accepted', () => expect(websiteTarget('EXAMPLE.COM', target.href).href).toBe(target.href));
test('exact meta attributes in either order accepted', () => {
  expect(hasVerificationMeta(`<meta content='${token}' NAME="crimfig-site-verification">`, token)).toBe(true);
});
test.each([
  token, `<div>${token}</div>`, `<meta name="other" content="${token}">`,
  `<!-- <meta name="crimfig-site-verification" content="${token}"> -->`,
  `<script><meta name="crimfig-site-verification" content="${token}"></script>`,
  `<meta name="crimfig-site-verification" content="prefix${token}">`,
  `<meta name="crimfig-site-verification" name="other" content="${token}">`,
])('rejects incidental/malformed proof %s', html => expect(hasVerificationMeta(html, token)).toBe(false));
test('rejects mixed public/private DNS before connecting', async () => {
  lookup.mockResolvedValue([{ address: '93.184.216.34' }, { address: '127.0.0.1' }]);
  await expect(fetchWebsiteProof(target)).rejects.toThrow();
  expect(requestMock).not.toHaveBeenCalled();
});
function fixture(status = 200, body = '<html>ok</html>', headers = { 'content-type': 'text/html' }) {
  let options: any;
  const request: any = new EventEmitter();
  request.destroy = jest.fn((error?: Error) => { if (error) request.emit('error', error); request.emit('close'); });
  request.end = () => queueMicrotask(() => {
    const response: any = new PassThrough();
    response.statusCode = status; response.headers = headers;
    const callback = requestMock.mock.calls[0][2];
    callback(response);
    response.end(body);
    response.on('end', () => request.emit('close'));
  });
  requestMock.mockImplementation((_url, supplied) => { options = supplied; return request; });
  return { request, options: () => options };
}
test('pins lookup while retaining HTTPS hostname and disables shared agent', async () => {
  const setup = fixture();
  await expect(fetchWebsiteProof(target)).resolves.toBe('<html>ok</html>');
  const callback = jest.fn(); setup.options().lookup('example.com', {}, callback);
  expect(callback).toHaveBeenCalledWith(null, '93.184.216.34', 4);
  const allCallback = jest.fn(); setup.options().lookup('example.com', { all: true }, allCallback);
  expect(allCallback).toHaveBeenCalledWith(null, [{ address: '93.184.216.34', family: 4 }]);
  expect(requestMock.mock.calls[0][0].hostname).toBe('example.com');
  expect(setup.options().agent).toBe(false);
});
test('redirect rejected without a second request', async () => {
  fixture(302);
  await expect(fetchWebsiteProof(target)).rejects.toThrow('redirects');
  expect(requestMock).toHaveBeenCalledTimes(1);
});
test('streamed oversized body rejected without relying on content length', async () => {
  fixture(200, 'x'.repeat(512 * 1024 + 1));
  await expect(fetchWebsiteProof(target)).rejects.toThrow('size limit');
});
test('non HTML rejected', async () => {
  fixture(200, '{}', { 'content-type': 'application/json' });
  await expect(fetchWebsiteProof(target)).rejects.toThrow('HTML');
});
test('deadline bounds stalled resolver', async () => {
  await expect(deadline(new Promise(() => {}), 5)).rejects.toThrow('timed out');
});

import { VerificationService } from '../../../api/ads-api/src/modules/verification/verification.service';
function database(row: any, lockedRow = row) {
  const saved: any = {};
  const query: any = {
    from: () => query, where: () => query, orderBy: () => query,
    limit: async () => row ? [row] : [],
    for: () => ({ limit: async () => lockedRow ? [lockedRow] : [] }),
  };
  const update: any = { set: (value: any) => { Object.assign(saved, value); return update; }, where: () => update, returning: async () => [saved] };
  const insert: any = { values: () => ({ returning: async () => [], onConflictDoNothing: async () => undefined }) };
  const tx: any = {
    execute: jest.fn(async () => ({ rows: [] })),
    select: () => query,
    update: jest.fn(() => update),
    insert: jest.fn(() => insert),
  };
  return {
    select: () => query,
    update: jest.fn(() => ({
      set: (value: any) => ({
        where: () => ({
          returning: async () => {
            Object.assign(row, value);
            Object.assign(lockedRow, value);
            return [{ id: row.id }];
          },
        }),
      }),
    })),
    transaction: jest.fn(async (cb: any) => cb(tx)),
    tx,
    saved,
  };
}
const site = { id: 'site', promoterId: 'owner', domain: 'example.com', url: target.href, verificationToken: token, verificationMethod: 'dns_txt', verifiedAt: new Date() };

const renewalSite = () => ({
  ...site, isActive: true, isSuspended: false, verificationStatus: 'verified',
  verificationExpiresAt: new Date(Date.now() - 86400000), policyStatus: 'approved',
  lastAutomaticVerificationAttemptAt: null,
});

test('an unavailable homepage preserves overdue ownership and paid ad approval', async () => {
  fixture(503);
  const row = { ...renewalSite(), verificationMethod: 'html_file_and_meta_tag' };
  const db = database(row);
  await new VerificationService(db as any)['renewRequestedWebsite'](row);
  expect(db.saved).toMatchObject({
    verificationStatus: 'verified', verificationExpiresAt: row.verificationExpiresAt,
    verifiedAt: row.verifiedAt, policyStatus: 'approved',
  });
});

test('recent checks and sites far from renewal skip even the database claim', async () => {
  for (const row of [
    { ...renewalSite(), verificationExpiresAt: new Date(Date.now() + 8 * 86400000) },
    { ...renewalSite(), lastAutomaticVerificationAttemptAt: new Date() },
  ]) {
    const db = database(row);
    new VerificationService(db as any).requestWebsiteRenewal(row);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(db.update).not.toHaveBeenCalled();
  }
  expect(dns.resolveTxt).not.toHaveBeenCalled();
});

test('an ad request does not wait for renewal and repeated requests coalesce', async () => {
  const row = renewalSite();
  const db = database(row);
  const service = new VerificationService(db as any);
  const work = jest.spyOn(service as any, 'renewRequestedWebsite').mockResolvedValue(undefined);
  service.requestWebsiteRenewal(row);
  service.requestWebsiteRenewal(row);
  expect(work).not.toHaveBeenCalled();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(work).toHaveBeenCalledTimes(1);
});

test('a reachable homepage without the proof tag requires verification again', async () => {
  fixture(200, '<html><head></head></html>');
  const row = { ...renewalSite(), verificationMethod: 'html_file_and_meta_tag' };
  const db = database(row);
  await new VerificationService(db as any)['renewRequestedWebsite'](row);
  expect(db.saved).toMatchObject({
    verificationStatus: 'failed', verificationExpiresAt: null, policyStatus: 'approved',
  });
});

test('scheduled verification cannot replace a newer manual check', async () => {
  (dns.resolveTxt as jest.Mock).mockResolvedValue([[`crimfig-site-verification=${token}`]]);
  const row = renewalSite();
  const db = database(row, { ...row, lastVerificationAttemptAt: new Date() });
  await new VerificationService(db as any)['renewRequestedWebsite'](row).catch(error => expect(error).toMatchObject({ status: 409 }));
  expect(db.tx.update).not.toHaveBeenCalled();
  expect(db.tx.insert).not.toHaveBeenCalled();
});

test('scheduled DNS proof renews ownership for exactly 30 days', async () => {
  (dns.resolveTxt as jest.Mock).mockResolvedValue([[`crimfig-site-verification=${token}`]]);
  const row = renewalSite();
  const db = database(row);
  await new VerificationService(db as any)['renewRequestedWebsite'](row);
  expect(db.saved.verificationStatus).toBe('verified');
  expect(db.saved.verificationExpiresAt.getTime() - db.saved.verifiedAt.getTime()).toBe(30 * 86400000);
  expect(db.saved.policyStatus).toBe('approved');
});

test('scheduled HTML proof accepts the tag emitted by the WordPress plugin', async () => {
  fixture(200, `<html><head><meta name="crimfig-site-verification" content="${token}"></head></html>`);
  const row = { ...renewalSite(), verificationMethod: 'html_file_and_meta_tag' };
  const db = database(row);
  await new VerificationService(db as any)['renewRequestedWebsite'](row);
  expect(db.saved.verificationExpiresAt.getTime() - db.saved.verifiedAt.getTime()).toBe(30 * 86400000);
  expect(requestMock).toHaveBeenCalledTimes(1);
  expect(dns.resolveTxt).not.toHaveBeenCalled();
});
test('TXT chunks joined within one record and exact proof accepted', async () => {
  (dns.resolveTxt as jest.Mock).mockResolvedValue([['crimfig-site-', `verification=${token}`]]);
  const db = database(site);
  expect((await new VerificationService(db as any).verifyWebsite('owner', 'site')).isVerified).toBe(true);
});
test('incidental TXT substring rejected and stale verified timestamp cleared', async () => {
  (dns.resolveTxt as jest.Mock).mockResolvedValue([[`prefix crimfig-site-verification=${token}`], [token]]);
  const db = database(site);
  expect((await new VerificationService(db as any).verifyWebsite('owner', 'site')).isVerified).toBe(false);
  expect(db.saved.verifiedAt).toBeNull();
});
test('missing owned website rejected before DNS/network or update', async () => {
  const db = database(null);
  await expect(new VerificationService(db as any).verifyWebsite('other', 'site')).rejects.toThrow('Website not found');
  expect(dns.resolveTxt).not.toHaveBeenCalled(); expect(db.update).not.toHaveBeenCalled();
});
test('unsafe legacy URL fails without outgoing request', async () => {
  const db = database({ ...site, url: 'http://127.0.0.1' });
  expect((await new VerificationService(db as any).verifyWebsite('owner', 'site')).isVerified).toBe(false);
  expect(dns.resolveTxt).not.toHaveBeenCalled(); expect(requestMock).not.toHaveBeenCalled();
});
test('quoted attribute text is not a meta element', () => {
  expect(hasVerificationMeta(`<div title='<meta name="crimfig-site-verification" content="${token}">'>x</div>`, token)).toBe(false);
});
test('recent verification attempt rejects with 429 cooldown before DNS/network or writes and safeApiError preserves only the safe cooldown text', async () => {
  const { safeApiError } = await import('../../../api/ads-api/src/contracts/api-error');
  const db = database({ ...site, lastVerificationAttemptAt: new Date(Date.now() - 2000) });
  await expect(new VerificationService(db as any).verifyWebsite('owner', 'site')).rejects.toMatchObject({
    status: 429,
    message: expect.stringMatching(/^Verification was attempted recently\. Please wait ([1-9]|10) seconds? before retrying\.$/),
  });
  expect(dns.resolveTxt).not.toHaveBeenCalled();
  expect(db.update).not.toHaveBeenCalled();
  expect(safeApiError(429, 'Verification was attempted recently. Please wait 7 seconds before retrying.')).toMatchObject({
    statusCode: 429,
    code: 'RATE_LIMITED',
    message: 'Verification was attempted recently. Please wait 7 seconds before retrying.',
  });
  expect(safeApiError(429, 'Verification was attempted recently. token=secret')).toMatchObject({
    statusCode: 429,
    code: 'RATE_LIMITED',
    message: 'Too many requests. Please try again later.',
  });
});
