/* global require, process, console, __dirname, module */
// Deletes unreleased `staging-only` code (PLAN-0221) from every release image except staging's own.
// Runs before the build, so nothing compiled can contain it. Anything missing or unclear means delete.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
// Same value as shared/src/config/staging-only.ts.
const STAGING_ID_SHA256 = '0102cd7a566d5d7c9af4fbe66a91a0e5482a512fff398575f1e73bf764f6ae67';

function isStagingBuild(env, stagingId) {
  return env.RAILWAY_ENVIRONMENT_NAME === 'staging' &&
    createHash('sha256').update(env.RAILWAY_ENVIRONMENT_ID || '').digest('hex') === stagingId;
}
function findStagingOnly(root) {
  const found = [];
  const visit = folder => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isDirectory() || ['node_modules', '.git'].includes(entry.name)) continue;
      const full = path.join(folder, entry.name);
      if (entry.name === 'staging-only') found.push(full);
      else visit(full);
    }
  };
  visit(root);
  return found;
}
function keepStagingOnly(root, env, stagingId = STAGING_ID_SHA256) {
  if (isStagingBuild(env, stagingId)) return 'kept';
  for (const folder of findStagingOnly(root)) fs.rmSync(folder, { recursive: true, force: true });
  if (findStagingOnly(root).length) throw new Error('Unreleased code is still in the release image');
  return 'removed';
}
module.exports = { STAGING_ID_SHA256, findStagingOnly, keepStagingOnly };
if (require.main === module) console.log('Unreleased staging code: ' + keepStagingOnly(path.resolve(__dirname, '..'), process.env));
