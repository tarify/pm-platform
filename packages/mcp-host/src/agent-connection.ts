import { readFileSync } from "node:fs";
import { McpHostError, isRecord } from "./host-protocol.js";
import {
  AGENT_ID_PATTERN,
  USER_TOKEN_PATTERN,
  AGENT_TOKEN_PATTERN,
  parseCredential,
  parseServerUrlValue,
} from "./credential-tokens.js";
import {
  activeProfile,
  deploymentModeForProfile,
  readCredentialFile,
  resolveCredentialFilePath,
  type CredentialProfile,
} from "./credential-file.js";

/**
 * Two connection modes (agent credentials, agent credentials):
 *
 * - `agt-` agent credential: unattended automation; the token fixes the agent.
 * - `uat-` user credential: interactive hosts; every request additionally
 *   declares a locally configured agent id in the `X-PM-Agent-Id` header. The
 *   id is re-read on every request so switching agents needs no restart.
 *
 * Credential sources (credential store):
 *
 * 1. The local credential file (`PM_CONNECTION_FILE` or
 *    `%USERPROFILE%\.pm-platform\credentials.json`): a named profile list with
 *    one active profile. A missing file falls through to the environment; an
 *    existing but invalid file fails closed.
 * 2. The environment variables: `PM_USER_BEARER` / `PM_AGENT_BEARER` (host-safe
 *    names) or the legacy `PM_USER_TOKEN` / `PM_AGENT_TOKEN`.
 */
export interface AgentCredentialConnection {
  readonly mode: "agent-credential";
  readonly serverUrl: string;
  readonly tokenId: string;
  readonly token: string;
}

export interface UserCredentialConnection {
  readonly mode: "user-credential";
  readonly serverUrl: string;
  readonly credentialId: string;
  readonly token: string;
  readonly agentId: string;
}

export type HostConnection =
  | AgentCredentialConnection
  | UserCredentialConnection;

export interface ReadHostConnectionOptions {
  /** Test seam; production reads the config file from disk. */
  readonly readFile?: ((path: string) => string) | undefined;
  /** Test seam; production uses the OS home directory. */
  readonly homeDir?: string | undefined;
}

const MAX_AGENT_CONFIG_BYTES = 64 * 1024;

/**
 * Some hosts sanitize inherited environment variables before spawning
 * plugin MCP servers: names matching TOKEN|SECRET|PASSWORD|KEY|AUTH|CREDENTIAL
 * (and similar) are dropped. `PM_AGENT_BEARER` / `PM_USER_BEARER` are the
 * host-safe names; the legacy `PM_*_TOKEN` names keep working wherever the
 * full environment is inherited (CLI and native hosts).
 */
const USER_CREDENTIAL_ENV_NAMES = ["PM_USER_BEARER", "PM_USER_TOKEN"] as const;
const AGENT_CREDENTIAL_ENV_NAMES = [
  "PM_AGENT_BEARER",
  "PM_AGENT_TOKEN",
] as const;

export interface CredentialEnvValue {
  readonly name: string;
  readonly raw: string;
}

export interface CredentialEnv {
  /** User credential wins over the agent credential when both are present. */
  readonly userCredential: CredentialEnvValue | null;
  readonly agentCredential: CredentialEnvValue | null;
}

function firstCredentialEnv(
  env: NodeJS.ProcessEnv,
  names: readonly string[],
): CredentialEnvValue | null {
  for (const name of names) {
    const raw = env[name];
    if (raw !== undefined) {
      return { name, raw };
    }
  }
  return null;
}

/** Resolves the credential variable names shared by the proxy and the page. */
export function resolveCredentialEnv(env: NodeJS.ProcessEnv): CredentialEnv {
  return {
    userCredential: firstCredentialEnv(env, USER_CREDENTIAL_ENV_NAMES),
    agentCredential: firstCredentialEnv(env, AGENT_CREDENTIAL_ENV_NAMES),
  };
}

function invalid(): McpHostError {
  return new McpHostError("AGENT_CONNECTION_INVALID");
}

function readServerUrl(env: NodeJS.ProcessEnv): string {
  const rawServerUrl = env["PM_SERVER_URL"];
  if (rawServerUrl === undefined) {
    throw invalid();
  }
  const serverUrl = parseServerUrlValue(rawServerUrl);
  if (serverUrl === null) {
    throw invalid();
  }
  return serverUrl;
}

/**
 * Resolves the agent id declared with a user credential. `PM_AGENT_CONFIG_FILE`
 * wins and is re-read on every call; `PM_AGENT_ID` is the static fallback.
 */
