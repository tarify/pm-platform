/**
 * Console shell: connection gate, dark navigation rail, 72px top bar, page
 * routing by the model's hash route, toasts and the single active drawer.
 *
 * `renderConsole` is intentionally a pure DOM projection of the model. The
 * mount replaces the root contents whenever the controller notifies; inputs sync
 * to drafts directly, so typing never depends on this function running again.
 */
import type {
  ConsoleActions,
  ConsoleModel,
  ConsoleSection,
  EntityCollection,
} from "../contracts.js";
import { el } from "../ui/dom.js";
import {
  brandLockup,
  button,
  conflictBanner,
  issueBanner,
  pageSkeleton,
  toast,
} from "../ui/components.js";
import { icon as iconSvg } from "../ui/icons.js";
import { formatDate, initials as initialsOf, padCount, shortId } from "../ui/format.js";
import { restoreFocusAfterRender } from "../ui/drawer.js";
import { renderWelcome } from "./welcome.js";
import { renderOverview } from "./overview.js";
import { renderBriefs } from "./briefs.js";
import { renderItems } from "./items.js";
import { renderMilestones } from "./milestones.js";
import { renderReleases } from "./releases.js";
import { renderDialog } from "./dialogs.js";
import {
  navigationLink,
  sectionHash,
  type ProjectSection,
} from "./shared.js";

const SECTION_LABELS: Readonly<Record<ProjectSection, string>> = {
  overview: "概览",
  briefs: "简报",
  items: "工作项",
  milestones: "里程碑",
  releases: "发布",
  activity: "活动",
  decisions: "决策",
  members: "成员",
  audit: "审计明细",
  agents: "Agent 接入",
};

const SECTION_ICONS = {
  overview: "overview",
  briefs: "brief",
  items: "items",
  milestones: "milestone",
  releases: "releases",
  activity: "activity",
  decisions: "shield",
  members: "user",
  audit: "shield",
  agents: "link",
} as const;

function normalisedSection(section: ConsoleSection): ProjectSection {
  return section === "welcome" ||
    section === "admin" ||
    section === "agent-authorize"
    ? "overview"
    : section;
}

function countFor(
  collection: EntityCollection<unknown>,
): { readonly label: string; readonly aria: string } {
  const count = collection.records.length;
  const label = countWithCompletenessText(count, collection.complete);
  return {
    label,
    aria: collection.complete
      ? `${count} 条记录`
      : `至少 ${count} 条记录；列表有上限`,
  };
}

function countWithCompletenessText(count: number, complete: boolean): string {
  const base = padCount(count);
  return complete ? base : `${base}+`;
}

function railCounts(
  model: ConsoleModel,
): Readonly<Record<ProjectSection, string | null>> {
  return {
    overview: null,
    briefs: countFor(model.briefs).label,
    items: countFor(model.items).label,
    milestones: countFor(model.milestones).label,
    releases: countFor(model.releases).label,
    activity: null,
    decisions: countFor(model.decisions).label,
    members: null,
    audit: null,
    agents: null,
  };
}

function renderRail(
  model: ConsoleModel,
  actions: ConsoleActions,
  projectId: string,
  section: ProjectSection,
): HTMLElement {
  const counts = railCounts(model);
  const sections: readonly ProjectSection[] = [
    "overview",
    "briefs",
    "items",
    "milestones",
    "releases",
    "activity",
  ];

  const nav = el(
    "nav",
    { class: "rail__nav", attrs: { "aria-label": "项目栏目" } },
    el("p", { class: "rail__label", text: "项目" }),
    el(
      "ul",
      { class: "rail__list" },
      ...sections.map((itemSection) => {
        const active = itemSection === section;
        const count = counts[itemSection];
        const collection =
          itemSection === "briefs"
            ? model.briefs
            : itemSection === "items"
              ? model.items
              : itemSection === "milestones"
                ? model.milestones
                : itemSection === "releases"
                  ? model.releases
                  : null;
        const countAria = collection === null ? "" : `，${countFor(collection).aria}`;
        const link = navigationLink(
          sectionHash(projectId, itemSection),
          actions,
          {
            class: active ? "rail-link is-active" : "rail-link",
            testId: `nav-${itemSection}`,
            ariaCurrent: active ? "page" : undefined,
            ariaLabel: `${SECTION_LABELS[itemSection]}${countAria}`,
            title: SECTION_LABELS[itemSection],
          },
          el(
            "span",
            { class: "rail-link__icon", attrs: { "aria-hidden": "true" } },
            iconSvg(SECTION_ICONS[itemSection], { size: 18 }),
          ),
          el("span", { class: "rail-link__label", text: SECTION_LABELS[itemSection] }),
          count === null
            ? null
            : el("span", {
                class: "rail-link__count mono",
                text: count,
                attrs: { "aria-hidden": "true" },
              }),
        );
        return el("li", {}, link);
      }),
    ),
  );

  const disconnect = button({
    label: "断开连接",
    variant: "quiet",
    size: "sm",
    icon: "logout",
    className: "rail__disconnect",
    testId: "disconnect",
    ariaLabel: "断开与 API 的连接",
    title: "断开与 API 的连接",
    onClick: () => {
      actions.disconnect();
    },
  });

  return el(
    "aside",
    { class: "rail", attrs: { "aria-label": "工作区" } },
    el("div", { class: "rail__brand" }, brandLockup()),
    nav,
    el(
      "div",
      { class: "rail__foot" },
      el("p", { class: "rail__label", text: "本地工作区" }),
      el(
        "p",
        { class: "rail__status" },
        el("span", {
          class: "status-dot status-dot--teal",
          attrs: { "aria-hidden": "true" },
        }),
        el("span", { text: "API 已连接" }),
      ),
      el("p", { class: "rail__version mono", text: "v1 · 私有实验版" }),
      disconnect,
      el("p", {
        class: "rail__session",
        text: "令牌仅存于内存 · 仅限本次会话",
      }),
    ),
  );
}

