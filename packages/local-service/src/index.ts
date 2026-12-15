/**
 * @pm-platform/local-service — the single control facade for the managed local
 * PM service (local service).
 *
 * `status/start/stop/restart` over the fixed Windows deployment entry. The
 * package reads only non-secret deployment state (`local.env` allowlisted keys,
 * `product.json`, `server.lock`) and never accepts an executable path, SQL,
 * shell fragment, actor, tenant, role or agent id. It does not import Core or
 * Storage and never touches the PM database.
 */
export {
  LOCAL_SERVICE_ERROR_MESSAGES,
  LOCAL_SERVICE_ERROR_REASONS,
  LocalServiceError,
  type LocalServiceErrorReason,
} from "./errors.js";
export {
  createLocalServiceController,
  type LocalServiceController,
  type LocalServiceControllerOptions,
  type LocalServiceState,
  type LocalServiceStatus,
} from "./controller.js";
export {
  LOCAL_ENV_KEYS,
  STATE_DIRECTORY_NAME,
  parseLocalEnv,
  readLocalEnv,
  resolveLocalServicePaths,
  type LocalEnvKey,
  type LocalEnvValues,
  type LocalServicePathRead,
  type LocalServicePaths,
} from "./paths.js";
export {
  LOCAL_SERVICE_TASK_NAME,
  parseTaskScriptPath,
  parseTaskState,
  resolvePowerShellPath,
  type PowerShellResult,
  type PowerShellRun,
  type TaskState,
} from "./powershell.js";
export { readProductFile, readLockFile, processIsAlive } from "./identity.js";
export type {
  LockRead,
  ProductFileRead,
  ProductIdentity,
} from "./identity.js";
export {
  EMPTY_METADATA,
  isPmPlatformAnswer,
  probeHealth,
  probeReady,
  readMetadata,
} from "./probe.js";
export type { HealthProbe, ReadyProbe, ServiceMetadata } from "./probe.js";