function readDeclaredAgentId(
  env: NodeJS.ProcessEnv,
  readFile: (path: string) => string,
): string {
  const rawConfigFile = env["PM_AGENT_CONFIG_FILE"];
  if (rawConfigFile !== undefined) {
    const configFile = rawConfigFile.trim();
    if (configFile.length === 0 || configFile !== rawConfigFile) {
      throw invalid();
    }
    let text: string;
    try {
      text = readFile(configFile);
    } catch {
      throw invalid();
    }
    if (text.length > MAX_AGENT_CONFIG_BYTES) {
      throw invalid();
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw invalid();
    }
    const agentId = isRecord(parsed) ? parsed["agentId"] : undefined;
    if (typeof agentId !== "string" || !AGENT_ID_PATTERN.test(agentId)) {
      throw invalid();
    }
    return agentId;
  }
  const rawAgentId = env["PM_AGENT_ID"];
  if (rawAgentId === undefined) {
    throw invalid();
  }
  const agentId = rawAgentId.trim();
  if (
    agentId.length === 0 ||
    agentId !== rawAgentId ||
    !AGENT_ID_PATTERN.test(agentId)
  ) {
    throw invalid();
  }
  return agentId;
}

function connectionFromProfile(profile: CredentialProfile): HostConnection {
  const parsed = parseCredential(profile.credential);
  if (parsed === null) {
    throw invalid();
  }
  if (parsed.mode === "user-credential") {
    if (profile.agentId === null || !AGENT_ID_PATTERN.test(profile.agentId)) {
      throw invalid();
    }
    return {
      mode: "user-credential",
      serverUrl: profile.serverUrl,
      credentialId: parsed.credentialId,
      token: profile.credential,
      agentId: profile.agentId,
    };
  }
  return {
    mode: "agent-credential",
    serverUrl: profile.serverUrl,
    tokenId: parsed.credentialId,
    token: profile.credential,
  };
}

function readEnvConnection(
  env: NodeJS.ProcessEnv,
  readFile: (path: string) => string,
): HostConnection {
  const serverUrl = readServerUrl(env);
  const { userCredential, agentCredential } = resolveCredentialEnv(env);
  if (userCredential !== null) {
    const token = userCredential.raw.trim();
    if (token.length === 0 || token !== userCredential.raw) {
      throw invalid();
    }
    const match = USER_TOKEN_PATTERN.exec(token);
    if (match === null) {
      throw invalid();
    }
    const agentId = readDeclaredAgentId(env, readFile);
    return {
      mode: "user-credential",
      serverUrl,
      credentialId: match[1] ?? "",
      token,
      agentId,
    };
  }
  if (agentCredential === null) {
    throw invalid();
  }
  const token = agentCredential.raw.trim();
  if (token.length === 0 || token !== agentCredential.raw) {
    throw invalid();
  }
  const match = AGENT_TOKEN_PATTERN.exec(token);
  if (match === null) {
    throw invalid();
  }
  return {
    mode: "agent-credential",
    serverUrl,
    tokenId: match[1] ?? "",
    token,
  };
}

export interface HostSession {
  readonly connection: HostConnection;
  /**
   * Always null. A profile's activeProjectId is never current project context:
   * project context is resolved per call from the working directory binding
   * of the session's deployment mode.
   */
  readonly project: null;
  /**
   * Local deployment routing for this connection. The AI never supplies it:
   * it comes from the selected profile, or from the host environment when no
   * credential file exists. Missing profile metadata keeps team routing for
   * older files; the reserved `solo` profile id maps to solo for upgrades.
   */
  readonly deploymentMode: "solo" | "team";
}

function readDeploymentMode(env: NodeJS.ProcessEnv): "solo" | "team" {
  const raw = env["PM_DEPLOYMENT_MODE"];
  if (raw === undefined) {
    return "team";
  }
  if (raw !== "solo" && raw !== "team") {
    throw invalid();
  }
  return raw;
}

/**
 * Reads the connection and its local deployment routing from the credential
 * file first and from the environment otherwise. The active profile must be
 * syntactically valid and, for user credentials, declare an agent; any
 * deviation fails closed. The profile's project list is not a routing fallback.
 */
export function readHostSession(
  env: NodeJS.ProcessEnv,
  options: ReadHostConnectionOptions = {},
): HostSession {
  const readFile =
    options.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  const filePath = resolveCredentialFilePath(env, options.homeDir);
  const fileRead = readCredentialFile(filePath.path, { readFile });
  if (fileRead.kind === "invalid") {
    throw invalid();
  }
  if (fileRead.kind === "ready") {
    const profile = activeProfile(fileRead.store);
    return {
      connection: connectionFromProfile(profile),
      project: null,
      deploymentMode: deploymentModeForProfile(profile),
    };
  }
  return {
    connection: readEnvConnection(env, readFile),
    project: null,
    deploymentMode: readDeploymentMode(env),
  };
}

export function readHostConnection(
  env: NodeJS.ProcessEnv,
  options: ReadHostConnectionOptions = {},
): HostConnection {
  return readHostSession(env, options).connection;
}
