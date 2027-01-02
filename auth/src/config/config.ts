import { publicAppOrigin, authIssuer } from '@crimfig/shared';
/**
 * Crimfig Auth API — Typed Configuration
 *
 * RULE: process.env is ONLY read here. All other code imports from this file.
 * NEVER use process.env directly in services, controllers, or guards.
 */

const required = (key: string): string => {
  const value = process.env[key];
  if (!value) throw new Error(`[config] Missing required environment variable: ${key}`);
  return value;
};

export const config = {
  SUPPORT: { OUTBOX_WORKER_ENABLED: process.env.SUPPORT_OUTBOX_WORKER_ENABLED ? process.env.SUPPORT_OUTBOX_WORKER_ENABLED === 'true' : process.env.NODE_ENV !== 'test' },
  /** PLAN-0173. Off: requests and reviews work, but no account is ever deleted. */
  ACCOUNT_DELETION_ENABLED: process.env.ACCOUNT_DELETION_ENABLED === 'true',
  FINANCIAL_AUTH: {
    AUTHORITY_PUBLIC_KEYS: process.env.FINANCIAL_AUTHORITY_PUBLIC_KEYS || '{}',
    SIGNING_PRIVATE_KEY: process.env.FINANCIAL_AUTH_SIGNING_PRIVATE_KEY,
    AUTHORITY_URL: process.env.FINANCIAL_AUTHORITY_URL,
  },
  NODE_ENV: (process.env.NODE_ENV ?? 'development') as 'development' | 'test' | 'staging' | 'production',
  PORT: Number(process.env.PORT ?? 4000),

  DB: {
    HOST: required('DB_HOST'),
    PORT: Number(process.env.DB_PORT ?? 5432),
    NAME: required('DB_NAME'),
    USER: required('DB_USER'),
    PASSWORD: required('DB_PASSWORD'),
    SSL: process.env.DB_SSL === 'true',
  },

  JWT: {
    ACCESS_SECRET: required('JWT_ACCESS_SECRET'),
    REFRESH_SECRET: required('JWT_REFRESH_SECRET'),
    ACCESS_EXPIRES_IN: process.env.JWT_ACCESS_EXPIRES_IN ?? '15m',
    REFRESH_EXPIRES_IN: process.env.JWT_REFRESH_EXPIRES_IN ?? '30d',
    REFRESH_EXPIRES_DAYS: Number(process.env.JWT_REFRESH_EXPIRES_DAYS ?? 30),
    MFA_CHALLENGE_EXPIRES_IN: process.env.JWT_MFA_CHALLENGE_EXPIRES_IN ?? '5m',
  },

  OAUTH: {
    ISSUER: authIssuer(),
    AUTH_CODE_EXPIRES_SECONDS: Number(process.env.OAUTH_AUTH_CODE_EXPIRES_SECONDS ?? 300),
  },

  SECURITY: {
    PASSWORD_RESET_EXPIRES_IN: process.env.PASSWORD_RESET_EXPIRES_IN ?? '15m',
    ORG_INVITE_EXPIRES_IN: process.env.ORG_INVITE_EXPIRES_IN ?? '7d',
    COOKIE_DOMAIN: process.env.COOKIE_DOMAIN || undefined,
  },

  DEFAULTS: {
    COUNTRY: process.env.DEFAULT_COUNTRY ?? 'NG',
    LOCALE: process.env.DEFAULT_LOCALE ?? 'en',
  },

  REDIS: {
    URL: required('REDIS_URL'),
  },

  EMAIL: {
    BREVO_API_KEY: required('BREVO_API_KEY'),
    FROM: process.env.EMAIL_FROM ?? 'noreply@crimfig.com',
    FROM_NAME: process.env.EMAIL_FROM_NAME ?? 'CrimFig',
  },

  /** PLAN-0233. Nothing is sent to Mailchimp until both the key and the audience are set. */
  MAILCHIMP: {
    API_KEY: process.env.MAILCHIMP_API_KEY || undefined,
    AUDIENCE_ID: process.env.MAILCHIMP_AUDIENCE_ID || undefined,
    WEBHOOK_SECRET: process.env.MAILCHIMP_WEBHOOK_SECRET || undefined,
    /** For the first live check: only this address is sent. Remove it to open sending to everyone. */
    ONLY_EMAIL: process.env.MAILCHIMP_ONLY_EMAIL?.trim().toLowerCase() || undefined,
  },

  ENCRYPTION: {
    KEY: required('ENCRYPTION_KEY'),
  },

  APP: {
    AUTH_WEB_URL: publicAppOrigin('auth', process.env.AUTH_WEB_URL),
    ADS_WEB_URL: publicAppOrigin('ads', process.env.ADS_WEB_URL),

  },

  IS_PRODUCTION: process.env.NODE_ENV === 'production',
  IS_DEVELOPMENT: process.env.NODE_ENV === 'development',
} as const;

export type Config = typeof config;
