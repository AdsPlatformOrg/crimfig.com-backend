import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * PLAN-0199: proof that a request came through Crimfig's Cloudflare zone.
 *
 * The Ads API also answers on its public Railway address, where a caller can
 * send any cf-* header. Cloudflare sets this header on every ad request,
 * replacing a copy sent by the visitor. Never log its value.
 */
export const EDGE_PROOF_HEADER = 'x-crimfig-edge-proof';
const MIN_SECRET_LENGTH = 32;

/** The current secret, plus the previous one while it is being changed. Short values count as not set. */
function edgeSecrets(env: NodeJS.ProcessEnv): string[] {
  return [env.CLOUDFLARE_EDGE_SECRET, env.CLOUDFLARE_EDGE_SECRET_PREVIOUS]
    .map((value) => value?.trim() ?? '')
    .filter((value) => value.length >= MIN_SECRET_LENGTH);
}

export function edgeProofConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return edgeSecrets(env).length > 0;
}

export function hasEdgeProof(
  req: { headers: Record<string, string | string[] | undefined> },
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const sent = req.headers[EDGE_PROOF_HEADER];
  if (typeof sent !== 'string' || !sent) return false;
  // Equal-length digests let every value be compared in constant time.
  const digest = (value: string) => createHash('sha256').update(value).digest();
  const actual = digest(sent);
  return edgeSecrets(env)
    .map((secret) => timingSafeEqual(actual, digest(secret)))
    .some(Boolean);
}
