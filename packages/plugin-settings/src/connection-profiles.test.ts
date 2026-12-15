import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type ServerUrlRejectedError,
  activateProfile,
  addProfile,
  allowedOriginsOf,
  approveOrigin,
  findConnection,
  isLoopbackOrigin,
  isSoloHost,
  listConnections,
  readStoreState,
  registerConnection,
  removeConnection,
  selectConnection,
  summaries,
  upsertConnectionCredential,
  validateServerOrigin,
} from "@pm-platform/plugin-settings";

const USER_TOKEN = `uat-work_${"a".repeat(40)}`;
const LOOPBACK = "http://127.0.0.1:3000";
const REMOTE = "https://pm.example.com";

let directory = "";
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "pm-connection-profiles-"));
  env = { PM_CONNECTION_FILE: join(directory, "credentials.json") };
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true, maxRetries: 5 });
});

async function readJson(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
}

function rawFile(): Promise<Record<string, unknown>> {
  return readJson(join(directory, "credentials.json"));
}

function registryFile(): Promise<Record<string, unknown>> {
  return readJson(join(directory, "connections.json"));
}

function rejection(action: () => unknown): ServerUrlRejectedError {
  try {
    action();
  } catch (error) {
    return error as ServerUrlRejectedError;
  }
  throw new Error("expected a ServerUrlRejectedError");
}

function seedCredentialFile(profiles: readonly Record<string, unknown>[], active: string): Promise<void> {
  return writeFile(
    join(directory, "credentials.json"),
    JSON.stringify({ version: 2, activeProfileId: active, profiles }),
    "utf8",
  );
}

describe("validateServerOrigin", () => {
  it("accepts loopback over http and normalizes the origin", () => {
    expect(validateServerOrigin("http://127.0.0.1:3000/")).toEqual({
      serverUrl: LOOPBACK,
      loopback: true,
    });
    expect(validateServerOrigin("http://localhost:3100").loopback).toBe(true);
    expect(validateServerOrigin("https://127.0.0.1:8443").loopback).toBe(true);
    expect(isLoopbackOrigin(LOOPBACK)).toBe(true);
    expect(isLoopbackOrigin(REMOTE)).toBe(false);
    expect(isSoloHost(LOOPBACK)).toBe(true);
    expect(isSoloHost(REMOTE)).toBe(false);
  });

  it("accepts an approved https origin and rejects an unregistered one", () => {
    expect(validateServerOrigin(REMOTE, { allowedOrigins: [REMOTE] })).toEqual({
      serverUrl: REMOTE,
      loopback: false,
    });
    const unregistered = rejection(() => validateServerOrigin(REMOTE));
    expect(unregistered.reason).toBe("SERVER_URL_NOT_REGISTERED");
    expect(unregistered.message).toContain("pm connection add");
  });

  it("rejects plain http, sub-paths, userinfo, query, fragment and schemes", () => {
    const cases: readonly (readonly [string, string])[] = [
      ["http://pm.example.com", "SERVER_URL_INSECURE"],
      ["https://pm.example.com/app", "SERVER_URL_PATH"],
      ["https://user:pw@pm.example.com", "SERVER_URL_USERINFO"],
      ["https://pm.example.com?a=1", "SERVER_URL_QUERY"],
      ["https://pm.example.com#x", "SERVER_URL_FRAGMENT"],
      ["ftp://pm.example.com", "SERVER_URL_INVALID"],
      [" https://pm.example.com", "SERVER_URL_INVALID"],
      ["not a url", "SERVER_URL_INVALID"],
      ["https://bücher.example.com", "SERVER_URL_INVALID"],
    ];
    for (const [url, reason] of cases) {
      expect(rejection(() => validateServerOrigin(url, { allowedOrigins: [url] })).reason).toBe(
        reason,
      );
    }
    expect(rejection(() => validateServerOrigin(42)).reason).toBe("SERVER_URL_INVALID");
  });
});

describe("approveOrigin / allowedOriginsOf", () => {
  it("records remote origins next to the credential file", async () => {
    expect(allowedOriginsOf(env)).toEqual([]);
    await approveOrigin(env, REMOTE);
    await approveOrigin(env, REMOTE);
    await approveOrigin(env, LOOPBACK);
    expect(allowedOriginsOf(env)).toEqual([REMOTE]);
    expect(await registryFile()).toMatchObject({ version: 1, origins: [REMOTE] });
  });

  it("fails closed on a malformed registry", async () => {
    await writeFile(join(directory, "connections.json"), "{broken", "utf8");
    expect(allowedOriginsOf(env)).toEqual([]);
    await expect(approveOrigin(env, REMOTE)).rejects.toThrow("连接登记文件当前不可用");
  });
});

