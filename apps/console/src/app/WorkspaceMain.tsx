import type { ReactNode } from "react";
import type { ConsoleActions, ConsoleModel } from "../contracts.js";
import { el } from "../ui/dom.js";
import { formatDate, shortId } from "../ui/format.js";
import { DomSlot } from "../ui/react/DomSlot.js";
import { renderGlobalFeedback, renderPage } from "../views/render-console.js";
import { ActivityView } from "./views/ActivityView.js";
import { AgentsView } from "./views/AgentsView.js";
import { AuditView } from "./views/AuditView.js";
import { BriefsView } from "./views/BriefsView.js";
import { DecisionsView } from "./views/DecisionsView.js";
import { ItemsView } from "./views/ItemsView.js";
import { MembersView } from "./views/MembersView.js";
import { MilestonesView } from "./views/MilestonesView.js";
import { OverviewView } from "./views/OverviewView.js";
import { ReleasesView } from "./views/ReleasesView.js";

function pageFor(model: ConsoleModel, actions: ConsoleActions): ReactNode {
  if (model.snapshot === null) {
    return <DomSlot element={renderPage(model, actions)} />;
  }
  switch (model.route.section) {
    case "overview":
      return <OverviewView model={model} actions={actions} />;
    case "briefs":
      return <BriefsView model={model} actions={actions} />;
    case "items":
      return <ItemsView model={model} actions={actions} />;
    case "milestones":
      return <MilestonesView model={model} actions={actions} />;
    case "releases":
      return <ReleasesView model={model} actions={actions} />;
    case "activity":
      return <ActivityView model={model} actions={actions} />;
    case "decisions":
      return <DecisionsView model={model} actions={actions} />;
    case "members":
      return <MembersView model={model} actions={actions} />;
    case "audit":
      return <AuditView model={model} actions={actions} />;
    case "agents":
      return <AgentsView model={model} actions={actions} />;
    default:
      return <DomSlot element={renderPage(model, actions)} />;
  }
}

/**
 * Workspace column: global feedback, the routed page and the project footer.
 * Migrated sections render through React; the remaining ones still arrive as a
 * controlled DOM slot until their own migration lands.
 */
export function WorkspaceMain({
  model,
  actions,
}: {
  model: ConsoleModel;
  actions: ConsoleActions;
}) {
  const projectId = model.projectId ?? "";
  const feedback =
    model.snapshot === null ? [] : renderGlobalFeedback(model, actions);
  const feedbackElement =
    feedback.length === 0
      ? null
      : el("div", { class: "cx-workspace__feedback" }, ...feedback);

  return (
    <main
      className="cx-workspace"
      id="workspace"
      tabIndex={-1}
      data-focus-fallback="true"
    >
      <div className="cx-workspace__inner">
        {feedbackElement === null ? null : <DomSlot element={feedbackElement} />}
        {pageFor(model, actions)}
        <footer className="cx-workspace__foot">
          <span className="cx-workspace__foot-name">
            {model.snapshot?.project.name ?? "项目"}
          </span>
          <span>
            {model.snapshot === null
              ? "加载中"
              : `更新于 ${formatDate(model.snapshot.project.updatedAt)}`}
          </span>
          <span className="cx-workspace__foot-id cx-mono">
            {`项目 ${shortId(projectId, 12, 4)}`}
          </span>
        </footer>
      </div>
    </main>
  );
}
