import type { CSSProperties, MouseEvent, ReactNode } from "react";
import type { ConsoleIssue } from "../../contracts.js";
import { attrText, attrTextOrUndefined } from "../../ui/attr.js";
import { Icon } from "../../ui/react/Icon.js";
import type { IconName } from "../../ui/icons.js";
import { formatNumber, percentOf, shortId } from "../../ui/format.js";
import {
  entityTypeLabel,
  kindLabel,
  statusLabel,
  statusTone,
  type Tone,
} from "../../ui/labels.js";

/**
 * View-layer components of the approved design prototype
 * (pm-console-redesign): stone neutrals, indigo accent, 13px system sans,
 * compact cards / filters / dense tables. Class names live in console.css.
 */

export type BadgeTone = "ok" | "warn" | "danger" | "info" | "accent" | "mute";

export function badgeTone(tone: Tone): BadgeTone {
  if (tone === "teal") {
    return "ok";
  }
  if (tone === "violet") {
    return "accent";
  }
  if (tone === "amber") {
    return "warn";
  }
  if (tone === "coral") {
    return "danger";
  }
  if (tone === "ink") {
    return "info";
  }
  return "mute";
}

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";

export function Button({
  label,
  variant = "secondary",
  size,
  icon,
  testId,
  type = "button",
  disabled,
  ariaLabel,
  ariaExpanded,
  className,
  onClick,
}: {
  label: string;
  variant?: ButtonVariant | undefined;
  size?: "sm" | undefined;
  icon?: IconName | undefined;
  testId?: string | undefined;
  type?: "button" | "submit" | undefined;
  disabled?: boolean | undefined;
  ariaLabel?: string | undefined;
  /** Set on a disclosure control so assistive tech reads the open state. */
  ariaExpanded?: boolean | undefined;
  className?: string | undefined;
  onClick?: ((event: MouseEvent<HTMLButtonElement>) => void) | undefined;
}) {
  const classes = [
    "cx-btn",
    variant === "primary" ? "cx-btn--primary" : null,
    variant === "ghost" ? "cx-btn--ghost" : null,
    variant === "danger" ? "cx-btn--danger" : null,
    size === "sm" ? "cx-btn--sm" : null,
    className ?? null,
  ]
    .filter((entry): entry is string => entry !== null)
    .join(" ");
  return (
    <button
      type={type}
      className={classes}
      data-testid={testId}
      disabled={disabled === true}
      aria-label={attrTextOrUndefined(ariaLabel)}
      {...(ariaExpanded === undefined ? {} : { "aria-expanded": ariaExpanded })}
      onClick={(event) => {
        // A tap does not focus a button on every platform, and an overlay hands
        // focus back to whatever was focused when it opened. Taking focus here
        // is what makes "close returns me to the control I pressed" true on
        // Safari and iOS as well as on desktop.
        event.currentTarget.focus();
        onClick?.(event);
      }}
    >
      {icon === undefined ? null : (
        <Icon
          name={icon}
          size={size === "sm" ? 14 : 15}
          {...(ariaExpanded === undefined
            ? {}
            : { className: ariaExpanded ? "cx-btn__icon is-open" : "cx-btn__icon" })}
        />
      )}
      {label}
    </button>
  );
}

export function Badge({
  label,
  tone = "mute",
  dot = true,
  testId,
  title,
  className,
}: {
  label: string;
  tone?: BadgeTone | undefined;
  dot?: boolean | undefined;
  testId?: string | undefined;
  title?: string | undefined;
  className?: string | undefined;
}) {
  return (
    <span
      className={["cx-badge", `cx-badge--${tone}`, className ?? null]
        .filter((entry): entry is string => entry !== null)
        .join(" ")}
      data-testid={testId}
      title={attrTextOrUndefined(title)}
    >
      {dot === true ? <span className="cx-badge__dot" aria-hidden="true" /> : null}
      {label}
    </span>
  );
}

export function StatusBadge({
  status,
  testId,
}: {
  status: string;
  testId?: string | undefined;
}) {
  return (
    <Badge label={statusLabel(status)} tone={badgeTone(statusTone(status))} testId={testId} />
  );
}

export function PriorityBadge({ priority }: { priority: string }) {
  return <Badge label={statusLabel(priority)} tone={badgeTone(statusTone(priority))} />;
}

export function BlockedBadge({ reason }: { reason?: string | null | undefined }) {
  return (
    <Badge
      label={statusLabel("blocked")}
      tone="danger"
      className="cx-badge--blocked"
      {...(reason === null || reason === undefined ? {} : { title: reason })}
    />
  );
}

