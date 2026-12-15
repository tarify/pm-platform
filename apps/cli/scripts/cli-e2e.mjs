/**
 * Real Node subprocess E2E for the independent pm CLI (I130/B054).
 * This is deliberately a plain shell-level spawn: no vitest and no in-process
 * CLI imports. It proves the launcher works as a standalone OS
 * process with stable stdout/stderr/exit codes.
 *
 * Scenarios 1-4 are the original I130 contract. Scenarios 5-9 cover the shared
 * foundation capabilities added for hosts without a plugin: the default MCP
 * skill product, the MCP config generator and the project binding command.
 * Scenarios 10-16 cover local access: the browser login against a real
 * `node:http` token endpoint, the `.pm/project.json` pointer and the
 * connection manager.
 */
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const launcher = join(here, "..", "bin", "pm.mjs");
const repoRoot = join(here, "..", "..", "..");
const { PM_MCP_TOOLS } = await import(
  pathToFileURL(join(repoRoot, "packages", "mcp-host", "dist", "index.js")).href
);

function run(args, input = "", env = process.env, watchStderr = null) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [launcher, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    // Attached before any chunk can arrive, so a watcher never misses the
    // first progress line of a headless run.
    if (watchStderr !== null) {
      child.stderr.on("data", (chunk) => {
        watchStderr(String(chunk));
      });
    }
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    if (input.length > 0) {
      child.stdin.write(input);
    }
    child.stdin.end();
  });
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(`cli-e2e failed: ${message}`);
  }
}