function renderTopbar(
  model: ConsoleModel,
  actions: ConsoleActions,
  section: ProjectSection,
): HTMLElement {
  const project = model.snapshot?.project;
  const projectName = project?.name ?? "正在加载项目";
  const revision = model.snapshot?.revision;
  const refreshBusy = model.busy !== null;

  const revisionChip = el(
    "span",
    {
      class: "revision-chip",
      testId: "project-revision",
      attrs: {
        "aria-label":
          revision === undefined
            ? "项目修订不可用"
            : `项目修订 ${revision}`,
      },
    },
    el("span", { class: "revision-chip__label", text: "修订" }),
    el("span", {
      class: "revision-chip__value mono",
      text: revision === undefined ? "—" : String(revision),
    }),
  );

  const refresh = button({
    label: "刷新项目",
    icon: "refresh",
    iconOnly: true,
    variant: "ghost",
    size: "sm",
    className: "topbar__refresh",
    testId: "global-refresh",
    disabled: refreshBusy,
    onClick: () => {
      void actions.refresh();
    },
  });

  return el(
    "header",
    { class: "topbar" },
    el(
      "div",
      { class: "topbar__identity" },
      el(
        "p",
        { class: "topbar__crumb" },
        el("span", { class: "topbar__crumb-root", text: "项目" }),
        el("span", { class: "topbar__crumb-sep", attrs: { "aria-hidden": "true" }, text: "/" }),
        el("span", {
          class: "topbar__project",
          text: projectName,
          testId: "project-title",
        }),
        el("span", { class: "topbar__crumb-sep", attrs: { "aria-hidden": "true" }, text: "/" }),
        el("span", { class: "topbar__section", text: SECTION_LABELS[section] }),
      ),
      el("p", {
        class: "topbar__objective",
        text: project?.objective ?? "尚未记录项目目标。",
      }),
    ),
    el(
      "div",
      { class: "topbar__tools" },
      revisionChip,
      refresh,
      el(
        "span",
        {
          class: "avatar",
          attrs: { "aria-hidden": "true", title: projectName },
          text: initialsOf(projectName),
        },
      ),
    ),
  );
}

export function renderGlobalFeedback(
  model: ConsoleModel,
  actions: ConsoleActions,
): HTMLElement[] {
  if (model.dialog !== null) {
    return [];
  }
  const items: HTMLElement[] = [];
  if (model.conflict !== null) {
    items.push(
      conflictBanner(model.conflict, () => {
        void actions.refreshKeepDraft();
      }),
    );
  }
  if (model.issue !== null) {
    items.push(
      issueBanner(model.issue, {
        testId: "form-error",
        retryAvailable: model.retryAvailable,
        onRetry: () => {
          void actions.retryMutation();
        },
      }),
    );
  }
  return items;
}

function renderLoadingPage(model: ConsoleModel, actions: ConsoleActions): HTMLElement {
  if (model.phase === "error") {
    const retry = button({
      label: "重新加载项目",
      variant: "primary",
      icon: "refresh",
      testId: "retry-project",
      disabled: model.busy !== null,
      onClick: () => {
        void actions.refresh();
      },
    });
    return el(
      "div",
      { class: "page page--state" },
      el(
        "div",
        { class: "state-panel" },
        el(
          "span",
          { class: "state-panel__icon", attrs: { "aria-hidden": "true" } },
          iconSvg("alert", { size: 22 }),
        ),
        el("h1", { class: "state-panel__title", text: "无法加载项目。" }),
        el("p", {
          class: "state-panel__body",
          text:
            "会话仍然保持连接。请重试读取，或断开连接返回欢迎页。",
        }),
        model.issue === null
          ? null
          : issueBanner(model.issue, {
              testId: "form-error",
              retryAvailable: model.retryAvailable,
              onRetry: () => {
                void actions.retryMutation();
              },
            }),
        el(
          "div",
          { class: "state-panel__actions" },
          retry,
          button({
            label: "断开连接",
            variant: "secondary",
            icon: "logout",
            onClick: () => {
              actions.disconnect();
            },
          }),
        ),
      ),
    );
  }
  return el("div", { class: "page page--loading" }, pageSkeleton());
}

