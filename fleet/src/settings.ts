// Shared settings store: lets one AgentControl server publish its OpenCode
// settings (provider keys, default model, opencode.json, model favorites,
// OpenCode credentials) and other servers apply selected items — managed
// entirely from the Fleet UI.
//
// KV budget: everything lives in ONE key (`fleet_shared_settings`); reads are
// cheap, writes happen only on explicit UI actions (save/pull/push).
// Secrets inside `data` are AES-GCM encrypted when FLEET_ENC_KEY is set.

import { protectSecret, revealSecret } from "./auth";
import type { Env } from "./index";

export const KV_SHARED = "fleet_shared_settings";
export const SYNC_COMPONENTS = ["opencode_secrets", "opencode_json", "model_store", "opencode_credentials"] as const;

export interface SharedCredentialSummary {
  id: string;
  integrationID: string;
  label: string;
  active: boolean;
  type: string;
  methodID?: string;
}

export interface SharedSummary {
  components: string[];
  credentials: SharedCredentialSummary[];
  secrets_fields?: string[];
}

export interface SharedEntry {
  key: string;
  name: string;
  source: string; // server name the settings were pulled from ("manual" for hand-made)
  updatedAt: number;
  updatedBy: string; // panel name or "fleet"
  /** Public metadata only; never contains secret values. */
  summary?: SharedSummary;
  /** Encrypted JSON blob of SyncPayload (enc:… when FLEET_ENC_KEY is set). */
  data: string;
}

export interface SharedStore {
  entries: Record<string, SharedEntry>;
}

export interface SharedCredential {
  id?: string;
  integrationID?: string;
  label?: string;
  active?: boolean;
  value?: Record<string, unknown>;
}

export interface SyncPayload {
  version?: number;
  opencode_secrets?: Record<string, string>;
  opencode_json?: Record<string, unknown>;
  model_store?: Record<string, unknown>;
  opencode_credentials?: SharedCredential[];
}

export interface SyncSelection {
  /** Subset of opencode_secrets/opencode_json/model_store/opencode_credentials. */
  components?: string[];
  /** When opencode_credentials is selected, optional credential id allowlist. */
  credential_ids?: string[];
}

export function emptySharedStore(): SharedStore {
  return { entries: {} };
}

export async function readSharedStore(kv: KVNamespace): Promise<SharedStore> {
  const raw = await kv.get(KV_SHARED);
  if (!raw) return emptySharedStore();
  try {
    const parsed = JSON.parse(raw) as Partial<SharedStore>;
    if (!parsed || typeof parsed !== "object" || !parsed.entries) return emptySharedStore();
    return { entries: parsed.entries };
  } catch {
    return emptySharedStore();
  }
}

export async function writeSharedStore(kv: KVNamespace, store: SharedStore): Promise<void> {
  await kv.put(KV_SHARED, JSON.stringify(store));
}

export function sanitizeKey(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function credentialSummary(raw: unknown, index: number): SharedCredentialSummary | null {
  if (!isRecord(raw)) return null;
  const integrationID = typeof raw.integrationID === "string" ? raw.integrationID : "";
  if (!integrationID || typeof raw.id!=="string" || !raw.id.trim()) return null;
  const value = isRecord(raw.value) ? raw.value : {};
  const type = typeof value.type === "string" ? value.type : "";
  const methodID = typeof value.methodID === "string" && value.methodID ? value.methodID : undefined;
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : `credential-${index}`,
    integrationID,
    label: typeof raw.label === "string" && raw.label ? raw.label : "default",
    active: Boolean(raw.active),
    type,
    ...(methodID ? { methodID } : {}),
  };
}

export function summarizePayload(payload: SyncPayload): SharedSummary {
  const components: string[] = [];
  let secretsFields: string[] | undefined;
  if (isRecord(payload.opencode_secrets)) {
    const fields = Object.entries(payload.opencode_secrets)
      .filter(([, value]) => typeof value === "string" && value.trim() !== "")
      .map(([key]) => key);
    if (fields.length) {
      components.push("opencode_secrets");
      secretsFields = fields;
    }
  }
  if (isRecord(payload.opencode_json) && Object.keys(payload.opencode_json).length) {
    components.push("opencode_json");
  }
  if (isRecord(payload.model_store) && Object.keys(payload.model_store).length) {
    components.push("model_store");
  }
  const credentials: SharedCredentialSummary[] = [];
  if (Array.isArray(payload.opencode_credentials)) {
    for (let i = 0; i < payload.opencode_credentials.length; i += 1) {
      const item = credentialSummary(payload.opencode_credentials[i], i);
      if (item) credentials.push(item);
    }
    if (credentials.length) components.push("opencode_credentials");
  }
  return {
    components,
    credentials,
    ...(secretsFields ? { secrets_fields: secretsFields } : {}),
  };
}