function frame(id, method, params) {
  return `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
}

// 1. --version --json: one parseable document, empty stderr, exit 0.
const version = await run(["--version", "--json"]);
assert(version.code === 0, `--version exit was ${version.code}`);
assert(version.stderr === "", `--version wrote to stderr: ${version.stderr}`);
const dto = JSON.parse(version.stdout);
assert(typeof dto.productVersion === "string", "missing productVersion");
assert(dto.apiContractVersion === 1, "wrong apiContractVersion");
assert(!/uat-|agt-|Bearer|tenant|projectId/iu.test(version.stdout), "version leaked a secret or tenant field");

// 2. Unknown command: usage exit 2, nothing on stdout.
const bad = await run(["definitely-not-a-command"]);
assert(bad.code === 2, `unknown command exit was ${bad.code}`);
assert(bad.stdout === "", "unknown command wrote to stdout");
assert(bad.stderr.includes("未知命令"), "unknown command stderr missing reason");

// 3. Secret-bearing argv: rejected before any network call, secret not echoed.
const secret = await run(["profile", "add", "--credential", "uat-e2e-secret"]);
assert(secret.code === 2, `secret argv exit was ${secret.code}`);
assert(!secret.stderr.includes("uat-e2e-secret"), "secret was echoed to stderr");

// 4. pm mcp: a real stdio session answers initialize with a protocol frame;
// stdout contains only JSON-RPC frames, never diagnostics.
// Keep the session independent of any real developer credentials: initialize
// still requires a valid connection, while tools/list stays local.
const mcpEnv = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^PM_/iu.test(key)),
  ),
  PM_CONNECTION_FILE: join(
    tmpdir(),
    `pm-cli-e2e-missing-${randomUUID()}.json`,
  ),
  PM_SERVER_URL: "http://127.0.0.1:3000",
  PM_AGENT_BEARER: `agt-e2e_${"a".repeat(40)}`,
};
const initialize = frame(1, "initialize", {
  protocolVersion: "2025-06-18",
  clientInfo: { name: "cli-e2e", version: "1" },
});
const mcp = await run(["mcp"], initialize, mcpEnv);
assert(mcp.code === 0, `pm mcp exit was ${mcp.code}`);
assert(mcp.stderr === "", `pm mcp wrote diagnostics to stderr: ${mcp.stderr}`);
const frames = mcp.stdout.trim().split("\n").filter((line) => line.length > 0);
assert(frames.length >= 1, "pm mcp returned no protocol frame");
let answer = null;
for (const frame of frames) {
  const parsed = JSON.parse(frame);
  if (parsed.id === 1 && parsed.result) {
    answer = parsed;
  }
}
assert(answer !== null, "pm mcp did not answer initialize");
assert(answer.result.protocolVersion === "2025-06-18", "wrong MCP protocol version");
assert(typeof answer.result.instructions === "string", "initialize result has no instructions");
assert(
  answer.result._meta?.["pm-platform"]?.connectionMode === "agent-credential",
  "pm mcp did not use the isolated agent credential",
);

// 5. pm mcp answers tools/list in the same real stdio session: the shared tool
// catalogue is served locally, so a new host discovers all pm_* tools without
// reaching PM. Credentials are irrelevant to this local answer.
const listing = await run(
  ["mcp"],
  frame(1, "initialize", {
    protocolVersion: "2025-06-18",
    clientInfo: { name: "cli-e2e", version: "1" },
  }) +
    frame(2, "tools/list", {}),
  mcpEnv,
);
assert(listing.code === 0, `pm mcp tools/list exit was ${listing.code}`);
assert(listing.stderr === "", `pm mcp tools/list wrote to stderr: ${listing.stderr}`);
let tools = null;
for (const line of listing.stdout.trim().split("\n")) {
  const parsed = JSON.parse(line);
  if (parsed.id === 2 && parsed.result) {
    tools = parsed.result.tools;
  }
}
assert(Array.isArray(tools), "pm mcp did not answer tools/list");
assert(
  tools.length === PM_MCP_TOOLS.length,
  `expected ${PM_MCP_TOOLS.length} pm_* tools, saw ${tools.length}`,
);
assert(
  tools.every((tool) => typeof tool.name === "string" && tool.name.startsWith("pm_")),
  "tools/list returned a tool outside the pm_* namespace",
);
assert(
  tools.some((tool) => tool.name === "pm_capture_brief"),
  "tools/list is missing pm_capture_brief",
);
// The catalogue describes credentials in prose ("Bearer ..."), so only a
// complete credential shape counts as a leak.
assert(
  !/(?:uat|agt)-[A-Za-z0-9-]{1,64}_[A-Za-z0-9_-]{16,}/u.test(listing.stdout),
  "tools/list leaked a credential",
);

// 6. The default pm-workspace Skill is directly maintained and carries the
// frontmatter and shared workflow guidance needed by a generic host.
const defaultSkill = (
  await readFile(
    join(repoRoot, "plugins", "shared", "pm-workspace", "SKILL.md"),
    "utf8",
  )
).replace(/\r\n/gu, "\n");
assert(
  /^---\nname: pm-workspace\n/iu.test(defaultSkill),
  "default Skill has no pm-workspace frontmatter",
);
assert(
  defaultSkill.includes("## 执行 PM 工作"),
  "default Skill is missing the PM workflow guidance",
);

// 7-9 run against a throwaway state directory so nothing real is touched.
const root = await mkdtemp(join(tmpdir(), "pm-cli-e2e-"));
try {
  const cliPathFile = join(root, "pm-cli-path.txt");
  const hostConfig = join(root, "host-mcp.json");
  const cliAbsolute = "C:\\Program Files\\PM Platform\\app\\cli\\pm.cmd";
  await writeFile(cliPathFile, cliAbsolute, "utf8");
  await writeFile(
    hostConfig,
    JSON.stringify({ theme: "dark", mcpServers: { other: { command: "x" } } }),
    "utf8",
  );
  const configEnv = { ...process.env, PM_CLI_PATH_FILE: cliPathFile };

  // 7. pm mcp-config reads pm-cli-path.txt and emits the entry.
  const generated = await run(["mcp-config", "--json"], "", configEnv);
  assert(generated.code === 0, `mcp-config exit was ${generated.code}`);
  const config = JSON.parse(generated.stdout);
  assert(config.cliPath === cliAbsolute, "mcp-config read the wrong launcher path");
  assert(
    config.config.mcpServers["pm-platform"].command === cliAbsolute,
    "mcp-config entry command is not pm.cmd",
  );
  assert(
    JSON.stringify(config.config.mcpServers["pm-platform"].args) === '["mcp"]',
    "mcp-config entry args are not [\"mcp\"]",
  );
  assert(!/uat-|agt-|Bearer|token/iu.test(generated.stdout), "mcp-config leaked a credential");

  // 8. pm mcp-config --write merges and preserves the host's own content.
  const merged = await run(["mcp-config", "--write", hostConfig, "--json"], "", configEnv);
  assert(merged.code === 0, `mcp-config --write exit was ${merged.code}`);
  const mergedConfig = JSON.parse(await readFile(hostConfig, "utf8"));
  assert(mergedConfig.theme === "dark", "mcp-config dropped an unrelated host key");
  assert(mergedConfig.mcpServers.other.command === "x", "mcp-config dropped another MCP server");
  assert(
    mergedConfig.mcpServers["pm-platform"].command === cliAbsolute,
    "mcp-config did not merge the pm-platform entry",
  );
  assert(!/uat-|agt-|Bearer/iu.test(JSON.stringify(mergedConfig)), "merged config leaked a credential");

  // 9. pm project writes the mode-specific repository pointer the shared
  // runtime reads, leaves the credential profile alone, and never accepts a
  // credential as an argument.
  const credentialsFile = join(root, "credentials.json");
  await writeFile(
    credentialsFile,
    JSON.stringify({
      version: 2,
      activeProfileId: "e2e",
      profiles: [
        {
          id: "e2e",
          label: "e2e",
          serverUrl: "http://127.0.0.1:3000",
          credential: `uat-e2e_${"a".repeat(40)}`,
          agentId: "e2e-agent",
          projects: [],
        },
      ],
    }),
    "utf8",
  );
  const projectEnv = { ...process.env, PM_CONNECTION_FILE: credentialsFile };
  const credentialBefore = await readFile(credentialsFile, "utf8");
  const projectDir = join(root, "repository");
  await mkdir(projectDir, { recursive: true });
  const initialized = await run([
    "project",
    "init",
    "prj_e2e",
    "--mode",
    "solo",
    "--name",
    "E2E 项目",
    "--dir",
    projectDir,
    "--json",
  ]);
  assert(initialized.code === 0, `project init exit was ${initialized.code}: ${initialized.stderr}`);
  assert(!/uat-|agt-|Bearer/iu.test(initialized.stdout), "project init leaked a credential");
  const pointer = JSON.parse(
    await readFile(join(projectDir, ".pm", "project.json"), "utf8"),
  );
  assert(
    pointer.version === 2 &&
      pointer.bindings?.solo?.projectId === "prj_e2e" &&
      pointer.bindings?.solo?.name === "E2E 项目" &&
      !("team" in (pointer.bindings ?? {})),
    "project init did not write the solo v2 binding",
  );
  assert(
    (await readFile(credentialsFile, "utf8")) === credentialBefore,
    "project init must not change the credential profile's routing or legacy project list",
  );
  const rejected = await run(
    ["project", "init", `uat-e2e_${"a".repeat(40)}`, "--dir", projectDir],
    "",
    projectEnv,
  );
  assert(rejected.code === 2, `project secret argv exit was ${rejected.code}`);
  assert(!rejected.stderr.includes("a".repeat(40)), "project command echoed a credential");
  const retired = await run(["project", "add", "prj_e2e", "E2E 项目", "--json"], "", projectEnv);
  assert(retired.code === 2, `retired project add exit was ${retired.code}`);
} finally {
  await rm(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
//  (I190): browser login, repository pointer and connection manager.
// ---------------------------------------------------------------------------

/**
 * A stand-in PM server: it issues a credential for the authorization code and
 * validates PKCE `S256` exactly like `POST /v1/agent-authorizations/token`.
 */
async function startMockServer() {
  const issued = { count: 0 };
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      response.setHeader("content-type", "application/json");
      if (request.url !== "/v1/agent-authorizations/token" || request.method !== "POST") {
        response.statusCode = 404;
        response.end(JSON.stringify({ error: { code: "NOT_FOUND" } }));
        return;
      }
      const payload = JSON.parse(body || "{}");
      const expectedChallenge = createHash("sha256")
        .update(String(payload.codeVerifier ?? ""), "ascii")
        .digest("base64url");
      if (
        payload.grantType !== "authorization_code" ||
        !/^[A-Za-z0-9_-]{43}$/u.test(String(payload.code ?? "")) ||
        !/^http:\/\/127\.0\.0\.1:\d{1,5}\/callback$/u.test(String(payload.redirectUri ?? "")) ||
        !/^[A-Za-z0-9_-]{43}$/u.test(expectedChallenge)
      ) {
        response.statusCode = 401;
        response.end(JSON.stringify({ error: { code: "UNAUTHENTICATED" } }));
        return;
      }
      issued.count += 1;
      response.end(
        JSON.stringify({
          tokenType: "Bearer",
          credential: `uat-e2e-login_${"e".repeat(40)}`,
          expiresAt: "2027-03-13T14:58:48.000Z",
          agentId: "agent-e2e",
          projectId: "prj_e2e_login",
          label: "agent@e2e",
        }),
      );
    });
  });
  await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    url: `http://127.0.0.1:${String(server.address().port)}`,
    issued,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
      }),
  };
}

