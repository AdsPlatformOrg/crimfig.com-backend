/* global require, process, console, __dirname */
// Temporary local PostgreSQL built from the real migrations. Add --plan0191 for the money action tests, --plan0198 for live ad replacements, --plan0201 for the website review tests, --plan0202 for whole campaign reviews and result emails, --plan0203 for review reasons and finished campaigns, --plan0207 for the admin ad slot page, --plan0208 for staff sign-in codes, --plan0233 for CrimFig news choices, --plan0210 for email confirmation, --plan0216 for slots that confirm themselves --plan0234 for reward pots, --plan0237 for political ads or --plan0173 for account deletion requests. Never reads .env files or existing databases.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const root = path.resolve(__dirname, '..');
const bin = 'C:\\Program Files\\PostgreSQL\\17\\bin';
const ports = { plan0190: '25453', plan0191: '25454', plan0198: '25455', plan0201: '25461', plan0202: '25462', plan0203: '25456', plan0207: '25467', plan0208: '25468', plan0210: '25470', plan0216: '25471', plan0173: '25483', plan0173steps: '25486', plan0233: '25488', plan0234: '25491', plan0237: '25494' };
const plan = Object.keys(ports).find(name => process.argv.includes('--' + name)) || 'plan0190';
const port = ports[plan];
const temp = fs.mkdtempSync(path.join(os.tmpdir(), `crimfig-${plan}-pg-`));
const data = path.join(temp, 'data'), log = path.join(temp, 'postgres.log'), passwordFile = path.join(temp, 'password');
const password = randomBytes(32).toString('hex');
let started = false, exitCode = 1;
function pg(name, args) {
  const result = spawnSync(path.join(bin, name + '.exe'), args, { encoding: 'utf8', windowsHide: true, timeout: 180000,
    stdio: name === 'pg_ctl' ? 'ignore' : 'pipe', env: { ...process.env, PGPASSWORD: password } });
  if (result.error || result.status !== 0) throw new Error(`${name} failed: ${(result.stderr || '').slice(-1000)}`);
}
try {
  fs.writeFileSync(passwordFile, password, { mode: 0o600 });
  pg('initdb', ['-D', data, '-U', 'plan0009test', '--pwfile', passwordFile, '--auth=scram-sha-256', '--encoding=UTF8', '--no-locale', '--no-sync']);
  fs.unlinkSync(passwordFile);
  fs.appendFileSync(path.join(data, 'postgresql.conf'), `\nlisten_addresses='127.0.0.1'\nport=${port}\nfsync=off\n`);
  started = true;
  pg('pg_ctl', ['-D', data, '-l', log, '-w', 'start']);
  pg('createdb', ['-h', '127.0.0.1', '-p', port, '-U', 'plan0009test', 'plan0009_test']);
  const url = `postgresql://plan0009test:${password}@127.0.0.1:${port}/plan0009_test`;
  const migrated = spawnSync(process.execPath, ['scripts/release-migrate.cjs', '--initialize-staging'], { cwd: root, windowsHide: true, stdio: 'inherit',
    env: { ...process.env, DATABASE_URL: url, DB_SSL: 'false', RAILWAY_ENVIRONMENT_NAME: 'staging' } });
  if (migrated.status) throw new Error('Migrations failed');
  exitCode = spawnSync(process.execPath, ['node_modules/jest/bin/jest.js', '--config', 'auth/jest.config.js', '--runInBand', '--runTestsByPath',
    `auth/test/security/${plan}-postgres.spec.ts`, ...process.argv.slice(2).filter(arg => arg !== '--' + plan)], { cwd: root, windowsHide: true, stdio: 'inherit', env: { ...process.env, [`${plan.toUpperCase()}_PG_URL`]: url } }).status ?? 1;
} catch (error) { console.error(error.message); }
finally {
  if (started) try { pg('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']); } catch { console.error('Shutdown unconfirmed; files kept at ' + temp); }
  if (!fs.existsSync(path.join(data, 'postmaster.pid'))) fs.rmSync(temp, { recursive: true, force: true });
}
process.exitCode = exitCode;
