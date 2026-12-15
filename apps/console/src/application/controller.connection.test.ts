// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  ApiAuditEventRecord,
  ApiEntityList,
  PmClient,
  PmClientOptions,
  SdkRequest,
  SdkResponse,
  TokenProvider,
} from "@pm-platform/sdk";
import { createConsoleController } from "./controller.js";
import type { ConsoleController } from "../contracts.js";
import {
  API_BASE_URL_STORAGE_KEY,
  MAX_RECENT_PROJECTS,
  RECENT_PROJECT_IDS_STORAGE_KEY,
} from "./storage.js";

const PROJECT_ID = "prj_1";
const OTHER_PROJECT_ID = "prj_2";
const REVISION = 3;
const TOKEN = "test-secret-token-value";
const T0 = "2026-01-01T00:00:00.000Z";

function snapshot(projectId: string, revision: number): {
  project: {
    id: string;
    tenantId: string;
    name: string;
    objective: string | null;
    createdAt: string;
    updatedAt: string;
  };
  revision: number;
} {
  return {
    project: {
      id: projectId,
      tenantId: "tenant_1",
      name: `Project ${projectId}`,
      objective: "Ship the console.",
      createdAt: T0,
      updatedAt: T0,
    },
    revision,
  };
}

function emptyList<T>(): ApiEntityList<T> {
  return { items: [], nextCursor: null };
}

