/* global require, process, console, __dirname, setTimeout */
// Try ads in mobile apps (PLAN-0221) on your own computer, with a made-up app and test ads:
//   1. cd api/ads-api/src/staging-only/mobile-ads/preview && flutter build web --no-web-resources-cdn
//   2. pnpm --filter @crimfig/shared --filter @crimfig/database build
//   3. node api/ads-api/src/staging-only/mobile-ads/try-it.cjs      (then open http://localhost:3221)
// Press Ctrl+C to stop. The temporary database is deleted. Add --test to run the PostgreSQL tests instead.
// It reads no .env file and never uses an existing database.
const { spawnSync } = require('node:child_process');
const { randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const root = path.resolve(__dirname, '../../../../..');
const postgres = process.env.POSTGRES_BIN || 'C:\\Program Files\\PostgreSQL\\17\\bin';
const testing = process.argv.includes('--test');
const ports = { database: testing ? 25475 : 25474, web: 3221 };
if (Object.keys(process.env).some(key => /^RAILWAY_/i.test(key))) { console.error('This runs only on your own computer.'); process.exit(1); }

/** A forced stop, such as the Stop button in a preview pane, skips the clean-up. Only this script's own folder name and port match. */
function clearLeftovers() {
  for (const name of fs.readdirSync(os.tmpdir()).filter(item => item.startsWith('crimfig-mobile-ads-'))) {
    const old = path.join(os.tmpdir(), name);
    let port;
    try { port = fs.readFileSync(path.join(old, 'data/postmaster.pid'), 'utf8').split('\n')[3]?.trim(); } catch { continue; }
    if (port !== String(ports.database)) continue;
    try { pg('pg_ctl', ['-D', path.join(old, 'data'), '-m', 'fast', '-w', 'stop']); } catch { /* It had already ended. */ }
    fs.rmSync(old, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'crimfig-mobile-ads-'));
const data = path.join(temp, 'data'), password = randomBytes(24).toString('hex');
const databaseUrl = `postgresql://mobileads:${password}@127.0.0.1:${ports.database}/mobileads`;
const plain = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(path|pathext|systemroot|windir|comspec|temp|tmp|home|userprofile|appdata|localappdata|programfiles|systemdrive)$/i.test(key)));
/** Matches the made-up app in preview/lib/main.dart. */
const app = { package: 'ng.example.bustimes', key: 'a1'.repeat(32), slot: 'app_bustimesbottom01' };
let started = false, server, stopped = false;

function pg(name, args) {
  const result = spawnSync(path.join(postgres, name + '.exe'), args, { encoding: 'utf8', windowsHide: true, timeout: 120000,
    stdio: name === 'pg_ctl' ? 'ignore' : 'pipe', env: { ...plain, PGPASSWORD: password } });
  if (result.error || result.status !== 0) throw new Error(`${name} failed: ${(result.stderr || result.error?.message || '').slice(-600)}`);
}

function startDatabase() {
  const passwordFile = path.join(temp, 'password');
  fs.writeFileSync(passwordFile, password, { mode: 0o600 });
  pg('initdb', ['-D', data, '-U', 'mobileads', '--pwfile', passwordFile, '--auth=scram-sha-256', '--encoding=UTF8', '--no-locale', '--no-sync']);
  fs.unlinkSync(passwordFile);
  fs.appendFileSync(path.join(data, 'postgresql.conf'), `\nlisten_addresses='127.0.0.1'\nport=${ports.database}\nfsync=off\nshared_buffers=16MB\nmax_connections=20\n`);
  started = true;
  pg('pg_ctl', ['-D', data, '-l', path.join(temp, 'postgres.log'), '-w', 'start']);
  pg('createdb', ['-h', '127.0.0.1', '-p', String(ports.database), '-U', 'mobileads', 'mobileads']);
  const migrated = spawnSync(process.execPath, ['scripts/release-migrate.cjs', '--initialize-staging'], { cwd: root, windowsHide: true, encoding: 'utf8',
    env: { ...plain, DATABASE_URL: databaseUrl, DB_SSL: 'false', RAILWAY_ENVIRONMENT_NAME: 'staging' } });
  if (migrated.status !== 0) throw new Error('Migrations failed: ' + (migrated.stderr || '').slice(-600));
}

