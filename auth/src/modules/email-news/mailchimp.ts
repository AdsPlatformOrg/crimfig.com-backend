import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { config } from '../../config/config';

/** `code` is saved and shown to staff, so it never holds an address or the key. */
export class MailchimpError extends Error { constructor(readonly code: string) { super(code); } }

export const mailchimpReady = () => Boolean(config.MAILCHIMP?.API_KEY && config.MAILCHIMP?.AUDIENCE_ID);

async function request(method: string, path: string, body?: object): Promise<{ status: number; title: string; data: any }> {
  const { API_KEY: key, AUDIENCE_ID: audience } = config.MAILCHIMP;
  if (!key || !audience) throw new MailchimpError('MAILCHIMP_NOT_SET');
  // Keys end with the data centre that holds the account, such as -us19.
  const centre = /-([a-z]{2,4}\d{1,3})$/.exec(key)?.[1];
  let response: Response;
  try {
    response = await fetch(`https://${centre ? `${centre}.` : ''}api.mailchimp.com/3.0/lists/${encodeURIComponent(audience)}/members${path}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch { throw new MailchimpError('MAILCHIMP_UNREACHABLE'); }
  let data: any = null;
  try { data = await response.json(); } catch { /* Deletions and some failures have no JSON. */ }
  return { status: response.status, title: String(data?.title ?? ''), data };
}
const memberId = (email: string) => createHash('md5').update(email.trim().toLowerCase()).digest('hex');
const failed = (status: number) => new MailchimpError(`MAILCHIMP_${status}`);

/** Adds or removes one person. Sending the same choice twice changes nothing. */
export async function sendNewsChoice(email: string, wants: boolean, firstName: string | null): Promise<void> {
  const put = (status: string) => request('PUT', `/${memberId(email)}`, {
    email_address: email, status_if_new: status, status, ...(wants && firstName ? { merge_fields: { FNAME: firstName } } : {}),
  });
  let answer = await put(wants ? 'subscribed' : 'unsubscribed');
  // Someone who unsubscribed in an email can only come back by confirming with Mailchimp, which "pending" asks for.
  if (wants && answer.status === 400 && /compliance state/i.test(answer.title)) answer = await put('pending');
  if (answer.status < 200 || answer.status > 299) throw failed(answer.status);
}
/** Removes the person for good. Already gone counts as done. */
export async function deleteFromMailchimp(email: string): Promise<void> {
  const { status } = await request('POST', `/${memberId(email)}/actions/delete-permanent`);
  if (status !== 404 && (status < 200 || status > 299)) throw failed(status);
}

const PAGE = 1000;
/** Everyone who is unsubscribed in Mailchimp and changed since this time. Used instead of events, which need a paid plan. */
export async function readUnsubscribed(since: Date): Promise<{ email: string; changedAt: Date }[]> {
  const people: { email: string; changedAt: Date }[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const { status, data } = await request('GET', `?${new URLSearchParams({ status: 'unsubscribed', since_last_changed: since.toISOString(), sort_field: 'last_changed', sort_dir: 'ASC',
      fields: 'members.email_address,members.last_changed', count: String(PAGE), offset: String(offset) })}`);
    if (status < 200 || status > 299) throw failed(status);
    if (!Array.isArray(data?.members)) throw new MailchimpError('MAILCHIMP_BAD_ANSWER');
    for (const member of data.members) {
      const changedAt = new Date(typeof member?.last_changed === 'string' ? member.last_changed : NaN);
      // Without a time we cannot tell whether the person has said yes again since, so it is left alone.
      if (typeof member?.email_address === 'string' && !Number.isNaN(changedAt.getTime())) people.push({ email: member.email_address, changedAt });
    }
    if (data.members.length < PAGE) return people;
  }
}

/** Checks `t=<seconds>,v1=<hex>` over the exact bytes received. */
export function validMailchimpSignature(header: unknown, rawBody: Buffer | undefined, now = Date.now()): boolean {
  const secret = config.MAILCHIMP?.WEBHOOK_SECRET;
  if (!secret || !rawBody || typeof header !== 'string') return false;
  const time = /(?:^|,)\s*t=(\d{1,12})(?:,|$)/.exec(header)?.[1], given = /(?:^|,)\s*v1=([0-9a-f]{64})(?:,|$)/i.exec(header)?.[1];
  if (!time || !given || Math.abs(now / 1000 - Number(time)) > 300) return false;
  const expected = createHmac('sha256', secret).update(`${time}.`).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(given, 'hex'));
}
