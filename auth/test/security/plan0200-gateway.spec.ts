import { PaystackProviderBroker } from '../../../shared/src/financial-security/provider-broker';
import { ProviderRefusedError } from '../../../shared/src/financial-security/paystack-adapter';
import { WebhooksService } from '../../../api/billing-api/src/modules/webhooks/webhooks.service';

describe('PLAN-0200 Paystack refunds', () => {
  const row = (change = {}) => ({ id: 5, amount: 700, currency: 'NGN', domain: 'test', status: 'pending', merchant_note: 'n', ...change });
  const broker = (status: number, body: any) => { const fetcher = jest.fn(async (..._: any[]) => new Response(JSON.stringify(body), { status })); return { fetcher, broker: new PaystackProviderBroker('sk_test_' + 'x'.repeat(24), fetcher as any) }; };
  const input = { reference: 'dep-1', amountKobo: 700, note: 'n' };
  test('one fixed request, and only an exact answer is accepted', async () => {
    const ok = broker(200, { status: true, data: row() }); expect(await ok.broker.refund(input)).toEqual({ id: '5', amountKobo: 700, status: 'pending' });
    const [url, init] = ok.fetcher.mock.calls[0]; expect(url).toBe('https://api.paystack.co/refund'); expect(init.redirect).toBe('error'); expect(JSON.parse(init.body)).toMatchObject({ transaction: 'dep-1', amount: 700, currency: 'NGN', merchant_note: 'n' });
    for (const change of [{ amount: 701 }, { currency: 'USD' }, { domain: 'live' }, { id: null }]) await expect(broker(200, { status: true, data: row(change) }).broker.refund(input)).rejects.toThrow('unconfirmed');
    for (const bad of [{ reference: '../x' }, { amountKobo: 0 }, { amountKobo: 1.5 }]) await expect(ok.broker.refund({ ...input, ...bad })).rejects.toThrow('Invalid'); expect(ok.fetcher).toHaveBeenCalledTimes(1);
  });
  test('only a clear refusal counts as refused; a timeout or server error stays unknown', async () => {
    await expect(broker(400, { status: false, message: 'no' }).broker.refund(input)).rejects.toBeInstanceOf(ProviderRefusedError);
    for (const status of [408, 409, 429, 500, 503]) await expect(broker(status, { status: false }).broker.refund(input)).rejects.not.toBeInstanceOf(ProviderRefusedError);
  });
  test('a lookup matches our own note, and two matches need a person', async () => {
    expect(await broker(200, { status: true, data: [row({ merchant_note: 'other' }), row()] }).broker.findRefund('n', Date.now())).toMatchObject({ id: '5' }); expect(await broker(200, { status: true, data: [] }).broker.findRefund('n', Date.now())).toBeNull();
    await expect(broker(200, { status: true, data: [row(), row({ id: 6 })] }).broker.findRefund('n', Date.now())).rejects.toThrow('reconciliation');
  });
  test('the general provider route cannot reach refunds', async () => { const b = broker(200, { status: true, data: row() }); await expect((b.broker as any).call({ path: '/refund', method: 'POST', body: '{}' })).rejects.toThrow(); expect(b.fetcher).not.toHaveBeenCalled(); });
});
describe('PLAN-0200 Paystack notices', () => {
  const send = (event: object, parts: { holds?: any; returns?: any } = {}, signed = true) => new WebhooksService({} as any, { verifyWebhookSignature: () => signed, paymentDomain: () => 'test' } as any, {} as any, {} as any, undefined, parts.holds, parts.returns).handlePaystackWebhook(JSON.stringify(event), 'x');
  test.each(['charge.dispute.create', 'charge.dispute.remind', 'charge.dispute.resolve'])('%s reaches the hold only when signed, and a failure asks Paystack to send it again', async event => {
    const holds = { dispute: jest.fn(async () => undefined) }, body = { event, data: { id: 1 } }; await expect(send(body, { holds })).resolves.toEqual({ status: 'success' }); expect(holds.dispute).toHaveBeenCalledWith(body);
    await expect(send(body, { holds }, false)).rejects.toThrow(); expect(holds.dispute).toHaveBeenCalledTimes(1); holds.dispute.mockRejectedValueOnce(new Error('db')); await expect(send(body, { holds })).rejects.toThrow(); await expect(send(body)).rejects.toMatchObject({ status: 503 });
  });
  test('a refund notice only starts a lookup', async () => { const returns = { noticed: jest.fn(async () => undefined) }; for (const event of ['refund.processed', 'refund.failed']) await send({ event, data: { transaction_reference: 'dep-1' } }, { returns }); expect(returns.noticed.mock.calls).toEqual([['dep-1'], ['dep-1']]); });
});
