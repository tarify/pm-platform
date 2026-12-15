// @vitest-environment happy-dom
import { createElement } from "react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { click, mountReact, selectOption, type, type MountedReact } from "../test-support.js";
import {
  auditRecords,
  createActions,
  createReadyModel,
  entityRecords,
  makeAuditEvent,
  makeDecision,
  makeMembership,
  membershipRecords,
  SAMPLE_ACTIVITY,
  SAMPLE_AUDIT_DETAILS,
  SAMPLE_DECISIONS,
  SAMPLE_MEMBERSHIPS,
} from "../../views/test-support.js";
import { ActivityView } from "./ActivityView.js";
import { AuditView } from "./AuditView.js";
import { DecisionsView } from "./DecisionsView.js";
import { MembersView } from "./MembersView.js";
import { clearEntityFocus, currentEntityFocus } from "./focus.js";
import { resetViewState } from "./view-state.js";

/**
 * I033 governance views. Every mounted root is torn down between tests because
 * the view-state and entity-focus stores are module scoped.
 */
const mounted: MountedReact[] = [];

async function mount(node: ReactNode): Promise<MountedReact> {
  const instance = await mountReact(node);
  let unmounted = false;
  const entry: MountedReact = {
    container: instance.container,
    unmount: async () => {
      if (unmounted) {
        return;
      }
      unmounted = true;
      await instance.unmount();
    },
  };
  mounted.push(entry);
  return entry;
}

beforeEach(() => {
  resetViewState();
  clearEntityFocus();
});

afterEach(async () => {
  for (const instance of mounted.splice(0)) {
    await instance.unmount();
  }
  document.body.replaceChildren();
});

