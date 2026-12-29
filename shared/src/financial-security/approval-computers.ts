import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'crypto';
import { financialKeyId } from './private-transport';

/** PLAN-0194. Requests and signed orders for computers that can approve withdrawals. */
export const APPROVAL_COMPUTER_POLICY = { requestLifetimeMs: 3 * 24 * 60 * 60 * 1000, orderLifetimeMs: 24 * 60 * 60 * 1000, maxWrongEndings: 5, keyEndingLength: 8,
  /** The job runs every 15 seconds. After this long without it, new requests and approvals stop. */
  jobSilentMs: 5 * 60 * 1000, requestsPerDay: 5 } as const;

/** The browser, the setup script and the database all use this same id. */
export function computerKey(publicKey: string): { keyId: string; pem: string } {
  if (typeof publicKey !== 'string' || !publicKey || publicKey.length > 200) throw new Error('Invalid computer key');
  const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Invalid computer key');
  const der = key.export({ type: 'spki', format: 'der' });
  if (der.toString('base64') !== publicKey) throw new Error('Invalid computer key');
  return { keyId: `device-${createHash('sha256').update(der).digest('hex').slice(0, 32)}`, pem: key.export({ type: 'spki', format: 'pem' }).toString() };
}
export const computerRequestMessage = (requestId: string, userId: string, keyId: string) =>
  Buffer.from(JSON.stringify(['approval-computer-request-v1', requestId, userId, keyId]));
/** Proves that the browser asking holds the private half of the key. Returns the key id, or null. */
export function verifyComputerRequest(input: { requestId: string; userId: string; publicKey: string; signature: string }): string | null {
  try {
    const { keyId, pem } = computerKey(input.publicKey);
    return /^[A-Za-z0-9_-]{86}$/.test(input.signature)
      && verify(null, computerRequestMessage(input.requestId, input.userId, keyId), createPublicKey(pem), Buffer.from(input.signature, 'base64url')) ? keyId : null;
  } catch { return null; }
}

/** Auth signs this after it accepts an authenticator code. It names its own type, so it can never stand in for a withdrawal proof. */
export interface ComputerOrder {
  version: 1; signer: string; kind: 'register' | 'remove'; requestId: string; keyId: string; publicKey: string;
  actorId: string; personId: string; deciderId: string; deciderPersonId: string; issuedAt: number; expiresAt: number; signature: string;
}
const orderMessage = (o: ComputerOrder) => Buffer.from(JSON.stringify(['approval-computer-order-v1', o.version, o.signer, o.kind, o.requestId, o.keyId, o.publicKey,
  o.actorId, o.personId, o.deciderId, o.deciderPersonId, o.issuedAt, o.expiresAt]));
export function signComputerOrder(input: Omit<ComputerOrder, 'version' | 'signer' | 'expiresAt' | 'signature'>, privateKey: string): ComputerOrder {
  const order: ComputerOrder = { ...input, version: 1, signer: financialKeyId(privateKey), expiresAt: input.issuedAt + APPROVAL_COMPUTER_POLICY.orderLifetimeMs, signature: '' };
  order.signature = sign(null, orderMessage(order), createPrivateKey(privateKey)).toString('base64url');
  return order;
}
/** An old approval cannot register a computer. A removal has no time limit, because removing access is always safe. */
export function verifyComputerOrder(o: ComputerOrder, keys: Readonly<Record<string, string>>, now: number): boolean {
  try {
    if (o.version !== 1 || !['register', 'remove'].includes(o.kind) || !Object.prototype.hasOwnProperty.call(keys, o.signer) || !/^[A-Za-z0-9_-]{86}$/.test(o.signature)
      || [o.requestId, o.actorId, o.personId, o.deciderId, o.deciderPersonId].some(v => typeof v !== 'string' || !v)
      || !Number.isSafeInteger(o.issuedAt) || o.issuedAt > now + 30_000 || o.expiresAt !== o.issuedAt + APPROVAL_COMPUTER_POLICY.orderLifetimeMs
      || computerKey(o.publicKey).keyId !== o.keyId) return false;
    if (o.kind === 'register' && (o.expiresAt <= now || o.actorId === o.deciderId || o.personId === o.deciderPersonId)) return false;
    const key = createPublicKey(keys[o.signer]);
    return key.asymmetricKeyType === 'ed25519' && verify(null, orderMessage(o), key, Buffer.from(o.signature, 'base64url'));
  } catch { return false; }
}