export function KindBadge({ kind }: { kind: string }) {
  return (
    <Badge
      label={kind.length === 0 ? statusLabel("unknown") : kindLabel(kind)}
      tone="mute"
      dot={false}
    />
  );
}

export function IdTag({ id }: { id: string }) {
  return <code className="cx-id cx-mono">{shortId(id)}</code>;
}

export function Dot({ color }: { color: string }) {
  return <span className="cx-dot" style={{ background: color }} aria-hidden="true" />;
}

export function Muted({ children }: { children: ReactNode }) {
  return <span className="cx-muted">{children}</span>;
}

export function SectionTitle({ children, id }: { children: ReactNode; id?: string | undefined }) {
  return (
    <p className="cx-sec__title" id={id}>
      {children}
    </p>
  );
}

export function PageHead({
  eyebrow,
  title,
  desc,
  actions,
}: {
  eyebrow: string;
  title: string;
  desc: string;
  actions?: ReactNode;
}) {
  return (
    <header className="cx-head">
      <div>
        <p className="cx-head__eyebrow">{eyebrow}</p>
        <h1 className="cx-head__title">{title}</h1>
        <p className="cx-head__desc">{desc}</p>
      </div>
      {actions === undefined ? null : <div className="cx-head__actions">{actions}</div>}
    </header>
  );
}

export function Card({
  title,
  sub,
  actions,
  testId,
  className,
  labelledBy,
  style,
  children,
}: {
  title?: string | undefined;
  sub?: string | undefined;
  actions?: ReactNode;
  testId?: string | undefined;
  className?: string | undefined;
  labelledBy?: string | undefined;
  style?: CSSProperties | undefined;
  children: ReactNode;
}) {
  return (
    <section
      className={["cx-card", className ?? null].filter((entry): entry is string => entry !== null).join(" ")}
      data-testid={testId}
      aria-labelledby={labelledBy}
      style={style}
    >
      {title === undefined ? null : (
        <div className="cx-card__head">
          <h2 className="cx-card__title">{title}</h2>
          {sub === undefined ? null : <span className="cx-card__sub">{sub}</span>}
          {actions === undefined ? null : <div className="cx-card__actions">{actions}</div>}
        </div>
      )}
      <div className="cx-card__body">{children}</div>
    </section>
  );
}

export function ListRow({
  testId,
  onClick,
  active,
  pressed,
  ariaLabel,
  children,
}: {
  testId?: string | undefined;
  onClick?: (() => void) | undefined;
  active?: boolean | undefined;
  pressed?: boolean | undefined;
  ariaLabel?: string | undefined;
  children: ReactNode;
}) {
  const classes = [
    "cx-list__row",
    onClick === undefined ? null : "is-clickable",
    active === true ? "is-active" : null,
  ]
    .filter((entry): entry is string => entry !== null)
    .join(" ");
  return (
    <button
      type="button"
      className={classes}
      data-testid={testId}
      aria-pressed={pressed}
      aria-label={attrTextOrUndefined(ariaLabel)}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

export function Empty({
  title,
  body,
  action,
  icon = "inbox",
  testId,
}: {
  title: string;
  body: string;
  action?: ReactNode;
  icon?: IconName | undefined;
  testId?: string | undefined;
}) {
  return (
    <div className="cx-empty" data-testid={testId}>
      <span className="cx-empty__icon" aria-hidden="true">
        <Icon name={icon} size={18} />
      </span>
      <p className="cx-empty__title">{title}</p>
      <p className="cx-empty__body">{body}</p>
      {action === undefined ? null : <div className="cx-empty__action">{action}</div>}
    </div>
  );
}

export function Progress({
  value,
  total,
  label,
  testId,
  className,
}: {
  value: number;
  total: number;
  label: string;
  testId?: string | undefined;
  className?: string | undefined;
}) {
  const safeTotal = Math.max(0, total);
  const safeValue = Math.max(0, Math.min(value, safeTotal));
  const percent = percentOf(safeValue, safeTotal);
  return (
    <div
      className={["cx-progress", className ?? null]
        .filter((entry): entry is string => entry !== null)
        .join(" ")}
      data-testid={testId}
      role="progressbar"
      aria-label={attrText(label)}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      aria-valuetext={`${attrText(label)}：${formatNumber(safeValue)} / ${formatNumber(safeTotal)}`}
    >
      <span className="cx-progress__fill" style={{ width: `${percent}%` }} />
    </div>
  );
}

export function Segmented({
  options,
  value,
  onChange,
  testIdPrefix,
  ariaLabel,
}: {
  options: readonly { readonly value: string; readonly label: string; readonly count?: number }[];
  value: string;
  onChange: (value: string) => void;
  testIdPrefix: string;
  ariaLabel: string;
}) {
  return (
    <div className="cx-seg" role="group" aria-label={ariaLabel}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          className={`cx-seg__btn${value === option.value ? " is-active" : ""}`}
          data-testid={`${testIdPrefix}-${option.value}`}
          aria-pressed={value === option.value}
          onClick={() => {
            onChange(option.value);
          }}
        >
          {option.label}
          {option.count === undefined ? null : <span className="cx-mono">{option.count}</span>}
        </button>
      ))}
    </div>
  );
}

