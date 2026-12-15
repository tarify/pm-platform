/**
 * Backward-compatible re-export of the credential file schema now owned by
 * @pm-platform/local-config (local configuration). mcp-host keeps its public surface
 * unchanged so host settings and plugin-settings do not need a coordinated
 * cutover; only the low-layer implementation has moved.
 */
import {
  LocalConfigError,
  resolveCredentialFilePath as resolveLowLevel,
} from "@pm-platform/local-config";
import { McpHostError } from "./host-protocol.js";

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
  serializeCredentialStore,
  writeCredentialFileAtomic,
} from "@pm-platform/local-config";

/**
 * Preserves the host error contract: an invalid connection-file override is
 * still reported as AGENT_CONNECTION_INVALID, not a raw low-layer error.
 */
export function resolveCredentialFilePath(
  env: NodeJS.ProcessEnv,
  homeDir?: string,
) {
  try {
    return resolveLowLevel(env, homeDir);
  } catch (error) {
    if (error instanceof LocalConfigError) {
      throw new McpHostError("AGENT_CONNECTION_INVALID");
    }
    throw error;
  }
}
export type {
  CredentialFileRead,
  CredentialFilePath,
  CredentialProfile,
  CredentialProject,
  CredentialStore,
  ReadCredentialFileOptions,
} from "@pm-platform/local-config";