describe("registerConnection / listConnections / removeConnection", () => {
  it("registers a credential-less profile that the schema still reads", async () => {
    const connection = await registerConnection(env, {
      serverUrl: REMOTE,
      label: "生产",
    });
    expect(connection.serverUrl).toBe(REMOTE);
    expect(connection.label).toBe("生产");
    expect(connection.credentialId).toBe("");
    expect(connection.registration).toBe("pending");
    expect(allowedOriginsOf(env)).toEqual([REMOTE]);

    // The shared schema reader must still accept the file, and report the
    // profile as dormant rather than as an active credential: it is visible in
    // the connection list and absent from the credential summary.
    const state = readStoreState(env);
    if (state.read.kind !== "ready") {
      throw new Error(`the credential file should still be readable: ${state.read.kind}`);
    }
    expect(summaries(state.read.store)).toEqual([]);
    expect(listConnections(env).map((entry) => entry.serverUrl)).toEqual([REMOTE]);
    const stored = await rawFile();
    expect(stored["activeProfileId"]).toBe(connection.profileId);
  });

  it("keeps loopback out of the remote registry and rejects duplicates", async () => {
    await registerConnection(env, { serverUrl: LOOPBACK });
    expect(allowedOriginsOf(env)).toEqual([]);
    await expect(registerConnection(env, { serverUrl: LOOPBACK })).rejects.toThrow("已存在");
    await expect(registerConnection(env, { serverUrl: "http://pm.example.com" })).rejects.toThrow(
      "https",
    );
  });

  it("resolves by profile id or exact label and refuses an ambiguous label", async () => {
    const first = await registerConnection(env, { serverUrl: LOOPBACK, label: "同名" });
    await registerConnection(env, { serverUrl: "https://other.example.com", label: "同名" });
    expect(findConnection(env, first.profileId)?.serverUrl).toBe(LOOPBACK);
    expect(() => findConnection(env, "同名")).toThrow("不唯一");
    expect(findConnection(env, "missing")).toBeNull();
  });

  it("removes a registration without leaving its origin approved", async () => {
    await addProfile(env, {
      label: "工作",
      serverUrl: LOOPBACK,
      credential: USER_TOKEN,
      agentId: "agent-one",
    });
    const registered = await registerConnection(env, { serverUrl: REMOTE });
    expect(allowedOriginsOf(env)).toEqual([REMOTE]);

    const removed = await removeConnection(env, registered.profileId);
    expect(removed.removed.profileId).toBe(registered.profileId);
    expect(removed.remaining.map((connection) => connection.serverUrl)).toEqual([LOOPBACK]);
    expect(allowedOriginsOf(env)).toEqual([]);
    expect((await rawFile())["activeProfileId"]).not.toBe(registered.profileId);
  });

  it("refuses to remove the last credential but allows removing the last registration", async () => {
    await seedCredentialFile(
      [
        {
          id: "solo",
          label: "PM Solo",
          serverUrl: LOOPBACK,
          credential: USER_TOKEN,
          agentId: "agent-one",
        },
      ],
      "solo",
    );
    const only = await registerConnection(env, { serverUrl: "https://only.example.com" });
    await removeConnection(env, only.profileId);
    await expect(removeConnection(env, "solo")).rejects.toThrow("至少需要保留一个凭据");
  });
});

describe("upsertConnectionCredential", () => {
  it("fills a pending registration in place and clears the marker", async () => {
    const registered = await registerConnection(env, { serverUrl: LOOPBACK });
    const stored = await upsertConnectionCredential(env, {
      serverUrl: LOOPBACK,
      credential: USER_TOKEN,
      agentId: "agent-login",
      agentLabel: "agent-agent-login",
      label: "agent@workstation",
      projectId: "prj_one",
      projectName: null,
      makeActive: true,
    });
    expect(stored.profileId).toBe(registered.profileId);
    const file = await rawFile();
    const profiles = file["profiles"] as readonly Record<string, unknown>[];
    expect(profiles).toHaveLength(1);
    expect(profiles[0]).toMatchObject({
      id: registered.profileId,
      label: "agent@workstation",
      credential: USER_TOKEN,
      agentId: "agent-login",
      projects: [{ id: "prj_one", name: "prj_one" }],
      activeProjectId: "prj_one",
    });
    expect(profiles[0]?.["registration"]).toBeUndefined();
    expect(file["activeProfileId"]).toBe(registered.profileId);
  });

  it("reuses the profile for the same origin and agent on re-login", async () => {
    const first = await upsertConnectionCredential(env, {
      serverUrl: LOOPBACK,
      credential: USER_TOKEN,
      agentId: "agent-login",
      agentLabel: null,
      label: "第一次",
      projectId: null,
      projectName: null,
      makeActive: true,
    });
    const second = await upsertConnectionCredential(env, {
      serverUrl: LOOPBACK,
      credential: `uat-work_${"b".repeat(40)}`,
      agentId: "agent-login",
      agentLabel: null,
      label: "第二次",
      projectId: "prj_two",
      projectName: "第二个项目",
      makeActive: true,
    });
    expect(second.profileId).toBe(first.profileId);
    const file = await rawFile();
    expect((file["profiles"] as readonly unknown[]).length).toBe(1);
    const profile = (file["profiles"] as readonly Record<string, unknown>[])[0] ?? {};
    expect(profile["label"]).toBe("第二次");
    expect(profile["projects"]).toEqual([{ id: "prj_two", name: "第二个项目" }]);
  });

  it("leaves the team active profile alone when makeActive is false", async () => {
    await seedCredentialFile(
      [
        {
          id: "team",
          label: "团队",
          serverUrl: REMOTE,
          credential: USER_TOKEN,
          agentId: "agent-team",
          projects: [],
        },
      ],
      "team",
    );
    await upsertConnectionCredential(env, {
      serverUrl: LOOPBACK,
      credential: `uat-solo_${"c".repeat(40)}`,
      agentId: "agent-solo",
      agentLabel: null,
      label: "PM Solo",
      projectId: null,
      projectName: null,
      makeActive: false,
    });
    const file = await rawFile();
    expect(file["activeProfileId"]).toBe("team");
    expect((file["profiles"] as readonly unknown[]).length).toBe(2);
  });

  it("rejects a credential that is not a uat- value", async () => {
    await expect(
      upsertConnectionCredential(env, {
        serverUrl: LOOPBACK,
        credential: "nope",
        agentId: "agent-login",
        agentLabel: null,
        label: "x",
        projectId: null,
        projectName: null,
        makeActive: true,
      }),
    ).rejects.toThrow("凭据形态非法");
    expect(listConnections(env)).toEqual([]);
  });
});

