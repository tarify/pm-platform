import { mutateConfigFile } from "@pm-platform/local-config";
import { checkAgentStatus, createMcpHostProxy } from "./proxy.js";
import {
  MAX_PROJECT_BINDINGS,
  MAX_PROJECT_NAME_LENGTH,
  activeProfile,
  isValidProjectId,
  readCredentialFile,
  resolveCredentialFilePath,
  serializeCredentialStore,
  type CredentialProfile,
  type CredentialStore,
} from "./credential-file.js";

type ProjectCommand =
  | { readonly kind: "list" }
  | { readonly kind: "use"; readonly projectId: string }
  | { readonly kind: "add"; readonly projectId: string; readonly name: string }
  | { readonly kind: "remove"; readonly projectId: string };

interface Arguments {
  readonly status: boolean;
  readonly project: ProjectCommand | null;
}

function usage(): string {
  return (
    "Usage: main [--status] | [--project list] | " +
    "[--project use <projectId>] | [--project add <projectId> <name>] | " +
    "[--project remove <projectId>]"
  );
}

function requireProjectId(value: string | undefined): string {
  if (!isValidProjectId(value)) {
    throw new Error("A valid project id is required.");
  }
  return value;
}

function requireProjectName(value: string | undefined): string {
  if (
    value === undefined ||
    value.trim().length === 0 ||
    value.trim() !== value ||
    value.length > MAX_PROJECT_NAME_LENGTH ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new Error(
      `A project name of 1-${String(MAX_PROJECT_NAME_LENGTH)} characters without surrounding whitespace or control characters is required.`,
    );
  }
  return value;
}

function readArguments(args: readonly string[]): Arguments {
  let status = false;
  let project: ProjectCommand | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--status" && !status) {
      status = true;
      continue;
    }
    if (argument === "--project" && project === null) {
      const action = args[index + 1];
      if (action === "list") {
        project = { kind: "list" };
        index += 1;
        continue;
      }
      if (action === "use" || action === "remove") {
        project = {
          kind: action,
          projectId: requireProjectId(args[index + 2]),
        };
        index += 2;
        continue;
      }
      if (action === "add") {
        project = {
          kind: "add",
          projectId: requireProjectId(args[index + 2]),
          name: requireProjectName(args[index + 3]),
        };
        index += 3;
        continue;
      }
      throw new Error(usage());
    }
    throw new Error(usage());
  }
  if (status && project !== null) {
    throw new Error(usage());
  }
  return { status, project };
}

function projectSummary(
  profile: CredentialProfile,
): Record<string, unknown> {
  return {
    profileId: profile.id,
    activeProjectId: profile.activeProjectId,
    projects: profile.projects.map((project) => ({
      id: project.id,
      name: project.name,
      active: project.id === profile.activeProjectId,
    })),
  };
}

function mutateProjects(
  profile: CredentialProfile,
  command: Exclude<ProjectCommand, { kind: "list" }>,
): CredentialProfile {
  const existing = profile.projects.find(
    (project) => project.id === command.projectId,
  );
  let projects = [...profile.projects];
  let activeProjectId = profile.activeProjectId;

  if (command.kind === "add") {
    if (existing === undefined && projects.length >= MAX_PROJECT_BINDINGS) {
      throw new Error(
        `At most ${String(MAX_PROJECT_BINDINGS)} projects can be bound to one profile.`,
      );
    }
    projects = existing === undefined
      ? [...projects, { id: command.projectId, name: command.name }]
      : projects.map((project) =>
          project.id === command.projectId
            ? { id: project.id, name: command.name }
            : project,
        );
    if (activeProjectId === null) {
      activeProjectId = command.projectId;
    }
  } else if (command.kind === "use") {
    if (existing === undefined) {
      throw new Error(
        `Project ${command.projectId} is not bound to the active profile.`,
      );
    }
    activeProjectId = command.projectId;
  } else {
    if (existing === undefined) {
      throw new Error(
        `Project ${command.projectId} is not bound to the active profile.`,
      );
    }
    projects = projects.filter((project) => project.id !== command.projectId);
    if (activeProjectId === command.projectId) {
      activeProjectId = projects[0]?.id ?? null;
    }
  }
  return { ...profile, projects, activeProjectId };
}

async function runProjectCommand(
  env: NodeJS.ProcessEnv,
  command: ProjectCommand,
): Promise<Record<string, unknown>> {
  const filePath = resolveCredentialFilePath(env).path;

  if (command.kind === "list") {
    // A read-only summary does not need a write lock.
    const read = readCredentialFile(filePath);
    if (read.kind !== "ready") {
      throw new Error(read.kind === "missing" ? "No credential file is configured; add a connection profile first." : read.problem);
    }
    return projectSummary(activeProfile(read.store));
  }

  // The entire read-modify-write runs under one cross-process lock. The
  // callback receives the freshly re-read raw object; we re-parse it with the
  // shared schema so concurrent edits cannot be lost, and mutateConfigFile
  // increments configVersion so plugin-settings CAS keeps working.
  let summary: Record<string, unknown> | null = null;
  await mutateConfigFile(filePath, (raw) => {
    const text = JSON.stringify(raw);
    const read = readCredentialFile(filePath, { readFile: () => text });
    if (read.kind !== "ready") {
      throw new Error(read.kind === "missing" ? "No credential file is configured; add a connection profile first." : read.problem);
    }
    const original = activeProfile(read.store);
    const updatedProfile = mutateProjects(original, command);
    const updatedStore: CredentialStore = {
      ...read.store,
      profiles: read.store.profiles.map((profile) =>
        profile.id === updatedProfile.id ? updatedProfile : profile,
      ),
    };
    summary = projectSummary(updatedProfile);
    // mutateConfigFile adds configVersion; return the serialized credential
    // shape so unknown fields remain and the version counter is preserved.
    return serializeCredentialStore(updatedStore);
  });
  if (summary === null) {
    throw new Error("Project update did not produce a result.");
  }
  return summary;
}

export async function runMcpHostCli(args: readonly string[] = process.argv.slice(2)): Promise<void> {
  try {
    const parsed = readArguments(args);
    if (parsed.project !== null) {
      const result = await runProjectCommand(process.env, parsed.project);
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return;
    }
    if (parsed.status) {
      const result = await checkAgentStatus();
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return;
    }
    const proxy = createMcpHostProxy();
    proxy.start();
    let closing = false;
    const close = (): void => {
      if (closing) {
        return;
      }
      closing = true;
      void proxy.close().catch(() => {
        process.exitCode = 1;
      });
    };
    process.stdin.once("end", close);
    for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"] as const) {
      process.once(signal, close);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown PM MCP host error.";
    process.stderr.write(`PM Platform MCP host: ${message}\n`);
    process.exitCode = 1;
  }
}
