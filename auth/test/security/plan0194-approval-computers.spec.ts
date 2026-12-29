import 'reflect-metadata';
import { generateKeyPairSync, randomUUID, sign } from 'crypto';
import { APPROVAL_COMPUTER_POLICY, computerKey, computerRequestMessage, financialKeyId, signComputerOrder, verifyComputerOrder, verifyComputerRequest } from '@crimfig/shared';
import { ApprovalComputersSchedule } from '../../../api/ads-api/src/modules/scheduling/approval-computers.schedule';
const { deviceKey } = require('../../../scripts/financial-reviewer-setup.cjs');

const pair = () => { const k = generateKeyPairSync('ed25519'); return { key: k.privateKey, private: k.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), public: k.publicKey.export({ type: 'spki', format: 'pem' }).toString(), der: k.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') }; };
describe('PLAN-0194 signed requests and orders', () => {
  const auth = pair(), laptop = pair(), { keyId } = computerKey(laptop.der), keys = { [financialKeyId(auth.public)]: auth.public }, now = 1_800_000_000_000;
  const input = (change = {}) => ({ kind: 'register' as const, requestId: 'r', keyId, publicKey: laptop.der, actorId: 'a', personId: 'pa', deciderId: 'b', deciderPersonId: 'pb', issuedAt: now, ...change });
  it('uses the same key id as the setup script', () => expect(deviceKey(laptop.der).keyId).toBe(keyId));
  it('accepts a request only with the right key, person and request', () => {
    const requestId = randomUUID(), signature = sign(null, computerRequestMessage(requestId, 'a', keyId), laptop.key).toString('base64url'), good = { requestId, userId: 'a', publicKey: laptop.der, signature };
    expect(verifyComputerRequest(good)).toBe(keyId);
    for (const change of [{ userId: 'b' }, { requestId: randomUUID() }, { publicKey: pair().der }, { publicKey: 'nonsense' }, { publicKey: `${laptop.der} ` }, { signature: 'x' }]) expect(verifyComputerRequest({ ...good, ...change })).toBeNull();
  });
  it('rejects a changed, late, future, untrusted or self-approved order', () => {
    const order = signComputerOrder(input(), auth.private); expect(verifyComputerOrder(order, keys, now)).toBe(true);
    for (const change of [{ actorId: 'x' }, { deciderId: 'x' }, { requestId: 'x' }, { publicKey: pair().der }, { kind: 'remove' as const }, { signature: 'A'.repeat(86) }]) expect(verifyComputerOrder({ ...order, ...change }, keys, now)).toBe(false);
    expect(verifyComputerOrder(order, keys, now + APPROVAL_COMPUTER_POLICY.orderLifetimeMs)).toBe(false); expect(verifyComputerOrder(order, keys, now - 60_000)).toBe(false); expect(verifyComputerOrder(order, {}, now)).toBe(false);
    for (const change of [{ deciderId: 'a' }, { deciderPersonId: 'pa' }]) expect(verifyComputerOrder(signComputerOrder(input(change), auth.private), keys, now)).toBe(false);
  });
  it('lets an owner remove their own computer, however late the job runs', () =>
    expect(verifyComputerOrder(signComputerOrder(input({ kind: 'remove', deciderId: 'a', deciderPersonId: 'pa' }), auth.private), keys, now + 90 * 86_400_000)).toBe(true));
});
describe('PLAN-0194 registration schedule', () => {
  const name = 'FINANCIAL_PROVISIONER_DATABASE_URL', before = process.env[name];
  class TestSchedule extends ApprovalComputersSchedule { created = 0; ticks = 0; closed = 0; fail = false; protected async create() { this.created++; if (this.fail) throw new Error('private detail'); return { tick: async () => { this.ticks++; }, close: async () => { this.closed++; } }; } }
  let schedule: TestSchedule, errors: string[];
  beforeEach(() => { process.env[name] = 'postgres://x@db/a'; schedule = new TestSchedule({}); errors = []; (schedule as any).logger = { error: (text: string) => errors.push(text) }; });
  afterEach(() => { if (before === undefined) delete process.env[name]; else process.env[name] = before; });
  it('is a NestJS cron job and stays off without its own login', async () => {
    expect(Reflect.getMetadata('SCHEDULE_CRON_OPTIONS', ApprovalComputersSchedule.prototype.run)?.cronTime).toBe('*/15 * * * * *'); delete process.env[name]; await schedule.run(); expect(schedule.created).toBe(0);
  });
  it('tries again after a failed start, says nothing private, and closes once', async () => {
    schedule.fail = true; await schedule.run(); expect(errors).toHaveLength(1); expect(errors[0]).not.toContain('private'); schedule.fail = false; await schedule.run(); await schedule.run(); expect(schedule.created).toBe(2); expect(schedule.ticks).toBe(2);
    await schedule.onModuleDestroy(); await schedule.run(); expect(schedule.closed).toBe(1); expect(schedule.ticks).toBe(2);
  });
});
