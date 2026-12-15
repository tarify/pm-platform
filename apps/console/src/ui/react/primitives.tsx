import type { ReactNode } from "react";

export type Tone = "ok" | "warn" | "danger" | "info" | "accent" | "mute";

export function Badge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span className={`cx-badge cx-badge--${tone}`}>
      <span className="cx-badge__dot" />
      {children}
    </span>
  );
}

export function Button({
  children,
  variant = "default",
  size,
  onClick,
  disabled,
  title,
  type = "button",
  testId,
}: {
  children: ReactNode;
  variant?: "default" | "primary" | "ghost";
  size?: "sm";
  onClick?: () => void;
  disabled?: boolean;
  title?: string;
  type?: "button" | "submit";
  testId?: string;
}) {
  const className = [
    "cx-btn",
    variant === "primary" ? "cx-btn--primary" : "",
    variant === "ghost" ? "cx-btn--ghost" : "",
    size === "sm" ? "cx-btn--sm" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <button
      type={type}
      className={className}
      onClick={onClick}
      disabled={disabled}
      title={title}
      data-testid={testId}
    >
      {children}
    </button>
  );
}

export function Card({
  title,
  sub,
  actions,
  testId,
  children,
}: {
  title: string;
  sub?: string;
  actions?: ReactNode;
  testId?: string;
  children: ReactNode;
}) {
  return (
    <section className="cx-card" data-testid={testId}>
      <div className="cx-card__head">
        <span className="cx-card__title">{title}</span>
        {sub === undefined ? null : <span className="cx-card__sub">{sub}</span>}
        {actions === undefined ? null : (
          <span className="cx-card__actions">{actions}</span>
        )}
      </div>
      <div className="cx-card__body">{children}</div>
    </section>
  );
}

export function Banner({
  tone,
  title,
  children,
}: {
  tone: "info" | "warn" | "danger";
  title: string;
  children: ReactNode;
}) {
  return (
    <div className={`cx-banner cx-banner--${tone}`} role="status">
      <div>
        <div className="cx-banner__title">{title}</div>
        <div>{children}</div>
      </div>
    </div>
  );
}

export function Empty({
  title,
  body,
  action,
}: {
  title: string;
  body: string;
  action?: ReactNode;
}) {
  return (
    <div className="cx-empty">
      <div className="cx-empty__title">{title}</div>
      <div>{body}</div>
      {action === undefined ? null : <div style={{ marginTop: 10 }}>{action}</div>}
    </div>
  );
}

export function Segmented({
  value,
  options,
  onChange,
  label,
}: {
  value: string;
  options: readonly { value: string; label: string; count?: number }[];
  onChange: (value: string) => void;
  label: string;
}) {
  return (
    <div className="cx-seg" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          className={`cx-seg__btn${value === option.value ? " is-active" : ""}`}
          aria-pressed={value === option.value}
          onClick={() => {
            onChange(option.value);
          }}
        >
          {option.label}
          {option.count === undefined ? null : (
            <span className="cx-mono cx-muted">{option.count}</span>
          )}
        </button>
      ))}
    </div>
  );
}

export function Field({
  id,
  label,
  hint,
  error,
  children,
}: {
  id: string;
  label: string;
  hint?: string;
  error?: string | null;
  children: ReactNode;
}) {
  return (
    <div className="cx-field">
      <label className="cx-field__label" htmlFor={id}>
        {label}
      </label>
      {children}
      {hint === undefined ? null : <span className="cx-field__hint">{hint}</span>}
      {error === undefined || error === null ? null : (
        <span className="cx-field__error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
