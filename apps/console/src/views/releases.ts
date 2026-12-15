/**
 * Releases: prepared and published history with the exact item partition
 * visible. Prepare is the only write exposed; publish/discard are owner actions
 * outside this console.
 */
import type { ConsoleActions, ConsoleModel } from "../contracts.js";
import type { ApiRelease } from "@pm-platform/sdk";
import { el } from "../ui/dom.js";
import {
  button,
  emptyState,
  statusChip,
} from "../ui/components.js";
import { icon } from "../ui/icons.js";
import { dispositionLabel } from "../ui/labels.js";
import { formatDate, shortId } from "../ui/format.js";
import { rememberDialogTrigger } from "../ui/drawer.js";
import {
  dataOf,
  itemHash,
  navigationLink,
  pageHeader,
  sectionHash,
} from "./shared.js";

const RELEASE_STATUS_ORDER: Readonly<Record<string, number>> = {
  prepared: 0,
  published: 1,
};

function sortReleases(releases: readonly ApiRelease[]): ApiRelease[] {
  return [...releases].sort((left, right) => {
    const leftRank = RELEASE_STATUS_ORDER[left.status] ?? 2;
    const rightRank = RELEASE_STATUS_ORDER[right.status] ?? 2;
    if (leftRank !== rightRank) {
      return leftRank - rightRank;
    }
    return right.createdAt.localeCompare(left.createdAt);
  });
}

