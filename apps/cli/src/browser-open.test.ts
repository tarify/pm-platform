import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { browserOpenCommand, quoteForCmd } from "./browser-open.js";

/**
 * The exact link `pm auth login` opens: every parameter after the first `&`
 * used to disappear because cmd.exe split the unquoted command line there.
 */
const AUTHORIZE_URL =
  "http://127.0.0.1:3000/#/agent-authorize?client_id=pm-cli&redirect_uri=http%3A%2F%2F127.0.0.1%3A51234%2Fcallback&code_challenge=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&code_challenge_method=S256&state=abcdefghijklmnop";

const onWindows = process.platform === "win32";

describe("browserOpenCommand", () => {
  it("keeps the whole Windows URL inside one quoted argument", () => {
    const command = browserOpenCommand(AUTHORIZE_URL, "win32");
    expect(command.file).toBe("cmd.exe");
    // Verbatim: Node must not re-escape the already quoted command line.
    expect(command.windowsVerbatimArguments).toBe(true);
    expect(["cmd.exe", ...command.args]).toEqual([
      "cmd.exe",
      "/c",
      "start",
      '""',
      `"${AUTHORIZE_URL}"`,
    ]);
  });

  it("passes the URL as a single argument on macOS and Linux", () => {
    expect(browserOpenCommand(AUTHORIZE_URL, "darwin")).toEqual({
      file: "open",
      args: [AUTHORIZE_URL],
      windowsVerbatimArguments: false,
    });
    expect(browserOpenCommand(AUTHORIZE_URL, "linux")).toEqual({
      file: "xdg-open",
      args: [AUTHORIZE_URL],
      windowsVerbatimArguments: false,
    });
  });

  it("defaults to the platform of the running process", () => {
    expect(browserOpenCommand(AUTHORIZE_URL)).toEqual(
      browserOpenCommand(AUTHORIZE_URL, process.platform),
    );
  });

  it("cannot be ended early by a quote inside the URL", () => {
    expect(quoteForCmd('http://127.0.0.1/callback?a="b"')).toBe(
      '"http://127.0.0.1/callback?a=%22b%22"',
    );
  });

  it.skipIf(!onWindows)(
    "cmd.exe receives every parameter of the quoted URL (regression)",
    () => {
      const command = browserOpenCommand(AUTHORIZE_URL, "win32");
      // Same argv the real spawn builds, with the browser replaced by `echo`
      // so the test observes exactly what cmd.exe parsed.
      const probeArgs = [...command.args];
      probeArgs[1] = "echo";
      const probe = spawnSync("cmd.exe", probeArgs, {
        encoding: "utf8",
        windowsHide: true,
        windowsVerbatimArguments: true,
      });
      expect(probe.stderr).toBe("");
      expect(probe.stdout).toContain("redirect_uri=http%3A%2F%2F127.0.0.1%3A51234%2Fcallback");
      expect(probe.stdout).toContain("code_challenge_method=S256");
      expect(probe.stdout).toContain("state=abcdefghijklmnop");
    },
  );
});