describe("decisions view", () => {
  it("lists decisions in Chinese with status counts and linked briefs", async () => {
    const { actions } = createActions();
    const model = createReadyModel();
    const { container } = await mount(
      createElement(DecisionsView, { model, actions }),
    );

    expect(container.querySelector("table caption")?.textContent).toBe("决策");
    expect(container.querySelectorAll("th[scope=col]")).toHaveLength(5);
    const rows = container.querySelectorAll<HTMLTableRowElement>(
      "tr[data-decision-id]",
    );
    expect(rows).toHaveLength(SAMPLE_DECISIONS.length);
    // Newest decision date first: 11-28, 11-20, 11-05.
    expect(
      [...rows].map((row) => row.getAttribute("data-decision-id")),
    ).toEqual(["dec_02", "dec_01", "dec_03"]);
    expect(
      container.querySelector('[data-testid="decision-row-dec_01"]')?.textContent,
    ).toContain("已接受");
    expect(
      container.querySelector('[data-testid="decision-row-dec_02"]')?.textContent,
    ).toContain("待决策");
    expect(
      container.querySelector('[data-testid="decision-row-dec_03"]')?.textContent,
    ).toContain("已被取代");

    // The brief that references dec_01 is linked, so the decision explains itself.
    const link = container.querySelector(
      '[data-testid="decision-row-brief-link-dec_01"]',
    );
    expect(link?.getAttribute("href")).toContain("/briefs");
    expect(link?.textContent).toBe("A reliable delivery stream");

    // No "accept" action exists in the API, so the view must not offer one.
    // Status filter chips ("已接受") are not actions and stay allowed.
    const labels = [...container.querySelectorAll("button")]
      .filter((button) => !(button.dataset.testid ?? "").startsWith("decision-filter"))
      .map((button) => button.textContent ?? "");
    expect(labels.some((label) => label.includes("接受"))).toBe(false);
  });

  it("filters by status without removing rows", async () => {
    const { actions } = createActions();
    const model = createReadyModel();
    const { container } = await mount(
      createElement(DecisionsView, { model, actions }),
    );

    const before = [
      ...container.querySelectorAll<HTMLTableRowElement>("tr[data-decision-id]"),
    ];
    await click(container.querySelector('[data-testid="decision-filter-proposed"]'));

    const after = [
      ...container.querySelectorAll<HTMLTableRowElement>("tr[data-decision-id]"),
    ];
    expect(after).toHaveLength(before.length);
    expect(after.filter((row) => row.hidden)).toHaveLength(
      before.length - 1,
    );
  });

  it("shows 20 decisions per page inside the card's own scroll area", async () => {
    const { actions } = createActions();
    const many = Array.from({ length: 25 }, (_, index) =>
      makeDecision({
        id: `dec_page_${String(index + 1).padStart(2, "0")}`,
        title: `分页决策 ${index + 1}`,
        rationale: "分页验证。",
      }),
    );
    const model = createReadyModel({
      decisions: { records: entityRecords("decision", many), complete: true },
    });
    const { container } = await mount(
      createElement(DecisionsView, { model, actions }),
    );

    const rows = [
      ...container.querySelectorAll<HTMLTableRowElement>("tr[data-decision-id]"),
    ];
    expect(rows).toHaveLength(25);
    expect(rows.filter((row) => !row.hidden)).toHaveLength(20);
    // The bounded scroll belongs to the card, so the page itself stays short.
    expect(
      container.querySelector('[data-testid="decision-ledger"] .cx-gov-scroll'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="decision-next"]'),
    ).not.toBeNull();

    await click(container.querySelector('[data-testid="decision-next"]'));
    expect(rows.filter((row) => !row.hidden)).toHaveLength(5);
  });

  it("opens a decision, jumps to a brief and records the focus request", async () => {
    const { actions, calls } = createActions();
    const model = createReadyModel();
    const { container } = await mount(
      createElement(DecisionsView, { model, actions }),
    );

    await click(container.querySelector('[data-testid="decision-row-dec_01"]'));
    const drawer = container.querySelector('[data-testid="decision-detail"]');
    expect(drawer?.getAttribute("aria-modal")).toBe("true");
    expect(drawer?.textContent).toContain("angle brackets");

    await click(
      container.querySelector('[data-testid="decision-brief-link-brief_brief01"]'),
    );
    expect(calls.navigate).toHaveLength(1);
    expect(currentEntityFocus()).toEqual({
      ref: { type: "brief", id: "brief_brief01" },
      sequence: 1,
    });
  });

  it("submits a recorded decision through the controller", async () => {
    const { actions, calls } = createActions();
    const model = createReadyModel();
    const { container } = await mount(
      createElement(DecisionsView, { model, actions }),
    );

    await click(container.querySelector('[data-testid="new-decision"]'));
    const dialog = container.querySelector('[data-testid="decision-record"]');
    expect(dialog).not.toBeNull();

    const setValue = (testId: string, value: string): void => {
      const field = container.querySelector<HTMLInputElement>(
        `[data-testid="${testId}"]`,
      );
      if (field === null) {
        throw new Error(`missing field ${testId}`);
      }
      // eslint-disable-next-line @typescript-eslint/unbound-method -- the native setter must run with the input as `this`
      const setter = Object.getOwnPropertyDescriptor(
        globalThis.HTMLInputElement.prototype,
        "value",
      )?.set;
      setter?.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    };

    setValue("decision-id", "dec_new");
    setValue("decision-title", "记录一条新决策");
    setValue("decision-decided-at", "2026-12-01");
    const rationale = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="decision-rationale"]',
    );
    if (rationale === null) {
      throw new Error("missing rationale field");
    }
    // eslint-disable-next-line @typescript-eslint/unbound-method -- the native setter must run with the textarea as `this`
    const textSetter = Object.getOwnPropertyDescriptor(
      globalThis.HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    textSetter?.call(rationale, "因为需要一条可追溯的结论。");
    rationale.dispatchEvent(new Event("input", { bubbles: true }));

    await click(container.querySelector('[data-testid="decision-submit"]'));

    expect(calls.submitDecision).toHaveLength(1);
    expect(calls.submitDecision[0]?.[0]).toMatchObject({
      id: "dec_new",
      title: "记录一条新决策",
      rationale: "因为需要一条可追溯的结论。",
      decidedAt: "2026-12-01",
      status: "accepted",
    });
  });

  it("states a 409 in place, keeps the draft and blocks re-submission", async () => {
    const { actions, calls } = createActions();
    const model = createReadyModel({
      conflict: {
        code: "REVISION_CONFLICT",
        message: "The project moved.",
        status: 409,
        requestId: null,
        expectedRevision: 104,
        actualRevision: 105,
      },
    });
    const { container } = await mount(
      createElement(DecisionsView, { model, actions }),
    );

    await click(container.querySelector('[data-testid="new-decision"]'));
    const banner = container.querySelector('[data-testid="draft-conflict"]');
    expect(banner?.textContent).toContain("r105");
    expect(banner?.textContent).toContain("草稿已安全保留");

    const submit = container.querySelector<HTMLButtonElement>(
      '[data-testid="decision-submit"]',
    );
    expect(submit?.disabled).toBe(true);
    await click(submit);
    expect(calls.submitDecision).toHaveLength(0);

    await click(container.querySelector('[data-testid="refresh-keep-draft"]'));
    expect(calls.refreshKeepDraft).toHaveLength(1);
  });

  it("shows a 403 in place without offering a retry", async () => {
    const { actions, calls } = createActions();
    const model = createReadyModel({
      issue: {
        code: "FORBIDDEN",
        message: "当前成员不能记录决策。",
        status: 403,
        requestId: null,
        expectedRevision: null,
        actualRevision: null,
      },
      retryAvailable: false,
    });
    const { container } = await mount(
      createElement(DecisionsView, { model, actions }),
    );

    await click(container.querySelector('[data-testid="new-decision"]'));
    const error = container.querySelector('[data-testid="form-error"]');
    expect(error?.textContent).toContain("FORBIDDEN");
    expect(error?.textContent).toContain("403");
    expect(container.querySelector('[data-testid="retry-mutation"]')).toBeNull();
    expect(calls.retryMutation).toHaveLength(0);
  });

  it("supersedes only through an explicit confirmation", async () => {
    const { actions, calls } = createActions();
    const model = createReadyModel();
    const { container } = await mount(
      createElement(DecisionsView, { model, actions }),
    );

    await click(container.querySelector('[data-testid="decision-row-dec_01"]'));
    await click(container.querySelector('[data-testid="decision-supersede-dec_01"]'));
    expect(container.querySelector('[data-testid="decision-supersede"]')).not.toBeNull();
    expect(calls.supersedeDecision).toHaveLength(0);

    await click(
      container.querySelector('[data-testid="decision-supersede-confirm"]'),
    );
    expect(calls.supersedeDecision).toEqual([["dec_01"]]);
  });

  it("does not offer supersede for an already superseded decision", async () => {
    const { actions } = createActions();
    const model = createReadyModel();
    const { container } = await mount(
      createElement(DecisionsView, { model, actions }),
    );

    await click(container.querySelector('[data-testid="decision-row-dec_03"]'));
    expect(
      container.querySelector('[data-testid="decision-supersede-dec_03"]'),
    ).toBeNull();
    expect(container.textContent).toContain("已被取代");
  });

  it("explains an empty decision log", async () => {
    const { actions } = createActions();
    const model = createReadyModel({
      decisions: { records: [], complete: true },
    });
    const { container } = await mount(
      createElement(DecisionsView, { model, actions }),
    );

    expect(container.querySelector('[data-testid="decision-empty"]')).not.toBeNull();
    expect(container.textContent).toContain("暂无决策");
  });

  it("opens the decision an activity jump asked for", async () => {
    const { actions } = createActions();
    const model = createReadyModel();
    const { container } = await mount(
      createElement(DecisionsView, { model, actions }),
    );

    const { requestEntityFocus } = await import("./focus.js");
    requestEntityFocus({ type: "decision", id: "dec_02" });
    await mount(createElement(DecisionsView, { model, actions }));

    expect(
      container.querySelector('[data-testid="decision-detail"]')?.textContent,
    ).toContain("Open a candidate release before the console ships");
  });
});

