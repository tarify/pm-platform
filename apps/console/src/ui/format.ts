/**
 * Presentation-only formatting helpers. They never parse or reshape domain
 * data; unknown values fall through as text so a future server enum is never
 * silently hidden or turned into markup.
 */

const DATE_FORMAT = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

const DATE_TIME_FORMAT = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
  timeZone: "UTC",
});

function parseDate(value: string | null | undefined): Date | null {
  if (value === null || value === undefined || value.length === 0) {
    return null;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function formatDate(
  value: string | null | undefined,
  fallback = "未设置",
): string {
  const parsed = parseDate(value);
  return parsed === null ? fallback : DATE_FORMAT.format(parsed);
}

export function formatDateTime(
  value: string | null | undefined,
  fallback = "未知时间",
): string {
  const parsed = parseDate(value);
  return parsed === null ? fallback : `${DATE_TIME_FORMAT.format(parsed)} UTC`;
}

export function formatNumber(value: number): string {
  return Number.isFinite(value) ? String(value) : "0";
}

export function padCount(value: number): string {
  const safe = Math.max(0, Math.trunc(value));
  return safe < 10 ? `0${safe}` : String(safe);
}

export function countWithCompleteness(
  value: number,
  complete: boolean,
): string {
  return complete ? formatNumber(value) : `${formatNumber(value)}+`;
}

export function percentOf(part: number, total: number): number {
  if (total <= 0) {
    return 0;
  }
  const ratio = (part / total) * 100;
  return Math.max(0, Math.min(100, Math.round(ratio)));
}

export function shortId(value: string, head = 11, tail = 4): string {
  if (value.length <= head + tail + 1) {
    return value;
  }
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

export function initials(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    return "PM";
  }
  const words = trimmed.split(/\s+/u).filter((word) => word.length > 0);
  if (words.length >= 2) {
    const first = words[0]?.charAt(0) ?? "";
    const second = words[1]?.charAt(0) ?? "";
    return `${first}${second}`.toUpperCase();
  }
  const characters = Array.from(trimmed);
  return characters.slice(0, 2).join("").toUpperCase();
}

export function pluralize(
  count: number,
  singular: string,
  plural?: string,
): string {
  if (count === 1) {
    return singular;
  }
  return plural ?? `${singular}s`;
}

export function linesOf(value: string): string[] {
  return value
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function isSemVerLike(value: string): boolean {
  return /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(
    value.trim(),
  );
}