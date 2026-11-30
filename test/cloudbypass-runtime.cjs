// A behavioral report must describe the runtime built from this source tree.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

assert.equal(process.versions.electron?.split('.')[0], '46', 'Use a newly built Electron 46 runtime');
const deps = fs.readFileSync(path.join(__dirname, '../DEPS'), 'utf8');
const chromium = deps.match(/['"]chromium_version['"]\s*:\s*['"]([^'"]+)['"]/);
assert.ok(chromium, 'Source Chromium version must be available');
assert.equal(process.versions.chrome, chromium[1], 'Runtime Chromium must match this source DEPS');
