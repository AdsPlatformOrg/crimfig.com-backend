/* global require, process, console, __dirname, setTimeout, URL */
// Try partner links (PLAN-0217) on your own computer with made-up people:
//   node api/ads-api/src/local-only/partner-links/try-it.cjs
// Press Ctrl+C to stop. The temporary database is deleted. Add --test to run the PostgreSQL tests instead.
// It makes its own database, reads no .env file and never uses an existing database or a real sign-in.
const { spawn, spawnSync } = require('node:child_process');
const { createHmac, randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '../../../../..');
const postgres = process.env.POSTGRES_BIN || 'C:\\Program Files\\PostgreSQL\\17\\bin';
const testing = process.argv.includes('--test');
// The website and sign-in ports come from the short list the website's session code allows on a local computer.
const ports = { database: testing ? 25473 : 25472, web: 3106, signIn: 3100, api: 3219 };
let web = '';
const signIn = `http://localhost:${ports.signIn}`;
const websiteFolder = [process.env.PARTNER_LINKS_WEB, path.join(root, '../affiliate-lock-frontend'), path.join(root, '../frontend')]
  .filter(Boolean).map(folder => path.join(folder, 'web/ads'))
  .find(folder => fs.existsSync(path.join(folder, 'src/app/(workspace)/partner-links/page.local.tsx')));

if (Object.keys(process.env).some(key => /^RAILWAY_/i.test(key))) { console.error('This runs only on your own computer.'); process.exit(1); }
if (!testing && !websiteFolder) { console.error('The website folder with the partner pages was not found. Set PARTNER_LINKS_WEB to it.'); process.exit(1); }

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'crimfig-partner-links-'));
const data = path.join(temp, 'data'), password = randomBytes(24).toString('hex'), jwtSecret = randomBytes(32).toString('hex');
const databaseUrl = `postgresql://partnerlinks:${password}@127.0.0.1:${ports.database}/partnerlinks`;
/** Only what programs need to start, so no real key or address is passed on. */
const plain = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(path|pathext|systemroot|windir|comspec|temp|tmp|home|userprofile|appdata|localappdata|programfiles|systemdrive)$/i.test(key)));
const children = [];
let databaseStarted = false, server, stopped = false;

function pg(name, args) {
  const result = spawnSync(path.join(postgres, name + '.exe'), args, { encoding: 'utf8', windowsHide: true, timeout: 120000,
    stdio: name === 'pg_ctl' ? 'ignore' : 'pipe', env: { ...plain, PGPASSWORD: password } });
  if (result.error || result.status !== 0) throw new Error(`${name} failed: ${(result.stderr || result.error?.message || '').slice(-600)}`);
}

async function startDatabase() {
  const passwordFile = path.join(temp, 'password');
  fs.writeFileSync(passwordFile, password, { mode: 0o600 });
  pg('initdb', ['-D', data, '-U', 'partnerlinks', '--pwfile', passwordFile, '--auth=scram-sha-256', '--encoding=UTF8', '--no-locale', '--no-sync']);
  fs.unlinkSync(passwordFile);
  fs.appendFileSync(path.join(data, 'postgresql.conf'), `\nlisten_addresses='127.0.0.1'\nport=${ports.database}\nfsync=off\nshared_buffers=32MB\n`);
  databaseStarted = true;
  pg('pg_ctl', ['-D', data, '-l', path.join(temp, 'postgres.log'), '-w', 'start']);
  pg('createdb', ['-h', '127.0.0.1', '-p', String(ports.database), '-U', 'partnerlinks', 'partnerlinks']);
  // The normal migrations first, then the local-only tables, which are not a migration.
  const migrated = spawnSync(process.execPath, ['scripts/release-migrate.cjs', '--initialize-staging'], { cwd: root, windowsHide: true, encoding: 'utf8',
    env: { ...plain, DATABASE_URL: databaseUrl, DB_SSL: 'false', RAILWAY_ENVIRONMENT_NAME: 'staging' } });
  if (migrated.status !== 0) throw new Error('Migrations failed: ' + (migrated.stderr || '').slice(-600));
  const { Client } = createRequire(path.join(root, 'database/package.json'))('pg');
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query(fs.readFileSync(path.join(__dirname, 'tables.sql'), 'utf8'));
    if (!testing) await addMadeUpData(client);
  } finally { await client.end(); }
}

