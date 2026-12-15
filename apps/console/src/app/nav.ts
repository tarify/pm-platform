import type { ConsoleSection } from "../contracts.js";
import type { IconName } from "../ui/icons.js";

/**
 * Navigation keys. Sections the controller and router do not support yet are
 * listed but not selectable, so the information architecture is visible without
 * pretending the capability exists.
 */
export type AvailableSection = Exclude<ConsoleSection, "welcome">;

export type NavEntry = {
  readonly key: AvailableSection;
  readonly label: string;
  readonly icon: IconName;
  readonly available: true;
  readonly requiresManager?: boolean;
};

export const NAV_GROUPS: readonly {
  readonly label: string;
  readonly items: readonly NavEntry[];
}[] = [
  {
    label: "交付",
    items: [
      { key: "overview", label: "概览", icon: "overview", available: true },
      { key: "briefs", label: "前置资产", icon: "brief", available: true },
      { key: "items", label: "工作项", icon: "items", available: true },
      { key: "milestones", label: "里程碑", icon: "milestone", available: true },
      { key: "releases", label: "发布", icon: "releases", available: true },
    ],
  },
  {
    label: "治理",
    items: [
      { key: "activity", label: "活动", icon: "activity", available: true },
      { key: "decisions", label: "决策", icon: "decision", available: true },
    ],
  },
  {
    label: "设置",
    items: [
      {
        key: "members",
        label: "项目成员",
        icon: "user",
        available: true,
        requiresManager: true,
      },
      {
        key: "audit",
        label: "审计明细",
        icon: "shield",
        available: true,
        requiresManager: true,
      },
      {
        key: "agents",
        label: "Agent 接入",
        icon: "link",
        available: true,
      },
    ],
  },
];

export interface NavGroup {
  readonly label: string;
  readonly items: readonly NavEntry[];
}

/**
 * The single source of truth for which sections exist: the desktop rail and the
 * mobile 更多 sheet both render this list, so an entry hidden here is hidden
 * everywhere and the two surfaces can never drift apart.
 *
 * There is no 本机 group: connection profiles removed the local-settings surface along
 * with the desktop shell, so every remaining entry is a Console page that the
 * server itself serves.
 */
export function visibleNavGroups(
  manages: boolean,
  options: { readonly solo?: boolean } = {},
): readonly NavGroup[] {
  // The solo profile has one user, so the project member entry has nothing to
  // manage and stays hidden (Solo credentials).
  const solo = options.solo === true;
  const groups = NAV_GROUPS.map((group) => ({
    label: group.label,
    items: group.items.filter(
      (item) =>
        (item.requiresManager !== true || manages) &&
        !(solo && item.key === "members"),
    ),
  }));
  return groups.filter((group) => group.items.length > 0);
}

export const MOBILE_TABS: readonly {
  readonly key: AvailableSection;
  readonly label: string;
}[] = [
  { key: "overview", label: "概览" },
  { key: "items", label: "工作项" },
  { key: "milestones", label: "里程碑" },
  { key: "releases", label: "发布" },
  { key: "activity", label: "活动" },
];

export function navLabel(key: string): string {
  for (const group of NAV_GROUPS) {
    const entry = group.items.find((item) => item.key === key);
    if (entry !== undefined) {
      return entry.label;
    }
  }
  return "概览";
}
