import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { inArray } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { DATABASE_TOKEN } from '../database/database.module';

/** Every env key that names admins. `minimum` is how many different admins the code needs before the work can finish. */
const KEYS: { key: string; service: 'Ads' | 'Billing'; purpose: string; minimum: number; adsRoles?: string[] }[] = [
  { key: 'BILLING_SETTLEMENT_OPERATOR_IDS', service: 'Billing', minimum: 2,
    purpose: 'Release or reject publisher ad earnings and approve reward funding. One admin prepares, a different one approves.' },
  { key: 'BILLING_REFUND_OPERATOR_IDS', service: 'Billing', minimum: 2,
    purpose: 'Refund failed withdrawals. One admin prepares, a different one approves.' },
  { key: 'BILLING_REWARDS_WORKER_OPERATOR_ID', service: 'Billing', minimum: 1,
    purpose: 'Account used to give paid ad rewards automatically. It must also be on BILLING_SETTLEMENT_OPERATOR_IDS.' },
  { key: 'ADS_CFIG_FINALIZER_ACTOR_ID', service: 'Ads', minimum: 1, adsRoles: ['super_admin', 'ads_finance'],
    purpose: 'Account used to finalize daily House Ad rewards. It must be a Platform Admin or finance admin in Ads.' },
  { key: 'ADS_CPC_PROCESSOR_ACTOR', service: 'Ads', minimum: 0,
    purpose: 'Optional account recorded on automatic click checks. When empty, a built-in system identity is used.' },
];
const SCOPES: schema.PlatformScope[] = ['ads', 'auth', 'billing', 'auth_finance'];
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export interface AdminEnvKey {
  key: string;
  service: string;
  purpose: string;
  minimum: number;
  /** False when the service that owns the key did not answer, so its admins are not known. */
  available: boolean;
  /** Accounts found, by email. `active` is false when the account can no longer act as an admin for this key. */
  admins: { email: string; active: boolean }[];
  /** Entries that match no account. They are counted, never shown. */
  unknown: number;
}

@Injectable()
export class AdminEnvKeysService {
  constructor(
    @Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<typeof schema>,
    private readonly config: ConfigService,
  ) {}

  async list(): Promise<AdminEnvKey[]> {
    const billing = await this.billingValues();
    const keys = KEYS.map(item => {
      const own = process.env[item.key]?.trim();
      const entries = item.service === 'Billing' ? billing?.[item.key] : own ? [own] : [];
      return { ...item, entries: entries && [...new Set(entries.map(entry => entry.trim().toLowerCase()))] };
    });
    const ids = [...new Set(keys.flatMap(item => item.entries ?? []))].filter(id => UUID.test(id));
    const accounts = new Map<string, { email: string; roles: string[][] }>();
    if (ids.length) {
      const users = await this.db.select({ id: schema.users.id, email: schema.users.email })
        .from(schema.users).where(inArray(schema.users.id, ids));
      for (const user of users) {
        // Only active accounts have roles here.
        const roles = await Promise.all(SCOPES.map(scope => schema.readPlatformRoles(this.db, user.id, scope)));
        accounts.set(user.id, { email: user.email, roles });
      }
    }
    return keys.map(({ entries, adsRoles, ...item }) => {
      const found = (entries ?? []).flatMap(id => accounts.get(id) ?? []);
      return {
        ...item,
        available: entries !== undefined,
        admins: found.map(({ email, roles }) => ({
          email, active: adsRoles ? roles[0].some(role => adsRoles.includes(role)) : roles.flat().length > 0,
        })),
        unknown: (entries?.length ?? 0) - found.length,
      };
    });
  }

  /** Billing reports its own values. Undefined means it did not give a usable answer. */
  private async billingValues(): Promise<Record<string, string[]> | undefined> {
    const key = this.config.get<string>('INTERNAL_ECOSYSTEM_KEY');
    if (!key) return undefined;
    try {
      const { origin } = new URL(this.config.get<string>('BILLING_API_URL') || 'http://127.0.0.1:3008/api/v1');
      const response = await fetch(`${origin}/api/v1/ecosystem/admin-env-keys`, {
        headers: { 'x-internal-key': key }, redirect: 'error', signal: AbortSignal.timeout(5_000),
      });
      const body = await response.json() as any;
      if (!response.ok || body?.status !== 'success') return undefined;
      const complete = KEYS.filter(item => item.service === 'Billing').every(({ key: name }) =>
        Array.isArray(body.data?.[name]) && body.data[name].every((entry: unknown) => typeof entry === 'string'));
      return complete ? body.data : undefined;
    } catch {
      return undefined;
    }
  }
}
