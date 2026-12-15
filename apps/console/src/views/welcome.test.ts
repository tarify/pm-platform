// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { renderConsole } from "./render-console.js";
import {
  createActions,
  createDisconnectedModel,
  createReadyModel,
  flushMicrotasks,
  mountInBody,
} from "./test-support.js";

afterEach(() => {
  document.body.replaceChildren();
});

function fieldValue(host: HTMLElement, testId: string): HTMLInputElement {
  const input = host.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`);
  if (input === null) {
    throw new Error(`Missing input ${testId}`);
  }
  return input;
}

describe("welcome connection", () => {
  it("submits the token once and clears it from the DOM immediately", async () => {
    const { actions, calls } = createActions();
    const model = createDisconnectedModel();
    const host = mountInBody(renderConsole(model, actions));

    const base = fieldValue(host, "api-base-url");
    const token = fieldValue(host, "access-token");
    expect(base.value).toBe("http://127.0.0.1:3000");
    expect(token.type).toBe("password");
    expect(host.querySelector('[data-testid="connect-form"]')).not.toBeNull();

    base.value = "https://api.example.test";
    token.value = "super-secret-token";
    host
      .querySelector('[data-testid="connect-form"]')
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    expect(calls.connect).toEqual([
      [{ apiBaseUrl: "https://api.example.test", token: "super-secret-token" }],
    ]);
    expect(token.value).toBe("");
    expect(host.textContent).not.toContain("super-secret-token");
    expect(host.innerHTML).not.toContain("super-secret-token");
    expect(host.innerHTML).not.toContain("token=");
    await flushMicrotasks();
    expect(host.textContent).not.toContain("super-secret-token");
  });

  it("keeps the token out of later connected DOM and the model", async () => {
    const { actions } = createActions();
    const first = renderConsole(createDisconnectedModel(), actions);
    mountInBody(first);
    const token = fieldValue(first, "access-token");
    token.value = "never-rendered-token";
    first
      .querySelector('[data-testid="connect-form"]')
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    document.body.replaceChildren();
    const ready = createReadyModel();
    const second = renderConsole(ready, actions);
    mountInBody(second);
    await flushMicrotasks();
    expect(second.textContent).not.toContain("never-rendered-token");
    expect(JSON.stringify(ready)).not.toContain("never-rendered-token");
  });

  it("validates a missing token before connecting", () => {
    const { actions, calls } = createActions();
    const host = mountInBody(renderConsole(createDisconnectedModel(), actions));
    host
      .querySelector('[data-testid="connect-form"]')
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(calls.connect).toHaveLength(0);
    expect(
      host
        .querySelector('[data-testid="access-token"]')
        ?.closest(".field")
        ?.querySelector(".field__error")?.textContent,
    ).toContain("访问令牌");
  });

  it("disables the session controls while connecting", () => {
    const { actions } = createActions();
    const host = mountInBody(
      renderConsole(
        createDisconnectedModel({ phase: "connecting" }),
        actions,
      ),
    );
    expect(fieldValue(host, "connect-submit").disabled).toBe(true);
    expect(fieldValue(host, "access-token").disabled).toBe(true);
    expect(host.textContent).toContain("正在连接");
  });

  it("renders a safe issue without request identity", () => {
    const { actions } = createActions();
    const host = mountInBody(
      renderConsole(
        createDisconnectedModel({
          phase: "error",
          issue: {
            code: "UNAUTHENTICATED",
            message: "The access token was rejected.",
            status: 401,
            requestId: "req_hidden",
            expectedRevision: null,
            actualRevision: null,
          },
        }),
        actions,
      ),
    );
    const error = host.querySelector('[data-testid="form-error"]');
    expect(error?.textContent).toContain("The access token was rejected.");
    expect(host.textContent).not.toContain("req_hidden");
  });

  it("offers an explicit retry when the connection result is ambiguous", () => {
    const { actions, calls } = createActions();
    const host = mountInBody(
      renderConsole(
        createDisconnectedModel({
          issue: {
            code: "NETWORK_FAILURE",
            message: "The connection may have been interrupted.",
            status: null,
            requestId: null,
            expectedRevision: null,
            actualRevision: null,
          },
          retryAvailable: true,
        }),
        actions,
      ),
    );
    expect(host.querySelector('[data-testid="retry-mutation"]')).not.toBeNull();
    host
      .querySelector<HTMLButtonElement>('[data-testid="retry-mutation"]')
      ?.click();
    expect(calls.retryMutation).toHaveLength(1);
  });
});

describe("welcome project entry", () => {
  it("opens an existing project by stable id", () => {
    const { actions, calls } = createActions();
    const host = mountInBody(renderConsole(createDisconnectedModel(), actions));
    const input = fieldValue(host, "project-id");
    input.value = "prj_existing";
    host.querySelector<HTMLButtonElement>('[data-testid="project-open"]')?.click();
    expect(calls.openProject).toEqual([["prj_existing"]]);
  });

  it("requires a project id before opening", () => {
    const { actions, calls } = createActions();
    const host = mountInBody(renderConsole(createDisconnectedModel(), actions));
    host.querySelector<HTMLButtonElement>('[data-testid="project-open"]')?.click();
    expect(calls.openProject).toHaveLength(0);
    expect(host.textContent).toContain("请输入要打开的项目 ID");
  });

  it("bootstraps a project with name and objective", () => {
    const { actions, calls } = createActions();
    const host = mountInBody(renderConsole(createDisconnectedModel(), actions));
    fieldValue(host, "project-name").value = "Atelier";
    fieldValue(host, "project-objective").value = "Ship deliberately.";
    host
      .querySelector('[data-testid="bootstrap-form"]')
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(calls.bootstrapProject).toEqual([
      [{ name: "Atelier", objective: "Ship deliberately." }],
    ]);
  });

  it("rejects an empty bootstrap name", () => {
    const { actions, calls } = createActions();
    const host = mountInBody(renderConsole(createDisconnectedModel(), actions));
    host
      .querySelector('[data-testid="bootstrap-form"]')
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(calls.bootstrapProject).toHaveLength(0);
    expect(host.textContent).toContain("请为项目命名");
  });

  it("offers recent project IDs as explicit buttons", () => {
    const { actions, calls } = createActions();
    const model = createDisconnectedModel({
      recentProjectIds: ["prj_a", "prj_b"],
    });
    const host = mountInBody(renderConsole(model, actions));
    host
      .querySelector<HTMLButtonElement>('[data-testid="recent-project-prj_b"]')
      ?.click();
    expect(calls.openProject).toEqual([["prj_b"]]);
  });
});