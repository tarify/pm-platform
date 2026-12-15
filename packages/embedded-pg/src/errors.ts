/**
 * Stable, non-secret failure reasons for the embedded PostgreSQL adapter
 * (Solo).
 *
 * Every message is a fixed Chinese sentence: no path, file name, query text or
 * credential may ever be interpolated into it. The holder pid of a locked data
 * directory travels in a separate field so diagnostics can explain the refusal
 * without putting machine state into a message.
 */
export const EMBEDDED_PG_ERROR_REASONS = [
  "DATA_DIRECTORY_IN_USE",
  "DATA_DIRECTORY_INVALID",
  "EMBEDDED_OPEN_FAILED",
  "EMBEDDED_BACKUP_FAILED",
  "EMBEDDED_RESTORE_FAILED",
] as const;

export type EmbeddedPgErrorReason =
  (typeof EMBEDDED_PG_ERROR_REASONS)[number];

export const EMBEDDED_PG_ERROR_MESSAGES: Readonly<
  Record<EmbeddedPgErrorReason, string>
> = {
  DATA_DIRECTORY_IN_USE:
    "该数据目录已被另一个 PM 进程占用；请先停止占用它的进程。",
  DATA_DIRECTORY_INVALID:
    "数据目录锁文件无法解析；请人工检查后再启动。",
  EMBEDDED_OPEN_FAILED:
    "嵌入式数据库打开失败；请检查数据目录权限与磁盘空间。",
  EMBEDDED_BACKUP_FAILED:
    "嵌入式数据库备份失败；请检查数据目录与备份目标。",
  EMBEDDED_RESTORE_FAILED:
    "嵌入式数据库恢复失败；请检查快照与数据目录。",
};

export class EmbeddedPgError extends Error {
  readonly reason: EmbeddedPgErrorReason;

  /**
   * Pid of the process that already owns the data directory, when the failure
   * is a lock conflict. It is diagnostic state, not a secret.
   */
  readonly holderPid: number | null;

  constructor(
    reason: EmbeddedPgErrorReason,
    options?: { readonly holderPid?: number | null; readonly cause?: unknown },
  ) {
    super(EMBEDDED_PG_ERROR_MESSAGES[reason], options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "EmbeddedPgError";
    this.reason = reason;
    this.holderPid = options?.holderPid ?? null;
  }
}
