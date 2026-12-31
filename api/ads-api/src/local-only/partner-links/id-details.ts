import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { ServiceUnavailableException } from '@nestjs/common';

export const ID_TYPES = ['nin', 'passport', 'drivers_licence', 'voters_card'] as const;
export interface IdDetails { fullName: string; dateOfBirth: string; idType: (typeof ID_TYPES)[number]; idNumber: string }

type Use = 'details' | 'fingerprint' | 'report-key';
/** A separate key for each use, all made from one secret. */
function key(use: Use) {
  const secret = process.env.PARTNER_ID_KEY ?? '';
  if (!/^[a-f0-9]{64}$/i.test(secret)) throw new ServiceUnavailableException('Partner links are not set up.');
  return createHmac('sha256', Buffer.from(secret, 'hex')).update(`partner-id-${use}-v1`).digest();
}

/** Locked to one owner, so a value copied to another account or offer cannot be read. */
export function sealText(use: Use, owner: string, text: string): string {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key(use), iv).setAAD(Buffer.from(owner));
  const sealed = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString('base64');
}

export function openText(use: Use, owner: string, stored: string): string {
  const bytes = Buffer.from(stored, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key(use), bytes.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(owner));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
}

export const sealDetails = (userId: string, details: IdDetails) => sealText('details', userId, JSON.stringify(details));
export const openDetails = (userId: string, stored: string): IdDetails => JSON.parse(openText('details', userId, stored));

/** The same ID always gives the same code, however it was typed. The code cannot be turned back into the ID. */
export function idFingerprint({ idType, idNumber }: Pick<IdDetails, 'idType' | 'idNumber'>): string {
  return createHmac('sha256', key('fingerprint')).update(`${idType}:${idNumber.toUpperCase().replace(/[^A-Z0-9]/g, '')}`).digest('hex');
}
