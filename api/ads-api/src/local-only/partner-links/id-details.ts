import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { ServiceUnavailableException } from '@nestjs/common';

export const ID_TYPES = ['nin', 'passport', 'drivers_licence', 'voters_card'] as const;
export interface IdDetails { fullName: string; dateOfBirth: string; idType: (typeof ID_TYPES)[number]; idNumber: string }

/** Separate keys for reading details and for comparing IDs, both made from one secret. */
function key(use: 'details' | 'fingerprint') {
  const secret = process.env.PARTNER_ID_KEY ?? '';
  if (!/^[a-f0-9]{64}$/i.test(secret)) throw new ServiceUnavailableException('ID checks are not set up.');
  return createHmac('sha256', Buffer.from(secret, 'hex')).update(`partner-id-${use}-v1`).digest();
}

/** Locked to one account, so details copied to another account cannot be read. */
export function sealDetails(userId: string, details: IdDetails): string {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key('details'), iv).setAAD(Buffer.from(userId));
  const sealed = Buffer.concat([cipher.update(JSON.stringify(details), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString('base64');
}

export function openDetails(userId: string, stored: string): IdDetails {
  const bytes = Buffer.from(stored, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key('details'), bytes.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(userId));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8'));
}

/** The same ID always gives the same code, however it was typed. The code cannot be turned back into the ID. */
export function idFingerprint({ idType, idNumber }: Pick<IdDetails, 'idType' | 'idNumber'>): string {
  return createHmac('sha256', key('fingerprint')).update(`${idType}:${idNumber.toUpperCase().replace(/[^A-Z0-9]/g, '')}`).digest('hex');
}
