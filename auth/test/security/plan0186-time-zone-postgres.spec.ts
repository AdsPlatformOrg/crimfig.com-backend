import 'reflect-metadata';
import { validate } from 'class-validator';
import { randomUUID as id } from 'crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { Pool } from 'pg';
import * as schema from '@crimfig/database/schema';
import { AuthController, UpdateTimeZoneDto } from '../../src/modules/auth/auth.controller';
import { AuthService } from '../../src/modules/auth/auth.service';

jest.mock('../../src/config/config', () => ({ config: { APP: { AUTH_WEB_URL: 'https://auth.example.test' }, DB: {}, JWT: {}, EMAIL: {},
  SECURITY: { EMAIL_VERIFICATION_EXPIRES_IN: '1d' }, DEFAULTS: { LOCALE: 'en', COUNTRY: 'NG' } } }));

describe('PLAN0186 account time zone contract', () => {
  const errors = (body: object) => validate(Object.assign(new UpdateTimeZoneDto(), body));
  test('unknown, offset and missing zones are refused; automatic and real zones are accepted', async () => {
    for (const timeZone of ['', 'Lagos', 'africa/lagos', '+01:00', 'Mars/Base', 'Africa/Lagos<script>', 5, ['UTC']]) {
      expect(await errors({ timeZone })).not.toHaveLength(0);
    }
    expect(await errors({})).not.toHaveLength(0);
    for (const timeZone of [null, 'UTC', 'Africa/Lagos', 'America/Argentina/Buenos_Aires', 'Asia/Kolkata', 'Asia/Calcutta', 'Etc/GMT+5']) {
      expect(await errors({ timeZone })).toHaveLength(0);
    }
  });
  test('the account comes from the session, never from the request', async () => {
    const updateTimeZone = jest.fn();
    await new AuthController({ updateTimeZone } as any, {} as any)
      .updateTimeZone({ sub: 'owner' } as any, { timeZone: 'UTC', userId: 'someone-else' } as any);
    expect(updateTimeZone).toHaveBeenCalledWith('owner', 'UTC');
  });
});

// Opt-in only, against the same disposable local database as the PLAN-0009 suite. Uses its own schema.
const run = process.env.PLAN0009_PG_URL ? describe : describe.skip;
run('PLAN-0186 account time zone on real PostgreSQL', () => {
  const space = 'plan0186';
  let pool: Pool, db: any, auth: AuthService;
  const stored = async (user: string) => (await pool.query('select timezone, country from individual_profiles where user_id=$1', [user])).rows[0];
  const addUser = async () => {
    const user = id();
    await pool.query("insert into users(id,email,status) values($1,$2,'ACTIVE')", [user, user + '@example.test']);
    return user;
  };

  beforeAll(async () => {
    const url = new URL(process.env.PLAN0009_PG_URL!);
    if (url.hostname !== '127.0.0.1' || !['25432', '25444', '25452'].includes(url.port) || url.pathname !== '/plan0009_test' || url.username !== 'plan0009test') throw Error('Refusing non-disposable database');
    pool = new Pool({ connectionString: url.href, max: 4, connectionTimeoutMillis: 3000, options: `-c search_path=${space}` });
    db = drizzle(pool, { schema });
    await pool.query(`create schema ${space}`);
    const literal = (value: any) => typeof value === 'string' ? `'${value}'` : String(value);
    for (const table of [schema.users, schema.individualProfiles, schema.securityEmails] as any[]) {
      const { name, columns } = getTableConfig(table);
      for (const column of columns as any[]) if (column.enum) {
        await pool.query(`create type "${column.enum.enumName}" as enum (${column.enum.enumValues.map(literal).join(',')})`);
      }
      await pool.query(`create table "${name}" (${(columns as any[]).map(column => `"${column.name}" ${column.getSQLType()}${column.primary ? ' primary key' : ''}${column.isUnique ? ' unique' : ''}` +
        (column.default === undefined ? '' : ' default ' + (column.default?.queryChunks ? new PgDialect().sqlToQuery(column.default).sql : literal(column.default)))).join(',')})`);
    }
    await pool.query("alter table individual_profiles alter column timezone set default 'Africa/Lagos'");
    const old = await addUser();
    await pool.query('insert into individual_profiles(user_id) values($1)', [old]);
    expect((await stored(old)).timezone).toBe('Africa/Lagos');
    await pool.query(readFileSync(resolve(__dirname, '../../../database/migrations/0064_account_time_zone_choice.sql'), 'utf8'));
    expect((await stored(old)).timezone).toBeNull();
    auth = new AuthService(db, {} as any, { sendVerificationEmail: jest.fn().mockResolvedValue(undefined) } as any, { sign: () => 'token' } as any);
  }, 30000);
  afterAll(async () => {
    await pool?.query(`drop schema if exists ${space} cascade`);
    await pool?.end();
  });

  test('an unknown account cannot save a zone', async () => {
    await expect(auth.updateTimeZone(id(), 'UTC')).rejects.toThrow('not available');
    expect((await pool.query('select count(*)::int n from individual_profiles where timezone is not null')).rows[0].n).toBe(0);
  });

  test('a new account starts on automatic', async () => {
    const { userId } = await auth.signup({ email: 'new@example.test', password: 'ValidPass123!' } as any);
    expect(await stored(userId)).toEqual({ timezone: null, country: 'NG' });
    expect((await auth.getProfile(userId)).timeZone).toBeNull();
  });

  test('a chosen zone is saved for that account only, and can go back to automatic', async () => {
    const [user, other] = [await addUser(), await addUser()];
    await pool.query("insert into individual_profiles(user_id,country,bio) values($1,'GB','Kept'),($2,'NG',null)", [user, other]);
    expect(await auth.updateTimeZone(user, 'America/New_York')).toEqual({ timeZone: 'America/New_York' });
    expect((await auth.getProfile(user)).timeZone).toBe('America/New_York');
    expect(await stored(user)).toEqual({ timezone: 'America/New_York', country: 'GB' });
    expect((await auth.getProfile(other)).timeZone).toBeNull();
    expect(await auth.updateTimeZone(user, null)).toEqual({ timeZone: null });
    expect((await auth.getProfile(user)).timeZone).toBeNull();
  });

  test('an account without a profile row can save a zone, without guessing its country', async () => {
    const user = await addUser();
    expect((await auth.getProfile(user)).timeZone).toBeNull();
    await auth.updateTimeZone(user, 'Africa/Lagos');
    expect(await stored(user)).toEqual({ timezone: 'Africa/Lagos', country: null });
  });
});
