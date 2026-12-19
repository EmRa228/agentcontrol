import { batch } from "./batch";
import type { Env, StoredServer } from "./index";

export const SETTINGS_SYNC_PATH = "/api/settings/sync";
export const CAPABILITIES_PATH = `${SETTINGS_SYNC_PATH}?capabilities=1`;

export type CapabilityStep = "registry" | "capabilities";
export type CapabilityErrorCode =
  | "paused"
  | "offline"
  | "auth_required"
  | "insufficient_role"
  | "unsupported"
  | "disabled"
  | "maintenance"
  | "unavailable"
  | "throttled"
  | "timeout"
  | "invalid_response"
  | "unsupported_version"
  | "integration_disabled";

export interface CapabilityResult {
  id: string;
  ok: boolean;
  step: CapabilityStep;
  code: CapabilityErrorCode | "ok";
  status?: number;
  retryable: boolean;
  version?: number;
  enabled?: boolean;
}

export type AgentProxy = (
  server: StoredServer,
  path: string,
  method?: string,
  body?: unknown,
  env?: Env,
  timeoutMs?: number,
) => Promise<Response>;

export function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = "name" in error ? String((error as { name?: unknown }).name || "") : "";
  return name === "TimeoutError" || name === "AbortError";
}

export function capabilityErrorText(code: string): string {
  switch (code) {
    case "paused":
      return "Target is paused";
    case "offline":
      return "Server is offline";
    case "auth_required":
      return "Sign in required";
    case "insufficient_role":
      return "Insufficient panel role";
    case "unsupported":
      return "Panel does not support settings sync";
    case "disabled":
      return "Settings sync disabled";
    case "maintenance":
      return "Panel is in maintenance";
    case "unavailable":
      return "Panel unavailable";
    case "throttled":
      return "Rate limited — retry later";
    case "timeout":
      return "Timed out";
    case "invalid_response":
      return "Invalid capability response";
    case "unsupported_version":
      return "Unsupported settings sync version";
    case "integration_disabled":
      return "OpenCode integration disabled";
    default:
      return "Check destination";
  }
}

function statusResult(
  id: string,
  status: number,
  bodyCode?: string,
): CapabilityResult {
  if (status === 401) return { id, ok: false, step: "capabilities", code: "auth_required", status, retryable: false };
  if (status === 403) return { id, ok: false, step: "capabilities", code: "insufficient_role", status, retryable: false };
  if (status === 404) return { id, ok: false, step: "capabilities", code: "unsupported", status, retryable: false };
  if (status === 409) return { id, ok: false, step: "capabilities", code: "disabled", status, retryable: false };
  if (status === 429) return { id, ok: false, step: "capabilities", code: "throttled", status, retryable: true };
  if (status === 503) {
    return {
      id,
      ok: false,
      step: "capabilities",
      code: bodyCode === "maintenance" ? "maintenance" : "unavailable",
      status,
      retryable: true,
    };
  }
  if (status === 408 || status === 504) {
    return { id, ok: false, step: "capabilities", code: "timeout", status, retryable: true };
  }
  if (status >= 500) return { id, ok: false, step: "capabilities", code: "unavailable", status, retryable: true };
  return { id, ok: false, step: "capabilities", code: "unavailable", status, retryable: false };
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * One reusable, typed capability check for both preflight and the final check
 * immediately before a settings write. Only whitelisted compatibility fields
 * leave this function; an older panel that ignores ?capabilities=1 may return
 * its full settings export, which must never be forwarded.
 */
export async function checkTargetCapability(
  server: StoredServer,
  proxy: AgentProxy,
  env: Env,
  timeoutMs = 15000,
): Promise<CapabilityResult> {
  const id = server.id;
  if (server.paused) {
    return { id, ok: false, step: "registry", code: "paused", retryable: false };
  }
  let response: Response;
  try {
    response = await proxy(server, CAPABILITIES_PATH, "GET", undefined, env, timeoutMs);
  } catch (error) {
    if (isTimeoutError(error)) {
      return { id, ok: false, step: "capabilities", code: "timeout", retryable: true };
    }
    return { id, ok: false, step: "capabilities", code: "offline", retryable: true };
  }

  let text = "";
  try {
    text = await response.text();
  } catch (error) {
    if (isTimeoutError(error)) {
      return { id, ok: false, step: "capabilities", code: "timeout", retryable: true };
    }
    return { id, ok: false, step: "capabilities", code: "offline", retryable: true };
  }
  const parsed = parseObject(text);

  if (!response.ok) {
    const bodyCode = parsed && typeof parsed.code === "string"
      ? parsed.code
      : parsed && typeof parsed.error === "string" && /maintenance/i.test(parsed.error)
        ? "maintenance"
        : undefined;
    return statusResult(id, response.status, bodyCode);
  }

  if (!parsed) {
    return {
      id,
      ok: false,
      step: "capabilities",
      code: "invalid_response",
      status: response.status,
      retryable: false,
    };
  }
  const version = parsed.version;
  if (typeof version !== "number" || !Number.isFinite(version)) {
    return {
      id,
      ok: false,
      step: "capabilities",
      code: "invalid_response",
      status: response.status,
      retryable: false,
    };
  }
  if (version !== 2) {
    return {
      id,
      ok: false,
      step: "capabilities",
      code: "unsupported_version",
      status: response.status,
      retryable: false,
      version,
    };
  }
  if (typeof parsed.enabled !== "boolean") {
    return {
      id,
      ok: false,
      step: "capabilities",
      code: "invalid_response",
      status: response.status,
      retryable: false,
      version,
    };
  }
  if (parsed.enabled === false) {
    return {
      id,
      ok: false,
      step: "capabilities",
      code: "integration_disabled",
      status: response.status,
      retryable: false,
      version,
      enabled: false,
    };
  }
  return {
    id,
    ok: true,
    step: "capabilities",
    code: "ok",
    status: response.status,
    retryable: false,
    version,
    enabled: true,
  };
}

export async function preflightCapabilities(
  servers: StoredServer[],
  proxy: AgentProxy,
  env: Env,
): Promise<CapabilityResult[]> {
  return batch(servers, (server) => checkTargetCapability(server, proxy, env), 3);
}
