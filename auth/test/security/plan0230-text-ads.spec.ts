import { adSiteName, cleanAdText, countLetters, TEXT_AD_RULES } from '../../../shared/src';
import { CampaignsService } from '../../../api/ads-api/src/modules/campaigns/campaigns.service';
import { DeliveryService } from '../../../api/ads-api/src/modules/delivery/delivery.service';
import { textAdSize } from '../../../api/ads-api/src/modules/delivery/text-ad-card';
import { APPROVED_IMAGE_AD_PRESETS } from '../../../api/ads-api/src/modules/uploads/image-ad-presets';
const { JSDOM } = require('jsdom');

const saved = { ...process.env };
function env(open: boolean) {
  for (const key of Object.keys(process.env)) if (key.startsWith('RAILWAY_')) delete process.env[key];
  process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:5432/test';
  process.env.ADS_PUBLISHER_TEXT_DELIVERY_ENABLED = open ? 'true' : 'false';
}
afterEach(() => { process.env = { ...saved }; });

describe('PLAN-0230 words of a text ad', () => {
  const headline = (value: unknown) => cleanAdText(value, 'Headline', 40);

  test.each([
    ['direction change', 'Cheap \u202Emoc.knab'], ['zero width space', 'Free\u200Bbie'], ['control', 'Hello\u0007'],
    ['filler that looks empty', '\u3164\u3164'], ['stacked marks', 'Z\u0300\u0301\u0302\u0303\u0304algo'], ['only symbols', '!!! ★★★'],
    ['41 letters', 'a'.repeat(41)], ['not text', { a: 1 }],
  ])('refuses %s', (_, value) => expect(headline(value)).toHaveProperty('error'));

  test.each([
    ['Yoruba marks', 'Ẹ káàbọ̀ sí ọjà wa'], ['Arabic', 'مرحبا بكم في متجرنا'], ['Persian joiner', 'می\u200Cخواهم'],
    ['Hindi', 'हमारी दुकान में आपका स्वागत है'], ['emoji', 'Family meals 👨‍👩‍👧‍👦'], ['40 letters', 'a'.repeat(40)],
    ['code is only words', '<b>Sale</b>'],
  ])('accepts %s', (_, value) => expect(headline(value)).toEqual({ text: value.normalize('NFC') }));

  test('counts letters as people do and joins lines', () => {
    expect(countLetters('ẹ́ẹ́ẹ́')).toBe(3);
    expect(headline('ẹ́'.repeat(40))).toHaveProperty('text');
    expect(headline('  Fresh\n\tbread  ')).toEqual({ text: 'Fresh bread' });
    expect(headline(undefined)).toEqual({ text: '' });
  });

  test('the website name keeps its real ending', () => {
    expect(adSiteName('https://www.bola.com/shop?a=1')).toBe('bola.com');
    const long = adSiteName('https://www.trusted-bank.com.secure-login.account-check.bola.com/');
    expect(long).toHaveLength(30);
    expect(long).toMatch(/^….*\.bola\.com$/);
    expect(adSiteName('not a link')).toBe('');
  });
});

describe('PLAN-0230 saving a text ad', () => {
  const service = new (CampaignsService as any)({}, {}, {}, {});
  const input = { adType: 'text', headline: 'Fresh bread daily', bodyText: 'Order by noon.', destinationUrl: 'https://bola.com/bread' };
  const save = (change = {}, partial = false) => service.validateCreative({}, 'owner', { ...input, ...change }, partial);

  test('is refused and hidden while the lock is closed', async () => {
    env(false);
    await expect(save()).rejects.toThrow('not available');
    expect(service.creationCapabilities()).toMatchObject({ supportedAdTypes: ['image'], textAds: null });
  });
  test('works while the lock is open, with the default button and no picture', async () => {
    env(true);
    expect(service.creationCapabilities()).toMatchObject({ supportedAdTypes: ['image', 'text'], textAds: TEXT_AD_RULES });
    await expect(save({ imageUrl: 'https://x.test/a.png' })).resolves.toMatchObject({ adType: 'text', ctaText: 'Learn more', imageUrl: null, mediaAssetId: null });
  });
  test.each([
    ['http link', { destinationUrl: 'http://bola.com' }, 'https://'], ['own button words', { ctaText: 'Claim prize' }, 'from the list'],
    ['no headline', { headline: ' ' }, 'headline is required'], ['long text', { bodyText: 'a'.repeat(91) }, '90 letters'],
    ['hidden characters', { headline: 'Safe\u202Eknab' }, 'hidden'], ['video', { adType: 'video' }, 'not available'],
  ])('refuses %s', async (_, change, message) => { env(true); await expect(save(change)).rejects.toThrow(message); });
  test('a draft may still miss its headline and link', async () => {
    env(true);
    await expect(save({ headline: '', destinationUrl: '' }, true)).resolves.toMatchObject({ headline: null, destinationUrl: '' });
  });
});