function staticClient(
  projectId: string,
  revision: number,
): PmClient {
  return {
    getProject: (requestedProjectId: string) =>
      Promise.resolve(snapshot(requestedProjectId || projectId, revision)),
    listBriefs: () => Promise.resolve(emptyList()),
    listItems: () => Promise.resolve(emptyList()),
    listMilestones: () => Promise.resolve(emptyList()),
    listReleases: () => Promise.resolve(emptyList()),
    listDecisions: () => Promise.resolve(emptyList()),
    listAuditEvents: () =>
      Promise.resolve({
        items: [] as readonly ApiAuditEventRecord[],
        nextCursor: null,
      }),
    getConsoleSession: () =>
      Promise.resolve({
        principal: { kind: "user", displayName: "Test User" },
        session: { kind: "token", expiresAt: null },
        projects: [],
      }),
  } as unknown as PmClient;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

let controller: ConsoleController | null = null;

beforeEach(() => {
  window.localStorage.clear();
  window.location.hash = "";
});

afterEach(() => {
  controller?.destroy();
  controller = null;
});

describe("console controller connection and session", () => {
  it("never puts the token into the model, URL, localStorage or request URL", async () => {
    window.location.hash = `#/projects/${PROJECT_ID}/overview`;
    const requests: SdkRequest[] = [];

    const fetchImpl = (request: SdkRequest): Promise<SdkResponse> => {
      requests.push(request);
      const url = new URL(request.url);
      let body: unknown;
      if (url.pathname.endsWith("/v1/console-session")) {
        body = {
          principal: { kind: "user", displayName: "Test User" },
          session: { kind: "token", expiresAt: null },
          projects: [],
        };
      } else if (url.pathname.endsWith(`/v1/projects/${PROJECT_ID}`)) {
        body = snapshot(PROJECT_ID, REVISION);
      } else if (url.pathname.endsWith("/audit-events")) {
        body = { items: [], nextCursor: null };
      } else if (url.pathname.endsWith("/entities")) {
        body = { items: [], nextCursor: null };
      } else {
        body = { error: { code: "NOT_FOUND", message: "not found" } };
      }
      return Promise.resolve({
        status: 200,
        ok: true,
        headers: { get: () => null },
        text: () => Promise.resolve(JSON.stringify(body)),
      });
    };

    controller = createConsoleController({
      apiBaseUrl: "https://pm.example.test/api",
      fetchImpl,
      idGenerator: () => "generated",
      now: () => new Date(T0),
    });

    await controller.actions.connect({
      apiBaseUrl: "https://pm.example.test/api",
      token: TOKEN,
    });

    const model = controller.getModel();
    expect(model.connected).toBe(true);
    expect(model.phase).toBe("ready");
    expect(model.projectId).toBe(PROJECT_ID);
    expect(model.snapshot?.revision).toBe(REVISION);
    expect(model.recentProjectIds).toContain(PROJECT_ID);

    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) {
      expect(request.url).not.toContain(TOKEN);
      expect(request.headers["Authorization"]).toBe(`Bearer ${TOKEN}`);
    }

    // The token lives only in the session adapter.
    expect(JSON.stringify(model)).not.toContain(TOKEN);
    for (const key of [
      API_BASE_URL_STORAGE_KEY,
      RECENT_PROJECT_IDS_STORAGE_KEY,
    ]) {
      expect(window.localStorage.getItem(key) ?? "").not.toContain(TOKEN);
    }
    expect(window.location.hash).not.toContain(TOKEN);
    expect(window.localStorage.getItem(API_BASE_URL_STORAGE_KEY)).toBe(
      "https://pm.example.test/api",
    );

    controller.actions.disconnect();
    expect(controller.getModel().connected).toBe(false);
    expect(controller.getModel().snapshot).toBeNull();
    expect(JSON.stringify(controller.getModel())).not.toContain(TOKEN);
  });

  it("prefers an explicit base URL, then the stored URL, then location.origin", () => {
    const explicit = createConsoleController({
      apiBaseUrl: "https://explicit.example/api",
    });
    expect(explicit.getModel().apiBaseUrl).toBe("https://explicit.example/api");
    explicit.destroy();

    window.localStorage.setItem(
      API_BASE_URL_STORAGE_KEY,
      "https://stored.example/api",
    );
    const stored = createConsoleController({});
    expect(stored.getModel().apiBaseUrl).toBe("https://stored.example/api");
    stored.destroy();

    window.localStorage.clear();
    const origin = createConsoleController({});
    expect(origin.getModel().apiBaseUrl).toBe(window.location.origin);
    origin.destroy();
  });

  it("tolerates malformed and unbounded recent-project storage", async () => {
    window.localStorage.setItem(RECENT_PROJECT_IDS_STORAGE_KEY, "{not json");
    const broken = createConsoleController({});
    expect(broken.getModel().recentProjectIds).toEqual([]);
    broken.destroy();

    const ids = ["p1", "p2", "p1", "p3", "p4", "p5", "p6", "p7", "p8", "p9", "p10", "p11", "p12"];
    window.localStorage.setItem(
      RECENT_PROJECT_IDS_STORAGE_KEY,
      JSON.stringify([...ids, 7, null, ""]),
    );
    const factory = (): PmClient => staticClient(PROJECT_ID, REVISION);
    controller = createConsoleController({ clientFactory: factory });
    const recent = controller.getModel().recentProjectIds;
    expect(recent).toEqual(["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9", "p10"]);
    expect(recent).toHaveLength(MAX_RECENT_PROJECTS);

    await controller.actions.connect({
      apiBaseUrl: "https://pm.example.test",
      token: TOKEN,
    });
    await controller.actions.openProject("p12");
    expect(controller.getModel().recentProjectIds[0]).toBe("p12");
    expect(controller.getModel().recentProjectIds).toHaveLength(
      MAX_RECENT_PROJECTS,
    );
  });

  it("keeps working when localStorage throws", async () => {
    const throwingStorage = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
      clear: () => {
        throw new Error("blocked");
      },
      key: () => {
        throw new Error("blocked");
      },
      get length(): number {
        throw new Error("blocked");
      },
    } as unknown as Storage;

    controller = createConsoleController({
      storage: throwingStorage,
      clientFactory: () => staticClient(PROJECT_ID, REVISION),
    });
    await controller.actions.connect({
      apiBaseUrl: "https://pm.example.test",
      token: TOKEN,
    });
    await controller.actions.openProject(PROJECT_ID);

    expect(controller.getModel().phase).toBe("ready");
    expect(controller.getModel().recentProjectIds).toContain(PROJECT_ID);
  });

  it("loads a deep link after connect and preserves the detail route", async () => {
    window.location.hash = `#/projects/${PROJECT_ID}/items/item_9`;
    let capturedTokenProvider: TokenProvider | undefined;
    const factory = (options: PmClientOptions): PmClient => {
      capturedTokenProvider = options.tokenProvider;
      return staticClient(PROJECT_ID, REVISION);
    };
    controller = createConsoleController({ clientFactory: factory });

    await controller.actions.connect({
      apiBaseUrl: "https://pm.example.test",
      token: TOKEN,
    });

    const model = controller.getModel();
    expect(model.route).toEqual({
      section: "items",
      projectId: PROJECT_ID,
      itemId: "item_9",
    });
    expect(model.projectId).toBe(PROJECT_ID);
    expect(model.snapshot?.revision).toBe(REVISION);
    expect(await capturedTokenProvider?.()).toBe(TOKEN);
    // The item route is read by the view as a selection; the controller opens
    // no drawer for it.
    expect(model.dialog).toBeNull();

    controller.actions.navigate(`#/projects/${PROJECT_ID}/items`);
    expect(controller.getModel().dialog).toBeNull();

    controller.actions.navigate(`#/projects/${PROJECT_ID}/items/item_9`);
    expect(controller.getModel().dialog).toBeNull();
    expect(controller.getModel().route.itemId).toBe("item_9");

    await controller.actions.openProject(OTHER_PROJECT_ID);
    expect(window.location.hash).toBe(
      `#/projects/${OTHER_PROJECT_ID}/overview`,
    );
    expect(controller.getModel().route.section).toBe("overview");
    expect(controller.getModel().projectId).toBe(OTHER_PROJECT_ID);

    controller.actions.disconnect();
    expect(capturedTokenProvider?.()).toBeNull();
    expect(controller.getModel().connected).toBe(false);
    expect(controller.getModel().projectId).toBeNull();
  });

  it("ignores a stale project load when the project switches", async () => {
    const first = deferred<ReturnType<typeof snapshot>>();
    const second = deferred<ReturnType<typeof snapshot>>();
    const client = {
      getProject: (projectId: string) =>
        projectId === PROJECT_ID ? first.promise : second.promise,
      listBriefs: () => Promise.resolve(emptyList()),
      listItems: () => Promise.resolve(emptyList()),
      listMilestones: () => Promise.resolve(emptyList()),
      listReleases: () => Promise.resolve(emptyList()),
      listDecisions: () => Promise.resolve(emptyList()),
      listAuditEvents: () =>
        Promise.resolve({ items: [], nextCursor: null }),
      getConsoleSession: () =>
        Promise.resolve({
          principal: { kind: "user", displayName: "Test User" },
          session: { kind: "token", expiresAt: null },
          projects: [],
        }),
    } as unknown as PmClient;

    controller = createConsoleController({ clientFactory: () => client });
    await controller.actions.connect({
      apiBaseUrl: "https://pm.example.test",
      token: TOKEN,
    });

    const firstLoad = controller.actions.openProject(PROJECT_ID);
    const secondLoad = controller.actions.openProject(OTHER_PROJECT_ID);

    second.resolve(snapshot(OTHER_PROJECT_ID, 9));
    await secondLoad;
    first.resolve(snapshot(PROJECT_ID, 4));
    await firstLoad;

    const model = controller.getModel();
    expect(model.projectId).toBe(OTHER_PROJECT_ID);
    expect(model.snapshot?.project.id).toBe(OTHER_PROJECT_ID);
    expect(model.snapshot?.revision).toBe(9);
    expect(model.route.projectId).toBe(OTHER_PROJECT_ID);
  });

  it("destroy removes listeners and blocks late load responses", async () => {
    const pending = deferred<ReturnType<typeof snapshot>>();
    const client = {
      getProject: () => pending.promise,
      listBriefs: () => Promise.resolve(emptyList()),
      listItems: () => Promise.resolve(emptyList()),
      listMilestones: () => Promise.resolve(emptyList()),
      listReleases: () => Promise.resolve(emptyList()),
      listDecisions: () => Promise.resolve(emptyList()),
      listAuditEvents: () =>
        Promise.resolve({ items: [], nextCursor: null }),
      getConsoleSession: () =>
        Promise.resolve({
          principal: { kind: "user", displayName: "Test User" },
          session: { kind: "token", expiresAt: null },
          projects: [],
        }),
    } as unknown as PmClient;

    controller = createConsoleController({ clientFactory: () => client });
    await controller.actions.connect({
      apiBaseUrl: "https://pm.example.test",
      token: TOKEN,
    });

    let notifications = 0;
    const unsubscribe = controller.subscribe(() => {
      notifications += 1;
    });
    expect(typeof unsubscribe).toBe("function");

    const load = controller.actions.openProject(PROJECT_ID);
    const beforeDestroy = notifications;
    controller.destroy();
    const routeAfterDestroy = controller.getModel().route;
    pending.resolve(snapshot(PROJECT_ID, 4));
    await load;

    expect(notifications).toBe(beforeDestroy);
    expect(controller.getModel().snapshot).toBeNull();
    expect(controller.getModel().route).toEqual(routeAfterDestroy);

    window.location.hash = `#/projects/${OTHER_PROJECT_ID}/overview`;
    window.dispatchEvent(new Event("hashchange"));
    expect(controller.getModel().route).toEqual(routeAfterDestroy);

    // A destroyed controller still has a stable, read-only model.
    expect(controller.getModel().projectId).toBe(PROJECT_ID);
  });

  it("supports unsubscribing without affecting the controller", () => {
    controller = createConsoleController({
      clientFactory: () => staticClient(PROJECT_ID, REVISION),
    });
    let notifications = 0;
    const unsubscribe = controller.subscribe(() => {
      notifications += 1;
    });
    controller.actions.navigate("#/welcome");
    expect(notifications).toBeGreaterThan(0);
    const after = notifications;
    unsubscribe();
    controller.actions.navigate("#/welcome");
    expect(notifications).toBe(after);
  });

  it("exchanges a same-origin token once, clears it and logs out", async () => {
    const baseUrl = window.location.origin;
    const requests: SdkRequest[] = [];
    const respond = (status: number, body: unknown): SdkResponse => ({
      status,
      ok: status >= 200 && status < 300,
      headers: { get: () => null },
      text: () => Promise.resolve(JSON.stringify(body)),
    });
    const fetchImpl = (request: SdkRequest): Promise<SdkResponse> => {
      requests.push(request);
      const path = new URL(request.url).pathname;
      if (path === "/v1/console-sessions") {
        return Promise.resolve(
          respond(200, {
            sessionId: "cses_test",
            sessionToken: `cs_${"a".repeat(43)}`,
            expiresAt: T0,
            principal: { kind: "user", displayName: "Cookie User" },
            projects: [],
          }),
        );
      }
      if (path === "/v1/console-session/logout") {
        return Promise.resolve(
          respond(200, { sessionId: "cses_test", revokedAt: T0 }),
        );
      }
      if (path === `/v1/projects/${PROJECT_ID}`) {
        return Promise.resolve(respond(200, snapshot(PROJECT_ID, REVISION)));
      }
      if (path.endsWith("/entities") || path.endsWith("/audit-events")) {
        return Promise.resolve(
          respond(200, { items: [], nextCursor: null }),
        );
      }
      return Promise.resolve(
        respond(404, { error: { code: "NOT_FOUND", message: "not found" } }),
      );
    };

    window.location.hash = "";
    controller = createConsoleController({ apiBaseUrl: baseUrl, fetchImpl });
    await controller.actions.connect({
      apiBaseUrl: baseUrl,
      token: TOKEN,
      rememberDevice: true,
    });
    expect(controller.getModel().connected).toBe(true);
    const createCall = requests.find(
      (request) => new URL(request.url).pathname === "/v1/console-sessions",
    );
    expect(createCall?.headers["Authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(createCall?.headers["X-PM-Console"]).toBe("1");
    expect(createCall?.body).toBe(JSON.stringify({ rememberDevice: true }));

    await controller.actions.openProject(PROJECT_ID);
    const projectCalls = requests.filter(
      (request) =>
        new URL(request.url).pathname === `/v1/projects/${PROJECT_ID}`,
    );
    expect(projectCalls.length).toBeGreaterThan(0);
    for (const request of projectCalls) {
      expect(request.headers["Authorization"]).toBeUndefined();
    }

    controller.actions.disconnect();
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(
      requests.some(
        (request) =>
          new URL(request.url).pathname === "/v1/console-session/logout",
      ),
    ).toBe(true);
    expect(controller.getModel().connected).toBe(false);
  });

  it("logs in with account credentials and keeps the password out of the model", async () => {
    const password = "correct-horse-battery-staple";
    const requests: SdkRequest[] = [];
    const respond = (status: number, body: unknown): SdkResponse => ({
      status,
      ok: status >= 200 && status < 300,
      headers: { get: () => null },
      text: () => Promise.resolve(JSON.stringify(body)),
    });
    const fetchImpl = (request: SdkRequest): Promise<SdkResponse> => {
      requests.push(request);
      const path = new URL(request.url).pathname;
      if (path === "/v1/auth/login") {
        return Promise.resolve(
          respond(200, {
            sessionId: "cses_login",
            sessionToken: `cs_${"b".repeat(43)}`,
            expiresAt: T0,
            principal: { kind: "user", displayName: "Alice" },
            projects: [],
          }),
        );
      }
      if (path === `/v1/projects/${PROJECT_ID}`) {
        return Promise.resolve(respond(200, snapshot(PROJECT_ID, REVISION)));
      }
      if (path.endsWith("/entities") || path.endsWith("/audit-events")) {
        return Promise.resolve(respond(200, { items: [], nextCursor: null }));
      }
      return Promise.resolve(
        respond(404, { error: { code: "NOT_FOUND", message: "not found" } }),
      );
    };

    window.location.hash = "";
    controller = createConsoleController({
      apiBaseUrl: "https://pm.example.test",
      fetchImpl,
    });
    await controller.actions.connect({
      apiBaseUrl: "https://pm.example.test",
      loginName: "Alice@Example.com",
      password,
      rememberDevice: false,
    });

    const model = controller.getModel();
    expect(model.connected).toBe(true);
    expect(model.connection?.displayName).toBe("Alice");
    expect(JSON.stringify(model)).not.toContain(password);
    expect(window.location.hash).not.toContain(password);

    const loginCall = requests.find(
      (request) => new URL(request.url).pathname === "/v1/auth/login",
    );
    expect(loginCall?.headers["X-PM-Console"]).toBeUndefined();
    expect(loginCall?.headers["Authorization"]).toBeUndefined();
    expect(loginCall?.body).toBe(
      JSON.stringify({
        loginName: "Alice@Example.com",
        password,
        rememberDevice: false,
      }),
    );

    await controller.actions.openProject(PROJECT_ID);
    const projectCall = requests.find(
      (request) =>
        new URL(request.url).pathname === `/v1/projects/${PROJECT_ID}`,
    );
    // Cross-origin has no cookie, so the returned session token is the fallback.
    expect(projectCall?.headers["Authorization"]).toMatch(/^Bearer cs_/u);
  });

  it("exchanges an invitation code and keeps the password out of the model", async () => {
    const baseUrl = window.location.origin;
    const password = "invitation-passphrase-1";
    const requests: SdkRequest[] = [];
    const respond = (status: number, body: unknown): SdkResponse => ({
      status,
      ok: status >= 200 && status < 300,
      headers: { get: () => null },
      text: () => Promise.resolve(JSON.stringify(body)),
    });
    controller = createConsoleController({
      apiBaseUrl: baseUrl,
      fetchImpl: (request) => {
        requests.push(request);
        const path = new URL(request.url).pathname;
        if (path === "/v1/auth/invitations/exchange") {
          return Promise.resolve(
            respond(200, {
              sessionId: "cses_invite",
              sessionToken: `cs_${"d".repeat(43)}`,
              expiresAt: T0,
              principal: { kind: "user", displayName: "Invited Alice" },
              projects: [],
            }),
          );
        }
        if (path === "/v1/principals") {
          return Promise.resolve(
            respond(403, {
              error: { code: "AUTHORIZATION_DENIED", message: "denied" },
            }),
          );
        }
        return Promise.resolve(
          respond(404, { error: { code: "NOT_FOUND", message: "not found" } }),
        );
      },
    });
    await controller.actions.connect({
      apiBaseUrl: baseUrl,
      invitationCode: "7K3F-9Q2M",
      password,
      rememberDevice: true,
    });
    expect(controller.getModel().connected).toBe(true);
    expect(controller.getModel().connection?.displayName).toBe("Invited Alice");
    expect(JSON.stringify(controller.getModel())).not.toContain(password);
    const exchange = requests.find(
      (request) =>
        new URL(request.url).pathname === "/v1/auth/invitations/exchange",
    );
    expect(exchange?.body).toBe(
      JSON.stringify({
        code: "7K3F-9Q2M",
        password,
        rememberDevice: true,
      }),
    );
  });

  it("probes tenant administration after login and follows server evidence", async () => {
    const baseUrl = window.location.origin;
    const respond = (status: number, body: unknown): SdkResponse => ({
      status,
      ok: status >= 200 && status < 300,
      headers: { get: () => null },
      text: () => Promise.resolve(JSON.stringify(body)),
    });
    const loginBody = {
      sessionId: "cses_probe",
      sessionToken: `cs_${"c".repeat(43)}`,
      expiresAt: T0,
      principal: { kind: "user", displayName: "Owner" },
      projects: [],
    };
    const handler =
      (granted: boolean) =>
      (request: SdkRequest): Promise<SdkResponse> => {
        const path = new URL(request.url).pathname;
        if (path === "/v1/auth/login") {
          return Promise.resolve(respond(200, loginBody));
        }
        if (path === `/v1/projects/${PROJECT_ID}`) {
          return Promise.resolve(respond(200, snapshot(PROJECT_ID, REVISION)));
        }
        if (path.endsWith("/entities") || path.endsWith("/audit-events")) {
          return Promise.resolve(respond(200, { items: [], nextCursor: null }));
        }
        if (path === "/v1/principals") {
          return Promise.resolve(
            granted
              ? respond(200, {
                  principals: [
                    {
                      principalId: "prn_owner",
                      kind: "user",
                      displayName: "Owner",
                      loginName: "owner@example.com",
                      hasCredential: true,
                      disabled: false,
                      createdAt: T0,
                    },
                  ],
                  nextCursor: null,
                })
              : respond(403, {
                  error: { code: "AUTHORIZATION_DENIED", message: "denied" },
                }),
          );
        }
        return Promise.resolve(
          respond(404, { error: { code: "NOT_FOUND", message: "not found" } }),
        );
      };

    controller = createConsoleController({
      apiBaseUrl: baseUrl,
      fetchImpl: handler(true),
    });
    expect(controller.getModel().tenantAdmin).toBe("unknown");
    await controller.actions.connect({
      apiBaseUrl: baseUrl,
      loginName: "owner@example.com",
      password: "correct-horse-battery-staple",
      rememberDevice: false,
    });
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(controller.getModel().tenantAdmin).toBe("granted");
    expect(controller.getModel().principalOptions).toHaveLength(1);
    expect(controller.getModel().principalOptions[0]?.principalId).toBe(
      "prn_owner",
    );

    // Tenant administration is tenant-scoped: opening a project must keep the
    // probe result and directory instead of re-asking or clearing it.
    await controller.actions.openProject(PROJECT_ID);
    expect(controller.getModel().tenantAdmin).toBe("granted");
    expect(controller.getModel().principalOptions).toHaveLength(1);

    const denied = createConsoleController({
      apiBaseUrl: baseUrl,
      fetchImpl: handler(false),
    });
    await denied.actions.connect({
      apiBaseUrl: baseUrl,
      loginName: "member@example.com",
      password: "correct-horse-battery-staple",
      rememberDevice: false,
    });
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(denied.getModel().tenantAdmin).toBe("denied");
    expect(denied.getModel().principalOptions).toEqual([]);
    denied.destroy();
  });

  it("keeps admin hashes when navigating to the tenant surface", () => {
    controller = createConsoleController({
      apiBaseUrl: "https://pm.example.test",
      fetchImpl: () => Promise.reject(new Error("must not be called")),
    });
    window.location.hash = "";
    controller.actions.navigate("#/admin/audit");
    expect(window.location.hash).toBe("#/admin/audit");
    const route = controller.getModel().route;
    expect(route.section).toBe("admin");
    expect(route.adminSection).toBe("audit");
    expect(route.projectId).toBeNull();
  });

  it("restores a cookie session on startup and stays disconnected on 401", async () => {
    const baseUrl = window.location.origin;
    const required = {
      principal: { kind: "user", displayName: "Restored User" },
      session: { kind: "console-session", expiresAt: T0 },
      projects: [],
    };
    const requestHeaders: Record<string, string | undefined>[] = [];
    controller = createConsoleController({
      apiBaseUrl: baseUrl,
      fetchImpl: (request) => {
        requestHeaders.push(request.headers);
        return Promise.resolve({
          status: 200,
          ok: true,
          headers: { get: () => null },
          text: () => Promise.resolve(JSON.stringify(required)),
        });
      },
    });
    window.location.hash = "";
    await controller.actions.restoreSession();
    expect(controller.getModel().connected).toBe(true);
    expect(controller.getModel().connection?.kind).toBe("console-session");
    expect(controller.getModel().connection?.displayName).toBe("Restored User");
    expect(requestHeaders[0]?.["Authorization"]).toBeUndefined();

    const unauthorized = createConsoleController({
      apiBaseUrl: baseUrl,
      fetchImpl: () =>
        Promise.resolve({
          status: 401,
          ok: false,
          headers: { get: () => null },
          text: () =>
            Promise.resolve(
              JSON.stringify({
                error: { code: "UNAUTHENTICATED", message: "required" },
              }),
            ),
        }),
    });
    await unauthorized.actions.restoreSession();
    expect(unauthorized.getModel().connected).toBe(false);
    unauthorized.destroy();
  });
});