import { useEffect, useRef, useState } from "react";
import type { ApiBrief, ApiBriefEntry } from "@pm-platform/sdk";
import type { ConsoleActions, ConsoleModel } from "../../contracts.js";
import { formatDateTime } from "../../ui/format.js";
import { Button, Muted, SectionTitle } from "./widgets.js";

const ENTRY_KIND_LABEL: Readonly<Record<string, string>> = {
  statement: "原话",
  discussion: "讨论",
};

/**
 * Two-dimensional author: an agent entry also names the owner it acted for.
 * Both dimensions come from the server, so the console never guesses identity.
 */
function entryActor(entry: ApiBriefEntry): string {
  const actor = entry.actor;
  const name = actor.displayName ?? actor.actorId;
  if (actor.actorKind !== "agent") {
    return name;
  }
  const owner = actor.ownerDisplayName ?? actor.ownerActorId;
  return owner === null ? name : `${owner} · ${name}`;
}

/**
 * Brief timeline (B069): the captured statement is the immutable first entry and
 * every later note is appended, never edited. The list is server state; the
 * composer only shapes one discussion command, and the original statement stays
 * in the entity field so search and filters keep working on it.
 *
 * When the timeline cannot be read (an old project, a failed request) the panel
 * still shows `brief.statement` so the reader never loses the original text.
 */
export function BriefTimeline({
  model,
  actions,
  brief,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
  brief: ApiBrief;
}) {
  const projectId = model.projectId ?? "";
  const revision = model.snapshot?.revision ?? 0;
  const [entries, setEntries] = useState<readonly ApiBriefEntry[]>([]);
  const [status, setStatus] = useState<"loading" | "ready">("loading");
  const [body, setBody] = useState("");
  const stamp = `${projectId}:${brief.id}:${String(revision)}`;
  const seen = useRef<string | null>(null);

  useEffect(() => {
    if (projectId === "") {
      return;
    }
    if (seen.current === stamp) {
      return;
    }
    seen.current = stamp;
    let cancelled = false;
    setStatus("loading");
    void actions.loadBriefEntries(brief.id).then((rows) => {
      if (!cancelled) {
        setEntries(rows);
        setStatus("ready");
      }
    });
    return () => {
      cancelled = true;
    };
  }, [stamp, projectId, brief.id]);

  const busy = model.busy !== null;
  const trimmed = body.trim();
  const submit = (): void => {
    if (trimmed.length === 0 || busy) {
      return;
    }
    setBody("");
    void actions.appendBriefEntry(brief.id, {
      entryKind: "discussion",
      body: trimmed,
    });
  };

  const titleId = `brief-timeline-${brief.id}`;
  const statementOnly =
    status === "ready" && entries.length === 0 ? brief.statement : null;

  return (
    <section aria-labelledby={titleId} data-testid={`brief-timeline-${brief.id}`}>
      <SectionTitle id={titleId}>
        {entries.length === 0 ? "原话与讨论" : `原话与讨论 · ${String(entries.length)}`}
      </SectionTitle>

      {status === "loading" && entries.length === 0 ? (
        <Muted>正在读取讨论记录…</Muted>
      ) : statementOnly === null && entries.length === 0 ? (
        <Muted>尚未记录任何条目。</Muted>
      ) : (
        <div className="cx-list cx-list--timeline">
          {statementOnly === null ? null : (
            <div className="cx-list__row" data-kind="statement">
              <span className="cx-tl__dot" aria-hidden="true" />
              <span className="cx-list__main">
                <span className="cx-tl__head">
                  <span className="cx-tl__action">{ENTRY_KIND_LABEL.statement}</span>
                </span>
                <blockquote className="cx-quote">{statementOnly}</blockquote>
              </span>
            </div>
          )}
          {entries.map((entry) => (
            <div
              className="cx-list__row"
              key={entry.entryId}
              data-kind={entry.entryKind}
              data-testid={`brief-entry-${entry.entryId}`}
            >
              <span className="cx-tl__dot" aria-hidden="true" />
              <span className="cx-list__main">
                <span className="cx-tl__head">
                  <span className="cx-tl__action">
                    {ENTRY_KIND_LABEL[entry.entryKind] ?? entry.entryKind}
                  </span>
                  <span className="cx-tl__command">{entryActor(entry)}</span>
                </span>
                {entry.entryKind === "statement" ? (
                  <blockquote className="cx-quote">{entry.body}</blockquote>
                ) : (
                  <span className="cx-tl__body">{entry.body}</span>
                )}
                <span className="cx-tl__meta">{formatDateTime(entry.occurredAt)}</span>
              </span>
            </div>
          ))}
        </div>
      )}

      <div className="cx-entry">
        <label className="cx-entry__label" htmlFor={`brief-entry-input-${brief.id}`}>
          追加讨论
        </label>
        <textarea
          id={`brief-entry-input-${brief.id}`}
          className="cx-input cx-entry__input"
          rows={2}
          value={body}
          placeholder="记录一段讨论、澄清或新的说法；原话条目不会被改写。"
          data-testid={`brief-entry-input-${brief.id}`}
          disabled={busy}
          onChange={(event) => {
            setBody(event.target.value);
          }}
        />
        <div className="cx-entry__foot">
          <Muted>条目只追加，捕获时的原话保持不变。</Muted>
          <Button
            label="追加条目"
            variant="secondary"
            size="sm"
            testId={`brief-entry-submit-${brief.id}`}
            disabled={busy || trimmed.length === 0}
            onClick={submit}
          />
        </div>
      </div>
    </section>
  );
}
