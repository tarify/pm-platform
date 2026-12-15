/**
 * Host-neutral credential token and URL shapes (agent credentials, credential store, local tooling).
 *
 * These parsing rules are pure and live in the low layer so every host adapter
 * (mcp-host, plugin-settings, local-workspaces, CLI, Desktop) shares one
 * implementation instead of copying validation.
 */

export const AGENT_TOKEN_PATTERN =
  /^(agt-[A-Za-z0-9-]{1,64})_([A-Za-z0-9_-]{32,128})$/u;
export const USER_TOKEN_PATTERN =
  /^(uat-[A-Za-z0-9-]{1,64})_([A-Za-z0-9_-]{32,128})$/u;
export const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/u;
export const PROFILE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
export const PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]+$/u;

export type ParsedCredential =
  | { readonly mode: "user-credential"; readonly credentialId: string }
  | { readonly mode: "agent-credential"; readonly credentialId: string };

/** Parses a `uat-` / `agt-` credential without exposing its secret half. */
export function parseCredential(raw: string): ParsedCredential | null {
  const user = USER_TOKEN_PATTERN.exec(raw);
  if (user !== null) {
    return { mode: "user-credential", credentialId: user[1] ?? "" };
  }
  const agent = AGENT_TOKEN_PATTERN.exec(raw);
  if (agent !== null) {
    return { mode: "agent-credential", credentialId: agent[1] ?? "" };
  }
  return null;
}

/** Returns the normalized http(s) origin, or null when the value is invalid. */
export function parseServerUrlValue(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  if (value.trim().length === 0 || value.trim() !== value) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    (parsed.pathname !== "/" && parsed.pathname !== "")
  ) {
    return null;
  }
  return parsed.origin;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isValidProjectId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 200 &&
    PROJECT_ID_PATTERN.test(value)
  );
}

export function isValidAgentId(value: unknown): value is string {
  return typeof value === "string" && AGENT_ID_PATTERN.test(value);
}

export function isValidProfileId(value: unknown): value is string {
  return typeof value === "string" && PROFILE_ID_PATTERN.test(value);
}
