import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  activateProfile,
  addProfile,
  mutateActiveRoster,
  readStoreState,
  removeProfile,
  summaries,
  updateProfile,
} from "@pm-platform/plugin-settings";

const USER_TOKEN = `uat-work_${"a".repeat(40)}`;
const AGENT_TOKEN = `agt-auto_${"b".repeat(40)}`;
const SERVER = "http://127.0.0.1:3000";

let directory: string | undefined;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "pm-credential-store-"));
  env = { PM_CONNECTION_FILE: join(directory, "credentials.json") };
});

afterEach(async () => {
  await rm(directory ?? "", { recursive: true, force: true, maxRetries: 5 });
  directory = undefined;
});

async function raw(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(directory ?? "", "credentials.json"), "utf8")) as Record<string, unknown>;
}

describe("credential store", () => {
  it("creates the file with a masked, active uat- profile", async () => {
    const added = await addProfile(env, {
      label: "工作账号",
      serverUrl: SERVER,
      credential: USER_TOKEN,
      agentId: "agent-one",
    });
    const state = readStoreState(env);
    expect(state.read.kind).toBe("ready");
    if (state.read.kind !== "ready") {
      return;
    }
    expect(state.read.store.activeProfileId).toBe(added.id);
    const list = summaries(state.read.store);
    expect(list).toEqual([
      {
        id: added.id,
        label: "工作账号",
        mode: "user-credential",
        credentialId: "uat-work",
        serverUrl: SERVER,
        agentId: "agent-one",
        active: true,
      },
    ]);
    expect(JSON.stringify(list)).not.toContain(USER_TOKEN);
    const parsed = await raw();
    expect(JSON.stringify(parsed)).toContain(USER_TOKEN);
  });

  it("adds agt- profiles without an agent id and switches the active profile", async () => {
    const work = await addProfile(env, {
      label: "工作账号",
      serverUrl: SERVER,
      credential: USER_TOKEN,
      agentId: "agent-one",
    });
    const auto = await addProfile(env, {
      label: "自动化",
      serverUrl: "https://pm.example.com",
      credential: AGENT_TOKEN,
    });
    const before = readStoreState(env);
    if (before.read.kind !== "ready") {
      throw new Error("store missing");
    }
    expect(before.read.store.activeProfileId).toBe(work.id);

    await activateProfile(env, auto.id);
    const after = readStoreState(env);
    if (after.read.kind !== "ready") {
      throw new Error("store missing");
    }
    expect(after.read.store.activeProfileId).toBe(auto.id);
    const autoProfile = after.read.store.profiles.find(
      (profile) => profile.id === auto.id,
    );
    expect(autoProfile?.agentId).toBeNull();
  });

  it("keeps the credential when an update leaves it empty", async () => {
    const added = await addProfile(env, {
      label: "工作账号",
      serverUrl: SERVER,
      credential: USER_TOKEN,
      agentId: "agent-one",
    });
    await updateProfile(env, {
      profileId: added.id,
      label: "工作账号 2",
      serverUrl: SERVER,
      credential: "",
      agentId: "agent-two",
    });
    const state = readStoreState(env);
    if (state.read.kind !== "ready") {
      throw new Error("store missing");
    }
    const profile = state.read.store.profiles[0];
    expect(profile?.label).toBe("工作账号 2");
    expect(profile?.credential).toBe(USER_TOKEN);
    expect(profile?.agentId).toBe("agent-two");
  });

  it("stores the active profile roster and agent selection", async () => {
    const added = await addProfile(env, {
      label: "工作账号",
      serverUrl: SERVER,
      credential: USER_TOKEN,
      agentId: "agent-one",
    });
    await mutateActiveRoster(env, (draft) => {
      draft.agents.push({ id: "agent-one", label: "一号" });
      draft.agents.push({ id: "agent-two", label: "二号" });
      draft.agentId = "agent-two";
    });
    const parsed = await raw();
    const profiles = parsed["profiles"] as Array<Record<string, unknown>>;
    const stored = profiles.find((profile) => profile["id"] === added.id);
    expect(stored?.["agents"]).toEqual([
      { id: "agent-one", label: "一号" },
      { id: "agent-two", label: "二号" },
    ]);
    expect(stored?.["agentId"]).toBe("agent-two");
  });

  it("rejects removing the last profile and leaves the file untouched", async () => {
    const added = await addProfile(env, {
      label: "工作账号",
      serverUrl: SERVER,
      credential: USER_TOKEN,
      agentId: "agent-one",
    });
    const contentBefore = await readFile(
      join(directory ?? "", "credentials.json"),
      "utf8",
    );
    await expect(removeProfile(env, added.id)).rejects.toThrow(
      /至少需要保留一个凭据/u,
    );
    const contentAfter = await readFile(
      join(directory ?? "", "credentials.json"),
      "utf8",
    );
    expect(contentAfter).toBe(contentBefore);
  });

  it("refuses to overwrite an invalid file", async () => {
    await writeFile(join(directory ?? "", "credentials.json"), "{ broken", "utf8");
    await expect(
      addProfile(env, {
        label: "工作账号",
        serverUrl: SERVER,
        credential: USER_TOKEN,
        agentId: "agent-one",
      }),
    ).rejects.toThrow(/凭据文件当前不可用/u);
    const content = await readFile(
      join(directory ?? "", "credentials.json"),
      "utf8",
    );
    expect(content).toBe("{ broken");
  });

  it("preserves unknown top-level fields across a mutation", async () => {
    await addProfile(env, {
      label: "工作账号",
      serverUrl: SERVER,
      credential: USER_TOKEN,
      agentId: "agent-one",
    });
    await writeFile(
      join(directory ?? "", "credentials.json"),
      JSON.stringify({
        ...(await raw()),
        futureField: { keep: true, nested: [1, 2, 3] },
        note: "do-not-touch",
      }),
      "utf8",
    );
    const added = readStoreState(env);
    if (added.read.kind !== "ready") {
      throw new Error("store missing");
    }
    await addProfile(env, {
      label: "第二账号",
      serverUrl: SERVER,
      credential: USER_TOKEN,
      agentId: "agent-two",
    });
    const written = await raw();
    expect(written["futureField"]).toEqual({ keep: true, nested: [1, 2, 3] });
    expect(written["note"]).toBe("do-not-touch");
    expect((written["profiles"] as unknown[]).length).toBe(2);
  });

  it("does not lose a concurrent addProfile write", async () => {
    await Promise.all([
      addProfile(env, {
        label: "并发一",
        serverUrl: SERVER,
        credential: USER_TOKEN,
        agentId: "agent-one",
      }),
      addProfile(env, {
        label: "并发二",
        serverUrl: SERVER,
        credential: USER_TOKEN,
        agentId: "agent-two",
      }),
    ]);
    const state = readStoreState(env);
    if (state.read.kind !== "ready") {
      throw new Error("store missing");
    }
    expect(state.read.store.profiles).toHaveLength(2);
    const labels = state.read.store.profiles.map((profile) => profile.label);
    expect(labels).toEqual(expect.arrayContaining(["并发一", "并发二"]));
  });
});
