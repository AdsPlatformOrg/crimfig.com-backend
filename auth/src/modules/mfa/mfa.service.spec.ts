jest.mock('otplib', () => ({ verifySync: jest.fn(), generateSecret: jest.fn(), generateURI: jest.fn() }));
jest.mock('../../config/config', () => ({ config: { ENCRYPTION: { KEY: '0'.repeat(64) } } }));
jest.mock('./mfa.policy', () => ({ ...jest.requireActual('./mfa.policy'), isAdministratorAnywhere: jest.fn() }));

import { ForbiddenException } from '@nestjs/common';
import { MfaService } from './mfa.service';
import { isAdministratorAnywhere } from './mfa.policy';

// Sign-in, limits, single use and resets run against real PostgreSQL in plan0187-mfa-postgres.spec.ts.
describe('MfaService setup rule (PLAN-0188)', () => {
  const admin = isAdministratorAnywhere as jest.Mock;
  it('refuses setup for anyone who is not a platform administrator, before any write', async () => {
    admin.mockResolvedValue(false); const db = { transaction: jest.fn(), insert: jest.fn(), update: jest.fn() }, service = new MfaService(db as any, {} as any);
    await expect(service.initiateTotpEnrollment('usr_1', 'user@crimfig.com', 'secret')).rejects.toThrow(ForbiddenException);
    await expect(service.confirmTotpEnrollment('usr_1', '123456')).rejects.toThrow(ForbiddenException);
    for (const write of Object.values(db)) expect(write).not.toHaveBeenCalled();
  });
  it.each([true, false])('offers setup only to administrators (%s) and keeps account status fields', async allowed => {
    admin.mockResolvedValue(allowed);
    const db = { query: { mfaDevices: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) } } };
    await expect(new MfaService(db as any, {} as any).getMfaStatus('usr_1')).resolves.toEqual({
      mfaEnabled: false, totpConfigured: false, backupCodesRemaining: 0, enrollmentAvailable: allowed, approvalsFrom: null, adminActionsFrom: null });
  });
});
