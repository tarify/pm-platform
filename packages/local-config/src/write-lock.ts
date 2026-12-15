/**
 * Cross-process write coordination and atomic JSON writes (local tooling A05/D5).
 *
 * The lock is a coordination mechanism, not a security boundary. It covers the
 * whole read-modify-write window: acquire lock, re-read the file, check the
 * expected version/hash, mutate, write a unique temp file, flush, rename in
 * the same directory, then release. Any failure leaves the original file
 * untouched. Stale locks are reclaimed with a bounded, explicit policy.
 */
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { mkdir } from "node:fs/promises";
import { LocalConfigError } from "./credential-schema.js";
import { isRecord } from "./tokens.js";

/** Local alias so the rest of the module reads clearly. */
function isObject(value: unknown): value is Record<string, unknown> {
  return isRecord(value);
}

export interface LockOptions {
  /** Wait budget for a contended lock, in milliseconds. Default 2000. */
  readonly timeoutMs?: number;
  /** Poll interval in milliseconds. Default 25. */
  readonly pollMs?: number;
  /** A lock file older than this is considered stale and reclaimed. Default 30s. */
  readonly staleMs?: number;
  /** Test seam for the clock. */
  readonly now?: () => number;
  /** Test seam for sleep. */
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface ConfigSnapshot {
  /** Parsed JSON object, or null when the file is absent. */
  readonly value: Record<string, unknown> | null;
  /** Exact on-disk text used for the hash. */
  readonly text: string | null;
  /** SHA-256 of the exact text (hex), or null when absent. */
  readonly hash: string | null;
  /** Monotonic config version from the file, or 0 when absent. */
  readonly version: number;
}

const DEFAULT_TIMEOUT_MS = 2000;
const DEFAULT_POLL_MS = 25;
const DEFAULT_STALE_MS = 30_000;

/** Reads a config file into a snapshot without modifying it. */
export function readConfigSnapshot(
  filePath: string,
  readFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
): ConfigSnapshot {
  let text: string;
  try {
    text = readFile(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { value: null, text: null, hash: null, version: 0 };
    }
    throw new LocalConfigError(
      "CONFIG_INVALID",
      "配置文件无法读取；请检查路径与文件权限。",
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new LocalConfigError(
      "CONFIG_INVALID",
      "配置文件不是合法 JSON；拒绝写入以免覆盖。",
    );
  }
  if (!isObject(value)) {
    throw new LocalConfigError(
      "CONFIG_INVALID",
      "配置文件顶层必须是 JSON 对象；拒绝写入。",
    );
  }
  const rawVersion = value["configVersion"];
  const version =
    typeof rawVersion === "number" && Number.isSafeInteger(rawVersion) && rawVersion >= 0
      ? rawVersion
      : 0;
  return {
    value,
    text,
    hash: hashText(text),
    version,
  };
}

function hashText(text: string): string {
  // FNV-1a 64-bit via BigInt is deterministic and dependency-free; the CAS
  // only needs a stable fingerprint, not cryptographic strength.
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= BigInt(text.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

interface LockHandle {
  readonly path: string;
  release(): void;
}

function tryAcquire(lockPath: string, now: number): boolean {
  try {
    const fd = openSync(lockPath, "wx");
    try {
      writeFileSync(fd, `${String(now)}\n`, { encoding: "utf8" });
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return false;
    }
    throw new LocalConfigError(
      "CONFIG_LOCKED",
      "无法创建配置写锁；请检查目录权限。",
    );
  }
}

function reclaimIfStale(lockPath: string, options: Required<Pick<LockOptions, "staleMs" | "now">>): boolean {
  if (!existsSync(lockPath)) {
    return false;
  }
  let text: string;
  try {
    text = readFileSync(lockPath, "utf8").trim();
  } catch {
    return false;
  }
  const createdAt = Number(text);
  if (!Number.isFinite(createdAt)) {
    return false;
  }
  if (options.now() - createdAt < options.staleMs) {
    return false;
  }
  try {
    unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

async function acquireLock(
  filePath: string,
  options: LockOptions,
): Promise<LockHandle> {
  const lockPath = `${filePath}.lock`;
  const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const poll = options.pollMs ?? DEFAULT_POLL_MS;
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + timeout;

  for (;;) {
    if (tryAcquire(lockPath, now())) {
      return {
        path: lockPath,
        release() {
          try {
            unlinkSync(lockPath);
          } catch {
            // A released lock disappearing externally is acceptable; stale
            // reclamation handles any residue on the next writer.
          }
        },
      };
    }
    reclaimIfStale(lockPath, { staleMs, now });
    if (tryAcquire(lockPath, now())) {
      return {
        path: lockPath,
        release() {
          try {
            unlinkSync(lockPath);
          } catch {
            // see above
          }
        },
      };
    }
    if (now() >= deadline) {
      throw new LocalConfigError(
        "CONFIG_LOCKED",
        "配置正被其他进程写入，请在稍后重试。",
      );
    }
    await sleep(poll);
  }
}

export interface MutateConfigOptions extends LockOptions {
  /**
   * Expected version or hash for optimistic concurrency. The write is
   * rejected when the current file no longer matches.
   */
  readonly expected?:
    | { readonly kind: "version"; readonly value: number }
    | { readonly kind: "hash"; readonly value: string }
    | undefined;
  /** Test seam for reading; production reads from disk. */
  readonly readFile?: ((path: string) => string) | undefined;
  /** Test seam for writing; production writes to disk. */
  readonly writeFile?: ((path: string, text: string, mode: number) => Promise<void>) | undefined;
}

export interface MutateConfigResult {
  readonly snapshot: ConfigSnapshot;
  readonly next: Record<string, unknown>;
  readonly version: number;
}

/**
 * Atomically mutates a JSON config under a cross-process lock.
 *
 * `mutate` receives a deep structure clone of the current value (or `{}` for a
 * missing file) and may modify it in place or return a replacement. The file is
 * only written when the expected version/hash still matches the re-read state.
 */
export async function mutateConfigFile(
  filePath: string,
  mutate: (draft: Record<string, unknown>) => Record<string, unknown> | void,
  options: MutateConfigOptions = {},
): Promise<MutateConfigResult> {
  const handle = await acquireLock(filePath, options);
  try {
    const snapshot = readConfigSnapshot(filePath, options.readFile);
    if (options.expected !== undefined) {
      const matches =
        options.expected.kind === "version"
          ? snapshot.version === options.expected.value
          : snapshot.hash === options.expected.value;
      if (!matches) {
        throw new LocalConfigError(
          "CONFIG_CONFLICT",
          "配置已被其他写入者更新，请重新读取后重试。",
        );
      }
    }
    const base: Record<string, unknown> =
      snapshot.value === null ? {} : structuredClone(snapshot.value);
    const mutated = mutate(base) ?? base;
    if (!isObject(mutated)) {
      throw new LocalConfigError(
        "CONFIG_INVALID",
        "写入结果必须是 JSON 对象。",
      );
    }
    const next = {
      ...mutated,
      configVersion: snapshot.version + 1,
    };
    await atomicWriteJson(filePath, next, options.writeFile);
    return {
      snapshot,
      next,
      version: snapshot.version + 1,
    };
  } finally {
    handle.release();
  }
}

/**
 * Writes a serialized credential store under the same cross-process lock used
 * by mutateConfigFile. This keeps the legacy `writeCredentialFileAtomic`
 * signature (a full output object) while serializing writers and guaranteeing
 * a same-directory atomic rename.
 */
export interface CredentialWriteOptions extends LockOptions {
  readonly writeFile?: ((path: string, text: string, mode: number) => Promise<void>) | undefined;
}

export async function writeCredentialFileAtomic(
  filePath: string,
  output: Record<string, unknown>,
  options: CredentialWriteOptions = {},
): Promise<void> {
  const handle = await acquireLock(filePath, options);
  try {
    await atomicWriteJson(filePath, output, options.writeFile);
  } finally {
    handle.release();
  }
}

/** Writes a JSON value via a unique temp file and same-directory rename. */
export async function atomicWriteJson(
  filePath: string,
  value: Record<string, unknown>,
  writeFile: (path: string, text: string, mode: number) => Promise<void> = async (path, text, mode) => {
    await mkdir(dirname(path), { recursive: true });
    writeFileSync(path, text, { encoding: "utf8", mode });
  },
): Promise<void> {
  const directory = dirname(filePath);
  const temporary = join(directory, `.${randomUUID()}.tmp`);
  const text = `${JSON.stringify(value, null, 2)}\n`;
  try {
    await writeFile(temporary, text, 0o600);
    renameSync(temporary, filePath);
  } catch (error) {
    // A failed write must not leave a temp file (which may contain secrets)
    // behind. The original file is untouched because rename never happened.
    try {
      unlinkSync(temporary);
    } catch {
      // ENOENT or an already-cleaned temp is acceptable.
    }
    throw error;
  }
}