describe("activity view", () => {
  it("renders Chinese action, entity and actor with raw references", async () => {
    const { actions } = createActions();
    const model = createReadyModel({ routeSection: "activity" });
    const { container } = await mount(
      createElement(ActivityView, { model, actions }),
    );

    const rows = container.querySelectorAll('[data-testid^="activity-row-"]');
    expect(rows).toHaveLength(SAMPLE_ACTIVITY.length);
    const first = rows[0];
    expect(first?.textContent).toContain("r104");
    expect(first?.textContent).toContain("准备发布");
    expect(first?.textContent).toContain("release.prepare");
    expect(first?.textContent).toContain("发布");
    expect(first?.textContent).toContain("用户");
    expect(first?.textContent).toContain("prn_lead");

    // The entity column links to the concrete entity.
    const entityLink = container.querySelector(
      '[data-testid="activity-entity-104"]',
    );
    expect(entityLink?.getAttribute("href")).toContain("/releases");
    expect(entityLink?.textContent).toBe("版本 1.1.0");
  });

  it("marks a delegated operation and states the display-name gap", async () => {
    const { actions } = createActions();
    const delegated = makeAuditEvent({
      sequence: 200,
      revision: 200,
      action: "decision.record",
      entityType: "decision",
      entityId: "dec_01",
      actor: {
        actorId: "prn_agent",
        actorKind: "agent",
        onBehalfOf: { id: "prn_owner", kind: "user", tenantId: "tnt_fixture" },
      },
    });
    const model = createReadyModel({
      routeSection: "activity",
      activity: { records: auditRecords([delegated]), complete: true },
    });
    const { container } = await mount(
      createElement(ActivityView, { model, actions }),
    );

    const row = container.querySelector('[data-testid="activity-row-200"]');
    expect(row?.textContent).toContain("代理");
    expect(row?.textContent).toContain("代表");
    expect(row?.textContent).toContain("prn_owner");
    // The delegation reference never exposes the tenant.
    expect(row?.textContent).not.toContain("tnt_fixture");

    expect(
      container.querySelector('[data-testid="activity-actor-gap"]')?.textContent,
    ).toContain("操作者显示名待后端 Principal 目录支持");
    expect(
      container.querySelector('[data-testid="activity-safety"]')?.textContent,
    ).toContain("安全投影");
  });

  it("never renders request identity and keeps hostile strings as text", async () => {
    const { actions } = createActions();
    const payload = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
    const malicious = {
      ...makeAuditEvent({ sequence: 9, revision: 9, action: payload }),
      authSubject: "secret-auth-subject",
      clientId: "secret-client",
      requestId: "secret-request",
      correlationId: "secret-correlation",
    };
    const model = createReadyModel({
      routeSection: "activity",
      activity: {
        records: auditRecords([malicious]),
        complete: true,
      },
    });
    const { container } = await mount(
      createElement(ActivityView, { model, actions }),
    );

    expect(container.textContent).toContain(payload);
    expect(container.querySelectorAll("img, script")).toHaveLength(0);
    expect(container.textContent).not.toContain("secret-auth-subject");
    expect(container.textContent).not.toContain("secret-client");
    expect(container.textContent).not.toContain("secret-request");
    expect(container.textContent).not.toContain("secret-correlation");
    const eventAttributes = Array.from(container.querySelectorAll("*")).flatMap(
      (element) =>
        Array.from(element.attributes)
          .map((attribute) => attribute.name)
          .filter((name) => name.startsWith("on")),
    );
    expect(eventAttributes).toEqual([]);
  });

  it("explains a bounded window and refreshes explicitly", async () => {
    const { actions, calls } = createActions();
    const model = createReadyModel({
      routeSection: "activity",
      activity: { records: auditRecords(SAMPLE_ACTIVITY), complete: false },
    });
    const { container } = await mount(
      createElement(ActivityView, { model, actions }),
    );

    const notice = container.querySelector('[data-testid="activity-bounded"]');
    expect(notice?.textContent).toContain("有界窗口");
    expect(notice?.textContent).toContain("较早的事件未加载");

    await click(container.querySelector('[data-testid="activity-refresh"]'));
    expect(calls.refresh).toHaveLength(1);
  });

  it("filters by actor kind and by action", async () => {
    const { actions } = createActions();
    const model = createReadyModel({ routeSection: "activity" });
    const { container } = await mount(
      createElement(ActivityView, { model, actions }),
    );

    await click(container.querySelector('[data-testid="activity-actor-agent"]'));
    const rows = container.querySelectorAll<HTMLTableRowElement>(
      '[data-testid^="activity-row-"]',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain("代理");
  });

  it("shows 20 events per page inside the card's own scroll area", async () => {
    const { actions } = createActions();
    const many = Array.from({ length: 25 }, (_, index) =>
      makeAuditEvent({
        sequence: 300 - index,
        revision: 300 - index,
        action: "item.write",
        entityType: "item",
        entityId: "item_item01",
      }),
    );
    const model = createReadyModel({
      routeSection: "activity",
      activity: { records: auditRecords(many), complete: true },
    });
    const { container } = await mount(
      createElement(ActivityView, { model, actions }),
    );

    expect(
      container.querySelectorAll('[data-testid^="activity-row-"]'),
    ).toHaveLength(20);
    expect(
      container.querySelector('[data-testid="activity-ledger"] .cx-gov-scroll'),
    ).not.toBeNull();

    await click(container.querySelector('[data-testid="activity-next"]'));
    expect(
      container.querySelectorAll('[data-testid^="activity-row-"]'),
    ).toHaveLength(5);
  });

  it("keeps the empty projection honest", async () => {
    const { actions } = createActions();
    const model = createReadyModel({
      routeSection: "activity",
      activity: { records: [], complete: true },
    });
    const { container } = await mount(
      createElement(ActivityView, { model, actions }),
    );

    expect(container.querySelector('[data-testid="activity-empty"]')).not.toBeNull();
    expect(container.textContent).toContain("暂无审计事件");
  });

  it("shows an unloaded entity as a plain reference instead of a dead link", async () => {
    const { actions } = createActions();
    const orphan = makeAuditEvent({
      sequence: 300,
      revision: 300,
      action: "item.write",
      entityType: "item",
      entityId: "item_not_loaded",
    });
    const model = createReadyModel({
      routeSection: "activity",
      activity: { records: auditRecords([orphan]), complete: true },
    });
    const { container } = await mount(
      createElement(ActivityView, { model, actions }),
    );

    expect(
      container.querySelector('[data-testid="activity-entity-300"]'),
    ).toBeNull();
    expect(container.textContent).toContain("当前窗口未加载");
  });
});

describe("members view", () => {
  function membersModel(
    options: Parameters<typeof createReadyModel>[0] = {},
  ) {
    return createReadyModel({ routeSection: "members", ...options });
  }

  it("lists memberships in Chinese with the principal ID as reference", async () => {
    const { actions } = createActions();
    const model = membersModel();
    const { container } = await mount(
      createElement(MembersView, { model, actions }),
    );

    expect(container.querySelector("table caption")?.textContent).toBe("项目成员");
    const rows = container.querySelectorAll("tr[data-membership-id]");
    expect(rows).toHaveLength(SAMPLE_MEMBERSHIPS.length);

    const owner = container.querySelector('[data-testid="membership-row-mem_owner01"]');
    expect(owner?.textContent).toContain("拥有者");
    expect(owner?.textContent).toContain("有效");
    expect(owner?.textContent).toContain("prn_owner");

    const revoked = container.querySelector(
      '[data-testid="membership-row-mem_revoked01"]',
    );
    expect(revoked?.textContent).toContain("已撤销");
    expect(revoked?.textContent).toContain("查看者");

    // The roster shows the name the server projects and keeps the IDs.
    expect(owner?.textContent).toContain("Owner One");
    expect(
      container.querySelector('[data-testid="membership-name-gap"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="membership-boundary"]')?.textContent,
    ).toContain("只有拥有者与维护者可以管理成员");

    // A revoked membership offers no write action.
    expect(
      container.querySelector('[data-testid="membership-revoke-mem_revoked01"]'),
    ).toBeNull();
    expect(
      container.querySelector(
        '[data-testid="membership-change-role-mem_revoked01"]',
      ),
    ).toBeNull();
  });

  it("falls back to the principal ID when the server projects no name", async () => {
    const { actions } = createActions();
    const model = membersModel({
      memberships: {
        records: membershipRecords([
          makeMembership({
            id: "mem_unnamed01",
            principalId: "prn_unnamed",
            principalDisplayName: null,
            role: "viewer",
          }),
        ]),
        complete: true,
      },
    });
    const { container } = await mount(
      createElement(MembersView, { model, actions }),
    );

    const row = container.querySelector(
      '[data-testid="membership-row-mem_unnamed01"]',
    );
    expect(row?.querySelector(".cx-cell-title")?.textContent).toBe(
      "prn_unnamed",
    );
    expect(row?.textContent).toContain("mem_unnamed01");
  });

  it("marks the agent membership the default rule joined for a user", async () => {
    const { actions } = createActions();
    const model = membersModel({
      memberships: {
        records: membershipRecords([
          makeMembership({
            id: "mem_auto01",
            principalId: "prn_agent_auto",
            principalDisplayName: "默认助手",
            principalKind: "agent",
            role: "agent",
            autoGrantedForUserId: "prn_owner_0123456789",
          }),
        ]),
        complete: true,
      },
    });
    const { container } = await mount(
      createElement(MembersView, { model, actions }),
    );

    // B071：用户的默认 agent 随成员自动加入，成员页必须能识别这条自动授权。
    const marker = container.querySelector(
      '[data-testid="membership-auto-mem_auto01"]',
    );
    expect(marker).not.toBeNull();
    const text = marker?.textContent ?? "";
    expect(text).toContain("随成员");
    expect(text).toContain("自动加入");
    expect(text).toContain("一并撤销");
  });

  it("grants a membership through the controller", async () => {
    const { actions, calls } = createActions();
    const model = membersModel();
    const { container } = await mount(
      createElement(MembersView, { model, actions }),
    );

    await click(container.querySelector('[data-testid="new-membership"]'));
    const dialog = container.querySelector('[data-testid="membership-grant"]');
    expect(dialog?.getAttribute("aria-modal")).toBe("true");

    const field = container.querySelector<HTMLInputElement>(
      '[data-testid="membership-principal"]',
    );
    if (field === null) {
      throw new Error("missing principal field");
    }
    await type(field, "prn_newcomer");

    const role = container.querySelector<HTMLSelectElement>(
      '[data-testid="membership-role"]',
    );
    if (role === null) {
      throw new Error("missing role field");
    }
    await selectOption(role, "maintainer");

    await click(container.querySelector('[data-testid="membership-grant-submit"]'));

    expect(calls.grantMembership).toEqual([["prn_newcomer", "maintainer"]]);
  });

  it("selects a principal from the tenant directory when administration is granted", async () => {
    const { actions, calls } = createActions();
    const model = membersModel({
      tenantAdmin: "granted",
      principalOptions: [
        {
          principalId: "prn_alice",
          kind: "user",
          displayName: "Alice",
          loginName: "alice@example.com",
          hasCredential: true,
          disabled: false,
          createdAt: "2026-12-05T08:00:00.000Z",
        },
        {
          principalId: "prn_bob",
          kind: "user",
          displayName: "Bob",
          loginName: null,
          hasCredential: false,
          disabled: true,
          createdAt: "2026-12-05T08:00:00.000Z",
        },
      ],
    });
    const { container } = await mount(
      createElement(MembersView, { model, actions }),
    );

    await click(container.querySelector('[data-testid="new-membership"]'));
    const select = container.querySelector<HTMLSelectElement>(
      '[data-testid="membership-principal-select"]',
    );
    expect(select).not.toBeNull();
    const options = Array.from(select?.options ?? []).map((option) => option.textContent);
    expect(options).toEqual([
      "手动输入",
      "Alice · alice@example.com",
      "Bob（已停用）",
    ]);
    expect(container.textContent).toContain("可从上方成员目录选择");

    await selectOption(select as HTMLSelectElement, "prn_alice");
    const field = container.querySelector<HTMLInputElement>(
      '[data-testid="membership-principal"]',
    );
    expect(field?.value).toBe("prn_alice");

    await click(container.querySelector('[data-testid="membership-grant-submit"]'));
    expect(calls.grantMembership).toEqual([["prn_alice", "contributor"]]);
  });

  it("keeps a manual principal input when the directory is unavailable", async () => {
    const { actions } = createActions();
    const model = membersModel({ tenantAdmin: "denied" });
    const { container } = await mount(
      createElement(MembersView, { model, actions }),
    );

    await click(container.querySelector('[data-testid="new-membership"]'));
    expect(
      container.querySelector('[data-testid="membership-principal-select"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="membership-principal"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain(
      "当前账号不是租户管理员，无法列出成员目录",
    );
  });

  it("changes a role and revokes a membership through the controller", async () => {
    const { actions, calls } = createActions();
    const model = membersModel();
    const { container } = await mount(
      createElement(MembersView, { model, actions }),
    );

    await click(
      container.querySelector('[data-testid="membership-change-role-mem_maint01"]'),
    );
    const nextRole = container.querySelector<HTMLSelectElement>(
      '[data-testid="membership-next-role"]',
    );
    if (nextRole === null) {
      throw new Error("missing next role field");
    }
    await selectOption(nextRole, "viewer");
    await click(
      container.querySelector('[data-testid="membership-change-role-confirm"]'),
    );
    expect(calls.changeMembershipRole).toEqual([["mem_maint01", "viewer"]]);

    await click(
      container.querySelector('[data-testid="membership-revoke-mem_owner01"]'),
    );
    expect(calls.revokeMembership).toHaveLength(0);
    await click(
      container.querySelector('[data-testid="membership-revoke-confirm"]'),
    );
    expect(calls.revokeMembership).toEqual([["mem_owner01"]]);
  });

  it("shows a 403 in place without offering a retry", async () => {
    const { actions, calls } = createActions();
    const model = membersModel({
      issue: {
        code: "AUTHORIZATION_DENIED",
        message: "当前成员不能管理成员。",
        status: 403,
        requestId: null,
        expectedRevision: null,
        actualRevision: null,
      },
      retryAvailable: false,
      manageAccess: "denied",
    });
    const { container } = await mount(
      createElement(MembersView, { model, actions }),
    );

    await click(container.querySelector('[data-testid="new-membership"]'));
    const error = container.querySelector('[data-testid="form-error"]');
    expect(error?.textContent).toContain("AUTHORIZATION_DENIED");
    expect(error?.textContent).toContain("403");
    expect(container.querySelector('[data-testid="retry-mutation"]')).toBeNull();
    expect(calls.retryMutation).toHaveLength(0);
    expect(calls.grantMembership).toHaveLength(0);
  });

  it("shows a last-owner rejection in place instead of hiding the action", async () => {
    const { actions, calls } = createActions();
    const model = membersModel({
      issue: {
        code: "LAST_OWNER_REQUIRED",
        message: "The project must keep at least one owner.",
        status: 409,
        requestId: null,
        expectedRevision: null,
        actualRevision: null,
      },
      retryAvailable: false,
    });
    const { container } = await mount(
      createElement(MembersView, { model, actions }),
    );

    // The action is still offered: the console does not own the last-owner rule.
    await click(
      container.querySelector('[data-testid="membership-revoke-mem_owner01"]'),
    );
    const dialog = container.querySelector('[data-testid="membership-revoke"]');
    const error = dialog?.querySelector('[data-testid="form-error"]');
    expect(error?.textContent).toContain("LAST_OWNER_REQUIRED");
    expect(calls.revokeMembership).toHaveLength(0);
  });

  it("states a 409 in place, keeps the draft and blocks re-submission", async () => {
    const { actions, calls } = createActions();
    const model = membersModel({
      conflict: {
        code: "REVISION_CONFLICT",
        message: "The project moved.",
        status: 409,
        requestId: null,
        expectedRevision: 104,
        actualRevision: 105,
      },
    });
    const { container } = await mount(
      createElement(MembersView, { model, actions }),
    );

    await click(container.querySelector('[data-testid="new-membership"]'));
    const banner = container.querySelector('[data-testid="draft-conflict"]');
    expect(banner?.textContent).toContain("r105");
    expect(banner?.textContent).toContain("草稿已安全保留");

    const submit = container.querySelector<HTMLButtonElement>(
      '[data-testid="membership-grant-submit"]',
    );
    expect(submit?.disabled).toBe(true);
    await click(submit);
    expect(calls.grantMembership).toHaveLength(0);

    await click(container.querySelector('[data-testid="refresh-keep-draft"]'));
    expect(calls.refreshKeepDraft).toHaveLength(1);
  });

  it("filters by role and status without removing rows", async () => {
    const { actions } = createActions();
    const model = membersModel();
    const { container } = await mount(
      createElement(MembersView, { model, actions }),
    );

    const before = [
      ...container.querySelectorAll<HTMLTableRowElement>("tr[data-membership-id]"),
    ];
    expect(before).toHaveLength(SAMPLE_MEMBERSHIPS.length);

    await click(
      container.querySelector('[data-testid="membership-status-active"]'),
    );
    const after = [
      ...container.querySelectorAll<HTMLTableRowElement>("tr[data-membership-id]"),
    ];
    expect(after).toHaveLength(before.length);
    expect(after.filter((row) => row.hidden)).toHaveLength(1);
  });

  it("explains an empty roster and an unavailable read", async () => {
    const { actions } = createActions();
    const model = membersModel({
      memberships: { records: [], complete: true },
      manageAccess: "unavailable",
    });
    const { container } = await mount(
      createElement(MembersView, { model, actions }),
    );

    expect(
      container.querySelector('[data-testid="membership-empty"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain("暂无成员");
    expect(
      container.querySelector('[data-testid="membership-unavailable"]')?.textContent,
    ).toContain("这不是权限结论");
  });

  it("never renders hostile entity text as markup", async () => {
    const { actions } = createActions();
    const hostile = makeMembership({
      id: "mem_hostile",
      principalId: '<img src=x onerror="alert(1)">',
      role: "viewer",
    });
    const model = membersModel({
      memberships: {
        records: membershipRecords([hostile]),
        complete: true,
      },
    });
    const { container } = await mount(
      createElement(MembersView, { model, actions }),
    );

    expect(container.textContent).toContain('<img src=x onerror="alert(1)">');
    expect(container.querySelectorAll("img, script")).toHaveLength(0);
    const eventAttributes = Array.from(container.querySelectorAll("*")).flatMap(
      (element) =>
        Array.from(element.attributes)
          .map((attribute) => attribute.name)
          .filter((name) => name.startsWith("on")),
    );
    expect(eventAttributes).toEqual([]);
  });
});

describe("decision fixtures", () => {  it("stay DTO shaped", () => {
    const decision = makeDecision({ id: "dec_x", title: "T" });
    expect(decision.status).toBe("accepted");
    expect(entityRecords("decision", [decision])[0]?.entityType).toBe("decision");
  });
});

describe("audit details view", () => {
  it("re-authenticates on entry and renders Chinese actions with request identity", async () => {
    const { actions, calls } = createActions();
    const model = createReadyModel({
      routeSection: "audit",
      auditDetails: {
        records: SAMPLE_AUDIT_DETAILS,
        complete: true,
        nextCursor: null,
        status: "ready",
      },
    });
    const { container } = await mount(createElement(AuditView, { model, actions }));

    expect(calls.loadAuditDetails).toHaveLength(1);
    expect(calls.loadAuditDetails[0]?.[1]).toBe("replace");
    const row = container.querySelector('[data-testid="audit-row-64"]');
    expect(row?.textContent).toContain("更新工作项");
    expect(row?.textContent).toContain("item.write");
    expect(row?.textContent).toContain("local-owner");
    expect(row?.textContent).toContain("req_64");
    expect(row?.textContent).toContain("Lead");
    expect(container.querySelector('[data-testid="audit-disclosure"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="audit-actor-gap"]')).toBeNull();
  });

  it("shows the re-authenticating state instead of previously authorised rows", async () => {
    const { actions } = createActions();
    const model = createReadyModel({
      routeSection: "audit",
      auditDetails: {
        records: SAMPLE_AUDIT_DETAILS,
        complete: true,
        nextCursor: null,
        status: "loading",
      },
    });
    const { container } = await mount(createElement(AuditView, { model, actions }));

    // Rows authorised by an earlier entry stay out of the DOM while the server
    // re-authorises this one, so no stale identity projection is on screen.
    expect(container.querySelector('[data-testid="audit-loading"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="audit-row-64"]')).toBeNull();
  });

  it("returns to ordinary activity when the server denies the re-auth", async () => {
    const { actions, calls } = createActions();
    const model = createReadyModel({
      routeSection: "audit",
      auditDetails: {
        records: [],
        complete: true,
        nextCursor: null,
        status: "denied",
      },
    });
    await mount(createElement(AuditView, { model, actions }));

    expect(calls.navigate).toEqual([
      [`#/projects/${model.projectId ?? ""}/activity`],
    ]);
  });

  it("follows the opaque cursor without leaving the project", async () => {
    const { actions, calls } = createActions();
    const model = createReadyModel({
      routeSection: "audit",
      auditDetails: {
        records: SAMPLE_AUDIT_DETAILS,
        complete: false,
        nextCursor: "cursor_2",
        status: "ready",
      },
    });
    const { container } = await mount(createElement(AuditView, { model, actions }));
    calls.loadAuditDetails.length = 0;

    await click(container.querySelector('[data-testid="audit-more"]'));
    expect(calls.loadAuditDetails).toEqual([[{}, "append"]]);
  });
});

