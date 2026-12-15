import { describe, expect, it } from "vitest";
import {
  CREDENTIAL_FILE_VERSION,
  LocalConfigError,
  activeProfile,
  activeProject,
  deploymentModeForProfile,
  parseCredential,
  parseServerUrlValue,
  readCredentialFile,
  resolveCredentialFilePath,
  serializeCredentialStore,
} from "./index.js";

const ID = "uat-7ab12c34_dfa9898989898989aaaaaaaaaaaaaaaa";
const AGENT = "agent-4f3e2d1c";
const PROJECT = "prj_8ef2ede210c8f0ac0a55964e60bf6204";

function v2(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: 2,
    activeProfileId: "profile-a",
    profiles: [
      {
        id: "profile-a",
        label: "Main",
        serverUrl: "http://127.0.0.1:3000",
        credential: ID,
        agentId: AGENT,
        agents: [{ id: AGENT, label: "Local agent" }],
        projects: [{ id: PROJECT, name: "pm-platform" }],
        activeProjectId: PROJECT,
        ...extra,
      },
    ],
  });
}

describe("parseCredential / parseServerUrlValue", () => {
  it("parses a uat credential without the secret half", () => {
    expect(parseCredential(ID)).toEqual({
      mode: "user-credential",
      credentialId: "uat-7ab12c34",
    });
  });

  it("rejects a malformed credential and non-origin URLs", () => {
    expect(parseCredential("uat-short")).toBeNull();
    expect(parseServerUrlValue("http://user@127.0.0.1:3000")).toBeNull();
    expect(parseServerUrlValue("http://127.0.0.1:3000/path")).toBeNull();
    expect(parseServerUrlValue("http://127.0.0.1:3000")).toBe(
      "http://127.0.0.1:3000",
    );
  });
});

describe("readCredentialFile", () => {
  it("treats a missing file as missing", () => {
    expect(readCredentialFile("absent.json")).toEqual({ kind: "missing" });
  });

  it("fails closed on invalid JSON", () => {
    const result = readCredentialFile("x.json", { readFile: () => "{not json" });
    expect(result.kind).toBe("invalid");
  });

  it("reads v2 and exposes the active profile and project", () => {
    const result = readCredentialFile("x.json", { readFile: () => v2() });
    expect(result.kind).toBe("ready");
    if (result.kind !== "ready") {
      return;
    }
    expect(result.store.version).toBe(2);
    expect(activeProfile(result.store).id).toBe("profile-a");
    expect(activeProject(activeProfile(result.store))?.id).toBe(PROJECT);
  });

  it("reads v1 as having no project binding", () => {
    const v1 = JSON.stringify({
      version: 1,
      activeProfileId: "profile-a",
      profiles: [
        {
          id: "profile-a",
          label: "Main",
          serverUrl: "http://127.0.0.1:3000",
          credential: ID,
          agentId: AGENT,
        },
      ],
    });
    const result = readCredentialFile("x.json", { readFile: () => v1 });
    expect(result.kind).toBe("ready");
    if (result.kind === "ready") {
      expect(activeProfile(result.store).projects).toEqual([]);
      expect(activeProject(activeProfile(result.store))).toBeNull();
    }
  });

  it("rejects a uat profile without an agentId", () => {
    const bad = JSON.stringify({
      version: 2,
      activeProfileId: "profile-a",
      profiles: [
        {
          id: "profile-a",
          label: "Main",
          serverUrl: "http://127.0.0.1:3000",
          credential: ID,
        },
      ],
    });
    expect(readCredentialFile("x.json", { readFile: () => bad }).kind).toBe(
      "invalid",
    );
  });
});

describe("serializeCredentialStore", () => {
  it("upgrades to v2 and preserves unknown fields", () => {
    const base = JSON.parse(v2()) as { profiles: Record<string, unknown>[] };
    const withExtras = JSON.stringify({
      version: 2,
      activeProfileId: "profile-a",
      customTopLevel: "keep-top",
      profiles: [
        {
          ...(base.profiles[0] ?? {}),
          customProfileField: "keep-profile",
        },
      ],
    });
    const read = readCredentialFile("x.json", {
      readFile: () => withExtras,
    });
    expect(read.kind).toBe("ready");
    if (read.kind !== "ready") {
      return;
    }
    const output = serializeCredentialStore(read.store);
    expect(output["version"]).toBe(CREDENTIAL_FILE_VERSION);
    expect(output["customTopLevel"]).toBe("keep-top");
    const firstProfile = (output["profiles"] as Record<string, unknown>[])[0];
    expect(firstProfile?.["customProfileField"]).toBe("keep-profile");
  });
});

describe("resolveCredentialFilePath", () => {
  it("requires an absolute PM_CONNECTION_FILE override", () => {
    expect(() => resolveCredentialFilePath({ PM_CONNECTION_FILE: "relative" }, "C:/home")).toThrow(
      LocalConfigError,
    );
  });

  it("uses the override when absolute", () => {
    expect(
      resolveCredentialFilePath({ PM_CONNECTION_FILE: "C:/pm/creds.json" }, "C:/home").path,
    ).toBe("C:/pm/creds.json");
  });
});

describe("deploymentModeForProfile", () => {
  it("keeps explicit modes and reads legacy files by their reserved profile id", () => {
    expect(deploymentModeForProfile({ id: "profile-a", deploymentMode: "solo" })).toBe("solo");
    expect(deploymentModeForProfile({ id: "solo", deploymentMode: "team" })).toBe("team");
    expect(deploymentModeForProfile({ id: "profile-a" })).toBe("team");
    expect(deploymentModeForProfile({ id: "solo" })).toBe("solo");
  });

  it("reads a valid deploymentMode from the credential file", () => {
    const read = readCredentialFile("x.json", {
      readFile: () => v2({ deploymentMode: "solo" }),
    });
    expect(read.kind).toBe("ready");
    if (read.kind !== "ready") {
      return;
    }
    expect(read.store.profiles[0]?.deploymentMode).toBe("solo");
    expect(deploymentModeForProfile(read.store.profiles[0]!)).toBe("solo");
  });

  it("rejects a deploymentMode that is neither solo nor team", () => {
    const read = readCredentialFile("x.json", {
      readFile: () => v2({ deploymentMode: "other" }),
    });
    expect(read.kind).toBe("invalid");
  });
});
