/* global require, process, console, __dirname */
// Disposable Windows PostgreSQL fallback. Never reads application .env or existing DB data.
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const root = path.resolve(__dirname, '..');
const postgresPort = process.argv.includes('--plan0155') ? '25490' : process.argv.includes('--bonus-reserve') ? '25457' : process.argv.includes('--platform-access') ? '25456' : process.argv.includes('--report-access') ? '25451' : process.argv.includes('--support') ? '25440' : process.argv.includes('--milestones') ? '25449' : process.argv.includes('--plan0099-sort') ? '25439' :
  process.argv.includes('--plan0144') ? '25444' : process.argv.includes('--plan0150') ? '25452' : '25432';
const binaries = 'C:\\Program Files\\PostgreSQL\\17\\bin';
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'crimfig-plan0009-pg-'));
const data = path.join(temp, 'data');
const passwordFile = path.join(temp, 'password');
const password = randomBytes(32).toString('hex');
let initialized = false, started = false, stopped = false, exitCode = 1;
let redis;
function pg(binary, args) {
  const result = spawnSync(path.join(binaries, binary + '.exe'), args, {
    encoding: 'utf8', windowsHide: true, timeout: 60000,
    // PostgreSQL inherits Windows pipe handles; use its logfile, not captured parent pipes.
    stdio: binary === 'pg_ctl' ? 'ignore' : 'pipe',
    env: { ...process.env, PGPASSWORD: password },
  });
  if (result.error || result.status !== 0) {
    if (binary === 'pg_ctl' && fs.existsSync(path.join(temp, 'postgres.log'))) {
      console.error(fs.readFileSync(path.join(temp, 'postgres.log'), 'utf8').slice(-3000));
    }
    throw new Error(`${binary} failed (${result.error?.code || result.status}): ${(result.stderr || '').slice(-1500)}`);
  }
}
try {
  if (process.env.PLAN0009_PG_URL) throw new Error('Unset PLAN0009_PG_URL before using this isolated runner');
  if (process.env.PLAN0009_REDIS_URL) throw new Error('Unset PLAN0009_REDIS_URL before using this isolated runner');
  if ((process.argv.includes('--provider-only') || process.argv.includes('--transfer-only')) && !process.argv.includes('--provider-env')) throw new Error('Provider-only acceptance requires an explicit --provider-env file');
  fs.writeFileSync(passwordFile, password, { mode: 0o600 });
  pg('initdb', ['-D', data, '-U', 'plan0009test', '--pwfile', passwordFile, '--auth=scram-sha-256', '--encoding=UTF8', '--no-locale']);
  initialized = true;
  fs.unlinkSync(passwordFile);
  fs.appendFileSync(path.join(data, 'postgresql.conf'), `\nlisten_addresses='127.0.0.1'\nport=${postgresPort}\n`);
  pg('pg_ctl', ['-D', data, '-l', path.join(temp, 'postgres.log'), '-w', 'start']);
  started = true;
  pg('createdb', ['-h', '127.0.0.1', '-p', postgresPort, '-U', 'plan0009test', 'plan0009_test']);
  console.log(`Isolated PostgreSQL 17 SCRAM cluster ready on loopback ${postgresPort}. Existing services untouched.`);
  if (process.argv.includes('--oauth')) {
    const redisConfig = path.join(temp, 'redis.conf');
    fs.writeFileSync(redisConfig, `bind 127.0.0.1\nport 26379\nprotected-mode yes\nrequirepass ${password}\nsave ""\nappendonly no\ndir "${temp.replace(/\\/g, '/')}"\n`);
    redis = spawn('C:\\laragon\\bin\\redis\\redis-x64-5.0.14.1\\redis-server.exe', [redisConfig], { windowsHide: true, stdio: 'ignore' });
    const readyScript = `const net=require('node:net'),s=net.connect(26379,'127.0.0.1');let data='';
      s.on('error',()=>process.exit(1));s.setTimeout(1000,()=>process.exit(1));
      s.on('connect',()=>s.write('AUTH '+process.env.PLAN0009_REDIS_PASSWORD+'\\r\\nPING\\r\\n'));
      s.on('data',chunk=>{data+=chunk;if(data.includes('+PONG'))process.exit(0);if(data.includes('-ERR')||data.includes('-WRONGPASS'))process.exit(1);});`;
    let ready = false;
    for (let attempt = 0; attempt < 10; attempt++) {
      const check = spawnSync(process.execPath, ['-e', readyScript], { windowsHide: true, stdio: 'ignore', timeout: 2000,
        env: { ...process.env, PLAN0009_REDIS_PASSWORD: password } });
      if (check.status === 0) { ready = true; break; }
    }
    if (!ready) throw new Error('Owned isolated Redis did not authenticate on loopback 26379');
    console.log('Owned isolated password-protected Redis ready on loopback 26379.');
  }
  if (process.argv.includes('--reconcile-snapshot')) {
    const snapshot = path.resolve(process.argv[process.argv.indexOf('--reconcile-snapshot') + 1] || '');
    const ownedRecovery = path.resolve(root, '../.production-recovery');
    if (path.dirname(snapshot) !== ownedRecovery || !snapshot.endsWith('.dump')) throw new Error('Use an owned recovery snapshot only');
    pg('pg_restore', ['-h', '127.0.0.1', '-p', '25432', '-U', 'plan0009test', '-d', 'plan0009_test', '--no-owner', '--no-privileges', '--exit-on-error', snapshot]);
    const env = { ...process.env, DATABASE_URL: `postgresql://plan0009test:${password}@127.0.0.1:25432/plan0009_test`, DB_SSL: 'false' };
    const upgraded = spawnSync(process.execPath, ['scripts/release-migrate.cjs'], { cwd: root, windowsHide: true, encoding: 'utf8', env });
    if (upgraded.status) throw new Error('Restored snapshot schema upgrade did not pass guarded migration checks');
    const audit = `const {createRequire}=require('node:module'),fs=require('node:fs'),path=require('node:path');
      const load=createRequire(path.resolve('database/package.json')),{Client}=load('pg');
      const client=new Client({connectionString:process.env.DATABASE_URL,options:'-c default_transaction_read_only=on -c statement_timeout=5000 -c lock_timeout=3000'});
      (async()=>{try{await client.connect();const results=await client.query(fs.readFileSync('../docs/architecture/PLAN-0009-financial-reconciliation.sql','utf8'));
        console.log(JSON.stringify({snapshotRestored:true,schemaUpgraded:true,readOnly:true,findings:results.filter(r=>r.command==='SELECT').map((r,i)=>({check:i+1,rows:r.rowCount}))}));
      }finally{await client.end();}})().catch(()=>{console.error('Read-only snapshot audit failed; no customer rows printed');process.exitCode=1;});`;
    const checked = spawnSync(process.execPath, ['-e', audit], { cwd: root, windowsHide: true, encoding: 'utf8', env });
    if (checked.status) throw new Error('Read-only restored snapshot reconciliation failed');
    console.log(checked.stdout.trim());
    exitCode = 0;
  } else if ((process.argv.includes('--plan0104-migration') || process.argv.includes('--release-readiness'))) {
    const env = { ...process.env, DATABASE_URL: `postgresql://plan0009test:${password}@127.0.0.1:25432/plan0009_test`, DB_SSL: 'false' };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const run = spawnSync(process.execPath, ['scripts/release-migrate.cjs', '--initialize-staging'], {
        cwd: root, windowsHide: true, encoding: 'utf8', env: { ...env, RAILWAY_ENVIRONMENT_NAME: 'staging' },
      });
      if (run.status !== 0) throw new Error(`Migration verification failed: ${run.stderr}`);
    }
    const verify = `const {createRequire}=require('node:module');
      const {Client}=createRequire(require('node:path').resolve('database/package.json'))('pg');
      const c=new Client({connectionString:process.env.DATABASE_URL});
      (async()=>{try{await c.connect();const {rows}=await c.query(\`SELECT
        EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='ads_clicks' AND column_name='recording_reason' AND is_nullable='YES') AS reason,
        EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND tablename='ads_clicks' AND indexdef LIKE '%(interaction_id)%') AS linkage\`);
        if (!rows[0].reason || !rows[0].linkage) throw new Error('Click receipt schema is incomplete');
      }finally{await c.end();}})().catch(error=>{console.error(error.message);process.exitCode=1;});`;
    const checked = spawnSync(process.execPath, ['-e', verify], { cwd: root, windowsHide: true, encoding: 'utf8', env });
    if (checked.status !== 0) throw new Error(checked.stderr || 'Click receipt schema verification failed');
    console.log('Click receipt recording reason and linkage index verified after migration and replay.');
    if (process.argv.includes('--release-readiness')) {
      const readiness = spawnSync(process.execPath, ['scripts/verify-upgrade-readiness.cjs'], {
        cwd: root, windowsHide: true, encoding: 'utf8', env,
      });
      if (readiness.status !== 0) throw new Error(readiness.stderr || 'Release readiness integration failed');
      console.log(readiness.stdout.trim());
    }

    exitCode = 0;
  } else if (process.argv.includes('--migrations')) {
    const env = { ...process.env, DATABASE_URL: `postgresql://plan0009test:${password}@127.0.0.1:25432/plan0009_test`, DB_SSL: 'false' };
    const baseline = path.join(temp, 'baseline');
    fs.mkdirSync(path.join(baseline, 'meta'), { recursive: true });
    const journal = JSON.parse(fs.readFileSync(path.join(root, 'database/migrations/meta/_journal.json'), 'utf8'));
    fs.writeFileSync(path.join(baseline, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: journal.entries.slice(0, 1) }));
    fs.copyFileSync(path.join(root, 'database/migrations', journal.entries[0].tag + '.sql'), path.join(baseline, journal.entries[0].tag + '.sql'));
    const bootstrap = `const {createRequire}=require('node:module'); const load=createRequire(require('node:path').resolve('database/package.json'));
      const {Client}=load('pg'),{drizzle}=load('drizzle-orm/node-postgres'),{migrate}=load('drizzle-orm/node-postgres/migrator');
      const c=new Client({connectionString:process.env.DATABASE_URL});
      (async()=>{try{await c.connect();await migrate(drizzle(c),{migrationsFolder:process.env.BASELINE_MIGRATIONS_DIR});}finally{await c.end();}})().catch(()=>{process.exitCode=1;});`;
    const first = spawnSync(process.execPath, ['-e', bootstrap], { cwd: root, windowsHide: true, encoding: 'utf8', env: { ...env, BASELINE_MIGRATIONS_DIR: baseline } });
    if (first.status) throw new Error('Initial-schema fixture failed');
    for (const args of [['scripts/release-migrate.cjs'], ['scripts/deployment-db-preflight.cjs'], ['scripts/release-migrate.cjs']]) {
      const run = spawnSync(process.execPath, args, { cwd: root, windowsHide: true, encoding: 'utf8', env });
      if (run.status !== 0) throw new Error(`Migration verification failed: ${run.stderr}`);
      if (args[0].includes('preflight')) {
        const line = run.stdout.split('\n').find(value => value.includes('Missing current columns:'));
        if (!line?.trimEnd().endsWith('[]')) {
          throw new Error(line?.trim() || 'Migration preflight did not report application columns');
        }
      }
    }
    const corrupt = `const {createRequire}=require('node:module');const load=createRequire(require('node:path').resolve('database/package.json'));
      const {Client}=load('pg'),c=new Client({connectionString:process.env.DATABASE_URL});
      (async()=>{try{await c.connect();await c.query("UPDATE drizzle.__drizzle_migrations SET hash='unknown-test-history' WHERE id=1");}finally{await c.end();}})().catch(()=>{process.exitCode=1;});`;
    const changed = spawnSync(process.execPath, ['-e', corrupt], { cwd: root, windowsHide: true, encoding: 'utf8', env });
    if (changed.status) throw new Error('Unknown-history fixture failed');
    const rejected = spawnSync(process.execPath, ['scripts/release-migrate.cjs'], { cwd: root, windowsHide: true, encoding: 'utf8', env });
    if (rejected.status === 0 || !rejected.stderr.includes('Migration history mismatch')) throw new Error('Unknown migration history was not rejected');
    console.log('Initial-schema upgrade, schema columns, idempotent replay and unknown-history rejection PASS.');
    pg('createdb', ['-h', '127.0.0.1', '-p', '25432', '-U', 'plan0009test', 'plan0009_empty']);
    const emptyEnv = { ...env, DATABASE_URL: env.DATABASE_URL.replace('/plan0009_test', '/plan0009_empty') };
    for (const [name, args, environment, shouldPass] of [
      ['unflagged empty schema', [], emptyEnv, false],
      ['production initialization', ['--initialize-staging'], { ...emptyEnv, RAILWAY_ENVIRONMENT_NAME: 'production' }, false],
      ['explicit empty staging', ['--initialize-staging'], { ...emptyEnv, RAILWAY_ENVIRONMENT_NAME: 'staging' }, true],
      ['staging replay', ['--initialize-staging'], { ...emptyEnv, RAILWAY_ENVIRONMENT_NAME: 'staging' }, true],
    ]) {
      const checked = spawnSync(process.execPath, ['scripts/release-migrate.cjs', ...args], { cwd: root, windowsHide: true, encoding: 'utf8', env: environment });
      if ((checked.status === 0) !== shouldPass) throw new Error(`Staging initialization safeguard failed: ${name}`);
    }
    console.log('Empty-schema refusal, production flag refusal, explicit staging initialization and replay PASS.');
    exitCode = 0;
  } else {
  const providerIndex = process.argv.indexOf('--provider-env');
  const providerEnv = providerIndex < 0 ? undefined : path.resolve(root, process.argv[providerIndex + 1] || 'api/billing-api/.env');
  if (providerEnv && !providerEnv.startsWith(root + path.sep)) throw new Error('Provider configuration must be inside this backend workspace');
  if (process.argv.includes('--plan0099-sort')) fs.mkdirSync(path.resolve(root, '../docs/reviews/plan-0099'), { recursive: true });
  const result = spawnSync(process.execPath, ['node_modules/jest/bin/jest.js', '--config', 'auth/jest.config.js',
    '--runInBand', '--runTestsByPath', ...(process.argv.includes('--plan0155') ? ['auth/test/security/plan0155-postgres.spec.ts'] : process.argv.includes('--bonus-reserve') ? ['auth/test/security/bonus-reservation-postgres.spec.ts'] : process.argv.includes('--platform-access') ? ['auth/test/security/plan0156-postgres.spec.ts','--json','--outputFile=../docs/reviews/plan-0156/postgres-integration.json'] : process.argv.includes('--report-access') ? ['auth/test/security/plan0144-access-postgres.spec.ts','--json','--outputFile=../docs/reviews/plan-0144/access-integration.json'] : process.argv.includes('--milestones') ? ['auth/test/security/plan0149-postgres.spec.ts','--json','--outputFile=../docs/reviews/plan-0149/backend-integration.json'] : process.argv.includes('--support') ? ['auth/test/security/plan0140-support-postgres.spec.ts','--json','--outputFile=../docs/reviews/plan-0140/backend-integration.json'] : process.argv.includes('--plan0116') ? ['auth/test/security/plan0116-fx-postgres.spec.ts'] : process.argv.includes('--plan0099-sort') ? ['auth/test/security/plan0099-sort-postgres.spec.ts','--json','--outputFile=../docs/reviews/plan-0099/backend-sort-integration-results.json'] : process.argv.includes('--gateway') ? ['auth/test/security/plan0097-gateway-integration.spec.ts','--json','--outputFile=../docs/reviews/plan-0097/gateway-integration-results.json'] : (process.argv.includes('--moderation') || process.argv.includes('--plan0123')) ? ['auth/test/security/plan0077-integration.spec.ts','--json','--outputFile=../docs/reviews/plan-0077/backend-integration-results.json'] : ['auth/test/security/funding-postgres.spec.ts']),
    ...(process.argv.includes('--delivery-readiness') ? ['--testNamePattern','PLAN0079 owner-scoped','--json','--outputFile=../docs/reviews/plan-0079/backend-integration-results.json'] : []),
    ...(process.argv.includes('--plan0081-readiness') ? ['--testNamePattern','PLAN0081 readiness','--json','--outputFile=../docs/reviews/plan-0081/backend-integration-results.json'] : []),
    ...(process.argv.includes('--plan0091') ? ['--testNamePattern','PLAN0079 owner-scoped|PLAN0080 website policy|funded settlement races|CPM fractions survive|unproven legacy events','--json','--outputFile=../docs/reviews/plan-0091/backend-integration-results.json'] : []),
    ...(process.argv.includes('--plan0092') ? ['--testNamePattern','PLAN0092 Billing|PLAN0081 readiness|funded settlement races|unproven legacy events','--json','--outputFile=../docs/reviews/plan-0092/backend-integration-results.json'] : []),
    ...(process.argv.includes('--plan0093') ? ['--testNamePattern','PLAN0092 Billing|funded settlement races|unproven legacy events','--json','--outputFile=../docs/reviews/plan-0093/backend-integration-results.json'] : []),
    ...(process.argv.includes('--plan0094') ? ['--testNamePattern','PLAN0092 Billing|funded settlement races|unproven legacy events','--json','--outputFile=../docs/reviews/plan-0094/backend-integration-results.json'] : []),
    ...(process.argv.includes('--plan0095') ? ['--testNamePattern','PLAN0092 Billing|funded settlement races|CPM fractions survive|unproven legacy events','--json','--outputFile=../docs/reviews/plan-0095/backend-integration-results.json'] : []),
    ...(process.argv.includes('--plan0099') ? ['--testNamePattern','PLAN0099 Trash|PLAN0092 Billing HTTP'] : []),
    ...(process.argv.includes('--plan0096') ? ['--testNamePattern','PLAN0096 matched|PLAN0092 Billing HTTP','--json','--outputFile=../docs/reviews/plan-0096/backend-integration-results.json'] : []),
    ...(process.argv.includes('--plan0097') ? ['--testNamePattern','PLAN0097 missing gateway|verified funding callback and webhook credit once','--json','--outputFile=../docs/reviews/plan-0097/backend-integration-results.json'] : []),
    ...(process.argv.includes('--ad-feedback') ? ['--testNamePattern', 'ad feedback saves a signed serve rating'] : []),
    ...(process.argv.includes('--plan0150') ? ['--testNamePattern', [
      'PLAN0150', 'verified funding callback and webhook credit once', 'duplicate transfer callbacks',
      'transfer callback acknowledgement failure', 'funded settlement races', '72-hour clearance',
      'clearance receipt failure', 'points reversal reconciles', 'event-specific cash rebates',
      'concurrent withdrawal dispatch', 'lost transfer initialization acknowledgement',
      'callback before dispatch acknowledgement', 'released earnings become debt',
      'concurrent owner activations', 'competing campaigns cannot overdraw', 'campaign write failure',
      'subscription checkout race', 'concurrent renewal worker replicas', 'lost renewal response',
      'parallel account initialization', 'PLAN0104 signed redirects',
    ].join('|'), '--json', '--outputFile=../docs/reviews/plan-0150/backend-integration.json'] : []),
    ...(process.argv.includes('--plan0104') ? ['--testNamePattern','PLAN0104|PLAN0102 daily reports|PLAN0103 network and legacy|PLAN0101 advertiser','--json','--outputFile=../docs/reviews/plan-0104/backend-integration-results.json'] : []),
    ...(process.argv.includes('--plan0123-billing') ? ['--testNamePattern','PLAN0123'] : []),
    ...(process.argv.includes('--plan0124') ? ['--testNamePattern','PLAN0124'] : []),
    ...(process.argv.includes('--plan0129') ? ['--testNamePattern','PLAN0129|PLAN0130|PLAN0079 owner-scoped','--json','--outputFile=../docs/reviews/plan-0129/backend-integration-results.json'] : []),
    ...(process.argv.includes('--plan0110') ? ['--testNamePattern','PLAN0110'] : []),
    ...(process.argv.includes('--plan0122') ? ['--testNamePattern','PLAN0122'] : []),
    ...(process.argv.includes('--plan0131') ? ['--testNamePattern','PLAN0131|PLAN0121 staff meta'] : []),
    ...(process.argv.includes('--plan0172') ? ['--testNamePattern','PLAN0172'] : []),
    ...(process.argv.includes('--plan0184') ? ['--testNamePattern','PLAN0184|refresh|rotation|late replay|suspended account'] : []),
    ...(process.argv.includes('--plan0183') ? ['--testNamePattern','PLAN0183|PLAN0182|PLAN0172'] : []),
    ...(process.argv.includes('--plan0218') ? ['--testNamePattern','PLAN0218|PLAN0183|PLAN0182|PLAN0172|PLAN0150 Direct event'] : []),
    ...(process.argv.includes('--plan0182') ? ['--testNamePattern','PLAN0182|PLAN0172'] : []),
    ...(process.argv.includes('--plan0177') ? ['--testNamePattern','PLAN0177 request-triggered ownership|PLAN0080 website policy HTTP|PLAN0092 Billing HTTP validates|PLAN0172 Billing HTTP validates','--json','--outputFile=../docs/reviews/plan-0177-on-demand-postgres.json'] : []),
    ...(process.argv.includes('--plan0144') ? ['--testNamePattern','PLAN0144|PLAN0102 daily reports|PLAN0104 signed redirects'] : []),
    ...(process.argv.includes('--plan0121') ? ['--testNamePattern','PLAN0121|PLAN0080 website policy HTTP'] : []),
    ...(process.argv.includes('--plan0116-funding') ? ['--testNamePattern','PLAN0116 funding'] : []),
    ...(process.argv.includes('--plan0113') ? ['--testNamePattern','PLAN0113'] : []),
    ...(process.argv.includes('--plan0114') ? ['--testNamePattern','PLAN0114|PLAN0104 audit windows'] : []),
    ...(process.argv.includes('--plan0102-reports') ? ['--testNamePattern','PLAN0102 daily reports','--json','--outputFile=../docs/reviews/plan-0102/reports-integration-results.json'] : []),
    ...(process.argv.includes('--plan0103-settlement') ? ['--testNamePattern','PLAN0092 Billing|funded settlement races|unproven legacy events|CPM fractions survive','--json','--outputFile=../docs/reviews/plan-0103/settlement-integration-results.json'] : []),
    ...(process.argv.includes('--plan0103') ? ['--testNamePattern','PLAN0103|PLAN0101 advertiser campaign metrics|unproven legacy events','--json','--outputFile=../docs/reviews/plan-0103/backend-integration-results.json'] : []),
    ...(process.argv.includes('--plan0101') ? ['--testNamePattern','PLAN0101 advertiser campaign metrics','--json','--outputFile=../docs/reviews/plan-0101/backend-integration-results.json'] : []),
    ...(process.argv.includes('--website-policy') ? ['--testNamePattern','PLAN0079 owner-scoped|PLAN0080 website policy','--json','--outputFile=../docs/reviews/plan-0080/backend-integration-results.json'] : []),
    ...(process.argv.includes('--provider-only') ? ['--testNamePattern', 'real Paystack TEST'] : []),
    ...(process.argv.includes('--transfer-only') ? ['--testNamePattern', 'real Paystack TEST transfer'] : []),
    ...(process.argv.includes('--subscriptions') ? ['--testNamePattern', 'subscription|recurring charge|renewal|not for sale'] : []),
    ...(process.argv.includes('--oauth') ? ['--testNamePattern', 'real Redis OAuth'] : [])], {
    cwd: root, windowsHide: true, stdio: 'inherit',
    env: { ...process.env, PLAN0009_PG_URL: `postgresql://plan0009test:${password}@127.0.0.1:${postgresPort}/plan0009_test`,
      ...(providerEnv ? { PLAN0009_PROVIDER_ENV: providerEnv } : {}),
      ...(redis ? { PLAN0009_REDIS_URL: `redis://:${password}@127.0.0.1:26379` } : {}) },
  });
  exitCode = result.status ?? 1;
  }
} catch (error) { console.error(error.message); }
finally {
  if (redis) redis.kill();
  if (initialized) {
    try { pg('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']); stopped = true; }
    catch {
      // A failed start may have left no process; absence of PID is checked below.
      stopped = !started && !fs.existsSync(path.join(data, 'postmaster.pid'));
      if (!stopped) { console.error('Temporary cluster shutdown unconfirmed; preserving files at ' + temp); exitCode = 1; }
    }
  } else stopped = true;
  const resolved = path.resolve(temp);
  if (stopped && path.dirname(resolved) === path.resolve(os.tmpdir()) && path.basename(resolved).startsWith('crimfig-plan0009-pg-')) {
    fs.rmSync(resolved, { recursive: true, force: true });
    console.log('Owned temporary cluster files removed.');
  }
}
process.exitCode = exitCode;
