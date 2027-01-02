// ─────────────────────────────────────────────────────────────────────────────
// @crimfig/shared — Public API
//
// All other backend services import from '@crimfig/shared', not from
// individual subpaths. This barrel keeps the public surface clean.
// ─────────────────────────────────────────────────────────────────────────────

// Types
export type {
  JwtPayload,
  AuthenticatedUser,
  OrgMembership,
  OrgRole,
  AppConsentRecord,
  MfaDeviceType,
  PaginationMeta,
  PaginatedResponse,
  ApiSuccessResponse,
  ApiErrorResponse,
} from './types';

// DTOs
export {
  LoginDto,
  RegisterDto,
  RefreshTokenDto,
  MfaChallengeDto,
  TokenPairResponseDto,
  PaginationQueryDto,
  CreateOrganizationDto,
} from './dto';

// Guards
export {
  CrimfigAuthGuard,
  RolesGuard,
  AppConsentGuard,
  Roles,
  RequireAppConsent,
  ROLES_KEY,
  REQUIRE_CONSENT_KEY,
} from './guards';

// Decorators
export {
  CurrentUser,
  Public,
  ApiVersion,
  IS_PUBLIC_KEY,
  API_VERSION_KEY,
} from './decorators';

// Logger
export { CrimfigLogger } from './logger';
export type { LogLevel, LogEntry } from './logger';

// Default-deny first-party dashboard authentication (not publisher ad delivery).
export { AccessTokenGuard, DashboardAuthModule } from './security/access-token.guard';
export { dashboardOrigins, validateDashboardOrigins } from './security/dashboard-origins';

// Platform Error Monitor & Alerting (PLAN-0045)
export {
  DEFAULT_ERROR_ALERT_RECIPIENTS,
  DEFAULT_SUPPRESSION_WINDOW_MS,
  REFUSED_INPUT_SUPPRESSION_WINDOW_MS,
  MAX_OCCURRENCE_SAMPLES_PER_GROUP,
  resolveErrorAlertRecipients,
  resolveErrorMonitorEnvironment,
  resolveErrorMonitorConfig,
} from './monitoring/error-alert.config';
export type {
  ErrorMonitorEnvironment,
  ErrorMonitorRuntimeConfig,
} from './monitoring/error-alert.config';
export {
  FINANCIAL_OPERATION_KEY,
  FinancialOperation,
  ALLOWLISTED_ERROR_SERVICES,
  classifyErrorEmailEligibility,
  normalizeErrorRoute,
  sanitizeMonitorString,
  sanitizeMonitorContext,
  resolveSafeCategoryAndSummary,
  computeErrorFingerprint,
  buildRailwayLogUrl,
  escapeHtml,
  ensureRequestId,
  redactAndSanitizeErrorEvent,
} from './monitoring/error-monitor.contract';
export type {
  FinancialOperationCategory,
  FinancialOperationMetadata,
  ErrorSourceType,
  EmailEligibility,
  EmailExclusionReason,
  NotificationDeliveryState,
  EmailEligibilityDecision,
  RawErrorCaptureInput,
  SanitizedErrorMonitorEvent,
  AllowlistedErrorService,
} from './monitoring/error-monitor.contract';
export { ErrorMonitorCaptureInterceptor } from './monitoring/error-monitor.interceptor';
export type { ErrorMonitorSink } from './monitoring/error-monitor.interceptor';
export {HttpErrorMonitorSink} from './monitoring/error-monitor.http-sink';
export {DurableErrorMonitorSink} from './monitoring/error-monitor.durable-sink';
export {errorMonitorBoundary,ErrorMonitorMetadataGuard} from './monitoring/error-monitor.boundary';
export * from './ad-authority-policy';

export * from './ad-evidence-journal';
export { FINANCIAL_SECURITY_POLICY, withdrawalReleased, payoutRange } from './financial-security/policy.config';
export * from './financial-security/authorization';
export * from './financial-security/proof-issuer';
export * from './financial-security/challenge-proposal';
export * from './financial-security/private-transport';
export * from './financial-security/approval-computers';
export * from './financial-security/private-api';
export * from './financial-security/postgres-authority';
export * from './financial-security/executor';
export * from './financial-security/paystack-adapter';
export * from './financial-security/provider-approval';
export * from './financial-security/provider-broker';
export * from './financial-security/card-returns';
export * from './financial-security/risk-observations';
export * from './financial-security/collector';
export * from './financial-security/evidence';
export * from './financial-security/alerts';
export * from './financial-security/alert-monitor';
export * from './financial-security/urgent-email';
export * from './financial-security/notices';
export * from './financial-security/admin-actions';
export * from './financial-security/incident-operations';
export * from './financial-security/security-log';
export * from './money-actions';

export * from './monitoring/request-diagnostics';

export * from './config/public-origins';
export {
  isApiDocsEnabled,
  resolveApiEnvironment,
  registerApiWelcomeRoute,
  applyOpenApiAuthRequirements,
} from './http/api-surface';
export type { ApiWelcomeOptions, OpenApiAuthOptions } from './http/api-surface';

// Lock for unreleased features (PLAN-0217)
export { isLocalDatabase, localOnlyLock } from './config/local-only';
export { isStagingEnvironment, stagingOnlyLock } from './config/staging-only';

// Which ad types are open (PLAN-0230)
export { adTypeOpen, openAdTypes } from './config/ad-types';
export { TEXT_AD_RULES, adSiteName, cleanAdText, countLetters } from './config/text-ads';
export type { AdCreativeType } from './config/ad-types';
