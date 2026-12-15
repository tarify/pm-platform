// @vitest-environment happy-dom
import { act, createElement } from "react";
import { PmApiError } from "@pm-platform/sdk";
import type {
  ApiConsoleSessionRecord,
  ApiPrincipal,
  ApiTenantAuditEvent,
  CreatePrincipalInput,
  PmClient,
} from "@pm-platform/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { click, mountReact, selectOption, type as typeText } from "../test-support.js";
import { AdminApp } from "./AdminApp.js";

const mounted: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const unmount of mounted.splice(0)) {
    await unmount();
  }
  document.body.replaceChildren();
});

const ALICE: ApiPrincipal = {
  principalId: "prn_alice",
  kind: "user",
  displayName: "Alice",
  loginName: "alice@example.com",
  hasCredential: false,
  disabled: false,
  createdAt: "2026-12-05T08:00:00.000Z",
};

const SESSION: ApiConsoleSessionRecord = {
  sessionId: "cs_row_1",
  principalId: "prn_alice",
  displayName: "Alice",
  clientId: "console-local",
  rememberDevice: true,
  createdAt: "2026-12-05T08:00:00.000Z",
  expiresAt: "2027-12-05T20:00:00.000Z",
  absoluteExpiresAt: "2027-01-04T08:00:00.000Z",
  lastSeenAt: null,
  revokedAt: null,
};

const AUDIT: ApiTenantAuditEvent = {
  eventId: "tev_1",
  action: "auth.login.failed",
  actor: { id: "prn_alice", kind: "user", displayName: "Alice" },
  targetPrincipalId: "prn_alice",
  details: null,
  occurredAt: "2026-12-05T08:05:00.000Z",
};

function createIdentityClient(
  overrides: Record<string, unknown> = {},
): PmClient {
  const base: Record<string, unknown> = {
    listPrincipals: vi.fn(() =>
      Promise.resolve({ principals: [ALICE], nextCursor: null }),
    ),
    createPrincipal: vi.fn((input: CreatePrincipalInput) =>
      Promise.resolve({
        ...ALICE,
        principalId: "prn_bob",
        displayName: input.displayName,
        loginName: input.loginName,
      }),
    ),
    createInvitation: vi.fn(() =>
      Promise.resolve({
        invitationId: "inv_1",
        code: "CP3X7Y9Q",
        expiresAt: "2026-12-05T08:10:00.000Z",
      }),
    ),
    disablePrincipal: vi.fn((principalId: string) =>
      Promise.resolve({
        principalId,
        disabledAt: "2026-12-05T08:06:00.000Z",
        revokedSessions: 2,
      }),
    ),
    enablePrincipal: vi.fn((principalId: string) =>
      Promise.resolve({
        principalId,
        enabledAt: "2026-12-05T08:07:00.000Z",
      }),
    ),
    listConsoleSessions: vi.fn(() =>
      Promise.resolve({ sessions: [SESSION], nextCursor: null }),
    ),
    revokeConsoleSession: vi.fn((sessionId: string) =>
      Promise.resolve({
        sessionId,
        revokedAt: "2026-12-05T08:08:00.000Z",
      }),
    ),
    listTenantAuditEvents: vi.fn(() =>
      Promise.resolve({ events: [AUDIT], nextCursor: null }),
    ),
  };
  return { ...base, ...overrides } as unknown as PmClient;
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 6; index += 1) {
      await Promise.resolve();
    }
  });
}

async function mountApp(
  client: PmClient,
  section: "overview" | "members" | "sessions" | "audit",
  onNavigate = vi.fn(),
): Promise<{ container: HTMLElement; onNavigate: ReturnType<typeof vi.fn> }> {
  const { container, unmount } = await mountReact(
    createElement(AdminApp, {
      client,
      section,
      onNavigate,
      onExit: vi.fn(),
    }),
  );
  mounted.push(unmount);
  await settle();
  return { container, onNavigate };
}

function rows(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>("tbody tr"));
}

