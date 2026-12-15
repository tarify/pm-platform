/**
 * All dialogs and their form wiring. Inputs sync to controller drafts on every
 * keystroke and never depend on a re-render. Submissions are optimistic only in
 * the sense that they hand intent to `ConsoleActions`; the server remains the
 * authority and errors keep the drawer and draft intact.
 */
import type {
  ConsoleActions,
  ConsoleModel,
  ReleaseItemDecision,
} from "../contracts.js";
import { emptyDrafts } from "../contracts.js";
import type {
  ApiBrief,
  ApiItem,
  ApiMilestone,
  ApiRelease,
} from "@pm-platform/sdk";
import { attrText } from "../ui/attr.js";
import { el, clear } from "../ui/dom.js";
import {
  banner,
  button,
  emptyState,
  field,
  inputControl,
  selectControl,
  stableId,
  statusChip,
  statusLabel,
  textareaControl,
  type FieldHandle,
} from "../ui/components.js";
import { dispositionLabel, kindLabel, priorityLabel } from "../ui/labels.js";
import { isSemVerLike, linesOf, shortId } from "../ui/format.js";
import { renderDrawer } from "../ui/drawer.js";
import {
  dataOf,
  findItem,
  findMilestone,
  sortMilestones,
} from "./shared.js";
import { evaluateReleaseChecks } from "../app/views/release-checks.js";
import { releaseItemPartition } from "../app/views/release-partition.js";

const ITEM_KIND_OPTIONS = [
  { value: "feature", label: kindLabel("feature") },
  { value: "task", label: kindLabel("task") },
  { value: "bug", label: kindLabel("bug") },
  { value: "chore", label: kindLabel("chore") },
  { value: "epic", label: kindLabel("epic") },
] as const;

const ITEM_PRIORITY_OPTIONS = [
  { value: "low", label: priorityLabel("low") },
  { value: "medium", label: priorityLabel("medium") },
  { value: "high", label: priorityLabel("high") },
  { value: "urgent", label: priorityLabel("urgent") },
] as const;

interface DirtyState {
  mark(): void;
  isDirty(): boolean;
}

function dirtyState(initial: boolean): DirtyState {
  let dirty = initial;
  return {
    mark: () => {
      dirty = true;
    },
    isDirty: () => dirty,
  };
}

interface LocalAlert {
  readonly root: HTMLElement;
  show(message: string): void;
  hide(): void;
}

function localAlert(testId = "form-validation"): LocalAlert {
  const root = el("div", {
    class: "form-alert",
    attrs: { role: "alert" },
  });
  root.hidden = true;
  return {
    root,
    show: (message: string) => {
      root.textContent = message;
      root.hidden = false;
      // Only expose the stable selector while the alert is actually shown.
      // This keeps `queryTestId("form-error")` an honest success-or-failure
      // signal for E2E helpers that treat any form-error as a rejection.
      root.setAttribute("data-testid", testId);
    },
    hide: () => {
      root.textContent = "";
      root.hidden = true;
      root.removeAttribute("data-testid");
    },
  };
}

/**
 * A form-level summary uses the shared `form-error` anchor unless a server
 * issue banner already owns it in the same drawer.
 */
function clientAlertFor(model: ConsoleModel): LocalAlert {
  return localAlert(model.issue === null ? "form-error" : "form-validation");
}

function drawerFeedback(
  model: ConsoleModel,
  actions: ConsoleActions,
): {
  busy: boolean;
  conflict: ConsoleModel["conflict"];
  issue: ConsoleModel["issue"];
  retryAvailable: boolean;
  onRefreshKeepDraft: () => void;
  onRetry: () => void;
  onClose: () => void;
} {
  return {
    busy: model.busy !== null,
    conflict: model.conflict,
    issue: model.issue,
    retryAvailable: model.retryAvailable,
    onRefreshKeepDraft: () => {
      void actions.refreshKeepDraft();
    },
    onRetry: () => {
      void actions.retryMutation();
    },
    onClose: () => {
      actions.closeDialog();
    },
  };
}

interface FormFooter {
  readonly elements: HTMLElement[];
  readonly submit: HTMLButtonElement;
}

function formActions(
  model: ConsoleModel,
  actions: ConsoleActions,
  options: {
    readonly submitTestId: string;
    readonly submitLabel: string;
    readonly submitDisabled?: boolean | undefined;
    readonly extra?: readonly HTMLElement[] | undefined;
  },
): FormFooter {
  const busy = model.busy !== null;
  const cancel = button({
    label: "取消",
    variant: "secondary",
    testId: "dialog-cancel",
    disabled: busy,
    onClick: () => {
      actions.closeDialog();
    },
  });
  const submit = button({
    label: options.submitLabel,
    variant: "primary",
    icon: "check",
    type: "submit",
    testId: options.submitTestId,
    disabled: busy || options.submitDisabled === true,
  });
  return { elements: [...(options.extra ?? []), cancel, submit], submit };
}

function focusFirst(control: HTMLElement): void {
  control.setAttribute("data-autofocus", "true");
}

/* -------------------------------------------------------------------------- */
/* Brief create                                                               */
/* -------------------------------------------------------------------------- */

function renderBriefCreate(
  model: ConsoleModel,
  actions: ConsoleActions,
): HTMLElement {
  const draft = model.drafts.brief;
  const dirty = dirtyState(
    draft.title.trim().length > 0 ||
      draft.statement.trim().length > 0 ||
      draft.summary.trim().length > 0,
  );
  const busy = model.busy !== null;
  const clientError = clientAlertFor(model);

  const titleField = field(
    { id: "brief-title", label: "标题", required: true },
    inputControl({
      id: "brief-title",
      value: draft.title,
      testId: "brief-title",
      disabled: busy || undefined,
      onInput: (value) => {
        dirty.mark();
        titleField.setError(null);
        actions.updateDraft("brief", { title: value });
      },
    }),
  );
  focusFirst(titleField.control);

  const statementField = field(
    {
      id: "brief-statement",
      label: "陈述",
      hint: "按原话存储。请照着对方的原话写。",
      required: true,
    },
    textareaControl({
      id: "brief-statement",
      value: draft.statement,
      rows: 5,
      testId: "brief-statement",
      disabled: busy || undefined,
      onInput: (value) => {
        dirty.mark();
        statementField.setError(null);
        actions.updateDraft("brief", { statement: value });
      },
    }),
  );

  const summaryField = field(
    {
      id: "brief-summary",
      label: "摘要",
      hint: "可选。对陈述的一段更简短、已塑形的解读。",
    },
    textareaControl({
      id: "brief-summary",
      value: draft.summary,
      rows: 3,
      testId: "brief-summary",
      disabled: busy || undefined,
      onInput: (value) => {
        dirty.mark();
        actions.updateDraft("brief", { summary: value });
      },
    }),
  );

  return renderDrawer({
    eyebrow: "新建前置资产",
    title: "给这个想法一个清晰的起点。",
    description:
      "先记下原话。之后可以再把它塑形成工作项和里程碑。",
    testId: "brief-dialog",
    formTestId: "brief-form",
    onSubmit: () => {
      clientError.hide();
      const title = (titleField.control as HTMLInputElement).value.trim();
      const statement = (statementField.control as HTMLTextAreaElement).value;
      let valid = true;
      if (title.length === 0) {
        titleField.setError("前置资产需要标题。");
        valid = false;
      }
      if (statement.trim().length === 0) {
        statementField.setError("必须填写原话陈述。");
        valid = false;
      }
      if (!valid) {
        clientError.show("请检查标题和陈述，然后重试。");
        (title.length === 0 ? titleField.control : statementField.control).focus();
        return;
      }
      void actions.submitBrief();
    },
    dirty: () => dirty.isDirty(),
    ...drawerFeedback(model, actions),
    busy,
    footerNote: "陈述按原话存储。发生冲突时，这里的每个字段都会保留。",
    actions: formActions(model, actions, {
      submitTestId: "brief-submit",
      submitLabel: "记录前置资产",
    }).elements,
    children: [
      clientError.root,
      titleField.root,
      statementField.root,
      summaryField.root,
      stableId(draft.id),
    ],
  });
}