export function filterPayload(payload: SyncPayload, selection?: SyncSelection | null): SyncPayload {
  const out: SyncPayload = { version: 2 };
  if (!selection) {
    if (isRecord(payload.opencode_secrets) && Object.keys(payload.opencode_secrets).length) {
      out.opencode_secrets = payload.opencode_secrets;
    }
    if (isRecord(payload.opencode_json) && Object.keys(payload.opencode_json).length) {
      out.opencode_json = payload.opencode_json;
    }
    if (isRecord(payload.model_store) && Object.keys(payload.model_store).length) {
      out.model_store = payload.model_store;
    }
    if (Array.isArray(payload.opencode_credentials) && payload.opencode_credentials.length) {
      out.opencode_credentials = payload.opencode_credentials;
    }
    return out;
  }
  const components = new Set(
    Array.isArray(selection.components) ? selection.components.map(String) : [...SYNC_COMPONENTS],
  );
  if (components.has("opencode_secrets") && isRecord(payload.opencode_secrets) && Object.keys(payload.opencode_secrets).length) {
    out.opencode_secrets = payload.opencode_secrets;
  }
  if (components.has("opencode_json") && isRecord(payload.opencode_json) && Object.keys(payload.opencode_json).length) {
    out.opencode_json = payload.opencode_json;
  }
  if (components.has("model_store") && isRecord(payload.model_store) && Object.keys(payload.model_store).length) {
    out.model_store = payload.model_store;
  }
  if (components.has("opencode_credentials") && Array.isArray(payload.opencode_credentials) && payload.opencode_credentials.length) {
    const ids = Array.isArray(selection.credential_ids)
      ? new Set(selection.credential_ids.map(String))
      : null;
    const credentials = ids
      ? payload.opencode_credentials.filter((item) => isRecord(item) && ids.has(String(item.id ?? "")))
      : payload.opencode_credentials;
    if (credentials.length) out.opencode_credentials = credentials;
  }
  return out;
}

export function hasSyncPayload(payload: SyncPayload): boolean {
  return Boolean(
    (isRecord(payload.opencode_secrets) && Object.keys(payload.opencode_secrets).length) ||
      (isRecord(payload.opencode_json) && Object.keys(payload.opencode_json).length) ||
      (isRecord(payload.model_store) && Object.keys(payload.model_store).length) ||
      (Array.isArray(payload.opencode_credentials) && payload.opencode_credentials.length),
  );
}

export function parseSelection(raw: unknown): SyncSelection | null {
  if (!isRecord(raw)) return null;
  const selection: SyncSelection = {};
  if (Array.isArray(raw.components)) {
    selection.components = raw.components.map(String);
  }
  if (Array.isArray(raw.credential_ids)) {
    selection.credential_ids = raw.credential_ids.map(String);
  }
  return selection;
}

export async function putEntry(
  kv: KVNamespace,
  env: Env,
  entry: { key: string; name: string; source: string; updatedBy: string; payload: SyncPayload },
): Promise<SharedStore> {
  const store = await readSharedStore(kv);
  store.entries[entry.key] = {
    key: entry.key,
    name: entry.name || entry.key,
    source: entry.source,
    updatedAt: Date.now(),
    updatedBy: entry.updatedBy,
    summary: summarizePayload(entry.payload),
    data: await protectSecret(JSON.stringify(entry.payload), env),
  };
  await writeSharedStore(kv, store);
  return store;
}

export async function deleteEntry(kv: KVNamespace, key: string): Promise<boolean> {
  const store = await readSharedStore(kv);
  if (!store.entries[key]) return false;
  delete store.entries[key];
  await writeSharedStore(kv, store);
  return true;
}

export async function revealSharedEntry(entry: SharedEntry, env: Env): Promise<SyncPayload> {
  const raw = await revealSecret(entry.data, env);
  try {
    return JSON.parse(raw) as SyncPayload;
  } catch {
    return {};
  }
}

export function publicSharedEntry(entry: SharedEntry): Record<string, unknown> {
  return {
    key: entry.key,
    name: entry.name,
    source: entry.source,
    updatedAt: entry.updatedAt,
    updatedBy: entry.updatedBy,
    ...(entry.summary ? { summary: entry.summary } : {}),
  };
}

/** Only the legacy entry API supports an implicit select-all. */
export function directSelection(raw: unknown, payload: SyncPayload) {
  if (!isRecord(raw) || !Array.isArray(raw.components) || !raw.components.length) return null;
  const summary = summarizePayload(payload);
  if (raw.components.some(c => !summary.components.includes(c))) return null;
  if (raw.components.includes('opencode_credentials')) {
    if (!Array.isArray(raw.credential_ids) || !raw.credential_ids.length ||
      raw.credential_ids.some(id => typeof id !== 'string' || !id || summary.credentials.filter(c=>c.id===id).length!==1)) return null;
  }
  return filterPayload(payload,parseSelection(raw));
}