const people = {
  advertiser: { id: randomUUID(), name: 'Made-up advertiser', email: 'advertiser@example.test', home: '/partner-links' },
  partner: { id: randomUUID(), name: 'Made-up partner', email: 'partner@example.test', home: '/publisher/partner-links' },
  admin: { id: randomUUID(), name: 'Made-up CrimFig admin', email: 'admin@example.test', home: '/admin/partner-links' },
};

async function addMadeUpData(client) {
  for (const person of Object.values(people))
    await client.query("INSERT INTO users(id, email, status, is_email_verified) VALUES ($1, $2, 'ACTIVE', true)", [person.id, person.email]);
  await client.query("INSERT INTO platform_roles(key, label, scopes) VALUES ('ads_admin', 'Ads Administrator', ARRAY['ads']) ON CONFLICT DO NOTHING");
  await client.query("INSERT INTO platform_user_role_grants(user_id, role_key, scope, state, source) VALUES ($1, 'ads_admin', 'ads', 'active', 'try-it')", [people.admin.id]);
  for (const [title, pages] of [['Made-up running shoes', ['shoes', 'sale']], ['Made-up cooking class', ['class']]]) {
    const campaign = randomUUID(), stack = randomUUID(), approval = randomUUID();
    await client.query(`INSERT INTO ads_campaigns(id, advertiser_id, title, budget_usd_cents, remaining_budget_usd_cents, status, moderation_status,
      current_submission_id, approved_submission_id, approved_revision) VALUES ($1, $2, $3, 5000, 5000, 'active', 'approved', $4, $4, 1)`,
    [campaign, people.advertiser.id, title, approval]);
    await client.query("INSERT INTO ads_creative_stacks(id, campaign_id, name, position) VALUES ($1, $2, 'Ads', 1)", [stack, campaign]);
    for (const page of pages)
      await client.query("INSERT INTO ads_creatives(campaign_id, ad_stack_id, destination_url, review_status) VALUES ($1, $2, $3, 'approved')",
        [campaign, stack, `${signIn}/shop/${page}`]);
  }
}

/** The made-up shop. It remembers its visitor's code and signs each result on its own server, as a real shop would. */
const shop = { connection: '', broken: false, orders: 0, last: '' };
const readForm = async req => { let body = ''; for await (const part of req) body += part; return new URLSearchParams(body); };
async function sendResult(body) {
  const [offer, key] = shop.connection.split('.');
  if (!key) return 'Paste the connection code first.';
  const time = String(Math.floor(Date.now() / 1000));
  const text = [time, body.event, body.id, body.visit || '', body.source || '', body.happenedAt || '', body.reason || ''].join('\n');
  const response = await fetch(`http://127.0.0.1:${ports.api}/api/v1/partner-links/results`, { method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'X-CrimFig-Offer': offer, 'X-CrimFig-Time': time, 'X-CrimFig-Signature': createHmac('sha256', key).update(text).digest('hex') } });
  const answer = await response.json();
  return `CrimFig answered: ${answer.data?.result?.replaceAll('_', ' ') ?? answer.message}`;
}
async function shopAction(req, action, visit) {
  const form = await readForm(req);
  if (action === 'settings') { shop.connection = (form.get('connection') || '').trim(); shop.broken = form.get('broken') === 'on'; return 'Shop settings saved.'; }
  if (action === 'buy') {
    shop.last = `ORDER-${++shop.orders}`;
    return `${shop.last} is paid. ` + await sendResult({ event: 'confirmed', id: shop.last, visit: shop.broken ? 'lost' : visit || '', source: form.get('source') === 'app' ? 'app' : 'website', happenedAt: new Date().toISOString() });
  }
  if (action === 'refund') return shop.last ? `${shop.last} is refunded. ` + await sendResult({ event: 'cancelled', id: shop.last, reason: 'The buyer returned it.' }) : 'Buy something first.';
  return 'Unknown action.';
}
/** Moves results back in time, so a 30-day hold can be tried today. */
async function skipDays() {
  const { Client } = createRequire(path.join(root, 'database/package.json'))('pg');
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query("UPDATE partner_links.visits SET opened_at = opened_at - interval '31 days'");
    await client.query("UPDATE partner_links.results SET happened_at = happened_at - interval '31 days', hold_until = hold_until - interval '31 days', received_at = received_at - interval '31 days'");
  } finally { await client.end(); }
}

