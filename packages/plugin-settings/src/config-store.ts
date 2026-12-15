/**
 * Local agent roster storage shared by every host adapter's settings surface.
 *
 * The same file is read by @pm-platform/mcp-host on every request, but mcp-host
 * only reads the `agentId` field. The `agents` roster is an additive extension
 * it ignores, so switching agents and editing the roster never need a restart.
 * Writes go through @pm-platform/local-config's cross-process lock / CAS /
 * atomic-write primitive and merge with the current file contents so a
 * concurrently running host or another window is not clobbered.
 */
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  LocalConfigError,
  mutateConfigFile,
} from "@pm-platform/local-config";

export const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/u;
export const MAX_ROSTER_LABEL_LENGTH = 80;
export const MAX_ROSTER_ENTRIES = 50;
const MAX_CONFIG_BYTES = 64 * 1024;

export interface RosterEntry {
  readonly id: string;
  readonly label: string;
}

export type SettingsConfigRead =
  | { readonly kind: "missing" }
  | { readonly kind: "unparsable"; readonly reason: string }
  | {
      readonly kind: "parsed";
      readonly agentId: string | null;
      readonly agentIdProblem: string | null;
      readonly agents: readonly RosterEntry[];
      readonly rosterProblem: string | null;
      readonly raw: Record<string, unknown>;
    };

export interface SettingsConfigDraft {
  agentId: string | null;
  agents: RosterEntry[];
  readonly raw: Record<string, unknown>;
}

export interface SettingsConfigState {
  readonly agentId: string | null;
  readonly agents: readonly RosterEntry[];
}

export class SettingsConfigError extends Error {}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function readSettingsConfig(
  filePath: string,
): Promise<SettingsConfigRead> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "missing" };
    }
    return {
      kind: "unparsable",
      reason: "配置文件无法读取；请检查路径与文件权限。",
    };
  }
  if (text.length > MAX_CONFIG_BYTES) {
    return {
      kind: "unparsable",
      reason: "配置文件超过 64 KiB；主机将拒绝读取，请精简或重写该文件。",
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return {
      kind: "unparsable",
      reason: "配置文件不是合法 JSON；主机将拒绝读取，请修复或删除该文件。",
    };
  }
  if (!isRecord(parsed)) {
    return {
      kind: "unparsable",
      reason: "配置文件顶层必须是 JSON 对象；主机将拒绝读取。",
    };
  }
  return parseSettingsConfigValue(parsed);
}

/** Pure parser shared by readSettingsConfig and the mutate callback. */
function parseSettingsConfigValue(
  parsed: Record<string, unknown>,
): SettingsConfigRead {
  let agentId: string | null = null;
  let agentIdProblem: string | null = null;
  const agentIdRaw = parsed["agentId"];
  if (agentIdRaw !== undefined) {
    if (typeof agentIdRaw === "string" && AGENT_ID_PATTERN.test(agentIdRaw)) {
      agentId = agentIdRaw;
    } else {
      agentIdProblem = "配置文件中的 agentId 形态非法；主机将拒绝读取。";
    }
  }

  const agents: RosterEntry[] = [];
  let rosterProblem: string | null = null;
  const agentsRaw = parsed["agents"];
  if (agentsRaw !== undefined) {
    if (!Array.isArray(agentsRaw)) {
      rosterProblem = "配置文件中的 agents 不是数组，花名册已按空处理。";
    } else {
      let dropped = 0;
      for (const item of agentsRaw) {
        const id = isRecord(item) ? item["id"] : undefined;
        const label = isRecord(item) ? item["label"] : undefined;
        if (
          typeof id === "string" &&
          AGENT_ID_PATTERN.test(id) &&
          typeof label === "string" &&
          label.trim().length > 0 &&
          label.length <= MAX_ROSTER_LABEL_LENGTH &&
          !agents.some((entry) => entry.id === id)
        ) {
          agents.push({ id, label });
        } else {
          dropped += 1;
        }
      }
      if (dropped > 0) {
        rosterProblem = `花名册中有 ${String(dropped)} 条无效或重复条目，已忽略；下次保存时会被清理。`;
      }
    }
  }

  return {
    kind: "parsed",
    agentId,
    agentIdProblem,
    agents,
    rosterProblem,
    raw: parsed,
  };
}

export async function mutateSettingsConfig(
  filePath: string,
  mutate: (draft: SettingsConfigDraft) => void,
): Promise<SettingsConfigState> {
  // Fail closed with the historical message contract before taking the lock,
  // so a damaged agent-config file is never rewritten with an empty draft.
  const preflight = await readSettingsConfig(filePath);
  if (preflight.kind === "unparsable") {
    throw new SettingsConfigError(
      `无法写入：${preflight.reason}为避免覆盖现有内容，本次操作已取消。`,
    );
  }

  // The local-config lock file is created inside the target directory; make
  // sure it exists before acquiring the lock (the original code did this too).
  await mkdir(dirname(filePath), { recursive: true });

  let resultAgentId: string | null = null;
  let resultAgents: readonly RosterEntry[] = [];
  try {
    await mutateConfigFile(filePath, (base) => {
      // Derive the draft from the value re-read under the lock (not from the
      // preflight read), so concurrent writers cannot be clobbered.
      const read = parseSettingsConfigValue(base);
      if (read.kind === "unparsable") {
        throw new SettingsConfigError(
          `无法写入：${read.reason}为避免覆盖现有内容，本次操作已取消。`,
        );
      }
      const draft: SettingsConfigDraft =
        read.kind === "missing"
          ? { agentId: null, agents: [], raw: {} }
          : {
              agentId: read.agentId,
              agents: [...read.agents],
              raw: { ...read.raw },
            };
      mutate(draft);

      const output: Record<string, unknown> = {
        ...draft.raw,
        agents: draft.agents.map((entry) => ({
          id: entry.id,
          label: entry.label,
        })),
      };
      if (draft.agentId === null) {
        delete output["agentId"];
      } else {
        output["agentId"] = draft.agentId;
      }
      resultAgentId = draft.agentId;
      resultAgents = draft.agents;
      return output;
    });
  } catch (error) {
    if (error instanceof SettingsConfigError) {
      throw error;
    }
    if (
      error instanceof LocalConfigError &&
      error.reason === "CONFIG_INVALID"
    ) {
      // readConfigSnapshot rejected the on-disk file before mutate ran; keep
      // the historical message contract for a damaged agent-config file.
      throw new SettingsConfigError(
        `无法写入：${error.message}为避免覆盖现有内容，本次操作已取消。`,
      );
    }
    throw error;
  }
  return { agentId: resultAgentId, agents: resultAgents };
}

export function normalizeAgentIdInput(value: unknown): string {
  const candidate = typeof value === "string" ? value.trim() : "";
  if (candidate.length === 0 || !AGENT_ID_PATTERN.test(candidate)) {
    throw new SettingsConfigError(
      "agentId 形态非法：需以字母或数字开头，只能包含字母、数字、下划线和连字符，最长 200 字符。",
    );
  }
  return candidate;
}

export function normalizeLabelInput(value: unknown): string {
  const candidate = typeof value === "string" ? value.trim() : "";
  if (candidate.length === 0) {
    throw new SettingsConfigError("名称不能为空。");
  }
  if (candidate.length > MAX_ROSTER_LABEL_LENGTH) {
    throw new SettingsConfigError(
      `名称最长 ${String(MAX_ROSTER_LABEL_LENGTH)} 个字符。`,
    );
  }
  if (/[\u0000-\u001f\u007f]/u.test(candidate)) {
    throw new SettingsConfigError("名称不能包含控制字符。");
  }
  return candidate;
}