export function renderReleases(
  model: ConsoleModel,
  actions: ConsoleActions,
): HTMLElement {
  const projectId = model.projectId ?? "";
  const releases = sortReleases(dataOf(model.releases));
  const milestones = dataOf(model.milestones);
  const items = dataOf(model.items);
  const milestoneNames = new Map(
    milestones.map((milestone) => [milestone.id, milestone.name]),
  );
  const itemTitles = new Map(items.map((item) => [item.id, item.title]));

  const prepare = button({
    label: "准备发布",
    variant: "primary",
    icon: "plus",
    testId: "prepare-release",
    onClick: () => {
      rememberDialogTrigger("prepare-release");
      actions.openDialog({ type: "release-prepare" });
    },
  });

  const renderCard = (release: ApiRelease): HTMLElement => {
    const milestoneName =
      milestoneNames.get(release.milestoneId) ?? shortId(release.milestoneId);
    const included = release.includedItemIds.map((itemId) =>
      el(
        "li",
        { class: "partition-item" },
        navigationLink(
          itemHash(projectId, itemId),
          actions,
          { class: "partition-item__link" },
          icon("check", { size: 14 }),
          el("span", {
            text: itemTitles.get(itemId) ?? shortId(itemId),
          }),
        ),
        el("code", { class: "partition-item__id mono", text: shortId(itemId) }),
      ),
    );
    const excluded = release.excludedItems.map((exclusion) =>
      el(
        "li",
        { class: "partition-item partition-item--excluded" },
        icon("cancel", { size: 14 }),
        el(
          "span",
          { class: "partition-item__body" },
          el("span", {
            class: "partition-item__title",
            text: itemTitles.get(exclusion.itemId) ?? shortId(exclusion.itemId),
          }),
          el("span", {
            class: "partition-item__reason",
            text: exclusion.reason,
          }),
        ),
        el("code", {
          class: "partition-item__id mono",
          text: shortId(exclusion.itemId),
        }),
      ),
    );

    return el(
      "article",
      {
        class: `release-card release-card--${release.status}`,
        testId: `release-row-${release.id}`,
        attrs: { "aria-labelledby": `release-title-${release.id}` },
      },
      el(
        "header",
        { class: "release-card__head" },
        el(
          "div",
          { class: "release-card__version" },
          el("span", {
            class: "release-card__number mono",
            text: release.version,
          }),
          el("span", {
            class: "release-card__tag mono",
            text: release.tag,
          }),
        ),
        statusChip(release.status),
      ),
      el(
        "div",
        { class: "release-card__body" },
        el(
          "p",
          { class: "release-card__milestone" },
          el("span", { class: "eyebrow", text: "里程碑" }),
        ),
        el(
          "h3",
          {
            class: "release-card__title",
            attrs: { id: `release-title-${release.id}` },
          },
          navigationLink(
            sectionHash(projectId, "milestones"),
            actions,
            {
              class: "release-card__title-link",
              testId: `release-milestone-link-${release.id}`,
            },
            el("span", { text: milestoneName }),
            icon("arrowRight", { size: 14 }),
          ),
        ),
        el("p", {
          class:
            release.notes === null
              ? "release-card__notes release-card__notes--muted"
              : "release-card__notes",
          text: release.notes ?? "尚未记录发布说明。",
        }),
        el(
          "dl",
          { class: "release-card__meta" },
          el(
            "div",
            {},
            el("dt", { text: "准备于" }),
            el("dd", { text: formatDate(release.createdAt) }),
          ),
          el(
            "div",
            {},
            el("dt", { text: dispositionLabel("include") }),
            el("dd", { class: "mono", text: String(release.includedItemIds.length) }),
          ),
          el(
            "div",
            {},
            el("dt", { text: dispositionLabel("exclude") }),
            el("dd", { class: "mono", text: String(release.excludedItems.length) }),
          ),
        ),
        el(
          "details",
          { class: "release-partition" },
          el(
            "summary",
            { class: "release-partition__summary" },
            icon("releases", { size: 15 }),
            el("span", { text: "工作项分区" }),
            el("span", {
              class: "release-partition__count mono",
              text: `包含 ${release.includedItemIds.length} · 排除 ${release.excludedItems.length}`,
            }),
          ),
          el(
            "div",
            { class: "release-partition__grid" },
            el(
              "section",
              { class: "release-partition__group" },
              el("h4", { class: "release-partition__heading", text: dispositionLabel("include") }),
              included.length === 0
                ? el("p", { class: "release-partition__empty", text: "没有包含的工作项。" })
                : el("ul", { class: "partition-list" }, ...included),
            ),
            el(
              "section",
              { class: "release-partition__group" },
              el("h4", { class: "release-partition__heading", text: dispositionLabel("exclude") }),
              excluded.length === 0
                ? el("p", { class: "release-partition__empty", text: "没有排除的工作项。" })
                : el("ul", { class: "partition-list" }, ...excluded),
            ),
          ),
        ),
      ),
    );
  };

  const prepared = releases.filter((release) => release.status === "prepared");
  const published = releases.filter((release) => release.status === "published");

  const group = (
    title: string,
    copy: string,
    entries: readonly ApiRelease[],
    testId: string,
  ): HTMLElement | null =>
    entries.length === 0
      ? null
      : el(
          "section",
          { class: "release-group", testId },
          el(
            "header",
            { class: "release-group__head" },
            el("h2", { class: "release-group__title", text: title }),
            el("p", { class: "release-group__copy", text: copy }),
            el("span", { class: "release-group__count mono", text: String(entries.length) }),
          ),
          el(
            "div",
            { class: "release-stack" },
            ...entries.map((release) => renderCard(release)),
          ),
        );

  const preparedGroup = group(
    "已准备",
    "等待拥有者决策。此控制台不执行发布。",
    prepared,
    "release-group-prepared",
  );
  const publishedGroup = group(
    "已发布",
    "已发布切片的不可变历史。",
    published,
    "release-group-published",
  );
  const groups = [preparedGroup, publishedGroup].filter(
    (entry): entry is HTMLElement => entry !== null,
  );

  return el(
    "div",
    { class: "page page--releases" },
    pageHeader({
      eyebrow: "发布",
      title: "审慎的切片。",
      description:
        "一次发布恰好从一个里程碑准备而来。每个工作项要么被包含，要么带原因被排除——发布权始终属于拥有者。",
      actions: [prepare],
    }),
    releases.length === 0
      ? emptyState({
          icon: "releases",
          title: "尚未准备发布",
          body: "先完成一些工作，再决定里程碑中哪个确切的切片应当成为发布。",
          action: button({
            label: "准备第一个发布",
            variant: "secondary",
            icon: "plus",
            onClick: () => {
              rememberDialogTrigger("prepare-release");
              actions.openDialog({ type: "release-prepare" });
            },
          }),
        })
      : el(
          "div",
          {
            class:
              groups.length > 1
                ? "release-groups release-groups--split"
                : "release-groups",
          },
          ...groups,
        ),
    el(
      "p",
      { class: "release-footnote" },
      icon("lock", { size: 13 }),
      el("span", {
        text: "发布和丢弃是仅限拥有者的操作，此处有意不提供。",
      }),
    ),
  );
}