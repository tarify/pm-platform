/**
 * Optional local-only harness for real Chrome verification.
 * Starts real PGlite + node:http on 127.0.0.1 and seeds entities through the
 * public SDK. It is not a production server, authenticator or deployment.
 */
import { createPmClient } from "@pm-platform/sdk";
import { createPmHttpServer } from "@pm-platform/server";
import type { Server } from "node:http";
import { createIdentity } from "../integration/helpers/fixtures.ts";
import { createStorageFixture } from "../integration/helpers/pglite-runner.ts";

const HOST = "127.0.0.1";
const PORT = 43117;
export const BROWSER_TOKEN = "browser-owner-token";

function listen(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(PORT, HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) {
        resolve();
      } else {
        reject(error);
      }
    });
    server.closeIdleConnections();
  });
}

const fixture = await createStorageFixture();
const identity = createIdentity({ suffix: "console-browser" });
const server = createPmHttpServer({
  storage: fixture.storage,
  authenticator: {
    authenticate(request) {
      return request.headers.authorization === `Bearer ${BROWSER_TOKEN}`
        ? { actor: identity.principal, clientId: "client-browser-verification" }
        : null;
    },
  },
});
await listen(server);
const baseUrl = `http://${HOST}:${String(PORT)}`;
const client = createPmClient({
  baseUrl,
  tokenProvider: () => BROWSER_TOKEN,
});

const bootstrapped = await client.bootstrapProject({
  name: "PM Platform",
  objective: "One quiet workspace from the first thought to a deliberate release.",
  idempotencyKey: "browser-bootstrap-v1",
});
const projectId = bootstrapped.projectId;
let revision = bootstrapped.revision;

async function captureBrief(
  id: string,
  title: string,
  statement: string,
  summary: string,
): Promise<void> {
  revision = (
    await client.captureBrief(projectId, {
      expectedRevision: revision,
      idempotencyKey: `browser-${id}-capture`,
      id,
      title,
      statement,
      summary,
    })
  ).newRevision;
}

await captureBrief(
  "brief_unified_console",
  "A unified delivery thread",
  "Give every project surface one reliable path from intent to release.",
  "One console, one API, one authoritative project history.",
);
await captureBrief(
  "brief_conflict_recovery",
  "Conflict without panic",
  "When another writer advances the project, every draft character must survive.",
  "Refresh the facts without discarding the user's work.",
);
await captureBrief(
  "brief_host_surfaces",
  "Lightweight host surfaces",
  "Host adapters should open the same project instead of maintaining another PM database.",
  "Stable deep links, no second source of truth.",
);

revision = (
  await client.createMilestone(projectId, {
    expectedRevision: revision,
    idempotencyKey: "browser-milestone-m2",
    id: "milestone_m2",
    name: "M2 · Console & host connectivity",
    objective: "Complete the same vertical workflow on every client surface.",
  })
).newRevision;
revision = (
  await client.createMilestone(projectId, {
    expectedRevision: revision,
    idempotencyKey: "browser-milestone-m3",
    id: "milestone_m3",
    name: "M3 · Team collaboration",
    objective: "Deliberate multi-user and GitHub collaboration.",
  })
).newRevision;

for (const item of [
  {
    id: "item_i010",
    title: "HTTP API & shared SDK",
    priority: "high",
    objective: "Command replay, authentication and bounded transport.",
  },
  {
    id: "item_i012",
    title: "Unified console core flow",
    priority: "high",
    objective: "Editorial mission control with draft-first recovery.",
  },
  {
    id: "item_i011",
    title: "MCP adapter & identity boundary",
    priority: "high",
    objective: "Protocol access without actor spoofing.",
  },
  {
    id: "item_i013",
    title: "Generic host entry",
    priority: "medium",
    objective: "Deferred host projection and stable deep links.",
  },
] as const) {
  revision = (
    await client.createItem(projectId, {
      expectedRevision: revision,
      idempotencyKey: `browser-${item.id}-create`,
      id: item.id,
      title: item.title,
      kind: "feature",
      priority: item.priority,
      objective: item.objective,
      milestoneId: "milestone_m2",
      acceptance: [
        {
          id: `${item.id}_ac_1`,
          description: "Uses the shared command and authorization boundary",
        },
      ],
    })
  ).newRevision;
}

revision = (
  await client.linkBrief(projectId, "brief_unified_console", {
    expectedRevision: revision,
    idempotencyKey: "browser-brief-link",
    itemIds: ["item_i012"],
  })
).newRevision;
for (const status of ["discussing", "shaped", "adopted"] as const) {
  revision = (
    await client.transitionBrief(projectId, "brief_unified_console", {
      expectedRevision: revision,
      idempotencyKey: `browser-brief-${status}`,
      to: status,
    })
  ).newRevision;
}
revision = (
  await client.transitionBrief(projectId, "brief_conflict_recovery", {
    expectedRevision: revision,
    idempotencyKey: "browser-conflict-discussing",
    to: "discussing",
  })
).newRevision;
revision = (
  await client.transitionItem(projectId, "item_i010", {
    expectedRevision: revision,
    idempotencyKey: "browser-i010-start",
    to: "in_progress",
  })
).newRevision;
revision = (
  await client.transitionItem(projectId, "item_i010", {
    expectedRevision: revision,
    idempotencyKey: "browser-i010-done",
    to: "done",
    completion: {
      resolution: "completed",
      evidenceRefs: ["docs/development/I010-integration.md"],
    },
  })
).newRevision;
revision = (
  await client.transitionItem(projectId, "item_i012", {
    expectedRevision: revision,
    idempotencyKey: "browser-i012-start",
    to: "in_progress",
  })
).newRevision;
revision = (
  await client.prepareRelease(projectId, {
    expectedRevision: revision,
    idempotencyKey: "browser-release-prepare",
    id: "release_m2_preview",
    milestoneId: "milestone_m2",
    version: "0.2.0",
    notes: "A local verification slice; not a published milestone release.",
    includedItemIds: ["item_i010"],
    excludedItems: [
      { itemId: "item_i012", reason: "Browser verification is in progress." },
      { itemId: "item_i011", reason: "MCP is outside the I012 browser slice." },
      { itemId: "item_i013", reason: "Host-specific work is outside this harness." },
    ],
  })
).newRevision;

console.log(
  JSON.stringify(
    {
      baseUrl,
      token: BROWSER_TOKEN,
      projectId,
      revision,
      itemDeepLink: `#/projects/${projectId}/items/item_i012`,
      scope: "local PGlite + test Bearer authenticator; not production",
    },
    null,
    2,
  ),
);

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) {
    return;
  }
  stopping = true;
  try {
    await close(server);
    await fixture.cleanup();
  } finally {
    process.exit(0);
  }
}
process.once("SIGINT", () => {
  void shutdown();
});
process.once("SIGTERM", () => {
  void shutdown();
});