describe("admin members", () => {
  it("renders the directory, creates a member and shows a one-time invitation code", async () => {
    let members: ApiPrincipal[] = [ALICE];
    const listPrincipals = vi.fn(() =>
      Promise.resolve({ principals: members, nextCursor: null }),
    );
    const createPrincipal = vi.fn((input: CreatePrincipalInput) => {
      const created: ApiPrincipal = {
        ...ALICE,
        principalId: "prn_bob",
        displayName: input.displayName,
        loginName: input.loginName,
      };
      members = [...members, created];
      return Promise.resolve(created);
    });
    const createInvitation = vi.fn(() =>
      Promise.resolve({
        invitationId: "inv_1",
        code: "CP3X7Y9Q",
        expiresAt: "2026-12-05T08:10:00.000Z",
      }),
    );
    const client = createIdentityClient({
      listPrincipals,
      createPrincipal,
      createInvitation,
    });
    const { container } = await mountApp(client, "members");

    expect(container.querySelector('[data-testid="admin-members"]')).not.toBeNull();
    expect(rows(container)[0]?.textContent).toContain("alice@example.com");
    expect(rows(container)[0]?.textContent).toContain("未设置");

    await click(
      container.querySelector('[data-testid="admin-member-create-toggle"]'),
    );
    const form = container.querySelector('[data-testid="admin-member-create"]');
    expect(form).not.toBeNull();
    await typeText(
      container.querySelector<HTMLInputElement>(
        '[data-testid="admin-member-display-name"]',
      )!,
      "Bob",
    );
    await typeText(
      container.querySelector<HTMLInputElement>(
        '[data-testid="admin-member-login-name"]',
      )!,
      "bob@example.com",
    );
    await click(container.querySelector('[data-testid="admin-member-submit"]'));
    await settle();

    expect(createPrincipal).toHaveBeenCalledWith({
      displayName: "Bob",
      loginName: "bob@example.com",
    });
    expect(container.textContent).toContain("已创建成员 Bob。");
    expect(container.querySelector('[data-testid="admin-member-create"]')).toBeNull();
    expect(rows(container).map((row) => row.textContent)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("alice@example.com"),
        expect.stringContaining("bob@example.com"),
      ]),
    );

    await click(
      rows(container)[0]?.querySelector('[data-testid="admin-invite-issue"]') ??
        null,
    );
    await settle();
    const code = container.querySelector('[data-testid="admin-invite-code"]');
    expect(code?.textContent).toContain("CP3X7Y9Q");
    expect(code?.textContent).toContain("仅可使用一次");
    expect(createInvitation.mock.calls[0]).toEqual([
      { principalId: "prn_alice", purpose: "invite" },
    ]);
  });

  it("disables and re-enables a member with a revocation notice", async () => {
    let disabled = false;
    const listPrincipals = vi.fn(() =>
      Promise.resolve({
        principals: [{ ...ALICE, hasCredential: true, disabled }],
        nextCursor: null,
      }),
    );
    const disablePrincipal = vi.fn((principalId: string) => {
      disabled = true;
      return Promise.resolve({
        principalId,
        disabledAt: "2026-12-05T08:06:00.000Z",
        revokedSessions: 2,
      });
    });
    const enablePrincipal = vi.fn((principalId: string) => {
      disabled = false;
      return Promise.resolve({
        principalId,
        enabledAt: "2026-12-05T08:07:00.000Z",
      });
    });
    const client = createIdentityClient({
      listPrincipals,
      disablePrincipal,
      enablePrincipal,
    });
    const { container } = await mountApp(client, "members");

    await click(container.querySelector('[data-testid="admin-member-disable"]'));
    await settle();
    await click(container.querySelector('[data-testid="admin-confirm-disable"]'));
    await settle();
    expect(disablePrincipal).toHaveBeenCalledWith("prn_alice");
    expect(container.textContent).toContain("已停用 Alice，撤销 2 个会话。");
    expect(rows(container)[0]?.textContent).toContain("已停用");

    await click(container.querySelector('[data-testid="admin-member-enable"]'));
    await settle();
    expect(enablePrincipal).toHaveBeenCalledWith("prn_alice");
    expect(container.textContent).toContain("已启用 Alice。");
    expect(rows(container)[0]?.textContent).toContain("正常");
  });

  it("reports a non-admin account instead of leaking a raw error", async () => {
    const client = createIdentityClient({
      listPrincipals: vi.fn(() =>
        Promise.reject(
          new PmApiError({
            status: 403,
            code: "AUTHORIZATION_DENIED",
            message: "denied",
          }),
        ),
      ),
    });
    const { container } = await mountApp(client, "members");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "当前账号不是租户管理员。",
    );
  });
});

describe("admin sessions and audit", () => {
  it("lists sessions, revokes one and navigates between tabs", async () => {
    const listConsoleSessions = vi.fn(() =>
      Promise.resolve({ sessions: [SESSION], nextCursor: null }),
    );
    const revokeConsoleSession = vi.fn((sessionId: string) =>
      Promise.resolve({
        sessionId,
        revokedAt: "2026-12-05T08:08:00.000Z",
      }),
    );
    const client = createIdentityClient({
      listConsoleSessions,
      revokeConsoleSession,
    });
    const { container, onNavigate } = await mountApp(client, "sessions");

    expect(container.querySelector('[data-testid="admin-sessions"]')).not.toBeNull();
    expect(rows(container)[0]?.textContent).toContain("Alice");
    expect(rows(container)[0]?.textContent).toContain("有效");

    await click(
      container.querySelector('[data-testid="admin-session-revoke"]'),
    );
    await settle();
    await click(container.querySelector('[data-testid="admin-confirm-revoke"]'));
    await settle();
    expect(revokeConsoleSession).toHaveBeenCalledWith("cs_row_1");
    expect(container.textContent).toContain("已撤销 Alice 的一个会话。");
    expect(listConsoleSessions).toHaveBeenCalledTimes(2);

    await click(container.querySelector('[data-testid="admin-nav-audit"]'));
    expect(onNavigate).toHaveBeenCalledWith("audit");
  });

  it("filters the tenant audit trail by action", async () => {
    const listTenantAuditEvents = vi.fn(() =>
      Promise.resolve({ events: [AUDIT], nextCursor: null }),
    );
    const client = createIdentityClient({ listTenantAuditEvents });
    const { container } = await mountApp(client, "audit");

    expect(container.querySelector('[data-testid="admin-audit"]')).not.toBeNull();
    expect(container.textContent).toContain("登录失败");
    expect(listTenantAuditEvents).toHaveBeenCalledWith({ limit: 100 });

    await selectOption(
      container.querySelector<HTMLSelectElement>(
        '[data-testid="admin-audit-filter"]',
      )!,
      "invitation.consumed",
    );
    await settle();
    expect(listTenantAuditEvents).toHaveBeenLastCalledWith({
      limit: 100,
      action: "invitation.consumed",
    });
  });
});

