import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readHostConnection, readHostSession } from "./agent-connection.js";
import { McpHostError } from "./host-protocol.js";

const AGENT_TOKEN = `agt-agent-one_${"b".repeat(40)}`;
const USER_TOKEN = `uat-user-one_${"c".repeat(40)}`;
const SERVER = "https://pm.example.com";

function store(profile: Record<string, unknown>, active = "profile-1"): string {
  return JSON.stringify({
    version: 1,
    activeProfileId: active,
    profiles: [
      {
        id: "profile-1",
        label: "本机用户",
        serverUrl: SERVER,
        ...profile,
      },
    ],
  });
}

function readFileFor(expectedPath: string, content: () => string) {
  return (path: string): string => {
    expect(path).toBe(expectedPath);
    return content();
  };
}

describe("credential file connection (credential store)", () => {
  it("prefers the active uat- profile over environment credentials", () => {
    const path = "C:/pm/credentials.json";
    let reads = 0;
    const connection = readHostConnection(
      {
        PM_CONNECTION_FILE: path,
        PM_SERVER_URL: "http://127.0.0.1:4100",
        PM_AGENT_BEARER: AGENT_TOKEN,
      },
      {
        readFile: readFileFor(path, () => {
          reads += 1;
          return store({ credential: USER_TOKEN, agentId: "agent-one" });
        }),
      },
    );
    expect(reads).toBe(1);
    expect(connection).toMatchObject({
      mode: "user-credential",
      serverUrl: SERVER,
      credentialId: "uat-user-one",
      agentId: "agent-one",
      token: USER_TOKEN,
    });
  });

  it("supports agt- profiles without an agent id", () => {
    const path = "C:/pm/credentials.json";
    const connection = readHostConnection(
      { PM_CONNECTION_FILE: path },
      {
        readFile: readFileFor(path, () =>
          store({ credential: AGENT_TOKEN }),
        ),
      },
    );
    expect(connection).toMatchObject({
      mode: "agent-credential",
      serverUrl: SERVER,
      tokenId: "agt-agent-one",
    });
  });

  it("hot-reads the file on every call", () => {
    const path = "C:/pm/credentials.json";
    let config = store({ credential: USER_TOKEN, agentId: "agent-one" });
    const connection1 = readHostConnection(
      { PM_CONNECTION_FILE: path },
      { readFile: readFileFor(path, () => config) },
    );
    config = store({ credential: USER_TOKEN, agentId: "agent-two" });
    const connection2 = readHostConnection(
      { PM_CONNECTION_FILE: path },
      { readFile: readFileFor(path, () => config) },
    );
    expect(connection1.mode === "user-credential" && connection1.agentId).toBe(
      "agent-one",
    );
    expect(connection2.mode === "user-credential" && connection2.agentId).toBe(
      "agent-two",
    );
  });

  it("fails closed when an existing file is invalid", () => {
    const path = "C:/pm/credentials.json";
    for (const content of [
      "not json",
      JSON.stringify({ version: 1, activeProfileId: "missing", profiles: [] }),
      store({ credential: USER_TOKEN }),
    ]) {
      expect(() =>
        readHostConnection(
          {
            PM_CONNECTION_FILE: path,
            PM_SERVER_URL: "http://127.0.0.1:4100",
            PM_AGENT_BEARER: AGENT_TOKEN,
          },
          { readFile: readFileFor(path, () => content) },
        ),
      ).toThrow(McpHostError);
    }
  });

  it("falls back to the environment when the file is missing", () => {
    const homeDir = "C:/pm/empty-home";
    const path = join(homeDir, ".pm-platform", "credentials.json");
    const readFile = (requested: string): string => {
      expect(requested).toBe(path);
      const error = new Error("missing") as NodeJS.ErrnoException;
      error.code = "ENOENT";
      throw error;
    };
    const connection = readHostConnection(
      {
        PM_SERVER_URL: "http://127.0.0.1:4100",
        PM_AGENT_BEARER: AGENT_TOKEN,
      },
      { readFile, homeDir },
    );
    expect(connection).toMatchObject({
      mode: "agent-credential",
      serverUrl: "http://127.0.0.1:4100",
    });
  });

  it("rejects a relative PM_CONNECTION_FILE", () => {
    expect(() =>
      readHostConnection(
        { PM_CONNECTION_FILE: "credentials.json" },
        { readFile: () => "{}" },
      ),
    ).toThrow(McpHostError);
  });

  it("reads the deployment mode from the selected connection profile", () => {
    const path = "C:/pm/credentials.json";
    const session = readHostSession(
      { PM_CONNECTION_FILE: path, PM_DEPLOYMENT_MODE: "team" },
      {
        readFile: readFileFor(path, () =>
          store({ credential: USER_TOKEN, agentId: "agent-one", deploymentMode: "solo" }),
        ),
      },
    );
    expect(session.deploymentMode).toBe("solo");
    // The profile's remembered project is never implicit current context.
    expect(session.project).toBeNull();
  });

  it("keeps team routing for legacy profiles and recognizes the legacy solo profile id", () => {
    const path = "C:/pm/credentials.json";
    const team = readHostSession(
      { PM_CONNECTION_FILE: path },
      {
        readFile: readFileFor(path, () =>
          store({ credential: AGENT_TOKEN }),
        ),
      },
    );
    expect(team.deploymentMode).toBe("team");
    const solo = readHostSession(
      { PM_CONNECTION_FILE: path },
      {
        readFile: () => JSON.stringify({
          version: 1,
          activeProfileId: "solo",
          profiles: [{ id: "solo", label: "Solo", serverUrl: SERVER, credential: AGENT_TOKEN }],
        }),
      },
    );
    expect(solo.deploymentMode).toBe("solo");
  });

  it("reads env-only deployment mode and rejects an unknown value", () => {
    const path = join("C:/pm/empty-home", ".pm-platform", "credentials.json");
    const readFile = (requested: string): string => {
      expect(requested).toBe(path);
      const error = new Error("missing") as NodeJS.ErrnoException;
      error.code = "ENOENT";
      throw error;
    };
    const env = {
      PM_SERVER_URL: "http://127.0.0.1:4100",
      PM_AGENT_BEARER: AGENT_TOKEN,
    };
    expect(
      readHostSession({ ...env, PM_DEPLOYMENT_MODE: "solo" }, { readFile, homeDir: "C:/pm/empty-home" })
        .deploymentMode,
    ).toBe("solo");
    expect(() =>
      readHostSession({ ...env, PM_DEPLOYMENT_MODE: "prod" }, { readFile, homeDir: "C:/pm/empty-home" }),
    ).toThrow(McpHostError);
  });

  it("rejects an invalid deploymentMode in a profile", () => {
    const path = "C:/pm/credentials.json";
    expect(() =>
      readHostSession(
        { PM_CONNECTION_FILE: path },
        {
          readFile: readFileFor(path, () =>
            store({ credential: AGENT_TOKEN, deploymentMode: "shared" }),
          ),
        },
      ),
    ).toThrow(McpHostError);
  });
});
