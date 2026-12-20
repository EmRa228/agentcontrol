#!/usr/bin/env node
// Update ONLY non-secret registry control vars in the local deployment workspace.
// Usage: registry-mode.mjs freeze verify <op-id> | registry-mode.mjs freeze apply <op-id> | registry-mode.mjs d1 | registry-mode.mjs persist
import fs from 'node:fs';
const path = new URL('../wrangler.jsonc', import.meta.url);
const c = JSON.parse(fs.readFileSync(path, 'utf8'));
const [mode, op, id] = process.argv.slice(2);
const vars = c.vars && typeof c.vars === 'object' ? c.vars : {};
if (mode === 'freeze' && ['verify', 'apply'].includes(op) && /^[A-Za-z0-9._:-]{1,128}$/.test(id || '')) {
  vars.REGISTRY = 'freeze'; vars.REGISTRY_OPERATION = op; vars.REGISTRY_OPERATION_ID = id;
} else if (mode === 'd1' && !op) {
  vars.REGISTRY = 'd1'; delete vars.REGISTRY_OPERATION; delete vars.REGISTRY_OPERATION_ID;
} else if (mode === 'persist' && !op) {
  // Never commit a database ID. Keep only the verified mode; deploy rediscovers
  // the named database and fails closed if mode is d1 but binding is missing.
  delete c.d1_databases;
} else { console.error('Invalid registry mode operation'); process.exit(1); }
if (Object.keys(vars).length) c.vars = vars; else delete c.vars;
fs.writeFileSync(path, JSON.stringify(c, null, 2) + '\n');