export function Filters({
  meta,
  children,
}: {
  meta?: string | undefined;
  children: ReactNode;
}) {
  return (
    <div className="cx-filters">
      <span className="cx-filters__label">筛选</span>
      {children}
      {meta === undefined ? null : (
        <span className="cx-toolbar__meta" role="status" aria-live="polite">
          {meta}
        </span>
      )}
    </div>
  );
}

/* Distribution -------------------------------------------------------------- */

export interface DistributionSegment {
  readonly key: string;
  readonly label: string;
  readonly count: number;
  readonly color: string;
}

/**
 * A stacked figure with its legend, the governance counterpart of the overview
 * status bar. The bar is decorative (`role="img"` carries the whole sentence);
 * the legend is plain text, so the ratio survives a screen reader and a
 * reduced-motion session alike.
 */
export function Distribution({
  segments,
  motion,
  ariaLabel,
  testId,
  note,
}: {
  segments: readonly DistributionSegment[];
  motion: boolean;
  ariaLabel: string;
  testId?: string | undefined;
  note?: string | undefined;
}) {
  const total = segments.reduce((sum, segment) => sum + segment.count, 0);
  const description = segments
    .map((segment) => `${segment.label} ${segment.count}`)
    .join("，");
  return (
    <div className="cx-govdist" data-testid={testId}>
      <div
        className={`cx-govdist__bar${motion ? " cx-grow-x" : ""}`}
        role="img"
        aria-label={`${ariaLabel}：${description}`}
      >
        {segments
          .filter((segment) => segment.count > 0)
          .map((segment) => (
            <span
              key={segment.key}
              className="cx-govdist__seg"
              style={{
                width: `${(segment.count / Math.max(1, total)) * 100}%`,
                background: segment.color,
              }}
            />
          ))}
      </div>
      <ul className="cx-govdist__legend">
        {segments.map((segment) => (
          <li
            key={segment.key}
            className={segment.count === 0 ? "is-zero" : undefined}
          >
            <span
              className="cx-govdist__dot"
              style={{ background: segment.color }}
              aria-hidden="true"
            />
            <span>{segment.label}</span>
            <span className="cx-mono">{String(segment.count)}</span>
          </li>
        ))}
      </ul>
      {note === undefined ? null : <p className="cx-cell-sub">{note}</p>}
    </div>
  );
}

/* Responsive tables --------------------------------------------------------- */

/**
 * Table class for a table whose header row carries a batch control.
 *
 * At the mobile breakpoint the stylesheet removes every `thead` from the
 * layout, because a column header means nothing once each cell prints its own
 * field name. That would also remove the "select every visible row" checkbox,
 * so a table that has one marks itself with this class and the stylesheet keeps
 * a single compact header row — the first `<th>` only — above the cards.
 */
export const TABLE_HEAD_CONTROL_CLASS = "cx-table--head-control";

/**
 * One cell of a responsive table (I034 slice 4b-1).
 *
 * There is exactly one table DOM. At the mobile breakpoint the stylesheet lays
 * the same `<table>`/`<tr>`/`<td>` elements out as stacked cards and prints
 * `data-label` in front of each cell, so `label` is the Chinese column name and
 * nothing else. It must be a static literal from this codebase — never entity
 * text — so a hostile title can reach the visible text node but can never reach
 * an attribute, a generated label or the card layout.
 *
 * The contract is enforced by `responsive-tables.test.ts`: a column added
 * without a `TableCell` fails the suite.
 */
export function TableCell({
  label,
  colSpan,
  className,
  children,
}: {
  label: string;
  colSpan?: number | undefined;
  className?: string | undefined;
  children?: ReactNode;
}) {
  return (
    <td data-label={attrText(label)} colSpan={colSpan} className={className}>
      {children}
    </td>
  );
}

