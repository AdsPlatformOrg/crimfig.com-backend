import 'reflect-metadata';
import { AdsOperationsController } from '../../../api/ads-api/src/modules/ads-operations/ads-operations.controller';

describe('PLAN0186 staff ownership check', () => {
  test('returns the saved server time of the check, not the viewer clock', async () => {
    const at = new Date('2026-12-28T23:30:05Z');
    const controller = Object.create(AdsOperationsController.prototype);
    controller.verification = { retestWebsite: async () => ({ isVerified: false, status: 'failed', errorMessage: 'Not found', website: { lastVerificationAttemptAt: at, verificationToken: 'private' } }) };
    expect(await controller.retestOwnership({ user: { sub: 'staff' } }, 'site', { method: 'dns_txt' }))
      .toEqual({ status: 'success', data: { isVerified: false, status: 'failed', errorMessage: 'Not found', checkedAt: at } });
  });
});
