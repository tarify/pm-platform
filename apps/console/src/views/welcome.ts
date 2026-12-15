/**
 * Welcome / connection surface. The bearer token is read from the password
 * input exactly once on submit, handed to `actions.connect` and immediately
 * cleared from the DOM. It is never put in a draft, attribute or URL.
 */
import type { ConsoleActions, ConsoleModel } from "../contracts.js";
import { el } from "../ui/dom.js";
import {
  banner,
  brandLockup,
  button,
  field,
  inputControl,
  issueBanner,
  spinner,
} from "../ui/components.js";
import { icon } from "../ui/icons.js";
import { shortId } from "../ui/format.js";

function welcomeThread(): HTMLElement {
  const stages = [
    { index: "01", label: "简报", icon: "brief" },
    { index: "02", label: "工作项", icon: "items" },
    { index: "03", label: "里程碑", icon: "milestone" },
    { index: "04", label: "发布", icon: "releases" },
  ] as const;
  return el(
    "div",
    { class: "welcome-thread", attrs: { "aria-hidden": "true" } },
    el("span", { class: "welcome-thread__rail" }),
    ...stages.map((stage, index) =>
      el(
        "div",
        {
          class:
            index === 0
              ? "welcome-thread__stage welcome-thread__stage--first"
              : "welcome-thread__stage",
        },
        el(
          "span",
          { class: "welcome-thread__node" },
          icon(stage.icon, { size: 15 }),
        ),
        el("span", { class: "welcome-thread__index", text: stage.index }),
        el("span", { class: "welcome-thread__label", text: stage.label }),
      ),
    ),
  );
}

function sectionHeading(index: string, title: string, description: string): HTMLElement {
  return el(
    "header",
    { class: "welcome-section__head" },
    el("span", { class: "welcome-section__index mono", text: index }),
    el(
      "div",
      {},
      el("h2", { class: "welcome-section__title", text: title }),
      el("p", { class: "welcome-section__copy", text: description }),
    ),
  );
}

