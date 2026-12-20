#!/usr/bin/env node
// Safe D1 discovery/provisioning with the existing account API token.
// Never prints token, account details or full database list.
import fs from 'node:fs';
const token = String(process.env.CLOUDFLARE_API_TOKEN || '').trim();
const name = String(process.env.CLOUDFLARE_D1_DATABASE_NAME || 'agentcontrol-fleet').trim();
const create = process.argv.includes('--create');
if (!token) { console.error('CLOUDFLARE_API_TOKEN is required'); process.exit(1); }
if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) { console.error('Invalid database name'); process.exit(1); }
const allowed = process.env.CLOUDFLARE_ACCOUNT_ID || '';
const api = async (path, init = {}) => {
  const res = await fetch('https://api.cloudflare.com/client/v4' + path, {
    ...init, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...(init.headers || {}) }, signal: AbortSignal.timeout(20000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.success === false) {
    const code = Array.isArray(body.errors) ? body.errors.map(e => e.code).filter(Boolean).join(',') : '';
    const err = new Error(`cloudflare_api_${res.status}${code ? '_' + code : ''}`); err.status = res.status; err.codes = code; throw err;
  }
  return body.result;
};
try {
  let accountId = allowed;
  if (!accountId) {
    const accounts = await api('/accounts?per_page=2');
    if (!Array.isArray(accounts) || accounts.length !== 1) { console.error('Cannot select one account; set CLOUDFLARE_ACCOUNT_ID in the workflow environment'); process.exit(2); }
    accountId = String(accounts[0].id || '');
  }
  if (!/^[a-f0-9]{32}$/.test(accountId)) { console.error('Invalid account identifier'); process.exit(2); }
  const matches = [];
  for (let page = 1; page <= 20; page++) {
    const rows = await api(`/accounts/${accountId}/d1/database?page=${page}&per_page=100`);
    if (!Array.isArray(rows)) break;
    for (const row of rows) if (row && row.name === name) matches.push(row);
    if (rows.length < 100) break;
  }
  if (matches.length > 1) { console.error('Multiple databases match the configured name; refusing to choose automatically'); process.exit(3); }
  let db = matches[0];
  if (!db && create) {
    db = await api(`/accounts/${accountId}/d1/database`, { method: 'POST', body: JSON.stringify({ name }) });
  }
  if (!db) { console.log('REGISTRY_D1_ID='); console.log('Registry D1 not found (discovery only).'); process.exit(0); }
  if (!/^[a-zA-Z0-9-]{8,128}$/.test(String(db.uuid || ''))) { console.error('Invalid D1 identifier in response'); process.exit(4); }
  console.log('REGISTRY_D1_ID=' + db.uuid);
  console.log(create && !matches.length ? 'Registry D1 provisioned.' : 'Registry D1 found.');
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `database_id=${db.uuid}\n`);
} catch (error) {
  // 403/401 means the existing token lacks D1 access. Do not print raw bodies.
  if (error.status === 401 || error.status === 403) { console.error('Existing token lacks Cloudflare D1 permission; no database was changed. Need account D1 Read, or D1 Write for provisioning.'); process.exit(10); }
  console.error(error.message || 'D1 operation failed'); process.exit(1);
}