/** A pretend sign-in for the made-up people, and the made-up shop their links open. */
function startSignIn() {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const token = person => {
    const now = Math.floor(Date.now() / 1000);
    const body = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ sub: person.id, email: person.email, type: 'access', iat: now, exp: now + 3600 })}`;
    return `${body}.${createHmac('sha256', jwtSecret).update(body).digest('base64url')}`;
  };
  const answer = async (req, res) => {
    const url = new URL(req.url, signIn);
    const person = people[/(?:^|; )try_as=(\w+)/.exec(req.headers.cookie || '')?.[1]];
    const page = body => { res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><meta name="viewport" content="width=device-width"><title>Try partner links</title><body style="font:16px sans-serif;max-width:32rem;margin:2rem auto;padding:0 1rem">${body}`); };
    const json = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.headers.origin === web) {
      res.setHeader('Access-Control-Allow-Origin', web); res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Headers', 'content-type, authorization'); res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH');
    }
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    // Lets the website renew its session. Only one tab is expected here, so no lock is needed.
    if (url.pathname === '/session-coordinator') return page(`<script>
      const id = new URLSearchParams(location.search).get('id'), send = type => parent.postMessage({ scope: 'crimfig-refresh-lock', version: 1, id, type }, ${JSON.stringify(web)});
      addEventListener('message', event => { if (event.origin === ${JSON.stringify(web)} && event.data?.type === 'acquire') send('unsupported'); });
      send('ready');</script>`);
    if (url.pathname === '/api/v1/auth/refresh') return person ? json(200, { accessToken: token(person), expiresIn: 3600 }) : json(401, {});
    if (url.pathname === '/api/v1/auth/me') return json(200, { userId: person?.id ?? '', email: person?.email ?? '', emailVerified: true, preferredLocale: 'en', timeZone: null,
      avatar: { kind: 'default', presetId: 'default', label: 'Default', alt: '', url: '', version: 1 } });
    if (url.pathname === '/api/v1/auth/logout') { res.setHeader('Set-Cookie', 'try_as=; Path=/; Max-Age=0'); return json(200, {}); }
    const chosen = people[url.pathname.slice('/as/'.length)];
    if (url.pathname.startsWith('/as/') && chosen) {
      res.writeHead(302, { 'Set-Cookie': `try_as=${url.pathname.slice('/as/'.length)}; Path=/; HttpOnly; SameSite=Lax`, Location: web + chosen.home });
      return res.end();
    }
    if (url.pathname === '/skip-days' && req.method === 'POST') { await skipDays(); return page('<h1>31 days passed</h1><p>The admin can now release earnings.</p><p><a href="/">Back</a></p>'); }
    if (/^\/shop\/\w+$/.test(url.pathname)) {
      const saved = /(?:^|; )shop_visit=([\w-]+)/.exec(req.headers.cookie || '')?.[1];
      const visit = url.searchParams.get('cf_visit') || saved;
      if (/^[\w-]{1,64}$/.test(visit || '')) res.setHeader('Set-Cookie', `shop_visit=${visit}; Path=/shop; HttpOnly; SameSite=Lax`);
      const said = req.method === 'POST' ? await shopAction(req, url.pathname.slice('/shop/'.length), saved) : '';
      const safe = value => value.replace(/[&<>"]/g, letter => `&#${letter.charCodeAt(0)};`);
      return page(`<h1>Made-up shop</h1>${said ? `<p role="status"><strong>${safe(said)}</strong></p>` : '<p>This is the approved page. The partner link worked.</p>'}
        <form method="post" action="/shop/buy"><p><label>Buy in the <select name="source"><option>website</option><option>app</option></select></label> <button>Buy now</button></p></form>
        <form method="post" action="/shop/refund"><p><button>Refund the last order</button></p></form>
        <form method="post" action="/shop/settings"><h2>Shop settings</h2><p><label>Connection code<br><input name="connection" style="width:100%;font:inherit" value="${safe(shop.connection)}"></label></p>
        <p><label><input type="checkbox" name="broken" ${shop.broken ? 'checked' : ''}> Break tracking (the shop loses the visit code)</label></p><p><button>Save settings</button></p></form>`);
    }
    return page(`<h1>Try partner links</h1><p>These people are made up. Choose one:</p>${Object.entries(people)
      .map(([key, value]) => `<p><a href="/as/${key}">${value.name}</a></p>`).join('')}
      <p><a href="/shop/home">Made-up shop</a></p><form method="post" action="/skip-days"><button>Pretend 31 days passed</button></form>`);
  };
  server = http.createServer((req, res) => { answer(req, res).catch(error => { console.error(error.message); if (!res.headersSent) res.writeHead(500); res.end('Something went wrong.'); }); });
  return new Promise((resolve, reject) => server.once('error', reject).listen(ports.signIn, 'localhost', resolve));
}

