/* global require, process, console, __dirname, module, Buffer */
/**
 * PLAN-0187/0188 operator command. It sets up who a person is, and which computer a reviewer signs with.
 * No running service uses it. Input JSON arrives on stdin; ids, keys and database addresses are never logged.
 *
 *   {"command":"identity","userId":"…","personId":"…","operator":"…","verifiedBy":"…"}           needs DATABASE_URL
 *   {"command":"identity-off", …same fields…}
 *   {"command":"device","userId":"…","personId":"…","publicKey":"…","operator":"…","verifiedBy":"…"} needs FINANCIAL_AUTHORITY_DATABASE_URL
 *   {"command":"device-off","keyId":"…","operator":"…","verifiedBy":"…"}
 */
const { createRequire } = require('node:module');
const path = require('node:path'), fs = require('node:fs');
const { createHash, createPublicKey, randomUUID } = require('node:crypto');
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const name = value => typeof value === 'string' && value.trim().length >= 2 && value.length <= 120;

/** The browser shows this same id, so both people can compare it before the device is registered. */
function deviceKey(publicKey) {
  if (typeof publicKey !== 'string' || publicKey.length > 200) throw Error('Valid reviewer public key required');
  const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ed25519') throw Error('Valid reviewer public key required');
  const der = key.export({ type: 'spki', format: 'der' });
  return { keyId: `device-${createHash('sha256').update(der).digest('hex').slice(0, 32)}`, pem: key.export({ type: 'spki', format: 'pem' }).toString() };
}
function checkPeople(input) {
  if (!name(input.operator) || !name(input.verifiedBy) || input.operator.trim().toLowerCase() === input.verifiedBy.trim().toLowerCase())
    throw Error('Two different named people are required: operator and verifiedBy');
}
async function transaction(client, work) {
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL lock_timeout='5s'");
    const result = await work(); await client.query('COMMIT'); return result;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
}
async function identity(client, input) {
  checkPeople(input);
  if (!uuid(input.userId) || !name(input.personId) || !['identity', 'identity-off'].includes(input.command)) throw Error('Valid account and person required');
  const on = input.command === 'identity';
  return transaction(client, async () => {
    const user = (await client.query('SELECT status,mfa_enabled FROM users WHERE id=$1 FOR UPDATE', [input.userId])).rows[0];
    if (!user) throw Error('Account not found');
    if (on) {
      const device = (await client.query("SELECT 1 FROM mfa_devices WHERE user_id=$1 AND type='TOTP' AND is_verified AND revoked_at IS NULL AND confirmed_at IS NOT NULL", [input.userId])).rows[0];
      if (user.status !== 'ACTIVE' || !user.mfa_enabled || !device) throw Error('The account must be active with two-step sign-in set up first');
    }
    const prior = (await client.query('SELECT person_id FROM auth_financial_identities WHERE user_id=$1 FOR UPDATE', [input.userId])).rows[0];
    // The database gives each account its own person until staff confirm who it belongs to.
    if (prior && prior.person_id !== input.personId && prior.person_id !== `account:${input.userId}`) throw Error('This account already belongs to a different person');
    if (!on && !prior) throw Error('Identity not found');
    // Every activation, including after a password or authenticator change, starts a new 48-hour wait.
    const result = on ? await client.query(`INSERT INTO auth_financial_identities(user_id,person_id,active,recovery_cleared_at)
      VALUES($1,$2,true,clock_timestamp()+interval '48 hours') ON CONFLICT(user_id) DO UPDATE
      SET person_id=EXCLUDED.person_id,active=true,recovery_cleared_at=EXCLUDED.recovery_cleared_at RETURNING recovery_cleared_at`, [input.userId, input.personId])
      : await client.query('UPDATE auth_financial_identities SET active=false WHERE user_id=$1 RETURNING recovery_cleared_at', [input.userId]);
    await client.query('INSERT INTO auth_financial_identity_audit(user_id,person_id,action,operator,verified_by) VALUES($1,$2,$3,$4,$5)',
      [input.userId, input.personId, on ? 'activated' : 'deactivated', input.operator.trim(), input.verifiedBy.trim()]);
    const shared = (await client.query('SELECT count(*)::integer AS count FROM auth_financial_identities WHERE person_id=$1', [input.personId])).rows[0].count;
    return { active: on, usableFrom: on ? result.rows[0].recovery_cleared_at.toISOString() : null, accountsForThisPerson: shared };
  });
}
/** Queued with the change: one email for the reviewer and one for the security addresses. */
async function notice(client, kind, actorId) {
  for (const audience of ['actor', 'security'])
    await client.query('INSERT INTO financial_authority.notices(id,kind,audience,actor_id) VALUES($1,$2,$3,$4)', [randomUUID(), kind, audience, actorId]);
}
async function device(client, input) {
  checkPeople(input);
  if (input.command === 'device-off') return transaction(client, async () => {
    const row = (await client.query('UPDATE financial_authority.admin_devices SET active=false WHERE key_id=$1 AND active RETURNING actor_id,person_id', [input.keyId])).rows[0];
    if (!row) throw Error('Active device not found');
    await client.query("INSERT INTO financial_authority.device_audit(key_id,actor_id,person_id,action,operator,verified_by) VALUES($1,$2,$3,'revoked',$4,$5)",
      [input.keyId, row.actor_id, row.person_id, input.operator.trim(), input.verifiedBy.trim()]);
    await notice(client, 'device_revoked', row.actor_id);
    return { keyId: input.keyId, active: false };
  });
  if (input.command !== 'device' || !uuid(input.userId) || !name(input.personId)) throw Error('Valid account and person required');
  const { keyId, pem } = deviceKey(input.publicKey);
  return transaction(client, async () => {
    // A key that was turned off, or belongs to someone else, can never be registered again.
    const added = await client.query('INSERT INTO financial_authority.admin_devices(key_id,actor_id,person_id,public_key,active) VALUES($1,$2,$3,$4,true) ON CONFLICT DO NOTHING RETURNING usable_from', [keyId, input.userId, input.personId, pem]);
    if (added.rowCount !== 1) throw Error('This device key was already used');
    await client.query("INSERT INTO financial_authority.device_audit(key_id,actor_id,person_id,action,operator,verified_by) VALUES($1,$2,$3,'registered',$4,$5)",
      [keyId, input.userId, input.personId, input.operator.trim(), input.verifiedBy.trim()]);
    await notice(client, 'device_registered', input.userId);
    // The database sets this 48 hours ahead.
    return { keyId, active: true, usableFrom: added.rows[0].usable_from.toISOString() };
  });
}
module.exports = { identity, device, deviceKey };
if (require.main === module) (async () => {
  const input = JSON.parse(fs.readFileSync(0, 'utf8')), forIdentity = String(input.command).startsWith('identity');
  const setting = forIdentity ? 'DATABASE_URL' : 'FINANCIAL_AUTHORITY_DATABASE_URL', url = process.env[setting];
  if (!url) throw Error(`${setting} is required`);
  const { Client } = createRequire(path.resolve(__dirname, '../database/package.json'))('pg');
  const client = new Client({ connectionString: url, ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: true } : false, connectionTimeoutMillis: 8000, statement_timeout: 10000 });
  await client.connect();
  try { console.log(JSON.stringify(await (forIdentity ? identity : device)(client, input))); } finally { await client.end(); }
})().catch(error => { console.error(error.code ? 'Database request refused; check the login and its grants.' : error.message); process.exitCode = 1; });