export function renderPage(model: ConsoleModel, actions: ConsoleActions): HTMLElement {
  if (model.snapshot === null) {
    return renderLoadingPage(model, actions);
  }
  switch (normalisedSection(model.route.section)) {
    case "overview":
      return renderOverview(model, actions);
    case "briefs":
      return renderBriefs(model, actions);
    case "items":
      return renderItems(model, actions);
    case "milestones":
      return renderMilestones(model, actions);
    case "releases":
      return renderReleases(model, actions);
    default:
      // 活动、决策 and 成员 are React views now (I033); the legacy DOM path only
      // ever renders the loading/error page for them.
      return renderOverview(model, actions);
  }
}

/**
 * Main workspace column without the shell chrome. The React shell mounts this
 * through a DOM slot while a view has not been migrated yet.
 */
export function renderWorkspaceMain(
  model: ConsoleModel,
  actions: ConsoleActions,
): HTMLElement {
  const projectId = model.projectId ?? "";
  const feedback =
    model.snapshot === null ? [] : renderGlobalFeedback(model, actions);

  return el(
    "main",
    {
      class: "workspace",
      attrs: {
        id: "workspace",
        tabindex: -1,
        "data-focus-fallback": "true",
      },
    },
    el(
      "div",
      { class: "workspace__inner" },
      feedback.length === 0
        ? null
        : el("div", { class: "workspace__feedback" }, ...feedback),
      renderPage(model, actions),
      el(
        "footer",
        { class: "workspace__foot" },
        el("span", {
          text: `${model.snapshot?.project.name ?? "项目"} · ${
            model.snapshot === null
              ? "加载中"
              : `更新于 ${formatDate(model.snapshot.project.updatedAt)}`
          }`,
        }),
        el("span", {
          class: "mono",
          text: `项目 ${shortId(projectId, 12, 4)}`,
        }),
      ),
    ),
  );
}

/**
 * Dialog drawer and toast region. They stay outside the shell columns so their
 * fixed positioning is unaffected by the surrounding layout.
 */
export function renderWorkspaceOverlays(
  model: ConsoleModel,
  actions: ConsoleActions,
): { readonly element: HTMLElement; readonly hasDialog: boolean } {
  const container = el("div", { class: "console-overlays" });
  const dialog =
    model.dialog !== null && model.connected && model.projectId !== null
      ? renderDialog(model, actions)
      : null;
  if (dialog !== null) {
    container.append(dialog);
  }
  container.append(renderToastRegion(model, actions));
  return { element: container, hasDialog: dialog !== null };
}

function renderShell(model: ConsoleModel, actions: ConsoleActions): HTMLElement {
  const projectId = model.projectId ?? "";
  const section = normalisedSection(model.route.section);

  return el(
    "div",
    { class: "app", testId: "app-shell" },
    renderRail(model, actions, projectId, section),
    el(
      "div",
      { class: "main" },
      renderTopbar(model, actions, section),
      renderWorkspaceMain(model, actions),
    ),
  );
}

function renderToastRegion(
  model: ConsoleModel,
  actions: ConsoleActions,
): HTMLElement {
  const region = el("div", {
    class: "toast-region",
    testId: "toast-region",
    attrs: {
      role: "status",
      "aria-live": "polite",
      "aria-atomic": "true",
    },
  });
  if (model.notice !== null) {
    region.append(
      toast(model.notice, () => {
        actions.dismissFeedback();
      }),
    );
  }
  return region;
}

export function renderConsole(
  model: Readonly<ConsoleModel>,
  actions: ConsoleActions,
): HTMLElement {
  const writable = model as ConsoleModel;
  const root = el("div", { class: "console-root", attrs: { lang: "zh-CN" } });
  const showWelcome = !model.connected || model.projectId === null;

  if (showWelcome) {
    root.append(renderWelcome(writable, actions));
  } else {
    root.append(renderShell(writable, actions));
  }

  const overlays = renderWorkspaceOverlays(writable, actions);
  root.append(overlays.element);
  restoreFocusAfterRender(root, overlays.hasDialog);
  return root;
}
