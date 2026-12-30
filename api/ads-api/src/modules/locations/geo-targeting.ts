import { BadRequestException } from '@nestjs/common';
import { LOCATION_TARGETING_UNAVAILABLE } from '../../contracts/api-error';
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

/** A refusal the owner can understand. The message is for logs and tests; the API replies with its own fixed sentence. */
export function locationTargetingUnavailable(message: string) {
  return new BadRequestException({ statusCode: 400, error: 'Bad Request', code: LOCATION_TARGETING_UNAVAILABLE, message });
}
