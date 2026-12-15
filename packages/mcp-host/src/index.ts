export { runMcpHostCli } from "./cli.js";
export { checkAgentStatus, createMcpHostProxy } from "./proxy.js";
export {
  DEFAULT_MCP_PROTOCOL_VERSION,
  PmToolCallError,
  callPmTool,
  postMcp,
} from "./call.js";
export type { CallPmToolOptions, PmToolCallResult } from "./call.js";
// Host adapters may depend on this package only, so the shared PM tool
// catalogue is re-exported here instead of making every adapter import it.
export { PM_MCP_TOOLS } from "@pm-platform/mcp";
export type { McpJsonSchema, McpToolDefinition } from "@pm-platform/mcp";
export type {
  AgentCredentialStatus,
  CheckAgentStatusOptions,
  CreateMcpHostProxyOptions,
  HostConnectionStatus,
  McpHostProxy,
  UserCredentialStatus,
} from "./proxy.js";
export {
  HOST_ERROR_REASONS,
  HOST_RPC_ERROR_CODES,
  HOST_SAFE_MESSAGES,
  McpHostError,
  McpHostProtocolError,
  PROJECT_BINDING_ERROR_REASONS,
  PROJECT_BINDING_MESSAGES,
  projectBindingError,
} from "./host-protocol.js";
export type {
  HostConnectionMode,
  HostErrorReason,
  ProjectBindingErrorReason,
} from "./host-protocol.js";
export {
  readHostConnection,
  readHostSession,
  resolveCredentialEnv,
} from "./agent-connection.js";
export type {
  AgentCredentialConnection,
  CredentialEnv,
  CredentialEnvValue,
  HostConnection,
  HostSession,
  ReadHostConnectionOptions,
  UserCredentialConnection,
} from "./agent-connection.js";
export {
  CREDENTIAL_FILE_VERSION,
  DEFAULT_CREDENTIAL_FILE,
  MAX_CREDENTIAL_FILE_BYTES,
  MAX_CREDENTIAL_PROFILES,
  MAX_PROFILE_LABEL_LENGTH,
  MAX_PROJECT_BINDINGS,
  MAX_PROJECT_ID_LENGTH,
  MAX_PROJECT_NAME_LENGTH,
  activeProfile,
  activeProject,
  deploymentModeForProfile,
  isValidAgentId,
  isValidProfileId,
  isValidProjectId,
  readCredentialFile,
  resolveCredentialFilePath,
  serializeCredentialStore,
  writeCredentialFileAtomic,
} from "./credential-file.js";
export type {
  CredentialFileRead,
  CredentialFilePath,
  CredentialProfile,
  CredentialProject,
  CredentialStore,
  ReadCredentialFileOptions,
} from "./credential-file.js";
export {
  AGENT_ID_PATTERN,
  AGENT_TOKEN_PATTERN,
  PROFILE_ID_PATTERN,
  USER_TOKEN_PATTERN,
  parseCredential,
  parseServerUrlValue,
} from "./credential-tokens.js";
export type { ParsedCredential } from "./credential-tokens.js";
