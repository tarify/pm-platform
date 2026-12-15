/**
 * Backward-compatible re-export of the credential token shapes now owned by
 * @pm-platform/local-config (local configuration). Existing internal imports stay valid
 * while the low-layer implementation has a single owner.
 */
export {
  AGENT_ID_PATTERN,
  AGENT_TOKEN_PATTERN,
  PROFILE_ID_PATTERN,
  USER_TOKEN_PATTERN,
  parseCredential,
  parseServerUrlValue,
  type ParsedCredential,
} from "@pm-platform/local-config";