export function Kv({ rows }: { rows: readonly (readonly [string, ReactNode])[] }) {
  return (
    <dl className="cx-kv">
      {rows.map(([label, value]) => (
        <div key={label} style={{ display: "contents" }}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/* Feedback ------------------------------------------------------------------ */

export type BannerTone = "info" | "warn" | "danger";

/**
 * React twin of the DOM `banner()` factory. The copy, the roles and the test
 * ids are the same, so an in-place banner inside a React drawer and the global
 * one are indistinguishable to assistive tech and to the E2E contract.
 */
export function Banner({
  tone,
  title,
  message,
  meta,
  icon = "info",
  action,
  testId,
  role = "status",
}: {
  tone: BannerTone;
  title: string;
  message: string;
  meta?: string | undefined;
  icon?: IconName | undefined;
  action?: ReactNode;
  testId?: string | undefined;
  role?: "alert" | "status" | undefined;
}) {
  return (
    <div
      className={`cx-banner cx-banner--${tone}`}
      data-testid={testId}
      role={role}
    >
      <span className="cx-banner__icon" aria-hidden="true">
        <Icon name={icon} size={16} />
      </span>
      <div className="cx-banner__copy">
        <p className="cx-banner__title">{title}</p>
        <p className="cx-banner__message">{message}</p>
        {meta === undefined ? null : <p className="cx-banner__meta">{meta}</p>}
      </div>
      {action === undefined ? null : <div className="cx-banner__action">{action}</div>}
    </div>
  );
}

/**
 * 409 conflict, shown in place: the server's actual revision is stated, the
 * draft stays untouched, and nothing is re-submitted until the user asks for a
 * refresh (Console).
 */
export function ConflictBanner({
  issue,
  onRefreshKeepDraft,
  disabled,
}: {
  issue: ConsoleIssue;
  onRefreshKeepDraft: () => void;
  disabled?: boolean | undefined;
}) {
  const expected =
    issue.expectedRevision === null
      ? null
      : `r${formatNumber(issue.expectedRevision)}`;
  const actual =
    issue.actualRevision === null ? null : `r${formatNumber(issue.actualRevision)}`;
  const entityConflicts = (issue.conflicts ?? []).map((conflict) =>
    conflict.actualVersion === null
      ? `${entityTypeLabel(conflict.entityType)} ${shortId(conflict.entityId)} 已被删除`
      : `${entityTypeLabel(conflict.entityType)} ${shortId(conflict.entityId)} 已从 v${formatNumber(conflict.expectedVersion)} 变为 v${formatNumber(conflict.actualVersion)}`,
  );
  let message: string;
  if (entityConflicts.length > 0) {
    message = `${entityConflicts.join("；")}。你的草稿已安全保留。`;
  } else if (expected !== null && actual !== null) {
    message = `项目已从 ${expected} 变为 ${actual}。你的草稿已安全保留。`;
  } else if (actual !== null) {
    message = `项目已变为 ${actual}。你的草稿已安全保留。`;
  } else {
    message = "你编辑期间项目已发生变化。你的草稿已安全保留。";
  }
  return (
    <Banner
      tone="warn"
      icon="alert"
      title="修订冲突"
      message={message}
      meta={issue.code}
      testId="draft-conflict"
      role="alert"
      action={
        <Button
          label="刷新并保留草稿"
          size="sm"
          icon="refresh"
          testId="refresh-keep-draft"
          disabled={disabled === true}
          onClick={onRefreshKeepDraft}
        />
      }
    />
  );
}

/** Non-conflict failure, including 403: stated in place, never auto-retried. */
export function IssueBanner({
  issue,
  testId = "form-error",
  retryAvailable,
  onRetry,
  title = "请求未能完成。",
}: {
  issue: ConsoleIssue;
  testId?: string | undefined;
  retryAvailable?: boolean | undefined;
  onRetry?: (() => void) | undefined;
  title?: string | undefined;
}) {
  const parts: string[] = [issue.code];
  if (issue.status !== null) {
    parts.push(`HTTP ${formatNumber(issue.status)}`);
  }
  const showRetry = retryAvailable === true && onRetry !== undefined;
  return (
    <Banner
      tone="danger"
      icon="alert"
      title={title}
      message={issue.message}
      meta={parts.join(" · ")}
      testId={testId}
      role="alert"
      action={
        showRetry ? (
          <Button
            label="重试请求"
            size="sm"
            icon="refresh"
            testId="retry-mutation"
            onClick={onRetry}
          />
        ) : undefined
      }
    />
  );
}

/* Figures ------------------------------------------------------------------- */

/** One figure of the overview strip: a number that carries its own context. */
export function Stat({
  label,
  value,
  hint,
  tone = "mute",
  testId,
}: {
  label: string;
  value: string;
  hint: string;
  tone?: BadgeTone | undefined;
  testId?: string | undefined;
}) {
  return (
    <div className={`cx-stat cx-stat--${tone}`} data-testid={testId}>
      <p className="cx-stat__label">{label}</p>
      <p className={`cx-stat__value cx-stat__value--${tone}`}>{value}</p>
      <p className="cx-stat__hint">{hint}</p>
    </div>
  );
}