/* -------------------------------------------------------------------------- */
/* Item create                                                                */
/* -------------------------------------------------------------------------- */

function renderItemCreate(
  model: ConsoleModel,
  actions: ConsoleActions,
): HTMLElement {
  const draft = model.drafts.item;
  const briefs = dataOf(model.briefs);
  const reviewedBriefs = briefs.filter(
    (brief) => brief.status === "shaped" || brief.status === "adopted",
  );
  const selectedBrief = briefs.find(
    (brief) => brief.id === draft.originBriefId,
  );
  const dirty = dirtyState(
    draft.title.trim().length > 0 ||
      draft.objective.trim().length > 0 ||
      draft.acceptanceText.trim().length > 0 ||
      draft.originBriefId.trim().length > 0 ||
      draft.branch.trim().length > 0,
  );
  const busy = model.busy !== null;
  const clientError = clientAlertFor(model);

  const titleField = field(
    { id: "item-title", label: "标题", required: true },
    inputControl({
      id: "item-title",
      value: draft.title,
      testId: "item-title",
      disabled: busy || undefined,
      onInput: (value) => {
        dirty.mark();
        titleField.setError(null);
        actions.updateDraft("item", { title: value });
      },
    }),
  );
  focusFirst(titleField.control);

  const kindField = field(
    { id: "item-kind", label: "类型" },
    selectControl({
      id: "item-kind",
      value: draft.kind,
      items: ITEM_KIND_OPTIONS,
      testId: "item-kind",
      disabled: busy || undefined,
      onChange: (value) => {
        dirty.mark();
        actions.updateDraft("item", {
          kind: value as typeof draft.kind,
        });
      },
    }),
  );

  const briefField = field(
    {
      id: "item-brief",
      label: "所属需求",
      required: true,
      hint:
        reviewedBriefs.length === 0
          ? "还没有已评审需求。先在需求页把前置资产推进到「已成型」或「已采纳」。"
: "工作项必须归属一个已成型或已采纳的需求。",
    },
    selectControl({
      id: "item-brief",
      value: draft.originBriefId,
      items: [
        ...reviewedBriefs.map((brief) => ({
          value: brief.id,
          label: `${brief.title} · ${statusLabel(brief.status)}`,
        })),
        ...(selectedBrief !== undefined &&
        !reviewedBriefs.includes(selectedBrief)
          ? [
              {
                value: selectedBrief.id,
                label: `${selectedBrief.title} · ${statusLabel(selectedBrief.status)}（不可用）`,
              },
            ]
          : []),
      ],
      placeholder: "请选择已评审需求",
      testId: "item-brief",
      disabled: busy || undefined,
      onChange: (value) => {
        dirty.mark();
        briefField.setError(null);
        actions.updateDraft("item", { originBriefId: value });
      },
    }),
  );

  const priorityField = field(
    { id: "item-priority", label: "优先级" },
    selectControl({
      id: "item-priority",
      value: draft.priority,
      items: ITEM_PRIORITY_OPTIONS,
      testId: "item-priority",
      disabled: busy || undefined,
      onChange: (value) => {
        dirty.mark();
        actions.updateDraft("item", {
          priority: value as typeof draft.priority,
        });
      },
    }),
  );

  const objectiveField = field(
    {
      id: "item-objective",
      label: "目标",
      hint: "可选。这个工作项完成时必须成立什么？",
    },
    textareaControl({
      id: "item-objective",
      value: draft.objective,
      rows: 3,
      testId: "item-objective",
      disabled: busy || undefined,
      onInput: (value) => {
        dirty.mark();
        actions.updateDraft("item", { objective: value });
      },
    }),
  );

  const branchField = field(
    {
      id: "item-branch",
      label: "分支",
      hint: "可选坐标，不隔离数据。例如 feature/item-filter。",
    },
    inputControl({
      id: "item-branch",
      value: draft.branch,
      testId: "item-branch",
      disabled: busy || undefined,
      onInput: (value) => {
        dirty.mark();
        actions.updateDraft("item", { branch: value });
      },
    }),
  );

  const acceptanceField = field(
    {
      id: "item-acceptance",
      label: "验收标准",
      hint: "每行一条标准。稳定 ID 由控制器生成。",
    },
    textareaControl({
      id: "item-acceptance",
      value: draft.acceptanceText,
      rows: 4,
      testId: "item-acceptance",
      disabled: busy || undefined,
      onInput: (value) => {
        dirty.mark();
        actions.updateDraft("item", { acceptanceText: value });
      },
    }),
  );

  return renderDrawer({
    eyebrow: "新建工作项",
    title: "定义一件连贯的工作。",
    description:
      "让工作项小到可以完成，明确到可以验证。",
    testId: "item-dialog",
    formTestId: "item-form",
    onSubmit: () => {
      clientError.hide();
      const title = (titleField.control as HTMLInputElement).value.trim();
      if (title.length === 0) {
        titleField.setError("工作项需要标题。");
        clientError.show("创建前请检查标题。");
        titleField.control.focus();
        return;
      }
      const briefId = (briefField.control as HTMLSelectElement).value.trim();
      if (briefId.length === 0) {
        briefField.setError("请选择一个已评审需求。");
        clientError.show("创建工作项前请选择所属需求。");
        briefField.control.focus();
        return;
      }
      void actions.submitItem();
    },
    dirty: () => dirty.isDirty(),
    ...drawerFeedback(model, actions),
    busy,
    footerNote:
      "验收标准行会进入控制器草稿；只有服务端才会真正提交。",
    actions: formActions(model, actions, {
      submitTestId: "item-submit",
      submitLabel: "创建工作项",
    }).elements,
    children: [
      clientError.root,
      el("div", { class: "field-row" }, titleField.root, kindField.root),
      briefField.root,
      priorityField.root,
      branchField.root,
      objectiveField.root,
      acceptanceField.root,
      stableId(draft.id),
    ],
  });
}

/* -------------------------------------------------------------------------- */
/* Milestone create                                                           */
/* -------------------------------------------------------------------------- */

