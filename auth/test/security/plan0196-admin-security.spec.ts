import 'reflect-metadata';
import { AdminSecurityController, realDate } from '../../../api/billing-api/src/modules/withdrawals/admin-security.controller';

describe('PLAN-0196 security routes', () => {
  const security = { status: jest.fn(async () => ({})), notifications: jest.fn(async () => ({})), markRead: jest.fn(async () => undefined) };
  const calls = (roles: string[], sub?: string) => {
    const controller = new AdminSecurityController({ rolesFor: async () => roles } as any, security as any), req = { user: sub ? { sub } : undefined };
    return [() => controller.status(req), () => controller.notifications(req, {}), () => controller.read(req, { upTo: '2026-12-30T10:00:00.000Z' })];
  };
  beforeEach(() => jest.clearAllMocks());

  it.each([['signed-out visitors', ['super_admin'], undefined], ['members', [], 'a'], ['other staff', ['ads_admin', 'ads_finance', 'ads_support'], 'a']])('give nothing to %s', async (_who, roles, sub) => {
    for (const call of calls(roles as string[], sub as string | undefined)) await expect(call()).rejects.toThrow('Platform administrator access required');
    for (const work of Object.values(security)) expect(work).not.toHaveBeenCalled();
  });
  it('answer a Billing Platform Admin', async () => { for (const call of calls(['super_admin'], 'a')) await expect(call()).resolves.toMatchObject({ status: 'success' }); });
  it('refuse a date that does not exist', () => {
    expect(realDate('2026-12-30T10:00:00.123456Z')).toBe('2026-12-30T10:00:00.123456Z');
    for (const bad of ['2026-02-30T10:00:00.000Z', '2026-13-01T10:00:00.000Z', '2026-12-30T25:00:00.000Z']) expect(() => realDate(bad)).toThrow('real date');
  });
});
