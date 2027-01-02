jest.mock('../../src/config/config', () => ({ config: { NODE_ENV: 'test', MAILCHIMP: { API_KEY: 'fake-key-us19', AUDIENCE_ID: 'list1', WEBHOOK_SECRET: 'hook-secret' } } }));
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { createHash, createHmac } from 'crypto';
import { SignupDto } from '../../src/modules/auth/dto/signup.dto';
import { EmailNewsDto } from '../../src/modules/email-news/email-news.controller';
import { UnsubscribesSchedule } from '../../src/modules/email-news/email-news.module';
import { deleteFromMailchimp, MailchimpError, readUnsubscribed, sendNewsChoice, validMailchimpSignature } from '../../src/modules/email-news/mailchimp';

describe('PLAN-0233 email news without a database', () => {
  const real = global.fetch, asked: { url: string; method: string; headers: any; body: any }[] = [];
  let answers: { status: number; title?: string; members?: unknown }[] = [];
  beforeEach(() => { asked.length = 0; answers = []; global.fetch = (async (url: string, init: any) => {
    asked.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
    const { status, ...rest } = answers.shift() ?? { status: 200 };
    return new Response(status === 204 ? null : JSON.stringify(rest), { status });
  }) as any; });
  afterAll(() => { global.fetch = real; });

  test('only a real yes or no is accepted', () => {
    const options = { enableImplicitConversion: true };
    for (const value of ['false', 'true', 'no', 0, 1, null, undefined]) expect(validateSync(plainToInstance(EmailNewsDto, { wants: value }, options)).length).toBe(1);
    for (const value of [true, false]) expect(plainToInstance(EmailNewsDto, { wants: value }, options).wants).toBe(value);
    const signup = (emailNews?: unknown) => plainToInstance(SignupDto, { email: 'a@example.test', password: 'Correct-horse-9', ...(emailNews === undefined ? {} : { emailNews }) }, options);
    expect(validateSync(signup()).length).toBe(0); expect(validateSync(signup(false)).length).toBe(0); expect(signup(false).emailNews).toBe(false);
    for (const value of ['false', 'yes', 1]) expect(validateSync(signup(value)).map(problem => problem.property)).toEqual(['emailNews']);
  });
  test('the signature must match the exact bytes, the secret and the time', () => {
    const body = Buffer.from('type=unsubscribe'), now = 1_800_000_000_000, sign = (time: number, secret = 'hook-secret', bytes = body) => `t=${time},v1=${createHmac('sha256', secret).update(`${time}.`).update(bytes).digest('hex')}`;
    expect(validMailchimpSignature(sign(now / 1000), body, now)).toBe(true);
    for (const header of [undefined, '', 't=1', sign(now / 1000, 'other'), sign(now / 1000 - 301), sign(now / 1000 + 301), sign(now / 1000, 'hook-secret', Buffer.from('changed'))]) expect(validMailchimpSignature(header, body, now)).toBe(false);
    expect(validMailchimpSignature(sign(now / 1000), undefined, now)).toBe(false);
  });
  test('requests carry only the address, the choice and a first name', async () => {
    await sendNewsChoice('Ada@Example.test', true, 'Ada');
    const id = createHash('md5').update('ada@example.test').digest('hex');
    expect(asked[0]).toMatchObject({ url: `https://us19.api.mailchimp.com/3.0/lists/list1/members/${id}`, method: 'PUT', headers: { Authorization: 'Bearer fake-key-us19' } });
    expect(asked[0].body).toEqual({ email_address: 'Ada@Example.test', status: 'subscribed', status_if_new: 'subscribed', merge_fields: { FNAME: 'Ada' } });
    answers = [{ status: 204 }]; await deleteFromMailchimp('ada@example.test'); expect(asked[1]).toMatchObject({ url: expect.stringMatching(/actions\/delete-permanent$/), method: 'POST' });
    answers = [{ status: 404 }]; await expect(deleteFromMailchimp('ada@example.test')).resolves.toBeUndefined();
  });
  test('unsubscribes are read page by page, and unclear answers are refused', async () => {
    const member = (n: number, last_changed: unknown = '2027-01-02T10:00:00+00:00') => ({ email_address: `p${n}@example.test`, last_changed });
    answers = [{ status: 200, members: Array.from({ length: 1000 }, (_, n) => member(n)) }, { status: 200, members: [member(1000), member(1001, 'soon'), member(1002, null), {}] }];
    const people = await readUnsubscribed(new Date('2027-01-01T00:00:00Z'));
    expect(people).toHaveLength(1001); expect(people.at(-1)).toEqual({ email: 'p1000@example.test', changedAt: new Date('2027-01-02T10:00:00Z') });
    const asks = asked.map(call => new URL(call.url)); expect(asks.map(url => url.searchParams.get('offset'))).toEqual(['0', '1000']);
    expect(asks[0].pathname).toBe('/3.0/lists/list1/members'); expect(Object.fromEntries(asks[0].searchParams)).toMatchObject({ status: 'unsubscribed', since_last_changed: '2027-01-01T00:00:00.000Z' }); expect(asked[0]).toMatchObject({ method: 'GET', body: undefined });
    answers = [{ status: 200 }]; await expect(readUnsubscribed(new Date())).rejects.toMatchObject({ code: 'MAILCHIMP_BAD_ANSWER' });
    answers = [{ status: 403 }]; await expect(readUnsubscribed(new Date())).rejects.toMatchObject({ code: 'MAILCHIMP_403' });
  });
  test('the check runs every second day, looks back 30 days, and a failure does not stop the app', async () => {
    const run = UnsubscribesSchedule.prototype.run; expect(Reflect.getMetadata('SCHEDULE_CRON_OPTIONS', run)).toMatchObject({ cronTime: '0 0 3 */2 * *', timeZone: 'UTC' });
    const job = new UnsubscribesSchedule({}); answers = [{ status: 200, members: [] }, { status: 500 }]; await job.run();
    expect(Math.round((Date.now() - Date.parse(new URL(asked[0].url).searchParams.get('since_last_changed')!)) / 86_400_000)).toBe(30);
    await expect(job.run()).resolves.toBeUndefined(); expect(asked).toHaveLength(2);
  });
  test('coming back after an unsubscribe asks Mailchimp to confirm, and failures keep only a code', async () => {
    answers = [{ status: 400, title: 'Member In Compliance State' }, { status: 200 }];
    await sendNewsChoice('ada@example.test', true, null); expect(asked.map(call => call.body.status)).toEqual(['subscribed', 'pending']);
    answers = [{ status: 500, title: 'ada@example.test' }]; await expect(sendNewsChoice('ada@example.test', true, null)).rejects.toEqual(new MailchimpError('MAILCHIMP_500'));
    global.fetch = (async () => { throw Error('fake-key-us19'); }) as any; await expect(sendNewsChoice('ada@example.test', false, null)).rejects.toMatchObject({ code: 'MAILCHIMP_UNREACHABLE', message: 'MAILCHIMP_UNREACHABLE' });
  });
});
