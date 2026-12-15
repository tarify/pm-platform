import { useEffect, useRef, useState } from "react";
import type { ApiEntityHistoryEntry } from "@pm-platform/sdk";
import type { ConsoleActions, ConsoleModel } from "../../contracts.js";
import {
  actionLabel,
  historyChangeLabel,
  historyFieldLabel,
  statusLabel,
} from "../../ui/labels.js";
import { formatDateTime } from "../../ui/format.js";
import { Muted, SectionTitle } from "./widgets.js";

/** The three entities that keep a member-visible history row per change. */
export type HistoryEntityType = "brief" | "item" | "decision";

interface HistoryState {
  readonly status: "loading" | "ready";
  readonly rows: readonly ApiEntityHistoryEntry[];
}

const EMPTY_HISTORY: HistoryState = { status: "loading", rows: [] };

/**
 * Two-dimensional author: an agent change also names the owner it acted for.
 * The server derives both, so the console never guesses an identity.
 */
function actorName(entry: ApiEntityHistoryEntry): string {
  const actor = entry.actor;
  const name = actor.displayName ?? actor.actorId;
  if (actor.actorKind !== "agent") {
    return name;
  }
  const owner = actor.ownerDisplayName ?? actor.ownerActorId;
  return owner === null ? name : `${owner} · ${name}`;
}

/**
 * Field-level before/after text. Values are shown verbatim because the history
 * is evidence, not a summary; only a missing value reads as 空.
 */
function displayValue(value: string | null, field: string): string {
  if (value === null) {
    return "空";
  }
  return field === "status" ? statusLabel(value) : value;
}

function deltaText(entry: ApiEntityHistoryEntry): string | null {
  const parts: string[] = [];
  for (const change of entry.fields) {
    parts.push(
      `${historyFieldLabel(change.field)}：${displayValue(change.from, change.field)} → ${displayValue(change.to, change.field)}`,
    );
  }
  if (parts.length === 0 && (entry.from !== null || entry.to !== null)) {
    const field = entry.changeKind === "status" ? "status" : "";
    parts.push(
      `${displayValue(entry.from, field)} → ${displayValue(entry.to, field)}`,
    );
  }
  return parts.length === 0 ? null : parts.join(" · ");
}

/**
 * Member-visible status, field, link and entry history of one entity (B070).
 *
 * The read is replayed after every successful write, so the timeline the reader
 * sees is the same one the server recorded, never an optimistic local guess.
 * A failed read leaves the previous rows in place and reports through the
 * shared issue banner instead of claiming the entity has no history.
 */
export function EntityHistory({
  model,
  actions,
  entityType,
  entityId,
  heading = "操作历史",
  testId,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
  entityType: HistoryEntityType;
  entityId: string;
  heading?: string;
  testId?: string;
}) {
  const projectId = model.projectId ?? "";
  const revision = model.snapshot?.revision ?? 0;
  const [state, setState] = useState<HistoryState>(EMPTY_HISTORY);
  const stamp = `${projectId}:${entityType}:${entityId}:${String(revision)}`;
  const seen = useRef<string | null>(null);

  useEffect(() => {
    if (projectId === "" || seen.current === stamp) {
      return;
    }
    seen.current = stamp;
    let cancelled = false;
    setState((previous) => ({ status: "loading", rows: previous.rows }));
    void actions.loadEntityHistory(entityType, entityId).then((rows) => {
      if (!cancelled) {
        setState({ status: "ready", rows });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [stamp, projectId, entityType, entityId]);

  const rows = [...state.rows].reverse();
  const titleId = `${entityType}-history-${entityId}`;

  return (
    <section aria-labelledby={titleId} data-testid={testId ?? titleId}>
      <SectionTitle id={titleId}>{heading}</SectionTitle>
      {state.status === "loading" && state.rows.length === 0 ? (
        <Muted>正在读取操作历史…</Muted>
      ) : rows.length === 0 ? (
        <Muted>尚无操作历史。</Muted>
      ) : (
        <div className="cx-list cx-list--timeline">
          {rows.map((entry) => {
            const delta = deltaText(entry);
            return (
              <div
                className="cx-list__row"
                key={entry.historyId}
                data-kind={entry.changeKind}
                data-testid={`history-row-${entry.historyId}`}
              >
                <span className="cx-tl__dot" aria-hidden="true" />
                <span className="cx-list__main">
                  <span className="cx-tl__head">
                    <span className="cx-tl__action">
                      {historyChangeLabel(entry.changeKind)}
                    </span>
                    <span className="cx-tl__command">
                      {actionLabel(entry.commandType)}
                    </span>
                  </span>
                  {delta === null ? null : (
                    <span className="cx-tl__delta">{delta}</span>
                  )}
                  <span className="cx-tl__meta">
                    {`${actorName(entry)} · ${formatDateTime(entry.occurredAt)}`}
                  </span>
                </span>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