function start(name, args, cwd, env) {
  const log = fs.openSync(path.join(temp, name + '.log'), 'w');
  const child = spawn(process.execPath, args, { cwd, windowsHide: true, stdio: ['ignore', log, log], env: { ...plain, ...env } });
  child.once('exit', code => { if (!stopped) { console.error(`${name} stopped (${code}):\n` + fs.readFileSync(path.join(temp, name + '.log'), 'utf8').slice(-1500)); stop(1); } });
  children.push(child);
}
async function ready(url) {
  for (let i = 0; i < 120 && !stopped; i++) {
    try { if ((await fetch(url, { signal: AbortSignal.timeout(60000) })).status < 500) return; } catch { /* Still starting. */ }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error(url + ' did not start');
}

function stop(code = 0) {
  if (stopped) return;
  stopped = true;
  for (const child of children) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  server?.close();
  if (databaseStarted) try { pg('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']); } catch { console.error('The database may still be running. Files are in ' + temp); }
  if (!fs.existsSync(path.join(data, 'postmaster.pid'))) try { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch { console.error('Could not delete ' + temp); }
  process.exit(code);
}
process.on('SIGINT', () => stop()); process.on('SIGTERM', () => stop());

const isFree = port => new Promise(resolve => {
  const probe = net.createServer().once('error', () => resolve(false));
  probe.listen(port, () => probe.close(() => resolve(true)));
});
async function requireFreePorts() {
  // Other work on this computer may use some of the website's local ports.
  if (!testing) for (const port of [3106, 3105, 3107, 3006, 3005]) if (await isFree(port)) { ports.web = port; break; }
  web = `http://localhost:${ports.web}`;
  for (const port of testing ? [ports.database] : Object.values(ports))
    if (!await isFree(port)) throw new Error(`Port ${port} is in use. Close the other copy of this, or the program using it, and try again.`);
}

(async () => {
  await requireFreePorts();
  console.log('Making a temporary database...');
  await startDatabase();
  if (testing) {
    const result = spawnSync(process.execPath, ['node_modules/jest/bin/jest.js', '--config', 'auth/jest.config.js', '--runInBand', '--runTestsByPath',
      'auth/test/security/plan0217-partner-links-postgres.spec.ts'], { cwd: root, windowsHide: true, stdio: 'inherit', env: { ...plain, PLAN0217_PG_URL: databaseUrl, PARTNER_ID_KEY: randomBytes(32).toString('hex') } });
    return stop(result.status ?? 1);
  }
  await startSignIn();
  const main = path.join(root, 'api/ads-api/dist/api/ads-api/src/main.js');
  if (!fs.existsSync(path.join(path.dirname(main), 'local-only/partner-links/partner-links.service.js')))
    throw new Error('Build the server first: pnpm --filter @crimfig/ads-api build');
  console.log('Starting the server and the website. The first time takes a minute or two...');
  start('server', [main], temp, { NODE_ENV: 'development', LOCAL_PARTNER_LINKS: 'true', PORT: String(ports.api), DATABASE_URL: databaseUrl, DB_SSL: 'false', DB_POOL_MAX: '4',
    PARTNER_ID_KEY: randomBytes(32).toString('hex'), JWT_ACCESS_SECRET: jwtSecret, ADS_IMPRESSION_SIGNING_KEY: randomBytes(32).toString('hex'), ADS_PUBLIC_URL: web });
  await ready(`http://127.0.0.1:${ports.api}/api/v1/health`);
  const next = createRequire(path.join(websiteFolder, 'package.json')).resolve('next/dist/bin/next');
  start('website', [next, 'dev', '-H', 'localhost', '-p', String(ports.web)], websiteFolder, { LOCAL_PARTNER_LINKS: 'true', NEXT_TELEMETRY_DISABLED: '1',
    ADS_API_BACKEND_URL: `http://127.0.0.1:${ports.api}`, AUTH_API_BACKEND_URL: signIn, NEXT_PUBLIC_AUTH_WEB_URL: signIn, NEXT_PUBLIC_ADS_WEB_URL: web });
  await ready(web + '/partner-links');
  console.log(`\nReady. Open ${signIn}\nPress Ctrl+C here to stop.\n`);
})().catch(error => { console.error(error.message); stop(1); });