export function renderWelcome(
  model: ConsoleModel,
  actions: ConsoleActions,
): HTMLElement {
  const busy = model.busy !== null;
  const connecting = model.phase === "connecting";
  const disabled = busy || connecting;

  const brandPanel = el(
    "section",
    { class: "welcome__brand", attrs: { "aria-label": "PM Atelier" } },
    brandLockup(),
    el(
      "div",
      { class: "welcome__pitch" },
      el("p", { class: "eyebrow eyebrow--light", text: "私有 / 实验性" }),
      el("h1", {
        class: "welcome__title",
        text: "从最初的想法，到一次审慎的发布。",
        attrs: { id: "welcome-title" },
      }),
      el("p", {
        class: "welcome__lede",
        text: "为项目的完整弧线而设的安静指挥中心——原始想法、正在推进的工作、里程碑与发布切片。",
      }),
    ),
    welcomeThread(),
    el(
      "div",
      { class: "welcome__meta" },
      el(
        "p",
        { class: "welcome__meta-line" },
        icon("shield", { size: 14 }),
        el("span", { text: "原生 DOM · 无遥测 · 无远程资源" }),
      ),
      el("p", { class: "welcome__version mono", text: "v1 · 私有实验版" }),
    ),
  );

  const statusRow = el(
    "div",
    { class: "welcome__status" },
    el("span", {
      class: connecting
        ? "status-dot status-dot--violet"
        : model.connected
          ? "status-dot status-dot--teal"
          : "status-dot status-dot--muted",
      attrs: { "aria-hidden": "true" },
    }),
    el("span", {
      class: "welcome__status-label",
      text: connecting
        ? "正在连接…"
        : model.connected
          ? "API 已连接 · 请选择项目"
          : "本地会话 · 未连接",
    }),
    connecting ? spinner() : null,
  );

  const statusIssue =
    model.issue !== null
      ? issueBanner(model.issue, {
          testId: "form-error",
          retryAvailable: model.retryAvailable,
          onRetry: () => {
            void actions.retryMutation();
          },
        })
      : model.phase === "error"
        ? banner({
            tone: "coral",
            icon: "alert",
            title: "无法访问 API。",
            message:
              "请检查 API 基础地址和访问令牌后重试。令牌不会被存储。",
            testId: "form-error",
            role: "alert",
          })
        : null;

  /* ---------------------------------------------------------------- connect */
  const baseField = field(
    {
      id: "api-base-url-field",
      label: "API 基础地址",
      hint: "PM API 的 http(s) 绝对源地址，例如 http://127.0.0.1:3000。",
      required: true,
    },
    inputControl({
      id: "api-base-url",
      type: "url",
      value: model.apiBaseUrl,
      placeholder: "http://127.0.0.1:3000",
      autocomplete: "off",
      spellcheck: false,
      testId: "api-base-url",
      disabled,
      inputMode: "url",
      onInput: () => {
        baseField.setError(null);
      },
    }),
  );

  const tokenField = field(
    {
      id: "access-token-field",
      label: "访问令牌",
      hint: "仅保存在本标签页的内存中；提交后立即从表单清除。",
      required: true,
    },
    inputControl({
      id: "access-token",
      type: "password",
      autocomplete: "off",
      spellcheck: false,
      testId: "access-token",
      disabled,
      onInput: () => {
        tokenField.setError(null);
      },
    }),
  );

  const connectForm = el(
    "form",
    { class: "welcome-form", testId: "connect-form", attrs: { novalidate: "true" } },
    baseField.root,
    tokenField.root,
    el(
      "div",
      { class: "welcome-form__actions" },
      button({
        label: connecting ? "正在连接…" : "连接",
        type: "submit",
        variant: "primary",
        icon: connecting ? "refresh" : "link",
        testId: "connect-submit",
        disabled,
      }),
    ),
  );

  connectForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (disabled) {
      return;
    }
    const baseUrl = (baseField.control as HTMLInputElement).value.trim();
    const tokenInput = tokenField.control as HTMLInputElement;
    const token = tokenInput.value;
    if (baseUrl.length === 0) {
      baseField.setError("请输入 API 基础地址。");
      baseField.control.focus();
      return;
    }
    if (token.length === 0) {
      tokenField.setError("请输入本次会话的访问令牌。");
      tokenField.control.focus();
      return;
    }
    // The token leaves the DOM before the async call can re-render anything.
    tokenInput.value = "";
    void actions.connect({ apiBaseUrl: baseUrl, token });
  });

  /* ------------------------------------------------------------------ open */
  const projectIdField = field(
    {
      id: "project-id-field",
      label: "项目 ID",
      hint: "稳定的项目标识，可以安全地写入书签；令牌则不可以。",
    },
    inputControl({
      id: "project-id",
      type: "text",
      placeholder: "prj_…",
      autocomplete: "off",
      spellcheck: false,
      testId: "project-id",
      disabled,
      inputMode: "text",
      onInput: () => {
        projectIdField.setError(null);
      },
    }),
  );

  const openButton = button({
    label: "打开项目",
    variant: "secondary",
    icon: "arrowRight",
    testId: "project-open",
    disabled,
    onClick: () => {
      openProject();
    },
  });

  function openProject(): void {
    if (disabled) {
      return;
    }
    const input = projectIdField.control as HTMLInputElement;
    const projectId = input.value.trim();
    if (projectId.length === 0) {
      projectIdField.setError("请输入要打开的项目 ID。");
      input.focus();
      return;
    }
    void actions.openProject(projectId);
  }

  const projectInput = projectIdField.control as HTMLInputElement;
  projectInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      openProject();
    }
  });

  const openSection = el(
    "section",
    { class: "welcome-section" },
    sectionHeading(
      "02",
      "打开项目",
      "使用稳定的项目 ID。最近使用过的 ID 会保存在本地；凭据永远不会。",
    ),
    el(
      "div",
      { class: "welcome-form" },
      projectIdField.root,
      el("div", { class: "welcome-form__actions" }, openButton),
    ),
  );

  if (model.recentProjectIds.length > 0) {
    openSection.append(
      el(
        "div",
        { class: "recent-projects" },
        el("p", { class: "recent-projects__label", text: "最近项目" }),
        el(
          "div",
          { class: "recent-projects__list" },
          ...model.recentProjectIds.map((projectId) =>
            button({
              label: shortId(projectId, 10, 4),
              variant: "ghost",
              size: "sm",
              className: "recent-project",
              title: projectId,
              testId: `recent-project-${projectId}`,
              disabled,
              onClick: () => {
                void actions.openProject(projectId);
              },
            }),
          ),
        ),
      ),
    );
  }

  /* --------------------------------------------------------------- bootstrap */
  const nameField = field(
    {
      id: "project-name-field",
      label: "项目名称",
      hint: "演示用的初始化会创建一个由本次会话拥有的私有项目。",
      required: true,
    },
    inputControl({
      id: "project-name",
      type: "text",
      placeholder: "例如：交付工坊",
      autocomplete: "off",
      testId: "project-name",
      disabled,
      onInput: () => {
        nameField.setError(null);
      },
    }),
  );

  const objectiveField = field(
    {
      id: "project-objective-field",
      label: "目标",
      hint: "用一句话描述目标。可选。",
    },
    inputControl({
      id: "project-objective",
      type: "text",
      placeholder: "交付一套审慎的项目流程。",
      autocomplete: "off",
      testId: "project-objective",
      disabled,
    }),
  );

  const bootstrapForm = el(
    "form",
    {
      class: "welcome-form",
      testId: "bootstrap-form",
      attrs: { novalidate: "true" },
    },
    nameField.root,
    objectiveField.root,
    el(
      "div",
      { class: "welcome-form__actions" },
      button({
        label: "创建项目",
        type: "submit",
        variant: "secondary",
        icon: "plus",
        testId: "project-bootstrap",
        disabled,
      }),
    ),
  );

  bootstrapForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (disabled) {
      return;
    }
    const name = (nameField.control as HTMLInputElement).value.trim();
    const objective = (objectiveField.control as HTMLInputElement).value.trim();
    if (name.length === 0) {
      nameField.setError("请为项目命名。");
      nameField.control.focus();
      return;
    }
    void actions.bootstrapProject({ name, objective });
  });

  const bootstrapSection = el(
    "section",
    { class: "welcome-section" },
    sectionHeading(
      "03",
      "初始化项目",
      "还没有项目 ID 时，可以创建一个私有实验项目。",
    ),
    bootstrapForm,
  );

  const panel = el(
    "section",
    { class: "welcome__panel", attrs: { "aria-labelledby": "welcome-connect-title" } },
    el(
      "div",
      { class: "welcome-card" },
      el(
        "header",
        { class: "welcome-card__head" },
        el("p", { class: "eyebrow", text: "会话" }),
        el("h2", {
          class: "welcome-card__title",
          text: "进入你的工作区。",
          attrs: { id: "welcome-connect-title" },
        }),
        el("p", {
          class: "welcome-card__copy",
          text: "将此标签页连接到私有 PM API。持有者令牌仅保存在内存中。",
        }),
        statusRow,
      ),
      statusIssue,
      el(
        "section",
        { class: "welcome-section" },
        sectionHeading(
          "01",
          "连接",
          "SDK 只把令牌发送到 API 源；控制台本身从不直接发起请求。",
        ),
        connectForm,
      ),
      openSection,
      bootstrapSection,
      el(
        "p",
        { class: "welcome-card__fineprint" },
        icon("lock", { size: 13 }),
        el("span", {
          text: "令牌仅存于内存 · 绝不写入 localStorage、URL 或审计视图。",
        }),
      ),
    ),
  );

  const root = el(
    "div",
    { class: "welcome", attrs: { lang: "zh-CN" } },
    brandPanel,
    el("main", { class: "welcome__main" }, panel),
  );
  return root;
}