// ─────────────────────────────────────────────────────────────────────────────
// @crimfig/shared — Central Error Alert & Monitor Configuration (PLAN-0045)
//
// Single authoritative configuration module for platform error alert recipients,
// capture rules and suppression window durations.
// ─────────────────────────────────────────────────────────────────────────────

export const DEFAULT_ERROR_ALERT_RECIPIENTS = ['jed@crimfig.com'] as const;

export const DEFAULT_SUPPRESSION_WINDOW_MS = 30 * 60 * 1000; // 30 minutes
export const REFUSED_INPUT_SUPPRESSION_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours
export const MAX_OCCURRENCE_SAMPLES_PER_GROUP = 25;

export type ErrorMonitorEnvironment = 'production' | 'staging' | 'development' | 'test';

export interface ErrorMonitorRuntimeConfig {
  environment: ErrorMonitorEnvironment;
  captureEnabled: boolean;
  recipients: readonly string[];
  suppressionWindowMs: number;
  refusedInputWindowMs: number;
  maxSampledOccurrences: number;
  railwayProjectId?: string;
  railwayEnvironmentId?: string;
}

export function resolveErrorMonitorEnvironment(
  env: Record<string, string | undefined> = process.env,
): ErrorMonitorEnvironment {
  const raw = (env.RAILWAY_ENVIRONMENT_NAME || env.APP_ENV || env.NODE_ENV || 'development')
    .trim()
    .toLowerCase();
  if (raw === 'production' || raw === 'prod') return 'production';
  if (raw === 'staging' || raw === 'stage' || raw === 'dev') return 'staging';
  if (raw === 'test') return 'test';
  return 'development';
}

/**
 * Errors are always recorded on production and staging, and never in development or tests.
 * Whether emails are sent is a database setting that Auth reads (error_monitor_settings).
 */
export function resolveErrorMonitorConfig(
  env: Record<string, string | undefined> = process.env,
): ErrorMonitorRuntimeConfig {
  const environment = resolveErrorMonitorEnvironment(env);

  return Object.freeze({
    environment,
    captureEnabled: environment === 'production' || environment === 'staging',
    recipients: DEFAULT_ERROR_ALERT_RECIPIENTS,
    suppressionWindowMs: DEFAULT_SUPPRESSION_WINDOW_MS,
    refusedInputWindowMs: REFUSED_INPUT_SUPPRESSION_WINDOW_MS,
    maxSampledOccurrences: MAX_OCCURRENCE_SAMPLES_PER_GROUP,
    railwayProjectId: env.RAILWAY_PROJECT_ID?.trim() || undefined,
    railwayEnvironmentId: env.RAILWAY_ENVIRONMENT_ID?.trim() || undefined,
  });
}