const tempRoot = await mkdtemp(join(tmpdir(), "pm-cli-e2e-local-access-"));
try {
  // The mock validates PKCE, so it needs the same digest the CLI computes.
  const mock = await startMockServer();
  const credentialFile = join(tempRoot, "credentials.json");
  const authEnv = {
    ...process.env,
    PM_CONNECTION_FILE: credentialFile,
    PM_NO_BROWSER: "1",
    PM_AUTH_LOGIN_TIMEOUT_MS: "4000",
  };
  try {
    // 10. `pm auth login` completes the loopback handshake: a helper process
    // watches the PM_NO_BROWSER progress line, performs the Console
    // confirmation (code + state) and navigates the CLI's callback.
    const login = await run(
      ["auth", "login", "--server", mock.url, "--project", "prj_e2e_login", "--json"],
      "",
      authEnv,
      (chunk) => {
        const match = /请手动打开：(\S+)/u.exec(chunk);
        if (match === null) {
          return;
        }
        const authorize = match[1];
        const query = authorize.split("#", 2)[1]?.split("?", 2)[1] ?? "";
        const params = new URLSearchParams(query);
        const callback = new URL(params.get("redirect_uri"));
        callback.searchParams.set("code", "c".repeat(43));
        callback.searchParams.set("state", params.get("state") ?? "");
        void fetch(callback.toString()).catch(() => undefined);
      },
    );
    assert(login.code === 0, `auth login exit was ${login.code}: ${login.stderr}`);
    const loginDto = JSON.parse(login.stdout);
    assert(loginDto.agentId === "agent-e2e", "auth login did not report the agent");
    assert(loginDto.projectId === "prj_e2e_login", "auth login did not report the project");
    assert(loginDto.expiresAt === "2027-03-13T14:58:48.000Z", "auth login expiry is wrong");
    assert(
      !/(?:uat|agt)-[A-Za-z0-9-]{1,64}_[A-Za-z0-9_-]{32,}/u.test(login.stdout + login.stderr) &&
        !/Bearer/iu.test(login.stdout),
      "auth login leaked the credential",
    );
    assert(mock.issued.count === 1, "the token endpoint was not called exactly once");
    const stored = JSON.parse(await readFile(credentialFile, "utf8"));
    const storedProfile = stored.profiles[0];
    assert(
      storedProfile.credential === `uat-e2e-login_${"e".repeat(40)}`,
      "auth login did not persist the credential",
    );
    assert(storedProfile.agentId === "agent-e2e", "auth login did not persist the agent");
    assert(
      storedProfile.projects?.[0]?.id === "prj_e2e_login",
      "auth login did not persist the project → agent binding",
    );
    assert(stored.activeProfileId === storedProfile.id, "auth login did not activate the profile");

    // 11. The connection manager sees the same profile and never prints a secret.
    const listed = await run(["connection", "list", "--json"], "", authEnv);
    assert(listed.code === 0, `connection list exit was ${listed.code}`);
    const connections = JSON.parse(listed.stdout).connections;
    assert(connections.length === 1, "connection list did not report the login profile");
    assert(connections[0].hasCredential === true, "connection list reported no credential");
    // Only the credential *id* may appear: a complete `uat-<id>_<secret>` is a leak.
    assert(
      !/(?:uat|agt)-[A-Za-z0-9-]{1,64}_[A-Za-z0-9_-]{32,}/u.test(listed.stdout) &&
        !/Bearer/iu.test(listed.stdout),
      "connection list leaked a credential",
    );

    // 12. A connection cannot take a credential from argv.
    const refused = await run(
      ["connection", "add", "--url", "https://pm.example.com", "--credential", "uat-x"],
      "",
      authEnv,
    );
    assert(refused.code === 2, `connection --credential exit was ${refused.code}`);

    // 13. HTTPS is mandatory for a remote origin.
    const insecure = await run(
      ["connection", "add", "--url", "http://pm.example.com", "--json"],
      "",
      authEnv,
    );
    assert(insecure.code === 2, `insecure remote exit was ${insecure.code}`);
    const remote = await run(
      ["connection", "add", "--url", "https://pm.example.com", "--label", "生产", "--json"],
      "",
      authEnv,
    );
    assert(remote.code === 0, `remote registration exit was ${remote.code}: ${remote.stderr}`);
    assert(
      JSON.parse(remote.stdout).connection.serverUrl === "https://pm.example.com",
      "remote registration did not keep the https origin",
    );
  } finally {
    await mock.close();
  }

  // 14-16. The repository pointer: written at the Git root, never carrying an
  // agentId, refusing a silent rebind, and clearable.
  const repository = join(tempRoot, "repository");
  const nested = join(repository, "packages", "app");
  await mkdir(nested, { recursive: true });
  const git = await new Promise((resolve) => {
    const child = spawn("git", ["init", "--quiet", repository], { stdio: "ignore", windowsHide: true });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
  assert(git === true, "git init failed; the pointer scenarios need a work tree");

  const initialized = await run(["project", "init", "prj_e2e", "--mode", "team", "--name", "E2E 项目", "--dir", nested, "--json"]);
  assert(initialized.code === 0, `project init exit was ${initialized.code}: ${initialized.stderr}`);
  const pointerPath = join(repository, ".pm", "project.json");
  const pointerText = await readFile(pointerPath, "utf8");
  const pointer = JSON.parse(pointerText);
  assert(pointer.version === 2, "pointer version is not 2");
  assert(pointer.bindings?.team?.projectId === "prj_e2e", "pointer team projectId is wrong");
  assert(pointer.bindings?.team?.name === "E2E 项目", "pointer team name is wrong");
  assert(!("agentId" in pointer), "pointer carries an agentId");

  const conflict = await run(["project", "init", "prj_other", "--mode", "team", "--dir", repository, "--json"]);
  assert(conflict.code === 3, `pointer conflict exit was ${conflict.code}`);
  assert(
    JSON.parse(await readFile(pointerPath, "utf8")).bindings?.team?.projectId === "prj_e2e",
    "a conflicting pointer was overwritten without --force",
  );
  const solo = await run(["project", "init", "prj_solo", "--mode", "solo", "--dir", repository, "--json"]);
  assert(solo.code === 0, `solo pointer exit was ${solo.code}`);
  const forced = await run(["project", "init", "prj_other", "--mode", "team", "--dir", repository, "--force", "--json"]);
  assert(forced.code === 0, `forced pointer exit was ${forced.code}`);
  const both = JSON.parse(await readFile(pointerPath, "utf8"));
  assert(
    both.bindings?.team?.projectId === "prj_other" && both.bindings?.solo?.projectId === "prj_solo",
    "--force did not rebind the pointer",
  );

  const clearedTeam = await run(["project", "clear", "--mode", "team", "--dir", repository, "--json"]);
  assert(clearedTeam.code === 0, `project clear team exit was ${clearedTeam.code}`);
  const onlySolo = JSON.parse(await readFile(pointerPath, "utf8"));
  assert(
    onlySolo.bindings?.solo?.projectId === "prj_solo" && onlySolo.bindings?.team === undefined,
    "clearing team removed the solo binding too",
  );
  const cleared = await run(["project", "clear", "--mode", "solo", "--dir", repository, "--json"]);
  assert(cleared.code === 0, `project clear exit was ${cleared.code}`);
  const missing = await run(["project", "resolve", "--mode", "solo", "--dir", repository, "--json"]);
  assert(missing.code === 0, `project resolve empty exit was ${missing.code}`);
  assert(JSON.parse(missing.stdout).projectId === null, "cleared pointer still resolves a project");
  const clearedAgain = await run(["project", "clear", "--dir", repository, "--json"]);
  assert(clearedAgain.code === 0, `second project clear exit was ${clearedAgain.code}`);
} finally {
  await rm(tempRoot, { recursive: true, force: true });
}

console.log(
  "cli-e2e: OK - 16 scenarios (version JSON, usage exit, secret rejection, MCP stdio initialize, tools/list, default Skill check, mcp-config generate, mcp-config merge, project mode binding, browser login, connection list, argv secret rejection, HTTPS enforcement, remote registration, project init modes/force, project mode clear)",
);
