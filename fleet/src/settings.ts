// Shared settings store: lets one AgentControl server publish its OpenCode
// settings (provider keys, default model, opencode.json, model favorites) and
// other servers apply them — managed entirely from the Fleet UI.
//
// KV budget: everything lives in ONE key (`fleet_shared_settings`); reads are
// cheap, writes happen only on explicit UI actions (save/pull/push).
// Secrets inside `data` are AES-GCM encrypted when FLEET_ENC_KEY is set.

import { protectSecret, revealSecret } from "./auth";
import type { Env } from "./index";

export const KV_SHARED = "fleet_shared_settings";

export interface SharedEntry {
  key: string;
  name: string;
  source: string; // server name the settings were pulled from ("manual" for hand-made)
  updatedAt: number;
  updatedBy: string; // panel name or "fleet"
  /** Encrypted JSON blob of SyncPayload (enc:… when FLEET_ENC_KEY is set). */
  data: string;
}

export interface SharedStore {
  entries: Record<string, SharedEntry>;
}

export interface SyncPayload {
  version?: number;
  opencode_secrets?: Record<string, string>;
  opencode_json?: Record<string, unknown>;
  model_store?: Record<string, unknown>;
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
  };
}