describe("admin overview and access filters", () => {
  it("loads the overview summary from all three directories", async () => {
    const listPrincipals = vi.fn(() =>
      Promise.resolve({ principals: [ALICE], nextCursor: null }),
    );
    const listConsoleSessions = vi.fn(() =>
      Promise.resolve({ sessions: [SESSION], nextCursor: null }),
    );
    const listTenantAuditEvents = vi.fn(() =>
      Promise.resolve({ events: [AUDIT], nextCursor: null }),
    );
    const client = createIdentityClient({
      listPrincipals,
      listConsoleSessions,
      listTenantAuditEvents,
    });
    const { container } = await mountApp(client, "overview");

    expect(
      container.querySelector('[data-testid="admin-overview"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain("账号总数");
    expect(container.textContent).toContain("有效会话");
    expect(container.textContent).toContain("今日登录失败");
    expect(container.textContent).toContain("最近安全事件");
    expect(container.textContent).toContain("登录失败");
    expect(listPrincipals).toHaveBeenCalledWith({ limit: 100 });
    expect(listConsoleSessions).toHaveBeenCalledWith({ limit: 100 });
    expect(listTenantAuditEvents).toHaveBeenCalledWith({ limit: 100 });
  });

  it("filters accounts, opens the detail panel and jumps to sessions", async () => {
    const client = createIdentityClient();
    const { container, onNavigate } = await mountApp(client, "members");

    await typeText(
      container.querySelector<HTMLInputElement>(
        '[data-testid="admin-member-search"]',
      )!,
      "nobody",
    );
    await settle();
    expect(rows(container)).toHaveLength(0);
    expect(container.textContent).toContain("没有匹配的账号。");

    await typeText(
      container.querySelector<HTMLInputElement>(
        '[data-testid="admin-member-search"]',
      )!,
      "",
    );
    await settle();
    await selectOption(
      container.querySelector<HTMLSelectElement>(
        '[data-testid="admin-member-status"]',
      )!,
      "pending",
    );
    await settle();
    expect(rows(container)[0]?.textContent).toContain("alice@example.com");

    await click(
      container.querySelector(
        '[data-testid="admin-member-detail-prn_alice"]',
      ),
    );
    await settle();
    const detail = container.querySelector(
      '[data-testid="admin-member-detail"]',
    );
    expect(detail?.textContent).toContain("alice@example.com");
    await click(
      container.querySelector('[data-testid="admin-member-open-sessions"]'),
    );
    expect(onNavigate).toHaveBeenCalledWith("sessions");
  });

  it("filters audit categories and follows the opaque cursor", async () => {
    const ACCOUNT_EVENT: ApiTenantAuditEvent = {
      eventId: "tev_2",
      action: "principal.created",
      actor: { id: "prn_owner", kind: "user", displayName: "Owner" },
      targetPrincipalId: "prn_alice",
      details: { role: "viewer" },
      occurredAt: "2026-12-05T08:06:00.000Z",
    };
    const listTenantAuditEvents = vi
      .fn()
      .mockResolvedValueOnce({ events: [AUDIT], nextCursor: "cur_2" })
      .mockResolvedValueOnce({
        events: [ACCOUNT_EVENT],
        nextCursor: null,
      });
    const client = createIdentityClient({ listTenantAuditEvents });
    const { container } = await mountApp(client, "audit");

    const eventText = (): string =>
      Array.from(container.querySelectorAll(".cx-admin__event"))
        .map((event) => event.textContent ?? "")
        .join(" ");
    expect(eventText()).toContain("登录失败");
    await click(
      container.querySelector('[data-testid="admin-audit-category-account"]'),
    );
    await settle();
    expect(eventText()).not.toContain("登录失败");
    expect(eventText()).toBe("");

    await click(container.querySelector('[data-testid="admin-audit-more"]'));
    await settle();
    expect(listTenantAuditEvents).toHaveBeenLastCalledWith({
      limit: 100,
      cursor: "cur_2",
    });
    expect(eventText()).toContain("创建成员");
    expect(eventText()).not.toContain("登录失败");
    expect(eventText()).toContain("role: viewer");
  });
});