function renderMilestoneCreate(
  model: ConsoleModel,
  actions: ConsoleActions,
): HTMLElement {
  const draft = model.drafts.milestone;
  const dirty = dirtyState(
    draft.name.trim().length > 0 ||
      draft.objective.trim().length > 0 ||
      draft.targetDate.length > 0,
  );
  const busy = model.busy !== null;
  const clientError = clientAlertFor(model);

  const nameField = field(
    { id: "milestone-name", label: "名称", required: true },
    inputControl({
      id: "milestone-name",
      value: draft.name,
      testId: "milestone-name",
      disabled: busy || undefined,
      onInput: (value) => {
        dirty.mark();
        nameField.setError(null);
        actions.updateDraft("milestone", { name: value });
      },
    }),
  );
  focusFirst(nameField.control);

  const objectiveField = field(
    {
      id: "milestone-objective",
      label: "目标",
      hint: "可选。用一句话描述这个目的地。",
    },
    textareaControl({
      id: "milestone-objective",
      value: draft.objective,
      rows: 3,
      testId: "milestone-objective",
      disabled: busy || undefined,
      onInput: (value) => {
        dirty.mark();
        actions.updateDraft("milestone", { objective: value });
      },
    }),
  );

  const targetField = field(
    {
      id: "milestone-target-date",
      label: "目标日期",
      hint: "可选。控制器会把此日期转换为 UTC 时间戳。",
    },
    inputControl({
      id: "milestone-target-date",
      type: "date",
      value: draft.targetDate,
      testId: "milestone-target-date",
      disabled: busy || undefined,
      onInput: (value) => {
        dirty.mark();
        actions.updateDraft("milestone", { targetDate: value });
      },
    }),
  );

  return renderDrawer({
    eyebrow: "新建里程碑",
    title: "规划下一个目的地。",
    description:
      "里程碑是一条地平线，不是一个容器。等它存在后再挂上工作。",
    testId: "milestone-dialog",
    formTestId: "milestone-form",
    onSubmit: () => {
      clientError.hide();
      const name = (nameField.control as HTMLInputElement).value.trim();
      if (name.length === 0) {
        nameField.setError("里程碑需要名称。");
        clientError.show("创建前请为里程碑命名。");
        nameField.control.focus();
        return;
      }
      void actions.submitMilestone();
    },
    dirty: () => dirty.isDirty(),
    ...drawerFeedback(model, actions),
    busy,
    footerNote: "目标日期由控制器按 UTC 解释。",
    actions: formActions(model, actions, {
      submitTestId: "milestone-submit",
      submitLabel: "创建里程碑",
    }).elements,
    children: [
      clientError.root,
      nameField.root,
      objectiveField.root,
      targetField.root,
      stableId(draft.id),
    ],
  });
}

/* -------------------------------------------------------------------------- */
/* Milestone cancel                                                           */
/* -------------------------------------------------------------------------- */

function renderMilestoneCancel(
  model: ConsoleModel,
  actions: ConsoleActions,
  milestoneId: string,
): HTMLElement {
  const milestone = findMilestone(model, milestoneId);
  const busy = model.busy !== null;
  const cancellable = milestone !== null && milestone.status === "open";
  return renderDrawer({
    eyebrow: "取消里程碑",
    title:
      milestone === null ? "找不到里程碑" : `取消「${milestone.name}」？`,
    description:
      "取消只改变里程碑的状态：它不再属于开放路线，已发布或已取消的里程碑不能再次取消。",
    testId: "milestone-cancel-dialog",
    formTestId: "milestone-cancel-form",
    onSubmit: () => {
      if (milestone !== null) {
        void actions.cancelMilestone(milestone.id);
      }
    },
    dirty: () => false,
    ...drawerFeedback(model, actions),
    busy,
    footerNote: "取消不会删除任何工作项，历史与来源资产仍会保留。",
    actions: formActions(model, actions, {
      submitTestId: "milestone-cancel-submit",
      submitLabel: "取消里程碑",
      submitDisabled: busy || !cancellable,
    }).elements,
    children: [
      banner({
        tone: "amber",
        icon: "alert",
        title: "取消后无法恢复",
        message:
          "里程碑会保留在历史中，但不能再接收新的发布准备；如需继续推进，请规划新的里程碑。",
        testId: "milestone-cancel-scope-note",
      }),
    ],
  });
}

/* -------------------------------------------------------------------------- */
/* Item completion                                                            */
/* -------------------------------------------------------------------------- */

function renderCompletion(
  model: ConsoleModel,
  actions: ConsoleActions,
  itemId: string,
): HTMLElement {
  const item = findItem(model, itemId);
  const draft = model.drafts.completion;
  const busy = model.busy !== null;
  const dirty = dirtyState(
    draft.evidenceText.trim().length > 0 || draft.duplicateOf.trim().length > 0,
  );
  const clientError = clientAlertFor(model);

  const resolutionField = field(
    { id: "completion-resolution", label: "解决方式", required: true },
    selectControl({
      id: "completion-resolution",
      value: draft.resolution,
      items: [
        { value: "completed", label: statusLabel("completed") },
        { value: "not_required", label: statusLabel("not_required") },
        { value: "duplicate", label: statusLabel("duplicate") },
      ],
      testId: "completion-resolution",
      disabled: busy || undefined,
      onChange: (value) => {
        dirty.mark();
        const resolution = value as typeof draft.resolution;
        actions.updateDraft("completion", { resolution });
        if (resolution !== "duplicate") {
          actions.updateDraft("completion", { duplicateOf: "" });
        }
        duplicateField.control.disabled = resolution !== "duplicate" || busy;
        if (resolution === "duplicate") {
          duplicateField.control.focus();
        }
      },
    }),
  );
  focusFirst(resolutionField.control);

  const evidenceField = field(
    {
      id: "completion-evidence",
      label: "证据引用",
      hint: "每行一条引用。标记为已完成的工作项至少需要一条。",
    },
    textareaControl({
      id: "completion-evidence",
      value: draft.evidenceText,
      rows: 3,
      testId: "completion-evidence",
      disabled: busy || undefined,
      onInput: (value) => {
        dirty.mark();
        evidenceField.setError(null);
        actions.updateDraft("completion", { evidenceText: value });
      },
    }),
  );

  const duplicateField = field(
    {
      id: "completion-duplicate",
      label: "重复于",
      hint: "当解决方式为重复时必填。请使用稳定的工作项 ID。",
    },
    inputControl({
      id: "completion-duplicate",
      value: draft.duplicateOf,
      testId: "completion-duplicate",
      disabled: busy || draft.resolution !== "duplicate",
      onInput: (value) => {
        dirty.mark();
        duplicateField.setError(null);
        actions.updateDraft("completion", { duplicateOf: value });
      },
    }),
  );

  return renderDrawer({
    eyebrow: "完成工作项",
    title:
      item === null
        ? "完成此工作项。"
        : `用证据关闭「${item.title}」。`,
    description:
      "完成是一次服务端状态流转。解决方式和引用随命令一起提交；closedAt 始终由服务端拥有。",
    testId: "completion-dialog",
    formTestId: "completion-form",
    onSubmit: () => {
      clientError.hide();
      const resolution = (resolutionField.control as HTMLSelectElement)
        .value as typeof draft.resolution;
      const evidence = linesOf(
        (evidenceField.control as HTMLTextAreaElement).value,
      );
      const duplicateOf = (
        duplicateField.control as HTMLInputElement
      ).value.trim();
      let valid = true;
      if (resolution === "completed" && evidence.length === 0) {
        evidenceField.setError("解决方式为已完成时，至少需要一条证据引用。");
        valid = false;
      }
      if (resolution === "duplicate" && duplicateOf.length === 0) {
        duplicateField.setError("解决方式为重复时，需要原始工作项 ID。");
        valid = false;
      }
      if (!valid) {
        clientError.show("请检查解决方式详情，然后重试。");
        (resolution === "completed"
          ? evidenceField.control
          : duplicateField.control
        ).focus();
        return;
      }
      if (draft.itemId !== itemId) {
        actions.updateDraft("completion", { itemId });
      }
      void actions.submitCompletion();
    },
    dirty: () => dirty.isDirty(),
    ...drawerFeedback(model, actions),
    busy,
    footerNote: "完成请求被拒绝时，解决方式和证据仍保留在此抽屉中。",
    actions: formActions(model, actions, {
      submitTestId: "completion-submit",
      submitLabel: "完成工作项",
    }).elements,
    children: [
      clientError.root,
      resolutionField.root,
      evidenceField.root,
      duplicateField.root,
    ],
  });
}

