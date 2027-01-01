import {createHmac,timingSafeEqual} from 'crypto';
import { clearlyRefused, ProviderRefusedError } from './paystack-adapter';
export interface ProviderBrokerRequest {path:string;method:'GET'|'POST';body?:unknown}
/** Fixed read-only operations for the evidence service. */
export type ProviderObservation = { kind: 'balance' } | { kind: 'verify'; reference: string } | { kind: 'transfers'; from: number; page: number };
export interface ProviderRefund { id: string; amountKobo: number; status: string }
/** No transfer, bulk payout, arbitrary host or arbitrary header operation exists here. Refunds are only for the card return executor: `call` cannot reach them. */
export class PaystackProviderBroker {
  constructor(private readonly secret:string,private readonly request:typeof fetch=fetch){
    if(!/^sk_(test|live)_/.test(secret))throw new Error('Provider broker credentials unavailable');
  }
  domain():'test'|'live'{return this.secret.startsWith('sk_live_')?'live':'test';}
  verifyWebhook(rawBase64:string,signature:string):boolean{
    if(typeof rawBase64!=='string'||rawBase64.length>180000||!/^[a-f0-9]{128}$/i.test(signature))return false;
    const actual=createHmac('sha512',this.secret).update(Buffer.from(rawBase64,'base64')).digest();
    return timingSafeEqual(actual,Buffer.from(signature,'hex'));
  }
  async observe(input: ProviderObservation): Promise<unknown> {
    let path: string;
    if (input?.kind === 'balance') path = '/balance';
    else if (input?.kind === 'verify' && /^wd_[a-f0-9]{40}$/.test(input.reference)) path = `/transfer/verify/${input.reference}`;
    else if (input?.kind === 'transfers' && Number.isSafeInteger(input.from) && input.from > 0 && Number.isSafeInteger(input.page) && input.page >= 1 && input.page <= 20) {
      path = `/transfer?perPage=100&page=${input.page}&from=${encodeURIComponent(new Date(input.from).toISOString())}`;
    } else throw new Error('Provider observation denied');
    const response = await this.request(`https://api.paystack.co${path}`, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { Authorization: `Bearer ${this.secret}` } });
    const body: any = await response.json();
    // Only Paystack's own "this transfer does not exist". Any other failure stays an error.
    if (input.kind === 'verify' && body?.status === false && (response.status === 404 || (response.status === 400
      && (body.code === 'transfer_not_found' || /^transfer (reference )?not found\.?$/i.test(String(body.message)))))) return { missing: true };
    if (!response.ok || body?.status !== true) throw new Error('Provider observation unavailable');
    // Return only what reconciliation needs; customer and bank details stay inside the gateway.
    const transfer = (row: any) => ({ reference: row?.reference, amount: row?.amount, currency: row?.currency, domain: row?.domain, status: row?.status,
      transfer_code: row?.transfer_code, recipient: { recipient_code: row?.recipient?.recipient_code } });
    if (input.kind === 'balance') return { balances: (Array.isArray(body.data) ? body.data : []).map((b: any) => ({ currency: b?.currency, balance: b?.balance })) };
    if (input.kind === 'verify') return transfer(body.data);
    if (!Array.isArray(body.data)) throw new Error('Provider observation unavailable');
    return { transfers: body.data.map(transfer), total: body.meta?.total };
  }
  private refundOf(data: any): ProviderRefund {
    if (!data || !Number.isSafeInteger(data.id) || data.id <= 0 || !Number.isSafeInteger(data.amount) || data.amount <= 0 || data.currency !== 'NGN' || data.domain !== this.domain() || typeof data.status !== 'string') throw new Error('Provider refund unconfirmed');
    return { id: String(data.id), amountKobo: data.amount, status: data.status };
  }
  private async refunds(path: string, body?: object) {
    const response = await this.request(`https://api.paystack.co/refund${path}`, { method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { Authorization: `Bearer ${this.secret}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const answer: any = await response.json();
    if (body && clearlyRefused(response.status, answer)) throw new ProviderRefusedError('Provider refused the refund');
    if (!response.ok || answer?.status !== true) throw new Error('Provider refund unconfirmed');
    return answer;
  }
  /** Part of one payment, back to the card that made it. The note names our own record, so a lost answer can be found again. */
  async refund(input: { reference: string; amountKobo: number; note: string }): Promise<ProviderRefund> {
    if (!/^[a-zA-Z0-9._=-]{1,200}$/.test(input.reference) || !Number.isSafeInteger(input.amountKobo) || input.amountKobo <= 0) throw new Error('Invalid refund');
    const refund = this.refundOf((await this.refunds('', { transaction: input.reference, amount: input.amountKobo, currency: 'NGN', customer_note: 'CrimFig card return', merchant_note: input.note })).data);
    if (refund.amountKobo !== input.amountKobo) throw new Error('Provider refund unconfirmed');
    return refund;
  }
  async readRefund(id: string): Promise<ProviderRefund> {
    if (!/^\d{1,20}$/.test(id)) throw new Error('Invalid refund');
    const refund = this.refundOf((await this.refunds(`/${id}`)).data);
    if (refund.id !== id) throw new Error('Provider refund unconfirmed');
    return refund;
  }
  /** Null means it is not in Paystack's list. That is not proof that it was refused. */
  async findRefund(note: string, since: number): Promise<ProviderRefund | null> {
    for (let page = 1; page <= 20; page++) {
      const { data } = await this.refunds(`?perPage=100&page=${page}&from=${encodeURIComponent(new Date(since - 60 * 60_000).toISOString())}`);
      if (!Array.isArray(data)) throw new Error('Provider refund list unavailable');
      const found = data.filter((row: any) => row?.merchant_note === note);
      if (found.length > 1) throw new Error('Provider refund requires reconciliation');
      if (found.length) return this.refundOf(found[0]);
      if (data.length < 100) return null;
    }
    throw new Error('Provider refund list incomplete');
  }
  async call(input:ProviderBrokerRequest):Promise<{status:number;body:unknown}>{
    const allowed=input.method==='GET'
      ? /^\/(transaction\/verify\/[A-Za-z0-9_-]+|transfer\/verify\/[A-Za-z0-9_-]+|bank\?country=nigeria&perPage=100|bank\/resolve\?account_number=\d{10}&bank_code=\d{1,10})$/.test(input.path)
      : input.method==='POST'&&['/transaction/initialize','/transaction/charge_authorization','/customer/deactivate_authorization','/transferrecipient'].includes(input.path);
    if(!allowed)throw new Error('Provider broker operation denied');
    const response=await this.request(`https://api.paystack.co${input.path}`,{method:input.method,redirect:'error',signal:AbortSignal.timeout(10000),
      headers:{Authorization:`Bearer ${this.secret}`,'Content-Type':'application/json'},...(input.method==='POST'?{body:JSON.stringify(input.body)}:{})});
    const body = await response.json();
    if (input.path === '/bank?country=nigeria&perPage=100' && body && typeof body === 'object' && 'data' in body && Array.isArray(body.data)) {
      return { status: response.status, body: { status: 'status' in body ? body.status : undefined, data: body.data.map((bank: any) => ({
        name: bank?.name, code: bank?.code, slug: bank?.slug, id: bank?.id,
      })) } };
    }
    return {status:response.status,body};
  }
}
