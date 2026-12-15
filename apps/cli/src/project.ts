/**
 * `pm project` — the CLI face of the shared project bindings (B054, D083).
 *
 * A project binding lives in the credential file's version-2 profile
 * (`projects` + `activeProjectId`). The shared stdio runtime reads it as the
 * last step of its default project resolution, which is why a host without a
 * plugin needs a way to manage it. The plugin-bundle runtime CLI already
 * exposes `--project list/use/add/remove`; this product command is the same
 * capability for the `pm` executable.
 *
 * Writes go through @pm-platform/plugin-settings' public project-binding API
 * and reads go through @pm-platform/local-config's credential schema, so both
 * CLIs keep writing one file under one lock with one format. This module owns
 * no credential parsing, no write lock, no storage schema and no project rule;
 * it only decides the CLI contract (document shape, exit codes, human text).
 */
import {
  activeProfile,
  readCredentialFile,
  resolveCredentialFilePath,
} from "@pm-platform/local-config";
import {
  SettingsConfigError,
  addProjectBinding,
  readSettingsView,
  removeProjectBinding,
  useProjectBinding,
} from "@pm-platform/plugin-settings";

/** The four actions this command exposes; nothing else is accepted. */
export const PROJECT_ACTIONS = ["list", "use", "add", "remove"] as const;

export type ProjectAction = (typeof PROJECT_ACTIONS)[number];

export interface ProjectDeps {
  /** Passed to the shared settings facade; defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
}

/** One bound project as the CLI renders it; never carries a credential. */
export interface ProjectBindingView {
  readonly id: string;
  readonly name: string;
  readonly active: boolean;
}

/** The single document `pm project` prints. */
export interface ProjectDocument {
  readonly profileId: string | null;
  readonly profileLabel: string | null;
  readonly activeProjectId: string | null;
  readonly projects: readonly ProjectBindingView[];
}

/** Thrown when no credential profile exists yet, so nothing can be bound. */
export class ProjectProfileMissingError extends Error {
  constructor() {
    super(
      "尚未配置本机凭据 profile；请先执行 pm connection add 或 pm auth login 添加连接，再管理项目绑定。",
    );
    this.name = "ProjectProfileMissingError";
  }
}

function envOf(deps: ProjectDeps): NodeJS.ProcessEnv {
  return deps.env ?? process.env;
}

/**
 * Reads the active profile's bindings for the CLI document.
 *
 * The settings facade projects profiles and the agent roster but not the bound
 * projects, so the bindings are read from the same file with the same schema
 * reader the shared runtime uses at call time.
 */
export function readProjectDocument(deps: ProjectDeps = {}): ProjectDocument {
  const env = envOf(deps);
  const view = readSettingsView(env);
  const { path } = resolveCredentialFilePath(env);
  const read = readCredentialFile(path);
  if (read.kind !== "ready") {
    if (read.kind === "missing") {
      throw new ProjectProfileMissingError();
    }
    throw new SettingsConfigError(
      `凭据文件当前不可用：${read.problem} 请重新执行 pm auth login 或修正该文件。`,
    );
  }
  const profile = activeProfile(read.store);
  return {
    profileId: view.active.profileId,
    profileLabel: view.active.label,
    activeProjectId: profile.activeProjectId,
    projects: profile.projects.map((project) => ({
      id: project.id,
      name: project.name,
      active: project.id === profile.activeProjectId,
    })),
  };
}

/**
 * Runs one `pm project <action>`.
 *
 * Every action returns the resulting document, so a script sees the same shape
 * for a read and for a mutation and never needs a second call.
 */
export async function runProjectAction(
  action: ProjectAction,
  args: readonly string[],
  deps: ProjectDeps = {},
): Promise<ProjectDocument> {
  const env = envOf(deps);
  if (action === "list") {
    return readProjectDocument(deps);
  }
  if (action === "add") {
    const projectId = args[0];
    const name = args[1];
    await addProjectBinding(env, { projectId, name });
    return readProjectDocument(deps);
  }
  const projectId = args[0];
  if (action === "use") {
    await useProjectBinding(env, projectId);
    return readProjectDocument(deps);
  }
  await removeProjectBinding(env, projectId);
  return readProjectDocument(deps);
}

/** One Chinese document for the human output. */
export function formatProjectDocument(
  action: ProjectAction,
  document: ProjectDocument,
): string {
  const unknown = "未配置";
  const lines = [
    `PM 项目绑定（${action}）`,
    `凭据 profile：${
      document.profileLabel === null
        ? unknown
        : `${document.profileLabel}（${document.profileId ?? unknown}）`
    }`,
    `当前项目：${document.activeProjectId ?? "未绑定"}`,
  ];
  if (document.projects.length === 0) {
    lines.push("已绑定项目：无");
  } else {
    lines.push(`已绑定项目（${String(document.projects.length)}）：`);
    for (const project of document.projects) {
      lines.push(
        `  ${project.active ? "*" : "-"} ${project.id}  ${project.name}`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}