describe('PLAN-0230 size of a text ad', () => {
  const only = (id: string) => ({ allowedPresetIds: JSON.stringify([id]) });
  test.each(APPROVED_IMAGE_AD_PRESETS.map(p => [p.id, p.width, p.id === 'half_page' ? 250 : p.height]))('%s', (id, width, height) =>
    expect(textAdSize(only(id as string), 'general')).toMatchObject({ width, height }));
  test('fits the page, the slot and old fixed slots', () => {
    expect(textAdSize(null, 'general', 340)).toMatchObject({ width: 336, height: 280 });
    expect(textAdSize(only('billboard'), 'general', 500)).toBeNull();
    expect(textAdSize({ height: 60 }, 'general')).toMatchObject({ width: 320, height: 50 });
    expect(textAdSize(null, 'banner', 360)).toMatchObject({ width: 320, height: 100 });
    expect(textAdSize({ allowedPresetIds: 'broken' }, 'general')).toBeNull();
    expect(textAdSize({ allowedPresetIds: '[]' }, 'general', 320)).toMatchObject({ width: 300, height: 300 });
  });
});

describe('PLAN-0230 drawing a text ad', () => {
  async function draw(ad: Record<string, unknown>, page = '') {
    process.env.ADS_PUBLIC_URL = 'https://ads.example.test';
    const dom = new JSDOM(`<!doctype html><body style="${page}"><ins class="crimfig-pub-slot" data-ad-slot="cf-slot-test"></ins>`,
      { url: 'https://publisher.example.test', runScripts: 'outside-only' });
    const win = dom.window;
    win.fetch = async () => ({ ok: true, json: async () => ({ data: {
      adType: 'text', width: 300, height: 250, headline: 'Fresh bread', bodyText: 'Order by noon.', ctaText: 'Order now', siteName: 'bola.com',
      clickUrl: 'https://ads.example.test/go/1', impToken: 'imp', ratingEligible: true, ...ad } }) });
    win.navigator.sendBeacon = () => false;
    win.eval(new DeliveryService({} as any, {} as any, {} as any, {} as any).getEmbedScript());
    for (let i = 0; i < 4; i++) await new Promise(done => setImmediate(done));
    const card = win.document.querySelector('[data-cf-text-ad]');
    return { win, card, close: () => win.close() };
  }

  test('shows every part, labelled, with the whole ad as one link beside the i button', async () => {
    const { card, close } = await draw({});
    for (const words of ['Ad', 'bola.com', 'Fresh bread', 'Order by noon.', 'Order now']) expect(card.textContent).toContain(words);
    expect(card.querySelector('[data-cf-ad-label]').textContent).toBe('Ad');
    // Browsers underline an <ins>, and that would underline every word.
    expect(card.parentElement.style.textDecoration).toBe('none');
    const links = card.querySelectorAll('a');
    expect(links).toHaveLength(1);
    expect(links[0].rel).toBe('sponsored noopener noreferrer');
    expect(links[0].contains(card.querySelector('[data-cf-rating-trigger]'))).toBe(false);
    close();
  });
  test('treats code as plain words', async () => {
    const { win, card, close } = await draw({ headline: '<img src=x onerror="window.hacked=1">' });
    expect(card.querySelector('img')).toBeNull();
    expect(card.textContent).toContain('<img src=x');
    expect(win.hacked).toBeUndefined();
    close();
  });
  test('small sizes leave parts out', async () => {
    const small = await draw({ width: 320, height: 50 });
    expect(small.card.textContent).toContain('Fresh bread');
    expect(small.card.textContent).not.toMatch(/Order by noon|Order now/);
    small.close();
    const medium = await draw({ width: 320, height: 100 });
    expect(medium.card.textContent).toContain('Order now');
    expect(medium.card.textContent).not.toContain('Order by noon');
    medium.close();
  });
  test('never links to code, and matches a dark page', async () => {
    const { card, close } = await draw({ clickUrl: 'javascript:alert(1)' }, 'background:rgb(10, 10, 10)');
    expect(card.querySelector('a')).toBeNull();
    expect(card.style.background).toMatch(/#171b2a|rgb\(23, 27, 42\)/i);
    close();
    const light = await draw({});
    expect(light.card.style.background).toMatch(/#ffffff|rgb\(255, 255, 255\)/i);
    light.close();
  });
});
