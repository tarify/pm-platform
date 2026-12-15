/**
 * I012 Console E2E fixture: one isolated PGlite database, one real
 * `node:http` server bound to 127.0.0.1:0, one injected Bearer authenticator,
 * one independent real `PmClient`, one happy-dom root and one real
 * `mountConsole` instance.
 *
 * Integration helpers are reused read-only. This module only composes them; it
 * never fakes PGlite, the HTTP server or SDK business responses.
 */
import { createPmClient } from "@pm-platform/sdk";
import type { PmClient, SdkFetch } from "@pm-platform/sdk";
import { createLocalTenantAccess, createPmHttpServer } from "@pm-platform/server";
import type { HttpAuthenticator } from "@pm-platform/server";
import { ConsoleSessionStorage, IdentityStorage } from "@pm-platform/storage";
import type { Server } from "node:http";
import type { ConsoleHandle, ConsoleMountOptions } from "@pm-platform/console";
import { mountConsole } from "@pm-platform/console";
import type { Principal } from "@pm-platform/core";
import type { IdentityFixture } from "../../integration/helpers/fixtures.js";
import { createIdentity } from "../../integration/helpers/fixtures.js";
import type { StorageFixture } from "../../integration/helpers/pglite-runner.js";
import { createStorageFixture } from "../../integration/helpers/pglite-runner.js";
import { createRealHttpFetch } from "./http-fetch.js";

export const OWNER_TOKEN = "owner-token";
const CLOCK_BASE = "2026-12-02T00:00:00.000Z";

let rootSequence = 0;

export interface ConsoleTestFixture {
  readonly storage: StorageFixture;
  readonly identity: IdentityFixture;
  readonly principal: Principal;
  readonly server: Server;
  readonly baseUrl: string;
  readonly fetchImpl: SdkFetch;
  readonly root: HTMLElement;
  readonly handle: ConsoleHandle;
  readonly ownerClient: PmClient;
  readonly consoleSessions: ConsoleSessionStorage;
  close(): Promise<void>;
}

export function createConsoleRoot(): HTMLElement {
  rootSequence += 1;
  const root = document.createElement("div");
  root.dataset["consoleRoot"] = String(rootSequence);
  document.body.append(root);
  return root;
}

export function mountConsoleAt(
  root: HTMLElement,
  options: Omit<ConsoleMountOptions, "root"> = {},
): ConsoleHandle {
  return mountConsole({ root, ...options });
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("The Console test server did not bind a TCP port.");
  }
  return `http://127.0.0.1:${String(address.port)}`;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) {
        resolve();
      } else {
        reject(error);
      }
    });
    // Requests use `Connection: close`; close idle keep-alive sockets so the
    // close callback cannot wait forever after an assertion fails mid-load.
    server.closeIdleConnections();
  });
}

function cookieToken(request: {
  readonly headers: Readonly<Record<string, unknown>>;
}): string | null {
  const header = request.headers["cookie"];
  if (typeof header !== "string") {
    return null;
  }
  const match = /(?:^|;\s*)pm_console_session=(cs_[A-Za-z0-9_-]{43})/u.exec(header);
  return match?.[1] ?? null;
}

function bearerAuthenticator(
  principal: Principal,
  consoleSessions: ConsoleSessionStorage,
): HttpAuthenticator {
  return {
    async authenticate(request) {
      const header = request.headers["authorization"];
      if (typeof header === "string" && header.startsWith("Bearer ")) {
        const token = header.slice("Bearer ".length);
        if (token !== OWNER_TOKEN) {
          if (token.startsWith("cs_")) {
            const authentication = await consoleSessions.authenticate(token);
            if (authentication !== null) {
              return {
                actor: authentication.actor,
                clientId: authentication.clientId,
                credential: "bearer",
                consoleSession: authentication.session,
              };
            }
          }
          return null;
        }
        return {
          actor: principal,
          clientId: "client-console-e2e",
          credential: "bearer",
        };
      }
      const token = cookieToken(request);
      if (token === null) {
        return null;
      }
      const authentication = await consoleSessions.authenticate(token);
      if (authentication === null) {
        return null;
      }
      return {
        actor: authentication.actor,
        clientId: authentication.clientId,
        credential: "cookie",
        consoleSession: authentication.session,
      };
    },
  };
}

export async function createConsoleFixture(): Promise<ConsoleTestFixture> {
  const storageFixture = await createStorageFixture();
  const identity = createIdentity({ suffix: "console-e2e" });
  const consoleSessions = new ConsoleSessionStorage(storageFixture.runner);
  const identityStorage = new IdentityStorage(storageFixture.runner);
  let clockTick = 0;
  let idSequence = 0;
  const server = createPmHttpServer({
    storage: storageFixture.storage,
    authenticator: bearerAuthenticator(identity.principal, consoleSessions),
    consoleSessions,
    identity: identityStorage,
    identityTenantId: identity.principal.tenantId,
    tenantAccess: createLocalTenantAccess(identity.principal.id),
    clock: () => {
      clockTick += 1;
      return new Date(Date.parse(CLOCK_BASE) + clockTick * 1_000);
    },
    idGenerator: () => {
      idSequence += 1;
      return `console-e2e-id-${String(idSequence)}`;
    },
  });

  let baseUrl: string;
  try {
    baseUrl = await listen(server);
  } catch (error) {
    await storageFixture.cleanup();
    throw error;
  }

  const fetchImpl = createRealHttpFetch();
  const ownerClient = createPmClient({
    baseUrl,
    tokenProvider: () => OWNER_TOKEN,
    fetchImpl,
  });
  const root = createConsoleRoot();
  let handle: ConsoleHandle;
  try {
    handle = mountConsole({ root, fetchImpl });
  } catch (error) {
    root.remove();
    try {
      await closeServer(server);
    } finally {
      await storageFixture.cleanup();
    }
    throw error;
  }

  let closed = false;
  return {
    storage: storageFixture,
    identity,
    principal: identity.principal,
    server,
    baseUrl,
    fetchImpl,
    root,
    handle,
    ownerClient,
    consoleSessions,
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      try {
        handle.destroy();
      } finally {
        root.remove();
        document.body.replaceChildren();
        window.localStorage.clear();
        window.sessionStorage.clear();
        try {
          await closeServer(server);
        } finally {
          await storageFixture.cleanup();
        }
      }
    },
  };
}