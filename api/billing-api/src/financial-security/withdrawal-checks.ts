/** Withdrawal checks with their own limited database logins. They record facts, send alerts and can freeze. They cannot approve or send a withdrawal.
 * The Ads API runs them on its NestJS schedule, so Billing, which asks for payouts, does not also vouch for them. */
import { createPrivateKey } from 'crypto';
import { Pool } from 'pg';
import { BrevoUrgentEmailTransport, financialKeyId, FinancialAlertMonitor, FinancialEvidenceService, FinancialNoticeWorker, PostgresFinancialAuthority } from '@crimfig/shared';
import { GatewayEvidenceProvider, PostgresEvidenceSource } from './evidence-source';
import { assertLimitedRole, requiredSetting } from './worker-runtime';

const WRITE = 'INSERT,UPDATE,DELETE,TRUNCATE';
export interface WithdrawalChecks { evidence(): Promise<unknown>; alerts(): Promise<unknown>; notices(): Promise<unknown>; close(): Promise<unknown> }
export async function createWithdrawalChecks(): Promise<WithdrawalChecks> {
  const environment = requiredSetting('FINANCIAL_PROVIDER_ENVIRONMENT');
  if (environment !== 'test' && environment !== 'live') throw new Error('Invalid provider environment');
  const authorityUrl = new URL(requiredSetting('FINANCIAL_AUTHORITY_DATABASE_URL')), sourceUrl = new URL(requiredSetting('FINANCIAL_READ_MODEL_DATABASE_URL'));
  if (authorityUrl.host === sourceUrl.host && (authorityUrl.pathname === sourceUrl.pathname || authorityUrl.username === sourceUrl.username)) throw new Error('Separate authority database and runtime identities are required');
  const gateway = new URL(requiredSetting('FINANCIAL_AUTHORITY_URL'));
  if (gateway.protocol !== 'https:' || gateway.username || gateway.password || gateway.search || gateway.hash || gateway.pathname !== '/') throw new Error('Invalid gateway address');
  // These checks have their own key. The gateway gives it the read-only "evidence" role.
  const privateKey = requiredSetting('BILLING_FINANCIAL_WORKLOAD_PRIVATE_KEY'), keys = JSON.parse(requiredSetting('FINANCIAL_AUTHORITY_PUBLIC_KEYS'));
  if (createPrivateKey(privateKey).asymmetricKeyType !== 'ed25519' || !keys || Array.isArray(keys) || !Object.keys(keys).length) throw new Error('Valid trust keys are required');
  const transport = new BrevoUrgentEmailTransport(requiredSetting('BREVO_API_KEY'), requiredSetting('EMAIL_FROM'));
  const pool = (url: URL, statement_timeout: number) => new Pool({ connectionString: url.toString(), max: 3, statement_timeout, connectionTimeoutMillis: 3000 });
  // Alerts keep their own connections, so a stuck check cannot delay a warning.
  const authority = pool(authorityUrl, 5000), alerts = pool(authorityUrl, 5000), sourcePool = pool(sourceUrl, 3000);
  const close = () => Promise.allSettled([authority.end(), alerts.end(), sourcePool.end()]);
  try {
    await assertLimitedRole(authority, ['intents', 'used_nonces', 'admin_devices', 'admin_action_receipts', 'workload_nonces'].map(t => [`financial_authority.${t}`, WRITE] as const));
    await assertLimitedRole(sourcePool, ['users', 'auth_financial_identities', 'platform_user_role_grants', 'billing_wallets', 'billing_transactions', 'billing_provider_events', 'billing_bank_accounts', 'billing_exchange_rates', 'billing_withdrawal_holds'].map(t => [t, WRITE] as const));
    const source = new PostgresEvidenceSource(sourcePool);
    const evidence = new FinancialEvidenceService(authority, new PostgresFinancialAuthority(authority), source,
      new GatewayEvidenceProvider(gateway.origin, financialKeyId(privateKey), privateKey, keys, environment), environment);
    const monitor = new FinancialAlertMonitor(alerts, new PostgresFinancialAuthority(alerts), transport, environment);
    const notices = new FinancialNoticeWorker(alerts, transport, id => source.emailOf(id), environment);
    return { evidence: () => evidence.tick(), alerts: () => monitor.tick(), notices: () => notices.tick(), close };
  } catch (error) { await close(); throw error; }
}