describe("deployment mode routing", () => {
  const TEAM_TOKEN = `uat-team_${"t".repeat(40)}`;
  const SOLO_TOKEN = `uat-solo_${"s".repeat(40)}`;

  async function seedBoth(activeProfileId = "team-profile"): Promise<void> {
    await seedCredentialFile(
      [
        {
          id: "team-profile",
          label: "团队连接",
          serverUrl: "https://pm.example.com",
          credential: TEAM_TOKEN,
          agentId: "agent-team",
          deploymentMode: "team",
          projects: [],
        },
        {
          id: "solo-profile",
          label: "单人连接",
          serverUrl: "http://127.0.0.1:3100",
          credential: SOLO_TOKEN,
          agentId: "agent-solo",
          deploymentMode: "solo",
          projects: [],
        },
      ],
      activeProfileId,
    );
  }

  it("derives the route from the profile and keeps legacy files readable", async () => {
    await seedCredentialFile(
      [
        {
          id: "older-profile",
          label: "旧团队连接",
          serverUrl: "https://pm.example.com",
          credential: TEAM_TOKEN,
          agentId: "agent-team",
        },
        {
          id: "solo",
          label: "旧单人连接",
          serverUrl: "http://127.0.0.1:3100",
          credential: SOLO_TOKEN,
          agentId: "agent-solo",
        },
      ],
      "older-profile",
    );
    expect(listConnections(env).map((connection) => connection.deploymentMode)).toEqual([
      "team",
      "solo",
    ]);
  });

  it("selects mode and its matching connection in one locked operation", async () => {
    await seedBoth();
    const selected = await selectConnection(env, {
      name: "solo-profile",
      deploymentMode: "solo",
    });
    expect(selected.profileId).toBe("solo-profile");
    expect(selected.deploymentMode).toBe("solo");
    expect(selected.active).toBe(true);
    expect((await rawFile())["activeProfileId"]).toBe("solo-profile");
    // The other connection is not deleted and keeps its own mode.
    const other = listConnections(env).find((connection) => connection.profileId === "team-profile");
    expect(other?.deploymentMode).toBe("team");
    expect(other?.active).toBe(false);

    // Omitting the mode uses the selected connection's own mode.
    const back = await selectConnection(env, { name: "team-profile" });
    expect(back.active).toBe(true);
    expect((await rawFile())["activeProfileId"]).toBe("team-profile");
  });

  it("rejects a mode/connection mismatch without changing the active route", async () => {
    await seedBoth();
    await expect(
      selectConnection(env, { name: "team-profile", deploymentMode: "solo" }),
    ).rejects.toThrow("模式和连接必须在同一次选择中匹配");
    await expect(
      activateProfile(env, "team-profile", "solo"),
    ).rejects.toThrow("模式和连接必须在同一次选择中匹配");
    expect((await rawFile())["activeProfileId"]).toBe("team-profile");
    const team = listConnections(env).find((connection) => connection.profileId === "team-profile");
    expect(team?.active).toBe(true);
  });

  it("rejects an unknown connection or an invalid requested mode", async () => {
    await seedBoth();
    await expect(selectConnection(env, { name: "absent" })).rejects.toThrow("连接不存在");
    await expect(
      selectConnection(env, { name: "team-profile", deploymentMode: "other" as "team" }),
    ).rejects.toThrow("部署模式只能是 solo 或 team");
    expect((await rawFile())["activeProfileId"]).toBe("team-profile");
  });
});
