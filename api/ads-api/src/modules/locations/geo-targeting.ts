import { edgeProofConfigured } from '../delivery/edge-proof';

/** Whether delivery may read visitor geography from the trusted edge headers. */
export function trustsEdgeGeography(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.TRUST_PROXY_GEO || 'false').toLowerCase() === 'true';
}

/**
 * Location targeting is offered only when delivery can also read and prove a visitor's country.
 * Otherwise a targeted campaign could be paid for and approved, but never shown.
 */
export function geoTargetingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.GEO_TARGETING_ENABLED === 'true' && trustsEdgeGeography(env) && edgeProofConfigured(env);
}
