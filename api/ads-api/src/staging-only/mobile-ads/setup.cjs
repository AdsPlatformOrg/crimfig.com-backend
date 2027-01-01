/* global require, process, console, __dirname, module */
// Makes the mobile app ad tables on your own computer or on staging. Refuses everywhere else (PLAN-0221).
// Needs STAGING_MOBILE_ADS=true and DATABASE_URL. Build @crimfig/shared first. Safe to run again.
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { isStagingEnvironment, stagingOnlyLock } = require('@crimfig/shared');

async function setup(env = process.env) {
  const lock = stagingOnlyLock('STAGING_MOBILE_ADS', env);
  if (lock) throw new Error(`Refused: ${lock}`);
  if (!env.DATABASE_URL) throw new Error('Refused: DATABASE_URL is required');
  const kind = isStagingEnvironment(env) ? 'staging' : 'local';
  const { Client } = createRequire(path.resolve(__dirname, '../../../../../database/package.json'))('pg');
  const client = new Client({ connectionString: env.DATABASE_URL, connectionTimeoutMillis: 10000, statement_timeout: 30000, lock_timeout: 5000 });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(fs.readFileSync(path.join(__dirname, 'tables.sql'), 'utf8'));
    await client.query('INSERT INTO mobile_ads_staging.environment_mark(kind) VALUES ($1) ON CONFLICT DO NOTHING', [kind]);
    const { rows } = await client.query('SELECT kind FROM mobile_ads_staging.environment_mark');
    if (rows[0].kind !== kind) throw new Error('Refused: this database is marked for another environment');
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
  return kind;
}
module.exports = { setup };
if (require.main === module) setup().then(kind => console.log(`Mobile app ad tables are ready (${kind})`))
  .catch(error => { console.error(error.code || error.message); process.exitCode = 1; });
