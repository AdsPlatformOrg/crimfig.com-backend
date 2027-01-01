/* global require, process, console, __dirname, module */
// Fails the release image if an unreleased feature (PLAN-0217) got inside, as source or compiled.
const fs = require('node:fs');
const path = require('node:path');

function findLocalOnly(root) {
  const found = [];
  const visit = folder => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isDirectory() || ['node_modules', '.git'].includes(entry.name)) continue;
      const full = path.join(folder, entry.name);
      if (entry.name === 'local-only') found.push(path.relative(root, full));
      else visit(full);
    }
  };
  visit(root);
  return found;
}
module.exports = { findLocalOnly };
if (require.main === module) {
  const found = findLocalOnly(path.resolve(__dirname, '..'));
  if (found.length) {
    console.error('Unreleased code found in the release image: ' + found.join(', '));
    process.exitCode = 1;
  } else console.log('No unreleased code in the release image');
}
