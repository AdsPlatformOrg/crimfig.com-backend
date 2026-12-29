import {createHmac,timingSafeEqual} from 'crypto';
export interface ProviderBrokerRequest {path:string;method:'GET'|'POST';body?:unknown}
/** Fixed read-only operations for the evidence service. */
export type ProviderObservation = { kind: 'balance' } | { kind: 'verify'; reference: string } | { kind: 'transfers'; from: number; page: number };
/** No transfer, refund, bulk payout, arbitrary host or arbitrary header operation exists here. */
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