/* -------------------------------------------------------------------------- */
/* Item block / unblock                                                       */
/* -------------------------------------------------------------------------- */

function renderBlock(
  model: ConsoleModel,
  actions: ConsoleActions,
  itemId: string,
  blocked: boolean,
): HTMLElement {
  const item = findItem(model, itemId);
  const draft = model.drafts.block;
  const busy = model.busy !== null;
  const dirty = dirtyState(draft.reason.trim().length > 0);
  const clientError = clientAlertFor(model);

  const reasonField = field(
    {
      id: "block-reason",
      label: "阻塞原因",
      hint: blocked
        ? "必填。会随工作项在项目中显示，便于团队解除阻塞。"
        : "清除阻塞时无需填写。",
      required: blocked,
    },
    textareaControl({
      id: "block-reason",
      value: draft.reason,
      rows: 3,
      testId: "block-reason",
      disabled: busy || !blocked,
      onInput: (value) => {
        dirty.mark();
        reasonField.setError(null);
        actions.updateDraft("block", { reason: value });
      },
    }),
  );

  if (blocked) {
    focusFirst(reasonField.control);
  }

  return renderDrawer({
    eyebrow: blocked ? "阻塞工作项" : "解除阻塞",
    title:
      item === null
        ? blocked
          ? "阻塞此工作项。"
          : "解除此工作项的阻塞。"
        : blocked
          ? `阻塞「${item.title}」。`
          : `解除「${item.title}」的阻塞。`,
    description: blocked
      ? "手动阻塞是一次可见的暂停。服务端会检查当前状态是否允许。"
      : "清除阻塞不会移动工作项。依赖和状态保持不变。",
    testId: "block-dialog",
    formTestId: "block-form",
    onSubmit: () => {
      clientError.hide();
      const reason = (reasonField.control as HTMLTextAreaElement).value;
      if (blocked && reason.trim().length === 0) {
        reasonField.setError("必须填写非空的阻塞原因。");
        clientError.show("阻塞需要原因，团队才能据此解除。");
        reasonField.control.focus();
        return;
      }
      actions.updateDraft("block", {
        itemId,
        blocked,
        reason: blocked ? reason : "",
      });
      void actions.submitBlock();
    },
    dirty: () => dirty.isDirty(),
    ...drawerFeedback(model, actions),
    busy,
    footerNote: "只有服务端能判定阻塞或解除阻塞是否有效。",
    actions: formActions(model, actions, {
      submitTestId: "block-submit",
      submitLabel: blocked ? "阻塞工作项" : "解除阻塞",
    }).elements,
    children: [clientError.root, reasonField.root],
  });
}

/* -------------------------------------------------------------------------- */
/* Release prepare                                                            */
/* -------------------------------------------------------------------------- */

interface DecisionRow {
  readonly brief: ApiBrief;
  readonly items: readonly ApiItem[];
  readonly include: HTMLInputElement;
  readonly exclude: HTMLInputElement;
  readonly reasonField: FieldHandle;
}

type DecisionMap = Record<string, ReleaseItemDecision>;

/**
 * Mirrors the controller's fresh release draft without duplicating its value.
 * `emptyDrafts` is part of the frozen console contract.
 */
const RELEASE_BASELINE_VERSION = emptyDrafts(
  () => "release_baseline",
).release.version;

const STABLE_SEMVER = /^(\d+)\.(\d+)\.(\d+)$/u;

