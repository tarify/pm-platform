/**
 * Stable, non-secret failure reasons for local service control (local service).
 *
 * Every message is a fixed Chinese sentence: no path, command line, upstream
 * body or credential may ever be interpolated into it. Callers (Desktop IPC,
 * `pm service`) map the reason to their own exit code or diagnostic kind.
 */
export const LOCAL_SERVICE_ERROR_REASONS = [
  "CONFIG_UNAVAILABLE",
  "SCRIPT_MISSING",
  "POWERSHELL_MISSING",
  "TASK_NOT_INSTALLED",
  "TASK_START_FAILED",
  "TASK_STOP_FAILED",
  "CONTROL_TIMEOUT",
] as const;

export type LocalServiceErrorReason =
  (typeof LOCAL_SERVICE_ERROR_REASONS)[number];

export const LOCAL_SERVICE_ERROR_MESSAGES: Readonly<
  Record<LocalServiceErrorReason, string>
> = {
  CONFIG_UNAVAILABLE:
    "本机服务配置不可用；请先安装或修复本机服务。",
  SCRIPT_MISSING:
    "找不到本机服务脚本；请先安装或修复本机服务。",
  POWERSHELL_MISSING:
    "找不到系统 PowerShell；本机服务控制不可用。",
  TASK_NOT_INSTALLED:
    "本机服务计划任务未安装；请先安装本机服务。",
  TASK_START_FAILED:
    "启动本机服务失败；请检查本机服务安装与日志目录。",
  TASK_STOP_FAILED:
    "停止本机服务失败；请检查日志目录。",
  CONTROL_TIMEOUT:
    "本机服务控制超时；请检查日志目录。",
};

export class LocalServiceError extends Error {
  readonly reason: LocalServiceErrorReason;

  constructor(reason: LocalServiceErrorReason, message?: string) {
    super(message ?? LOCAL_SERVICE_ERROR_MESSAGES[reason]);
    this.name = "LocalServiceError";
    this.reason = reason;
  }
}
