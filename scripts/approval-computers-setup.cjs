/* global require, process, console, __dirname, fetch, URL, AbortSignal, Buffer, module, setTimeout */
// PLAN-0194, PLAN-0196 and PLAN-0200: prepares one environment for approval computers, safe sending and card returns, before the new version is released. Run by a person, never by a deployment.
//   node scripts/approval-computers-setup.cjs staging            checks and changes nothing in the databases or settings
//   node scripts/approval-computers-setup.cjs staging --apply    makes what is missing; safe to run again
// Both open a temporary connection to each database and close it at the end. No value is printed.
const { spawnSync } = require('node:child_process');
const { createHash, createHmac, pbkdf2Sync, randomBytes } = require('node:crypto');
const fs = require('node:fs'), path = require('node:path');
const { createRequire } = require('node:module');
const root = path.resolve(__dirname, '..');
const { Client } = createRequire(path.join(root, 'database/package.json'))('pg');
const LOGIN = 'crimfig_registrar', GROUP = 'crimfig_provisioner', SETTING = 'FINANCIAL_PROVISIONER_DATABASE_URL';
const authoritySql = name => fs.readFileSync(path.join(root, 'shared/src/financial-security', name), 'utf8');

/** What PostgreSQL stores for a password. Sending this keeps the password itself off the connection. */
function storedPassword(password, salt = randomBytes(16)) {
  const salted = pbkdf2Sync(password, salt, 4096, 32, 'sha256'), hmac = text => createHmac('sha256', salted).update(text).digest();
  return `SCRAM-SHA-256$4096:${salt.toString('base64')}$${createHash('sha256').update(hmac('Client Key')).digest('base64')}:${hmac('Server Key').toString('base64')}`;
}
const one = async (db, text, values) => (await db.query(text, values)).rows[0];
/** Reads what the authority database still needs. */
async function inspectAuthority(db) {
  const row = await one(db, `SELECT to_regclass('financial_authority.admin_devices') IS NOT NULL AND to_regclass('financial_authority.device_audit') IS NOT NULL AS ready,
    EXISTS(SELECT 1 FROM pg_roles WHERE rolname=$1) AS "group", EXISTS(SELECT 1 FROM pg_roles WHERE rolname=$2) AS login,
    EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='financial_authority' AND table_name='admin_devices' AND column_name='usable_from') AS wait`, [GROUP, LOGIN]);
  if (!row.ready || !row.group) throw Error('The authority database is missing the PLAN-0188 setup');
  return { wait: row.wait, login: row.login };
}
const addWait = db => db.query(authoritySql('authority-schema-003-computers.sql'));
/** PLAN-0196: the columns and rules that return refused transfers and end outage stops, then the matching permissions. */
async function inspectSafeSending(db) {
  const { schema } = await one(db, "SELECT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='financial_authority' AND table_name='intents' AND column_name='refused_at') AS schema");
  // The last permission in the grants file that only this version has.
  return { schema, grants: schema && (await one(db, "SELECT has_column_privilege('crimfig_gateway','financial_authority.intents','refused_at','UPDATE') AND has_function_privilege('crimfig_worker','financial_authority.close_recovered_outages(text)','EXECUTE') AS ok")).ok };
}
async function addSafeSending(db) {
  if (!(await inspectSafeSending(db)).schema) await db.query(authoritySql('authority-schema-004-safe-sending.sql'));
  await db.query(authoritySql('authority-grants.sql'));
}
/** PLAN-0200: the record of card returns in the authority database, then the matching permissions. */
async function inspectCardReturns(db) {
  const { schema } = await one(db, "SELECT to_regclass('financial_authority.card_returns') IS NOT NULL AS schema");
  return { schema, grants: schema && (await one(db, "SELECT has_table_privilege('crimfig_gateway','financial_authority.card_returns','INSERT') AND has_column_privilege('crimfig_gateway','financial_authority.card_returns','state','UPDATE') AS ok")).ok };
}
async function addCardReturns(db) {
  if (!(await inspectCardReturns(db)).schema) await db.query(authoritySql('authority-schema-005-card-returns.sql'));
  await db.query(authoritySql('authority-grants.sql'));
}
/** PLAN-0200: read-only logins that already read withdrawals in the main database but cannot read the two new tables. */
async function readersWithoutNewTables(db) {
  const { rows } = await db.query(`SELECT quote_ident(rolname) AS name FROM pg_roles r WHERE rolcanlogin AND NOT rolsuper AND has_table_privilege(r.oid,'billing_withdrawal_requests','SELECT')
    AND NOT has_table_privilege(r.oid,'billing_withdrawal_requests','INSERT,UPDATE,DELETE') AND NOT (has_table_privilege(r.oid,'billing_withdrawal_holds','SELECT') AND has_table_privilege(r.oid,'billing_card_returns','SELECT')) ORDER BY 1`);
  return rows.map(row => row.name);
}
async function letReadersSeeNewTables(db) { for (const name of await readersWithoutNewTables(db)) await db.query(`GRANT SELECT ON billing_withdrawal_holds,billing_card_returns TO ${name}`); }
/** PLAN-0196: accounts named in the old Billing settings that would lose access, because they do not have the Withdrawal approvals permission. */
async function withoutPermission(db, ids) {
  const { rows } = await db.query(`SELECT w.id FROM unnest($1::text[]) w(id) WHERE NOT EXISTS(SELECT 1 FROM platform_user_role_grants g JOIN users u ON u.id=g.user_id
    WHERE g.user_id::text=w.id AND u.status='ACTIVE' AND g.role_key='super_admin' AND g.scope='auth_finance' AND g.state='active' AND g.valid_from<=now() AND (g.expires_at IS NULL OR g.expires_at>now()))`, [ids]);
  return rows.map(row => row.id);
}
/** A login that belongs to the registration group and nothing else. */
async function saveLogin(db, password) {
  await db.query('BEGIN');
  try {
    if (!(await inspectAuthority(db)).login) await db.query(`CREATE ROLE ${LOGIN} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    const extra = await one(db, 'SELECT count(*)::integer AS count FROM pg_auth_members m JOIN pg_roles g ON g.oid=m.roleid JOIN pg_roles r ON r.oid=m.member WHERE r.rolname=$1 AND g.rolname<>$2', [LOGIN, GROUP]);
    if (extra.count) throw Error('The registration login already belongs to another group');
    await db.query(`GRANT ${GROUP} TO ${LOGIN}`);
    // The authority database lets in only the logins that are named.
    const { name } = await one(db, 'SELECT quote_ident(current_database()) AS name'); await db.query(`GRANT CONNECT ON DATABASE ${name} TO ${LOGIN}`);
    await db.query(`ALTER ROLE ${LOGIN} PASSWORD '${storedPassword(password)}'`);
    await db.query('COMMIT');
  } catch (error) { await db.query('ROLLBACK'); throw error; }
}
/** Proves the login works, can register computers, and cannot touch withdrawals. */
async function checkLogin(db) {
  const row = await one(db, `SELECT has_table_privilege('financial_authority.admin_devices','INSERT') AND has_column_privilege('financial_authority.admin_devices','active','UPDATE') AS can,
    has_any_column_privilege('financial_authority.intents','SELECT') OR has_table_privilege('financial_authority.admin_devices','DELETE,TRUNCATE') AS cannot`);
  if (!row.can || row.cannot) throw Error('The registration login has the wrong permissions');
}

function railway(token) {
  return async (query, variables) => {
    const response = await fetch('https://backboard.railway.com/graphql/v2', { method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(20000) });
    const body = await response.json(); if (body.errors) throw Error(`Railway refused a request: ${body.errors[0].message}`); return body.data;
  };
}
async function connect(url, ssl) {
  let failure;
  for (let i = 0; i < 15; i++) {
    const db = new Client({ connectionString: url, ssl: ssl && { rejectUnauthorized: false }, connectionTimeoutMillis: 8000, statement_timeout: 30000, lock_timeout: 5000, application_name: 'crimfig-approval-computers-setup' });
    db.on('error', () => undefined);
    try { await db.connect(); return db; } catch (error) { failure = error; await db.end().catch(() => undefined); if (['28P01', '28000', '3D000'].includes(error.code)) break; await new Promise(done => setTimeout(done, 3000)); }
  }
  throw Error(`A database connection failed: ${failure.code || 'no answer'}`);
}

async function main([environment, flag], token) {
  if (!['staging', 'production'].includes(environment) || (flag && flag !== '--apply')) throw Error('Say staging or production, then --apply to save');
  if (!token) throw Error('RAILWAY_API_TOKEN is missing');
  const api = railway(token), apply = flag === '--apply', say = text => console.log(`[${environment}] ${text}`);
  const gatewayName = environment === 'staging' ? 'FINANCIAL-GATEWAY' : 'FINANCIAL-GATEWAY-LIVE';
  const projects = (await api('{projects{edges{node{id environments{edges{node{id name}}} services{edges{node{id name}}}}}}}')).projects.edges.map(e => e.node)
    .filter(p => ['ADS-API', 'crimfig_core', gatewayName].every(name => p.services.edges.some(s => s.node.name === name)));
  if (projects.length !== 1) throw Error('The Railway project could not be identified');
  const [project] = projects, environmentId = project.environments.edges.find(e => e.node.name === environment)?.node.id;
  if (!environmentId) throw Error('The Railway environment was not found');
  const instances = (await api('query($e:String!){environment(id:$e){serviceInstances{edges{node{serviceId serviceName}}}}}', { e: environmentId })).environment.serviceInstances.edges.map(e => e.node);
  const idOf = name => { const found = instances.find(s => s.serviceName === name); if (!found) throw Error(`${name} was not found in ${environment}`); return found.serviceId; };
  const read = async serviceId => (await api('query($p:String!,$e:String!,$s:String!){variables(projectId:$p,environmentId:$e,serviceId:$s)}', { p: project.id, e: environmentId, s: serviceId })).variables;
  const ads = await read(idOf('ADS-API')), gateway = await read(idOf(gatewayName));
  for (const name of ['FINANCIAL_AUTHORITY_DATABASE_URL', 'FINANCIAL_AUTH_PUBLIC_KEYS']) if (!gateway[name]) throw Error(`The gateway has no ${name}`);
  // The service whose private address the gateway already uses is the authority database.
  const authorityUrl = new URL(gateway.FINANCIAL_AUTHORITY_DATABASE_URL), databases = [];
  for (const s of instances) { const v = await read(s.serviceId); if (v.RAILWAY_PRIVATE_DOMAIN === authorityUrl.hostname) databases.push([s, v]); }
  if (databases.length !== 1) throw Error('The authority database service could not be identified');
  const [[authorityService, admin]] = databases, core = await read(idOf('crimfig_core'));
  if (!admin.POSTGRES_USER || !admin.POSTGRES_PASSWORD || !core.POSTGRES_PASSWORD) throw Error('A database administrator setting is missing');

  const opened = [], clients = [];
  const open = async (serviceId, user, password, database, ssl) => {
    // One that is already open belongs to someone else, so it is used and left alone.
    let proxy = (await api('query($e:String!,$s:String!){tcpProxies(environmentId:$e,serviceId:$s){id domain proxyPort applicationPort}}', { e: environmentId, s: serviceId })).tcpProxies.find(p => p.applicationPort === 5432);
    if (!proxy) { proxy = (await api('mutation($i:TCPProxyCreateInput!){tcpProxyCreate(input:$i){id domain proxyPort}}', { i: { environmentId, serviceId, applicationPort: 5432 } })).tcpProxyCreate; opened.push(proxy.id); }
    const url = new URL(`postgresql://${proxy.domain}:${proxy.proxyPort}/${database}`); url.username = user; url.password = password;
    const db = await connect(url.href, ssl); clients.push(db); return { db, url };
  };
  const save = (name, value) => api('mutation($i:VariableUpsertInput!){variableUpsert(input:$i)}', { i: { projectId: project.id, environmentId, serviceId: idOf('ADS-API'), name, value, skipDeploys: true } });
  let left = 0; const need = text => { left++; say(`Needed: ${text}`); };
  try {
    // 1. The authority database, before any new gateway.
    const authority = await open(authorityService.serviceId, admin.POSTGRES_USER, admin.POSTGRES_PASSWORD, authorityUrl.pathname.slice(1), false);
    let state = await inspectAuthority(authority.db);
    if (state.wait) say('Authority database: the 48-hour wait is there');
    else if (apply) { await addWait(authority.db); state = await inspectAuthority(authority.db); if (!state.wait) throw Error('The 48-hour wait was not saved'); say('Authority database: added the 48-hour wait'); }
    else need('the 48-hour wait in the authority database');
    if ((await inspectSafeSending(authority.db)).grants) say('Authority database: the safe sending rules are there');
    else if (apply) { await addSafeSending(authority.db); if (!(await inspectSafeSending(authority.db)).grants) throw Error('The safe sending rules were not saved'); say('Authority database: added the safe sending rules'); }
    else need('the safe sending rules in the authority database');
    if ((await inspectCardReturns(authority.db)).grants) say('Authority database: the card return record is there');
    else if (apply) { await addCardReturns(authority.db); if (!(await inspectCardReturns(authority.db)).grants) throw Error('The card return record was not saved'); say('Authority database: added the card return record'); }
    else need('the card return record in the authority database');

    // 2. The main database, with the existing release command. It checks every earlier migration first.
    const main = await open(idOf('crimfig_core'), core.POSTGRES_USER, core.POSTGRES_PASSWORD, core.POSTGRES_DB || core.PGDATABASE, true);
    const journal = JSON.parse(fs.readFileSync(path.join(root, 'database/migrations/meta/_journal.json'), 'utf8')).entries;
    const { rows } = await main.db.query('SELECT created_at FROM drizzle.__drizzle_migrations ORDER BY created_at');
    if (rows.length > journal.length || rows.some((row, i) => Number(row.created_at) !== journal[i].when)) throw Error('This database has migrations that this version does not. Update the branch first.');
    const pending = journal.slice(rows.length).map(entry => entry.tag);
    if (!pending.length) say('Main database: every migration is there');
    else if (!apply) need(`main database migrations ${pending.join(', ')}`);
    else {
      const run = spawnSync(process.execPath, [path.join(__dirname, 'release-migrate.cjs')], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 120000, env: { ...process.env, RAILWAY_API_TOKEN: '', DATABASE_URL: main.url.href, DB_SSL: 'true' } });
      if (run.status !== 0) throw Error('The migration failed. Nothing after it was done.');
      say(`Main database: applied ${pending.join(', ')}`);
    }
    if (pending.length && !apply) need('read access to the dispute and card return tables, after the migrations');
    else if (!(await readersWithoutNewTables(main.db)).length) say('Main database: the read-only logins can see disputes and card returns');
    else if (apply) { await letReadersSeeNewTables(main.db); if ((await readersWithoutNewTables(main.db)).length) throw Error('The read access was not saved'); say('Main database: gave the read-only logins access to disputes and card returns'); }
    else need('read access to the dispute and card return tables for the read-only logins');

    // Only a person can give a permission, so this is reported and never changed here.
    const billing = await read(idOf('BILLING-API')), listed = name => (billing[name] || '').split(',').map(id => id.trim().toLowerCase()).filter(Boolean);
    for (const [name, effect] of [['BILLING_REWARDS_WORKER_OPERATOR_ID', 'paid-ad rewards will stop'], ['BILLING_SETTLEMENT_OPERATOR_IDS', 'they cannot review earnings or rewards']]) {
      const missing = await withoutPermission(main.db, listed(name));
      if (missing.length) need(`the Withdrawal approvals permission for ${missing.length} account(s) in ${name}, given in Platform access. Without it ${effect}`);
      else say(`${name}: every account in it has the Withdrawal approvals permission`);
    }

    // 3. The registration login and its settings.
    const saved = ads[SETTING] ? new URL(ads[SETTING]) : null, own = !saved || decodeURIComponent(saved.username) === LOGIN;
    if (!saved && !apply) need(`a registration login, saved as ${SETTING} on ADS-API`);
    else {
      const password = saved ? decodeURIComponent(saved.password) : randomBytes(32).toString('hex');
      // Safe to repeat: it also finishes a run that stopped part way.
      if (apply && own) await saveLogin(authority.db, password);
      const url = new URL(authority.url.href); url.username = own ? LOGIN : saved.username; url.password = password;
      const db = await connect(url.href, false); clients.push(db); await checkLogin(db); say('Registration login: works, and cannot reach withdrawals');
      // Saved only once it is known to work.
      if (!saved) { const value = new URL(authorityUrl.href); value.username = LOGIN; value.password = password; await save(SETTING, value.href); say(`Saved the registration login as ${SETTING} on ADS-API`); }
    }
    if (ads.FINANCIAL_AUTH_PUBLIC_KEYS) { if (ads.FINANCIAL_AUTH_PUBLIC_KEYS !== gateway.FINANCIAL_AUTH_PUBLIC_KEYS) throw Error('ADS-API and the gateway have different FINANCIAL_AUTH_PUBLIC_KEYS'); say('Approval check key: already on ADS-API'); }
    else if (apply) { await save('FINANCIAL_AUTH_PUBLIC_KEYS', `\${{${gatewayName}.FINANCIAL_AUTH_PUBLIC_KEYS}}`); say('Linked FINANCIAL_AUTH_PUBLIC_KEYS on ADS-API to the gateway'); }
    else need('FINANCIAL_AUTH_PUBLIC_KEYS on ADS-API');
  } finally {
    for (const db of clients) await db.end().catch(() => undefined);
    let open = 0;
    for (const id of opened) try { await api('mutation($id:String!){tcpProxyDelete(id:$id)}', { id }); } catch { open++; }
    if (open) { process.exitCode = 1; say(`WARNING: ${open} temporary database connection(s) could not be closed. Remove them in Railway now, under each database's networking settings.`); }
    else if (opened.length) say('Temporary database connections closed');
  }
  if (left) { say(`NOT READY: ${left} thing(s) needed.${apply ? ' Give the permissions listed above, then run this again.' : ' Nothing was changed. Add --apply to make them. Permissions are given in Platform access.'}`); process.exitCode = 2; }
  else say('READY: release the backend, then the frontend. Saved settings are used from the next deployment.');
}
module.exports = { storedPassword, inspectAuthority, addWait, inspectSafeSending, addSafeSending, inspectCardReturns, addCardReturns, readersWithoutNewTables, letReadersSeeNewTables, withoutPermission, saveLogin, checkLogin };
if (require.main === module) main(process.argv.slice(2), process.env.RAILWAY_API_TOKEN).catch(error => { console.error(`Stopped: ${error.message}`); process.exitCode = 1; });
