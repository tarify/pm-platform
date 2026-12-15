import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SettingsConfigError,
  activateRosterAgent,
  addRosterAgent,
  readSettingsView,
  removeRosterAgent,
  renameRosterAgent,
} from "./index.js";

const USER_TOKEN = `uat-user-one_${"a".repeat(40)}`;
const AGENT_TOKEN = `agt-agent-one_${"b".repeat(40)}`;

let root = "";
let credentialsFile = "";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pm-plugin-settings-"));
  credentialsFile = join(root, "credentials.json");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function env(): NodeJS.ProcessEnv {
  return { PM_CONNECTION_FILE: credentialsFile };
}

async function writeStore(
  profiles: readonly Record<string, unknown>[],
  activeProfileId: string,
): Promise<void> {
  await writeFile(
    credentialsFile,
    JSON.stringify({ version: 2, activeProfileId, profiles }),
    "utf8",
  );
}

function userProfile(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "profile-user",
    label: "local",
    serverUrl: "http://127.0.0.1:3000",
    credential: USER_TOKEN,
    agentId: "agent-one",
    agents: [],
    projects: [],
    ...overrides,
  };
}

describe("readSettingsView", () => {
  it("projects profiles without exposing the credential secret", async () => {
    await writeStore([userProfile()], "profile-user");

    const view = readSettingsView(env());

    expect(view.profiles).toHaveLength(1);
    expect(view.profiles[0]?.credentialId).toBe("uat-user-one");
    expect(view.profiles[0]?.mode).toBe("user-credential");
    expect(view.active.roster.agentId).toBe("agent-one");
    // Neither the projection nor the active view carries the secret half.
    expect(JSON.stringify(view)).not.toContain("a".repeat(40));
  });

  it("marks the agent as fixed for an agent credential", async () => {
    await writeStore(
      [
        {
          id: "profile-agent",
          label: "automation",
          serverUrl: "http://127.0.0.1:3000",
          credential: AGENT_TOKEN,
        },
      ],
      "profile-agent",
    );

    const view = readSettingsView(env());

    expect(view.active.mode).toBe("agent-credential");
    expect(view.active.roster.fixedByCredential).toBe(true);
  });

  it("reports an empty view when the file is missing", () => {
    const view = readSettingsView(env());
    expect(view.profiles).toEqual([]);
    expect(view.active.profileId).toBeNull();
  });
});

describe("roster operations", () => {
  it("adds an agent, declares the first one, and renames it", async () => {
    await writeStore([userProfile()], "profile-user");

    await addRosterAgent(env(), { id: "agent-two", label: "second" });
    let view = readSettingsView(env());
    expect(view.active.roster.agents).toHaveLength(1);
    // The profile already declared agent-one, so adding does not override it.
    expect(view.active.roster.agentId).toBe("agent-one");

    await renameRosterAgent(env(), { id: "agent-two", label: "renamed" });
    view = readSettingsView(env());
    expect(view.active.roster.agents[0]?.label).toBe("renamed");
  });

  it("declares a roster agent and switches the audit subject", async () => {
    await writeStore([userProfile({ agents: [{ id: "agent-two", label: "second" }] })], "profile-user");

    await activateRosterAgent(env(), "agent-two");

    expect(readSettingsView(env()).active.roster.agentId).toBe("agent-two");
  });

  it("refuses to declare an agent that is not in the roster", async () => {
    await writeStore([userProfile()], "profile-user");

    await expect(activateRosterAgent(env(), "agent-unknown")).rejects.toThrow(
      SettingsConfigError,
    );
  });

  it("removes the declared agent and falls back to the next entry", async () => {
    await writeStore(
      [
        userProfile({
          agentId: "agent-one",
          agents: [
            { id: "agent-one", label: "first" },
            { id: "agent-two", label: "second" },
          ],
        }),
      ],
      "profile-user",
    );

    await removeRosterAgent(env(), "agent-one");

    const view = readSettingsView(env());
    expect(view.active.roster.agents.map((agent) => agent.id)).toEqual(["agent-two"]);
    expect(view.active.roster.agentId).toBe("agent-two");
  });

  it("refuses to remove the declared agent when nothing remains to declare", async () => {
    await writeStore(
      [userProfile({ agentId: "agent-one", agents: [{ id: "agent-one", label: "only" }] })],
      "profile-user",
    );

    // A uat- profile must always declare an agent, and this entry carries the
    // declaration, so removing it would leave a file the host refuses to read.
    await expect(removeRosterAgent(env(), "agent-one")).rejects.toThrow(
      /必须始终声明一个 agent/,
    );
    expect(readSettingsView(env()).active.roster.agentId).toBe("agent-one");
  });

  it("allows removing an entry that is not the declared agent", async () => {
    await writeStore(
      [
        userProfile({
          agentId: "agent-one",
          agents: [{ id: "agent-two", label: "spare" }],
        }),
      ],
      "profile-user",
    );

    await removeRosterAgent(env(), "agent-two");

    const view = readSettingsView(env());
    expect(view.active.roster.agents).toEqual([]);
    expect(view.active.roster.agentId).toBe("agent-one");
  });

  it("rejects a duplicate id and a duplicate label", async () => {
    await writeStore(
      [userProfile({ agents: [{ id: "agent-one", label: "first" }] })],
      "profile-user",
    );

    await expect(
      addRosterAgent(env(), { id: "agent-one", label: "other" }),
    ).rejects.toThrow(/已在花名册/);
    await expect(
      addRosterAgent(env(), { id: "agent-two", label: "first" }),
    ).rejects.toThrow(/名称已在花名册/);
  });

  it("rejects roster edits for an agent credential", async () => {
    await writeStore(
      [
        {
          id: "profile-agent",
          label: "automation",
          serverUrl: "http://127.0.0.1:3000",
          credential: AGENT_TOKEN,
        },
      ],
      "profile-agent",
    );

    await expect(
      addRosterAgent(env(), { id: "agent-two", label: "second" }),
    ).rejects.toThrow(/agent 凭据/);
  });

  it("keeps the rest of the credential file intact", async () => {
    await writeStore([userProfile()], "profile-user");

    await addRosterAgent(env(), { id: "agent-two", label: "second" });

    const view = readSettingsView(env());
    expect(view.profiles[0]?.serverUrl).toBe("http://127.0.0.1:3000");
    expect(view.active.roster.agentId).toBe("agent-one");
  });
});