interface SemVerParts {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

function stableVersionParts(version: string): SemVerParts | null {
  const match = STABLE_SEMVER.exec(version.trim());
  if (match === null) {
    return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

function compareVersions(left: SemVerParts, right: SemVerParts): number {
  if (left.major !== right.major) {
    return left.major - right.major;
  }
  if (left.minor !== right.minor) {
    return left.minor - right.minor;
  }
  return left.patch - right.patch;
}

/**
 * Suggests the next minor version above the highest stable release, skipping
 * tags that are already taken. The suggestion only fills an untouched default,
 * so a user-entered version is never rewritten.
 */
function suggestNextVersion(releases: readonly ApiRelease[]): string {
  const takenTags = new Set(
    releases
      .filter((release) => release.status !== "discarded")
      .map((release) => release.tag.trim()),
  );
  let highest: SemVerParts | null = null;
  for (const release of releases) {
    const parts = stableVersionParts(release.version);
    if (parts === null) {
      continue;
    }
    if (highest === null || compareVersions(parts, highest) > 0) {
      highest = parts;
    }
  }
  if (highest === null) {
    return "0.1.0";
  }
  let minor = highest.minor + 1;
  let candidate = `${String(highest.major)}.${String(minor)}.0`;
  while (takenTags.has(candidate) || takenTags.has(`v${candidate}`)) {
    minor += 1;
    candidate = `${String(highest.major)}.${String(minor)}.0`;
  }
  return candidate;
}

function initialReleaseVersion(
  draftVersion: string,
  releases: readonly ApiRelease[],
): string {
  if (draftVersion !== RELEASE_BASELINE_VERSION) {
    return draftVersion;
  }
  const takenTags = new Set(
    releases
      .filter((release) => release.status !== "discarded")
      .map((release) => release.tag.trim()),
  );
  return takenTags.has(`v${draftVersion}`)
    ? suggestNextVersion(releases)
    : draftVersion;
}

function createDecisionMap(): DecisionMap {
  // Null-prototype: `__proto__`, `constructor` and `toString` must remain
  // ordinary own keys for item and milestone IDs.
  return Object.create(null) as DecisionMap;
}

function getOwnDecision(
  source: Readonly<DecisionMap>,
  itemId: string,
): ReleaseItemDecision | undefined {
  return Object.prototype.hasOwnProperty.call(source, itemId)
    ? source[itemId]
    : undefined;
}

function copyDecisionMap(source: Readonly<DecisionMap>): DecisionMap {
  const copy = createDecisionMap();
  for (const itemId of Object.keys(source)) {
    const decision = getOwnDecision(source, itemId);
    if (decision !== undefined) {
      copy[itemId] = {
        disposition: decision.disposition,
        reason: decision.reason,
      };
    }
  }
  return copy;
}

function briefItems(
  brief: ApiBrief,
  items: readonly ApiItem[],
): readonly ApiItem[] {
  return items.filter((item) => item.originBriefId === brief.id);
}

function defaultBriefDecision(
  brief: ApiBrief,
  items: readonly ApiItem[],
): ReleaseItemDecision {
  const owned = briefItems(brief, items);
  return {
    disposition:
      owned.length > 0 && owned.every((item) => item.status === "done")
        ? "include"
        : "exclude",
    reason: "",
  };
}

function mergeBriefDecisions(
  briefs: readonly ApiBrief[],
  items: readonly ApiItem[],
  existing: Readonly<DecisionMap>,
  preserve: boolean,
): DecisionMap {
  const decisions = createDecisionMap();
  for (const brief of briefs) {
    const current = getOwnDecision(existing, brief.id);
    const fallback = defaultBriefDecision(brief, items);
    decisions[brief.id] = {
      disposition:
        preserve && current !== undefined
          ? current.disposition
          : fallback.disposition,
      reason: preserve && current !== undefined ? current.reason : "",
    };
  }
  return decisions;
}

function openingMilestoneId(
  openMilestones: readonly ApiMilestone[],
  requestedMilestoneId: string | undefined,
): string {
  const requested = requestedMilestoneId?.trim() ?? "";
  if (
    requested.length > 0 &&
    openMilestones.some((milestone) => milestone.id === requested)
  ) {
    return requested;
  }
  return openMilestones[0]?.id ?? "";
}

/**
 * Derives dirty from the persisted controller draft against the opening
 * baseline. This survives rerenders (conflict/refresh) and intentionally does
 * not treat the controller's automatic done=include / other=exclude
 * dispositions as user edits.
 */
function releaseDraftIsDirty(input: {
  readonly draft: ConsoleModel["drafts"]["release"];
  readonly items: readonly ApiItem[];
  readonly briefs: readonly ApiBrief[];
  readonly baselineMilestoneId: string;
}): boolean {
  const { draft, items, briefs, baselineMilestoneId } = input;
  const draftMilestoneId = draft.milestoneId.trim();
  if (
    draftMilestoneId.length > 0 &&
    draftMilestoneId !== baselineMilestoneId
  ) {
    return true;
  }
  if (draft.version !== RELEASE_BASELINE_VERSION) {
    return true;
  }
  if (draft.tag.length > 0 || draft.notes.length > 0) {
    return true;
  }

  const scopedBriefs = briefs.filter(
    (brief) => brief.milestoneId === baselineMilestoneId,
  );
  const baseline = createDecisionMap();
  for (const brief of scopedBriefs) {
    baseline[brief.id] = defaultBriefDecision(brief, items);
  }
  const effective = mergeBriefDecisions(
    scopedBriefs,
    items,
    draft.briefDecisions,
    true,
  );
  for (const brief of scopedBriefs) {
    const expected = getOwnDecision(baseline, brief.id);
    const actual = getOwnDecision(effective, brief.id);
    if (expected === undefined || actual === undefined) {
      return true;
    }
    if (actual.disposition !== expected.disposition) {
      return true;
    }
    if (actual.reason.length > 0) {
      return true;
    }
  }
  const scopedIds = new Set(scopedBriefs.map((brief) => brief.id));
  for (const briefId of Object.keys(draft.briefDecisions)) {
    if (!scopedIds.has(briefId)) {
      return true;
    }
  }
  return false;
}

function renderReleaseDialog(
  model: ConsoleModel,
  actions: ConsoleActions,
  requestedMilestoneId: string | undefined,
): HTMLElement {
  const draft = model.drafts.release;
  const busy = model.busy !== null;
  const milestones = sortMilestones(dataOf(model.milestones));
  const briefs = dataOf(model.briefs);
  const allReleases = dataOf(model.releases);
  const releaseByMilestone = new Map<string, ApiRelease>();
  const releaseByTag = new Map<string, ApiRelease>();
  for (const release of allReleases) {
    // A discarded slice no longer claims its milestone or tag (release ownership).
    if (release.status === "discarded") {
      continue;
    }
    if (!releaseByMilestone.has(release.milestoneId)) {
      releaseByMilestone.set(release.milestoneId, release);
    }
    releaseByTag.set(release.tag.trim(), release);
  }
  const openMilestones = milestones.filter(
    (milestone) => milestone.status === "open",
  );
  // The controller falls back to the first *eligible* open milestone in load
  // order, not the presentation sort order. Match that for the default
  // selection and the dirty baseline so a freshly opened release is never
  // mistaken for an edit.
  const loadedOpenMilestones = dataOf(model.milestones).filter(
    (milestone) => milestone.status === "open",
  );
  const eligibleMilestones = loadedOpenMilestones.filter(
    (milestone) => !releaseByMilestone.has(milestone.id),
  );
  const eligibleIds = new Set(
    eligibleMilestones.map((milestone) => milestone.id),
  );
  const draftMilestoneId = draft.milestoneId.trim();
  const candidateMilestoneId =
    draftMilestoneId.length > 0
      ? draftMilestoneId
      : (requestedMilestoneId?.trim() ?? "");
  let selectedMilestoneId = eligibleIds.has(candidateMilestoneId)
    ? candidateMilestoneId
    : (eligibleMilestones[0]?.id ?? "");
  const briefsInMilestone = (milestoneId: string): readonly ApiBrief[] =>
    briefs.filter((brief) => brief.milestoneId === milestoneId);
  let decisions = mergeBriefDecisions(
    briefsInMilestone(selectedMilestoneId),
    dataOf(model.items),
    draft.briefDecisions,
    true,
  );
  const decisionCache = new Map<string, DecisionMap>();
  decisionCache.set(selectedMilestoneId, copyDecisionMap(decisions));
  const baselineMilestoneId = openingMilestoneId(
    eligibleMilestones,
    requestedMilestoneId,
  );
  const dirty = dirtyState(
    releaseDraftIsDirty({
      draft,
      items: dataOf(model.items),
      briefs,
      baselineMilestoneId,
    }),
  );
  const itemsIncomplete = model.items.complete === false;
  const milestonesIncomplete = model.milestones.complete === false;
  const releasesIncomplete = model.releases.complete === false;
  const incomplete =
    itemsIncomplete || milestonesIncomplete || releasesIncomplete;
  const noEligibleMilestone = eligibleMilestones.length === 0;
  const localError = localAlert("release-local-error");
  const decisionError = localAlert("release-decision-error");
  let releaseSubmit: HTMLButtonElement | null = null;

  const milestoneField = field(
    {
      id: "release-milestone",
      label: "里程碑",
      hint:
        openMilestones.length === 0
          ? "没有开放的里程碑。已关闭的里程碑不能接收发布。"
          : noEligibleMilestone
            ? "所有开放里程碑都已有发布切片。一个里程碑只能准备一个切片。"
            : "一次发布恰好从一个还没有切片的开放里程碑准备。",
      required: true,
    },
    selectControl({
      id: "release-milestone",
      value: selectedMilestoneId,
      items: milestones.map((milestone) => {
        const slice = releaseByMilestone.get(milestone.id);
        return {
          value: milestone.id,
          label:
            slice === undefined
              ? `${milestone.name} · ${statusLabel(milestone.status)}`
              : `${milestone.name} · 已有发布 ${slice.version}`,
          disabled: milestone.status !== "open" || slice !== undefined,
        };
      }),
      placeholder:
        milestones.length === 0
          ? "没有可用的里程碑"
          : noEligibleMilestone
            ? "没有可准备的里程碑"
            : "选择里程碑",
      testId: "release-milestone",
      disabled: busy || noEligibleMilestone,
      onChange: (value) => {
        if (!eligibleIds.has(value)) {
          return;
        }
        dirty.mark();
        decisionCache.set(selectedMilestoneId, copyDecisionMap(decisions));
        selectedMilestoneId = value;
        actions.updateDraft("release", { milestoneId: value });
        const scoped = briefsInMilestone(value);
        const items = dataOf(model.items);
        const cached = decisionCache.get(value);
        decisions =
          cached === undefined
            ? mergeBriefDecisions(scoped, items, createDecisionMap(), false)
            : mergeBriefDecisions(scoped, items, cached, true);
        decisionCache.set(value, copyDecisionMap(decisions));
        actions.updateDraft("release", {
          briefDecisions: copyDecisionMap(decisions),
        });
        milestoneField.setError(null);
        localError.hide();
        rebuildDecisions();
        const isEligible = eligibleIds.has(value);
        if (releaseSubmit !== null) {
          releaseSubmit.disabled = busy || incomplete || !isEligible;
        }
      },
    }),
  );
  focusFirst(milestoneField.control);

  const versionField = field(
    {
      id: "release-version",
      label: "版本",
      hint: "SemVer 2.0，不带 v 前缀，例如 1.4.0。",
      required: true,
    },
    inputControl({
      id: "release-version",
      value: initialReleaseVersion(draft.version, allReleases),
      testId: "release-version",
      disabled: busy || undefined,
      onInput: (value) => {
        dirty.mark();
        versionField.setError(null);
        actions.updateDraft("release", { version: value });
      },
    }),
  );

  const tagField = field(
    {
      id: "release-tag",
      label: "Git 标签",
      hint: "可选。留空时默认为 v{version}。",
    },
    inputControl({
      id: "release-tag",
      value: draft.tag,
      testId: "release-tag",
      disabled: busy || undefined,
      onInput: (value) => {
        dirty.mark();
        actions.updateDraft("release", { tag: value });
      },
    }),
  );

  const notesField = field(
    {
      id: "release-notes",
      label: "发布说明",
      hint: "可选。对这个切片的一段简短、可读的说明。",
    },
    textareaControl({
      id: "release-notes",
      value: draft.notes,
      rows: 3,
      testId: "release-notes",
      disabled: busy || undefined,
      onInput: (value) => {
        dirty.mark();
        actions.updateDraft("release", { notes: value });
      },
    }),
  );

  const summary = el("p", {
    class: "decision-summary",
    attrs: { role: "status", "aria-live": "polite" },
  });
  const decisionHost = el("div", { class: "decision-list" });
  const rows: DecisionRow[] = [];

  const updateSummary = (): void => {
    if (selectedMilestoneId.length === 0) {
      summary.textContent = "没有可准备的里程碑";
      return;
    }
    const briefIds = Object.keys(decisions);
    let included = 0;
    for (const briefId of briefIds) {
      const decision = getOwnDecision(decisions, briefId);
      if (decision?.disposition === "include") {
        included += 1;
      }
    }
    summary.textContent = `${briefIds.length} 个需求 · 包含 ${included} 个 · 排除 ${briefIds.length - included} 个`;
  };

  const syncDecisions = (): void => {
    decisionCache.set(selectedMilestoneId, copyDecisionMap(decisions));
    actions.updateDraft("release", {
      briefDecisions: copyDecisionMap(decisions),
    });
    updateSummary();
    decisionError.hide();
  };

  function rebuildDecisions(): void {
    clear(decisionHost);
    rows.length = 0;
    if (selectedMilestoneId.length === 0) {
      decisionHost.append(
        emptyState({
          icon: "releases",
          title: "没有可准备的里程碑",
          body: "每个开放里程碑都已经有一个发布切片。先由拥有者处理已有切片，再准备新的发布。",
          compact: true,
        }),
      );
      updateSummary();
      return;
    }
    const scoped = briefsInMilestone(selectedMilestoneId);
    const allItems = dataOf(model.items);
    if (scoped.length === 0) {
      decisionHost.append(
        emptyState({
          icon: "releases",
          title: "此里程碑中没有需求",
          body: "空里程碑仍可准备发布，但没有需要决策的分区。",
          compact: true,
        }),
      );
      updateSummary();
      return;
    }
    for (const brief of scoped) {
      const owned = allItems.filter(
        (item) => item.originBriefId === brief.id,
      );
      const done = owned.filter((item) => item.status === "done").length;
      const allDone = owned.length > 0 && done === owned.length;
      const decision =
        getOwnDecision(decisions, brief.id) ??
        defaultBriefDecision(brief, allItems);
      const include = el("input", {
        class: "choice__input",
        testId: `release-include-${brief.id}`,
        attrs: {
          type: "radio",
          name: `release-decision-${brief.id}`,
          value: "include",
        },
      });
      include.checked = decision.disposition === "include";
      include.disabled = busy || !allDone;

      const exclude = el("input", {
        class: "choice__input",
        testId: `release-exclude-${brief.id}`,
        attrs: {
          type: "radio",
          name: `release-decision-${brief.id}`,
          value: "exclude",
        },
      });
      exclude.checked = decision.disposition === "exclude";
      exclude.disabled = busy;

      const reasonField = field(
        {
          id: `release-exclusion-reason-field-${brief.id}`,
          label: "排除原因",
          hint: "只要此需求被排除就必填。",
        },
        inputControl({
          id: `release-exclusion-reason-${brief.id}`,
          value: decision.reason,
          testId: `release-exclusion-reason-${brief.id}`,
          disabled: busy || decision.disposition !== "exclude",
          onInput: (value) => {
            dirty.mark();
            const current = getOwnDecision(decisions, brief.id);
            if (current === undefined) {
              return;
            }
            decisions[brief.id] = {
              disposition: current.disposition,
              reason: value,
            };
            reasonField.setError(null);
            syncDecisions();
          },
        }),
      );
      reasonField.control.setAttribute(
        "aria-label",
        attrText(`${brief.title} 的排除原因`),
      );

      include.addEventListener("change", () => {
        if (!include.checked) {
          return;
        }
        dirty.mark();
        const current = getOwnDecision(decisions, brief.id);
        decisions[brief.id] = {
          disposition: "include",
          reason: current?.reason ?? "",
        };
        reasonField.control.disabled = true;
        reasonField.setError(null);
        syncDecisions();
      });
      exclude.addEventListener("change", () => {
        if (!exclude.checked) {
          return;
        }
        dirty.mark();
        const current = getOwnDecision(decisions, brief.id);
        decisions[brief.id] = {
          disposition: "exclude",
          reason: current?.reason ?? "",
        };
        reasonField.control.disabled = false;
        reasonField.control.focus();
        syncDecisions();
      });

      const row = el(
        "fieldset",
        {
          class: "decision",
          testId: `release-decision-${brief.id}`,
        },
        el(
          "legend",
          { class: "decision__legend" },
          el("span", { class: "decision__title", text: brief.title }),
          el(
            "span",
            { class: "decision__flags" },
            statusChip(brief.status),
            el("span", {
              class: "decision__objective",
              text: `${String(done)}/${String(owned.length)} 个工作项完成`,
            }),
          ),
        ),
        el(
          "div",
          { class: "decision__meta" },
          el("code", { class: "mono", text: shortId(brief.id) }),
          el("span", {
            class: "decision__objective",
            text: brief.summary ?? brief.statement,
          }),
        ),
        el(
          "div",
          { class: "decision__choices" },
          el(
            "label",
            { class: "choice" },
            include,
            el("span", { class: "choice__label", text: dispositionLabel("include") }),
          ),
          el(
            "label",
            { class: "choice" },
            exclude,
            el("span", { class: "choice__label", text: dispositionLabel("exclude") }),
          ),
        ),
        reasonField.root,
        !allDone
          ? el("p", {
              class: "decision__warning",
              text:
                owned.length === 0
                  ? "这个需求还没有工作项，不能进入发布。"
                  : "还有未完成的工作项——该需求只能排除。",
            })
          : null,
      );
      decisionHost.append(row);
      rows.push({ brief, items: owned, include, exclude, reasonField });
    }
    updateSummary();
  }

  const incompleteBanner = incomplete
    ? banner({
        tone: "amber",
        icon: "alert",
        title: "项目快照不完整",
        message: itemsIncomplete
          ? "有界的工作项流在到达审计末尾前停止，因此无法证明此里程碑的完整工作项集合。重新加载快照前，准备发布已被禁用。"
          : milestonesIncomplete
            ? "有界的里程碑流在到达审计末尾前停止，因此无法证明发布目标。重新加载快照前，准备发布已被禁用。"
            : "有界的发布流在到达审计末尾前停止，因此无法证明已有切片。重新加载快照前，准备发布已被禁用。",
        testId: "release-snapshot-incomplete",
        action: button({
          label: "重新加载快照",
          variant: "secondary",
          size: "sm",
          icon: "refresh",
          disabled: busy,
          onClick: () => {
            void actions.refreshKeepDraft();
          },
        }),
      })
    : null;

  const noTargetBanner =
    noEligibleMilestone && !incomplete
      ? banner({
          tone: "amber",
          icon: "alert",
          title: "没有可准备的里程碑",
          message:
            "每个开放里程碑都已经有一个发布切片。一个里程碑只能准备一个切片；已有切片需要由拥有者处理后再准备新的发布。",
          testId: "release-no-target",
        })
      : null;

  rebuildDecisions();

  const submitDisabled =
    busy || incomplete || selectedMilestoneId.length === 0;
  const footer = formActions(model, actions, {
    submitTestId: "release-submit",
    submitLabel: "准备发布",
    submitDisabled,
  });
  releaseSubmit = footer.submit;

  return renderDrawer({
    eyebrow: "准备发布",
    title: "明确决定发布什么。",
    description:
      "里程碑中的每个工作项要么被包含，要么带原因被排除。发布是拥有者操作，此处不提供。",
    testId: "release-dialog",
    formTestId: "release-form",
    onSubmit: () => {
      localError.hide();
      decisionError.hide();
      if (incomplete) {
        localError.show(
          "项目快照不完整。准备发布前请先重新加载。",
        );
        return;
      }
      const milestone = milestones.find(
        (candidate) => candidate.id === selectedMilestoneId,
      );
      if (milestone === undefined || !eligibleIds.has(selectedMilestoneId)) {
        milestoneField.setError("请选择一个还没有发布切片的开放里程碑。");
        localError.show(
          "每个里程碑只能准备一个发布切片。请选择其他里程碑，或先处理已有切片。",
        );
        milestoneField.control.focus();
        return;
      }
      if (milestone.status !== "open") {
        milestoneField.setError("只有开放的里程碑才能接收发布。");
        localError.show("只有开放的里程碑才能接收发布。");
        milestoneField.control.focus();
        return;
      }
      const version = (versionField.control as HTMLInputElement).value.trim();
      if (version.length === 0) {
        versionField.setError("需要 SemVer 版本。");
        localError.show("准备发布前，请输入 SemVer 版本。");
        versionField.control.focus();
        return;
      }
      if (!isSemVerLike(version)) {
        versionField.setError("请使用不带 v 前缀的 SemVer，例如 1.4.0。");
        localError.show("请使用不带 v 前缀的 SemVer，例如 1.4.0。");
        versionField.control.focus();
        return;
      }
      const tag = (tagField.control as HTMLInputElement).value.trim();
      const effectiveTag = tag.length > 0 ? tag : `v${version}`;
      const tagConflict = releaseByTag.get(effectiveTag);
      if (tagConflict !== undefined) {
        tagField.setError(`标签 ${effectiveTag} 已被发布 ${tagConflict.version} 使用。`);
        localError.show(
          `标签 ${effectiveTag} 已被发布 ${tagConflict.version} 使用，请换一个版本或标签。`,
        );
        tagField.control.focus();
        return;
      }
      let firstInvalid: HTMLElement | null = null;
      let partitionProblem = false;
      for (const row of rows) {
        const decision = getOwnDecision(decisions, row.brief.id);
        if (decision === undefined) {
          partitionProblem = true;
          continue;
        }
        if (
          decision.disposition === "exclude" &&
          decision.reason.trim().length === 0
        ) {
          row.reasonField.setError("必须填写非空的原因。");
          firstInvalid ??= row.reasonField.control;
          partitionProblem = true;
        }
        if (
          decision.disposition === "include" &&
          (row.items.length === 0 ||
            row.items.some((item) => item.status !== "done"))
        ) {
          partitionProblem = true;
          firstInvalid ??= row.include;
        }
      }
      if (partitionProblem) {
        decisionError.show(
          "每个包含需求下的工作项都必须已完成，每个排除的需求都需要原因。",
        );
        firstInvalid?.focus();
        return;
      }
      const notes = (notesField.control as HTMLTextAreaElement).value;
      actions.updateDraft("release", {
        milestoneId: selectedMilestoneId,
        version,
        tag,
        notes,
        briefDecisions: copyDecisionMap(decisions),
      });
      void actions.submitRelease();
    },
    dirty: () => dirty.isDirty(),
    ...drawerFeedback(model, actions),
    busy,
    footerNote:
      "分区必须覆盖里程碑快照中的每个工作项。发生冲突时会完整保留。",
    actions: footer.elements,
    children: [
      incompleteBanner,
      noTargetBanner,
      localError.root,
      milestoneField.root,
      el("div", { class: "field-row" }, versionField.root, tagField.root),
      notesField.root,
      el(
        "div",
        { class: "decision-section" },
        el(
          "div",
          { class: "decision-section__head" },
          el("p", { class: "eyebrow", text: "工作项分区" }),
          summary,
        ),
        decisionError.root,
        decisionHost,
      ),
    ],
  });
}

/* -------------------------------------------------------------------------- */
/* Release publish / discard (owner-only)                                     */
/* -------------------------------------------------------------------------- */

function summaryRow(label: string, value: string): HTMLElement {
  return el(
    "div",
    { class: "cx-list__row" },
    el("span", { class: "cx-list__main" }, el("span", { text: label })),
    el("span", { class: "cx-mono", text: value }),
  );
}

function renderReleasePublish(
  model: ConsoleModel,
  actions: ConsoleActions,
  releaseId: string,
): HTMLElement {
  const release =
    dataOf(model.releases).find((candidate) => candidate.id === releaseId) ??
    null;
  if (release === null) {
    return renderDrawer({
      eyebrow: "发布版本",
      title: "找不到发布切片",
      description: "此切片不在已加载的发布集合中，可能已被刷新或取消。",
      testId: "publish-dialog",
      dirty: () => false,
      ...drawerFeedback(model, actions),
      busy: model.busy !== null,
      footerNote: "重新加载快照后再试。",
      actions: formActions(model, actions, {
        submitTestId: "publish-submit",
        submitLabel: "发布",
        submitDisabled: true,
      }).elements,
      children: [],
    });
  }

  const draft = model.drafts.releasePublish;
  const confirmation = draft.confirmation;
  const dirty = dirtyState(confirmation.trim().length > 0);
  const busy = model.busy !== null;
  const clientError = clientAlertFor(model);
  const milestone = findMilestone(model, release.milestoneId);
  const checks = evaluateReleaseChecks(
    release,
    dataOf(model.items),
    dataOf(model.briefs),
  );
  const passed = checks.filter((check) => check.state === "ok").length;
  const publishable = release.status === "prepared";

  const versionField = field(
    {
      id: "publish-confirm",
      label: "确认版本号",
      hint: `输入 ${release.version} 以确认这是一次有意的发布。`,
      required: true,
    },
    inputControl({
      id: "publish-confirm",
      value: confirmation,
      testId: "publish-confirm",
      disabled: busy || !publishable || undefined,
      onInput: (value) => {
        dirty.mark();
        versionField.setError(null);
        actions.updateDraft("releasePublish", { confirmation: value });
        footer.submit.disabled =
          busy || !publishable || value.trim() !== release.version;
      },
    }),
  );
  focusFirst(versionField.control);

  const footer = formActions(model, actions, {
    submitTestId: "publish-submit",
    submitLabel: `发布 ${release.version}`,
    submitDisabled:
      busy || !publishable || confirmation.trim() !== release.version,
  });

  return renderDrawer({
    eyebrow: "发布版本",
    title: `发布 ${release.version}？`,
    description:
      "这是拥有者确认：这个切片就是本次发布。确认后切片与里程碑一起冻结。",
    testId: "publish-dialog",
    formTestId: "publish-form",
    onSubmit: () => {
      clientError.hide();
      if (release.status !== "prepared") {
        clientError.show("只有已准备的切片可以发布。");
        return;
      }
      if (versionField.control instanceof HTMLInputElement) {
        const typed = versionField.control.value.trim();
        if (typed !== release.version) {
          versionField.setError(`请输入 ${release.version}。`);
          clientError.show("输入的版本号与切片不一致。");
          versionField.control.focus();
          return;
        }
      }
      void actions.submitPublish();
    },
    dirty: () => dirty.isDirty(),
    ...drawerFeedback(model, actions),
    busy,
    footerNote: "冲突时会保留已输入的版本号。",
    actions: footer.elements,
    children: [
      clientError.root,
      el(
        "div",
        { class: "cx-list", attrs: { "data-testid": "publish-summary" } },
        summaryRow("版本", release.version),
        summaryRow("标签", release.tag),
        summaryRow(
          "里程碑",
          milestone?.name ?? shortId(release.milestoneId),
        ),
        summaryRow(
          "收录",
          String(
            releaseItemPartition(release, dataOf(model.items)).includedItemIds
              .length,
          ),
        ),
        summaryRow("排除", String(release.excludedItems.length)),
      ),
      banner({
        tone: "amber",
        icon: "alert",
        title: "发布的作用范围",
        message:
          "不会创建 Git 标签或 GitHub Release，也不会部署；仅记录切片已发布并冻结里程碑。",
        testId: "publish-scope-note",
      }),
      el(
        "p",
        {
          class: "eyebrow",
          text: `发布前检查 ${passed}/${checks.length}`,
        },
      ),
      el(
        "div",
        { class: "cx-list", attrs: { "data-testid": "publish-checks" } },
        ...checks.map((check) =>
          el(
            "div",
            {
              class: `cx-list__row is-${check.state}`,
              testId: `publish-check-${check.id}`,
              attrs: { "data-state": check.state },
            },
            el(
              "span",
              { class: "cx-list__main" },
              el("span", { class: "cx-list__title cx-list__title--plain", text: check.label }),
              el("span", { class: "cx-cell-sub", text: check.detail }),
            ),
          ),
        ),
      ),
      versionField.root,
    ],
  });
}

function renderReleaseDiscard(
  model: ConsoleModel,
  actions: ConsoleActions,
  releaseId: string,
): HTMLElement {
  const release =
    dataOf(model.releases).find((candidate) => candidate.id === releaseId) ??
    null;
  const busy = model.busy !== null;
  return renderDrawer({
    eyebrow: "取消发布",
    title:
      release === null ? "找不到发布切片" : `取消发布 ${release.version}？`,
    description:
      "取消只影响这一个已准备的切片：里程碑保持开放，可以立即重新准备。已发布的切片不能取消。",
    testId: "discard-dialog",
    formTestId: "discard-form",
    onSubmit: () => {
      if (release !== null) {
        void actions.discardRelease(release.id);
      }
    },
    dirty: () => false,
    ...drawerFeedback(model, actions),
    busy,
    footerNote: "取消发布不会删除任何工作项，也不会产生 Git 或部署动作。",
    actions: formActions(model, actions, {
      submitTestId: "discard-submit",
      submitLabel: "取消发布",
      submitDisabled: busy || release === null || release.status !== "prepared",
    }).elements,
    children: [
      banner({
        tone: "amber",
        icon: "alert",
        title: "取消后无法恢复",
        message:
          "此切片的分区记录会保留为已取消；需要重新决定包含与排除。",
        testId: "discard-scope-note",
      }),
    ],
  });
}

/* -------------------------------------------------------------------------- */
/* Dispatcher                                                                 */
/* -------------------------------------------------------------------------- */

export function renderDialog(
  model: ConsoleModel,
  actions: ConsoleActions,
): HTMLElement | null {
  const dialog = model.dialog;
  if (dialog === null) {
    return null;
  }
  switch (dialog.type) {
    case "brief-create":
      return renderBriefCreate(model, actions);
    case "item-create":
      return renderItemCreate(model, actions);
    case "milestone-create":
      return renderMilestoneCreate(model, actions);
    case "milestone-cancel":
      return renderMilestoneCancel(model, actions, dialog.milestoneId);
    case "release-prepare":
      return renderReleaseDialog(model, actions, dialog.milestoneId);
    case "release-publish":
      return renderReleasePublish(model, actions, dialog.releaseId);
    case "release-discard":
      return renderReleaseDiscard(model, actions, dialog.releaseId);
    case "item-complete":
      return renderCompletion(model, actions, dialog.itemId);
    case "item-block":
      return renderBlock(model, actions, dialog.itemId, dialog.blocked);
    default:
      return null;
  }
}