/** The real module, guard and database, without the rest of the Ads API. Apps do not sign in, so no account is needed. */
async function startPreview() {
  const built = path.join(__dirname, 'preview/build/web');
  if (!fs.existsSync(path.join(built, 'index.html'))) throw new Error('Build the preview first. See the top of this file.');
  Object.assign(process.env, { NODE_ENV: 'development', STAGING_MOBILE_ADS: 'true', DATABASE_URL: databaseUrl, ADS_IMPRESSION_SIGNING_KEY: randomBytes(32).toString('hex') });
  delete process.env.APP_ENV;
  await require('./setup.cjs').setup();
  const fromApi = Module.createRequire(path.join(root, 'api/ads-api/package.json')), ts = Module.createRequire(path.join(root, 'package.json'))('typescript');
  fromApi('reflect-metadata');
  Module._extensions['.ts'] = (mod, file) => mod._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), { fileName: file, compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, experimentalDecorators: true, emitDecoratorMetadata: true, esModuleInterop: true } }).outputText, file);
  const { Pool } = Module.createRequire(path.join(root, 'database/package.json'))('pg');
  const pool = new Pool({ connectionString: databaseUrl, max: 4 });
  pool.on('error', () => {});
  const owner = randomUUID();
  await pool.query("INSERT INTO users(id, email, status) VALUES ($1, 'bus-times@example.test', 'ACTIVE')", [owner]);
  await pool.query(`WITH a AS (INSERT INTO mobile_ads_staging.apps(owner_user_id, name, package_name, signing_key_sha256) VALUES ($1, 'Bus Times (made up)', $2, $3) RETURNING id)
    INSERT INTO mobile_ads_staging.slots(app_id, code, name) SELECT id, $4, 'Bottom of the timetable' FROM a`, [owner, app.package, app.key, app.slot]);
  const { DATABASE_TOKEN } = require('../../modules/database/database.module.ts');
  const [feature] = require('../../local-features.ts').stagingFeatureModules();
  if (!feature) throw new Error('The lock refused to open');
  const { ValidationPipe } = fromApi('@nestjs/common'), { NestFactory } = fromApi('@nestjs/core'), { drizzle } = fromApi('drizzle-orm/node-postgres');
  class SharedDatabase {}
  class Preview {}
  const nest = await NestFactory.create({ module: Preview, imports: [feature, { module: SharedDatabase, global: true,
    providers: [{ provide: DATABASE_TOKEN, useValue: drizzle(pool) }], exports: [DATABASE_TOKEN] }] }, { logger: ['error', 'warn'] });
  nest.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  require('../../contracts/api-configuration.ts').configureAdsApi(nest);
  nest.useStaticAssets(built);
  await nest.listen(ports.web, '127.0.0.1');
  server = { close: async () => { await nest.close(); await pool.end(); } };
  console.log(`Ready: http://localhost:${ports.web}`);
}

async function stop(code) {
  if (stopped) return;
  stopped = true;
  try { await server?.close(); } catch { /* Stopping anyway. */ }
  if (started) try { pg('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']); } catch (error) { console.error(error.message); }
  await new Promise(done => setTimeout(done, 300));
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  process.exit(code);
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(signal, () => stop(0));

(async () => {
  clearLeftovers();
  startDatabase();
  if (!testing) return startPreview();
  const result = spawnSync(process.execPath, [path.join(root, 'node_modules/jest/bin/jest.js'), '--runInBand', '--testTimeout=30000', ...process.argv.slice(3), 'plan0221'],
    { cwd: path.join(root, 'auth'), windowsHide: true, stdio: 'inherit', env: { ...plain, PLAN0221_PG_URL: databaseUrl } });
  await stop(result.status ?? 1);
})().catch(async error => { console.error(error.message); await stop(1); });
