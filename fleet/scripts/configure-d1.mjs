#!/usr/bin/env node
// Inject/update ONLY the registry D1 binding from a secret or resolved ID.
// Preserve unrelated vars, bindings and any independent INBOX_DB binding.
import fs from 'node:fs';
const id = String(process.env.CLOUDFLARE_D1_DATABASE_ID || '').trim();
if (!id) { console.error('CLOUDFLARE_D1_DATABASE_ID is required'); process.exit(1); }
if (!/^[A-Za-z0-9-]{8,128}$/.test(id)) { console.error('CLOUDFLARE_D1_DATABASE_ID is invalid'); process.exit(1); }
const name = String(process.env.CLOUDFLARE_D1_DATABASE_NAME || 'agentcontrol-fleet').trim();
if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) { console.error('CLOUDFLARE_D1_DATABASE_NAME is invalid'); process.exit(1); }
const path = new URL('../wrangler.jsonc', import.meta.url);
const config = JSON.parse(fs.readFileSync(path, 'utf8'));
const existing = Array.isArray(config.d1_databases) ? config.d1_databases : [];
const matches = existing.filter((entry) => entry && entry.binding === 'DB');
if (matches.length > 1 || matches.some((entry) => entry.database_id && entry.database_id !== id && entry.database_name !== name)) {
  console.error('Existing DB binding differs; refusing to replace it unexpectedly');
  process.exit(1);
}
config.d1_databases = [...existing.filter((entry) => entry && entry.binding !== 'DB'), { binding: 'DB', database_name: name, database_id: id }];
fs.writeFileSync(path, JSON.stringify(config, null, 2) + '\n');
console.log('Configured registry D1 binding DB (unrelated bindings preserved)');
