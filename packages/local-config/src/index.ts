/**
 * @pm-platform/local-config — host-neutral low-layer local configuration.
 *
 * Owns the credential file v1/v2 schema and the cross-process lock / CAS /
 * atomic-write primitives shared by mcp-host, plugin-settings and
 * local-workspaces (local configuration). It carries no UI and no PM domain rules.
 */
export {
  AGENT_ID_PATTERN,
  AGENT_TOKEN_PATTERN,
  PROFILE_ID_PATTERN,
  PROJECT_ID_PATTERN,
  USER_TOKEN_PATTERN,
  isRecord,
  isValidAgentId,
  isValidProfileId,
  isValidProjectId,
  parseCredential,
  parseServerUrlValue,
  type ParsedCredential,
} from "./tokens.js";
export {
  CREDENTIAL_FILE_VERSION,
  DEFAULT_CREDENTIAL_FILE,
  LOCAL_CONFIG_ERROR_REASONS,
  LocalConfigError,
  MAX_CREDENTIAL_FILE_BYTES,
  MAX_CREDENTIAL_PROFILES,
  MAX_PROFILE_LABEL_LENGTH,
  MAX_PROJECT_BINDINGS,
  MAX_PROJECT_ID_LENGTH,
  MAX_PROJECT_NAME_LENGTH,
  activeProfile,
  activeProject,
  deploymentModeForProfile,
  readCredentialFile,
  resolveCredentialFilePath,
  serializeCredentialStore,
  type CredentialFileRead,
  type CredentialFilePath,
  type CredentialProfile,
  type CredentialProject,
  type CredentialStore,
  type LocalConfigErrorReason,
  type ReadCredentialFileOptions,
} from "./credential-schema.js";
export {
  atomicWriteJson,
  mutateConfigFile,
  readConfigSnapshot,
  writeCredentialFileAtomic,
  type ConfigSnapshot,
  type CredentialWriteOptions,
  type MutateConfigOptions,
  type MutateConfigResult,
} from "./write-lock.js";
