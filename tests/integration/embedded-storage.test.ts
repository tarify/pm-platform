/**
 * I178 integration: the production embedded PostgreSQL adapter over the real
 * Storage stack (Solo).
 *
 * `packages/embedded-pg` implements the same SQL port the production pool
 * uses, so migrations, bootstrap, revision, audit and idempotency run
 * unchanged over the embedded engine. The suite also proves the two guarantees
 * the engine itself does not provide: one process per data directory, and
 * snapshots that restore without `pg_dump`.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  backupEmbeddedDatabase,
  openEmbeddedDatabase,
  restoreEmbeddedDatabase,
} from "@pm-platform/embedded-pg";
import { PostgresStorage } from "@pm-platform/storage";
import { bootstrapInput, createIdentity } from "./helpers/fixtures.js";

// An embedded PostgreSQL start/stop costs seconds.
vi.setConfig({ testTimeout: 120_000 });

const temporaryDirectories: string[] = [];

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
    await rm(`${directory}.lock`, { force: true });
  }
});

async function makeDataDir(): Promise<string> {
  const dataDir = await mkdtemp(join(tmpdir(), "pm-embedded-integration-"));
  temporaryDirectories.push(dataDir);
  return dataDir;
}

async function openStorage(dataDir: string): Promise<{
  storage: PostgresStorage;
  close: () => Promise<void>;
}> {
  const database = await openEmbeddedDatabase({ dataDir });
  const storage = new PostgresStorage(database.runner);
  await storage.migrate();
  return {
    storage,
    close: async () => {
      await database.close();
    },
  };
}

function runChild(
  script: string,
  args: readonly string[],
): Promise<{
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("close", (code) => {
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

describe("embedded PostgreSQL adapter", () => {
  it("runs migrations and bootstraps a project over the embedded engine", async () => {
    const dataDir = await makeDataDir();
    const { storage, close } = await openStorage(dataDir);
    const identity = createIdentity({ suffix: "embedded" });
    const result = await storage.bootstrapProject(bootstrapInput(identity));
    expect(result.revision).toBe(1);

    const snapshot = await storage.getProject({
      projectId: identity.project.id,
      audit: identity.audit,
    });
    expect(snapshot.project.id).toBe(identity.project.id);
    expect(snapshot.revision).toBe(1);
    await close();

    // Reopening the same directory keeps the migrated schema and the data.
    const reopened = await openStorage(dataDir);
    const restored = await reopened.storage.getProject({
      projectId: identity.project.id,
      audit: identity.audit,
    });
    expect(restored.revision).toBe(1);
    await reopened.close();
  });

  it("refuses a second process on the same data directory", async () => {
    const dataDir = await makeDataDir();
    const { close } = await openStorage(dataDir);
    const script = join(dataDir, "open.mjs");
    const packageEntry = fileURLToPath(
      new URL("../../packages/embedded-pg/dist/index.js", import.meta.url),
    );
    await writeFile(
      script,
      [
        `import { openEmbeddedDatabase } from ${JSON.stringify(
          pathToFileURL(packageEntry).href,
        )};`,
        "try {",
        "  const database = await openEmbeddedDatabase({ dataDir: process.argv[2] });",
        "  await database.close();",
        '  console.log("OPENED");',
        "} catch (error) {",
        '  console.log(error?.reason ?? "UNKNOWN");',
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    const child = await runChild(script, [dataDir]);
    expect(child.stderr).toBe("");
    expect(child.stdout).toBe("DATA_DIRECTORY_IN_USE");
    await close();
  });

  it("restores a snapshot after the data directory changed", async () => {
    const dataDir = await makeDataDir();
    const snapshotDir = await makeDataDir();
    const identity = createIdentity({ suffix: "snapshot" });

    const first = await openStorage(dataDir);
    await first.storage.bootstrapProject(bootstrapInput(identity));
    await first.close();

    await backupEmbeddedDatabase({ dataDir, snapshotDir });

    const second = await openStorage(dataDir);
    await second.storage.write({
      projectId: identity.project.id,
      expectedRevision: 1,
      idempotencyKey: "embedded-snapshot-write",
      commandType: "project.update",
      action: "project.update",
      audit: identity.audit,
      eventId: "embedded-snapshot-event",
      occurredAt: "2026-12-02T00:00:03.000Z",
      projectUpdate: {
        id: identity.project.id,
        tenantId: identity.project.tenantId,
        name: "Renamed",
        updatedAt: "2026-12-02T00:00:03.000Z",
      },
      auditDetails: null,
    });
    await second.close();

    await restoreEmbeddedDatabase({ snapshotDir, dataDir });

    const restored = await openStorage(dataDir);
    const snapshot = await restored.storage.getProject({
      projectId: identity.project.id,
      audit: identity.audit,
    });
    expect(snapshot.revision).toBe(1);
    expect(snapshot.project.name).toBe(identity.project.name);
    await restored.close();
  });
});

describe("Solo owner bootstrap storage", () => {
  it("creates only the user principal, idempotently and without a project or membership", async () => {
    const dataDir = await makeDataDir();
    const { storage, close } = await openStorage(dataDir);
    const identity = createIdentity({ suffix: "solo-owner" });

    const first = await storage.ensureBootstrapOwner({
      principal: identity.principal,
      occurredAt: "2026-12-02T00:00:05.000Z",
    });
    expect(first).toEqual({ principalId: identity.principal.id, created: true });

    const again = await storage.ensureBootstrapOwner({
      principal: identity.principal,
      occurredAt: "2026-12-02T00:00:06.000Z",
    });
    expect(again).toEqual({ principalId: identity.principal.id, created: false });

    const changed = await storage.ensureBootstrapOwner({
      principal: { ...identity.principal, authSubject: "oidc|someone-else" },
      occurredAt: "2026-12-02T00:00:07.000Z",
    }).then(
      () => "unexpected success",
      (error: unknown) =>
        error !== null && typeof error === "object" && "code" in error
          ? String((error as { code?: unknown }).code)
          : String(error),
    );
    expect(changed).toBe("PRINCIPAL_CONFLICT");

    // A non-user identity can never be the bootstrapped owner.
    await expect(
      storage.ensureBootstrapOwner({
        principal: { ...identity.principal, kind: "agent" },
        occurredAt: "2026-12-02T00:00:08.000Z",
      }),
    ).rejects.toThrow();

    // The same owner can afterwards create its first project explicitly.
    const bootstrapped = await storage.bootstrapProject(bootstrapInput(identity));
    expect(bootstrapped.revision).toBe(1);
    const snapshot = await storage.getProject({
      projectId: identity.project.id,
      audit: identity.audit,
    });
    expect(snapshot.project.tenantId).toBe(identity.principal.tenantId);
    await close();
  });

  it("serializes concurrent owner bootstrap attempts", async () => {
    const dataDir = await makeDataDir();
    const { storage, close } = await openStorage(dataDir);
    const identity = createIdentity({ suffix: "solo-concurrent" });
    const attempts = await Promise.all(
      [1, 2, 3, 4].map((index) =>
        storage.ensureBootstrapOwner({
          principal: identity.principal,
          occurredAt: `2026-12-02T00:00:0${String(index)}.000Z`,
        }),
      ),
    );
    expect(attempts.filter((attempt) => attempt.created)).toHaveLength(1);
    expect(new Set(attempts.map((attempt) => attempt.principalId))).toEqual(
      new Set([identity.principal.id]),
    );
    await close();
  });
});
