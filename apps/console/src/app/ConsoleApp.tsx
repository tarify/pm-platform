import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ConsoleActions, ConsoleController, ConsoleModel } from "../contracts.js";
import type { AdminSection } from "../contracts.js";
import {
  isWorkspacePortError,
  type WorkspaceCatalogPort,
  type WorkspaceCatalogSnapshot,
  type WorkspaceEntry,
  type WorkspaceNavigationPort,
} from "../application/workspace-ports.js";
import {
  createWebCatalogPort,
  createWebNavigationPort,
} from "../application/web-workspace-ports.js";
import { adminHash, consoleHash } from "../router.js";
import { restoreFocusAfterRender } from "../ui/drawer.js";
import { DomSlot } from "../ui/react/DomSlot.js";
import {
  renderWorkspaceOverlays,
} from "../views/render-console.js";
import { AppShell } from "./AppShell.js";
import { getAgentAuthorizeQuery } from "./agent-authorize-state.js";
import { AgentAuthorizeView } from "./views/AgentAuthorizeView.js";
import { CommandPanel } from "./CommandPanel.js";
import { ConnectFlow } from "./connect/ConnectFlow.js";
import { useMobileScrollLock } from "./mobile.js";
import { useConsoleModel } from "./useConsoleModel.js";
import { clearEntityFocus } from "./views/focus.js";
import { WorkspaceMain } from "./WorkspaceMain.js";
import { WorkspaceSwitcher } from "./WorkspaceSwitcher.js";

// The admin surface is a separate permission domain and a separate chunk; it is
// only fetched when a #/admin route is opened.
const AdminApp = lazy(() => import("./admin/AdminApp.js"));

function sameEntries(
  left: readonly WorkspaceEntry[],
  right: readonly WorkspaceEntry[],
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  return left.every((entry, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      entry.id === other.id &&
      entry.origin === other.origin &&
      entry.label === other.label &&
      entry.kind === other.kind &&
      entry.lastUsedAt === other.lastUsedAt &&
      entry.recentProjectIds.join(",") === other.recentProjectIds.join(",")
    );
  });
}

/**
 * The single Console application (local service).
 *
 * Web and Desktop share every view, controller, switch confirmation and session
 * teardown here. The only host difference is which `WorkspaceCatalogPort` /
 * `WorkspaceNavigationPort` the mount supplied, so this component has no
 * desktop branch and no duplicated business logic.
 */
export function ConsoleApp({
  controller,
  catalog: injectedCatalog,
  navigation: injectedNavigation,
}: {
  controller: ConsoleController;
  /** Absent only in a host that mounts `ConsoleApp` directly; Web is default. */
  catalog?: WorkspaceCatalogPort;
  navigation?: WorkspaceNavigationPort;
}) {
  const model = useConsoleModel(controller);
  const actions: ConsoleActions = controller.actions;
  const rootRef = useRef<HTMLDivElement>(null);

  // The Web adapters are the default host, so a caller that mounts this
  // component directly (tests, an embedded page) still gets a working catalog
  // instead of an empty switcher.
  const catalog = useMemo(
    () => injectedCatalog ?? createWebCatalogPort(),
    [injectedCatalog],
  );
  const navigation = useMemo(
    () => injectedNavigation ?? createWebNavigationPort(),
    [injectedNavigation],
  );

  const [commandOpen, setCommandOpen] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<WorkspaceCatalogSnapshot>({
    entries: [],
    activeId: null,
    configVersion: null,
  });
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);

  const canNavigate = navigation?.canNavigate === true;
  const allowRemoteOrigins = !canNavigate;
  // Catalog add/remove is reserved to the managed-local page (local service).
  // Web owns its localStorage catalog and is unrestricted; the Desktop port
  // reports the main process's answer.
  const canManageCatalog = catalog.canManage !== false;

  const adminSection: AdminSection | null =
    model.route.section === "admin"
      ? (model.route.adminSection ?? "overview")
      : null;
  // The authorization page is served outside the shell on purpose (browser authorization):
  // it belongs to no project and its only exits are the two CLI callbacks.
  const agentAuthorize = model.route.section === "agent-authorize";
  const showConnect =
    !model.connected ||
    (adminSection === null && !agentAuthorize && model.projectId === null);
  const adminClient = controller.getClient();
  const writableModel = model as ConsoleModel;
  const overlays = renderWorkspaceOverlays(writableModel, actions);
  // The React panels lock the page themselves; this covers the drawer and every
  // dialog that still arrives through the DOM slot.
  useMobileScrollLock(overlays.hasDialog);

  // A same-origin cookie silently restores the session; a 401 leaves the
  // connect page in place.
  useEffect(() => {
    void actions.restoreSession();
  }, [actions]);

  // The deployment profile decides which management entries exist. It is read
  // from the serving origin and never guessed (Solo credentials).
  useEffect(() => {
    void actions.probeDeploymentProfile();
  }, [actions]);

  useEffect(() => {
    if (model.connected && model.tenantAdmin === "unknown") {
      void actions.probeTenantAdmin();
    }
  }, [model.connected, model.tenantAdmin, actions]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setCommandOpen((open) => !open);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  const applySnapshot = useCallback((next: WorkspaceCatalogSnapshot): void => {
    setSnapshot((current) =>
      sameEntries(current.entries, next.entries) &&
      current.activeId === next.activeId &&
      current.configVersion === next.configVersion
        ? current
        : next,
    );
  }, []);

  // The catalog is host-owned state; read it once at mount and never guess it.
  useEffect(() => {
    let cancelled = false;
    void catalog
      .read()
      .then((next) => {
        if (!cancelled) {
          applySnapshot(next);
        }
      })
      .catch(() => {
        // A broken catalog only disables the switcher list; the session and
        // the connect flow keep working (local service rollback).
      });
    return () => {
      cancelled = true;
    };
  }, [catalog, applySnapshot]);

  // Recording recency mutates the snapshot it reads, so it must run once per
  // (origin, project) pair rather than once per snapshot change.
  const recordedRef = useRef<string | null>(null);
  const entriesRef = useRef<readonly WorkspaceEntry[]>([]);
  entriesRef.current = snapshot.entries;

  useEffect(() => {
    if (!model.connected || model.projectId === null) {
      return;
    }
    const origin = model.apiBaseUrl;
    const projectId = model.projectId;
    const key = `${origin}\u0000${projectId}`;
    if (recordedRef.current === key) {
      return;
    }
    recordedRef.current = key;
    const match = entriesRef.current.find((entry) => entry.origin === origin);
    // The Web catalog learns an address by opening it; Desktop resolves `id`
    // from its own catalog, so the id is only a hint there.
    const id = match?.id ?? `ws_${origin.replace(/[^a-z0-9]/giu, "").slice(0, 24)}`;
    void catalog
      .recordUse({ id, origin, projectId, now: new Date().toISOString() })
      .then(applySnapshot)
      .catch(() => {
        // Recording recency is best effort; never fail the session over it.
      });
  }, [catalog, model.connected, model.projectId, model.apiBaseUrl, applySnapshot]);

  useEffect(() => {
    if (!model.connected) {
      return;
    }
    const match = snapshot.entries.find((entry) => entry.origin === model.apiBaseUrl);
    if (match !== null && match !== undefined && match.id !== snapshot.activeId) {
      setSnapshot((current) => ({ ...current, activeId: match.id }));
    }
  }, [snapshot.entries, snapshot.activeId, model.connected, model.apiBaseUrl]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (root === null) {
      return;
    }
    restoreFocusAfterRender(root, overlays.hasDialog);
  });

  // A pending entity jump belongs to the project it was requested in. A project
  // change or a disconnect must not let the next project consume it, so the
  // channel is cleared whenever the project identity changes.
  useEffect(() => {
    clearEntityFocus();
  }, [model.projectId, model.connected]);

  /**
   * Shared switch state machine (local service).
   *
   * 1. Desktop: `prepare` validates the target and its health/capabilities. A
   *    failure keeps the current page and shows a sanitized reason.
   * 2. Only after a successful prepare does the shared teardown run: cancel
   *    requests, drop the session, clear the project, deep link and drafts.
   * 3. Desktop: `commit` performs the bounded whole-page load. Web: the
   *    teardown alone is the switch, and the connect form takes over.
   *
   * A commit failure is fail-closed: no old session is restored and no secret
   * is replayed against another service.
   */
  const selectWorkspace = (id: string): void => {
    setSwitcherOpen(false);
    setSwitchError(null);
    const teardown = (): void => {
      if (model.connected) {
        actions.disconnect();
      }
    };
    if (navigation === undefined || !navigation.canNavigate) {
      setSnapshot((current) => ({ ...current, activeId: id }));
      teardown();
      return;
    }
    setSwitching(true);
    void navigation
      .prepare(id)
      .then(async (preparation) => {
        teardown();
        await navigation.commit(preparation);
      })
      .catch((error: unknown) => {
        setSwitchError(
          isWorkspacePortError(error)
            ? error.message
            : "切换失败，已保持当前位置。",
        );
        setSwitcherOpen(true);
      })
      .finally(() => {
        setSwitching(false);
      });
  };

  const addWorkspace = (input: { label: string; origin: string }): void => {
    setSwitchError(null);
    void catalog
      .add(input)
      .then(applySnapshot)
      .catch((error: unknown) => {
        setSwitchError(
          isWorkspacePortError(error) ? error.message : "新增工作区失败。",
        );
      });
  };

  // The desktop shell owns the catalog writes (local access), so the
  // Console asks it to open the host page instead of writing the catalog.
  const openShell = (): void => {
    setSwitchError(null);
    void catalog.openShell?.().catch((error: unknown) => {
      setSwitchError(
        isWorkspacePortError(error) ? error.message : "打开桌面壳失败，请稍后重试。",
      );
    });
  };

  const dropWorkspace = (id: string): void => {
    setSwitchError(null);
    void catalog
      .remove(id)
      .then(applySnapshot)
      .catch((error: unknown) => {
        setSwitchError(
          isWorkspacePortError(error) ? error.message : "移除工作区失败。",
        );
      });
  };

  return (
    <div className="cx-root" lang="zh-CN" ref={rootRef}>
      {agentAuthorize ? (
        <AgentAuthorizeView
          model={model}
          actions={actions}
          query={getAgentAuthorizeQuery()}
          onOpenSettings={
            canNavigate
              ? undefined
              : () => {
                  actions.navigate("#/welcome");
                }
          }
        />
      ) : showConnect ? (
        <ConnectFlow
          model={model}
          actions={actions}
          workspaces={snapshot.entries}
          activeWorkspaceId={snapshot.activeId}
          allowRemoteOrigins={allowRemoteOrigins}
          canManageCatalog={canManageCatalog}
          onSelectWorkspace={selectWorkspace}
          onRemoveWorkspace={dropWorkspace}
        />
      ) : adminSection !== null && adminClient !== null ? (
        <Suspense
          fallback={
            <div className="cx-admin-loading" role="status">
              正在加载后台管理…
            </div>
          }
        >
          <AdminApp
            client={adminClient}
            section={adminSection}
            onNavigate={(next) => {
              actions.navigate(adminHash(next));
            }}
            onExit={() => {
              actions.navigate(
                model.projectId === null
                  ? "#/welcome"
                  : consoleHash("overview", model.projectId),
              );
            }}
          />
        </Suspense>
      ) : (
        <AppShell
          model={model}
          actions={actions}
          adminVisible={
            model.tenantAdmin !== "denied" &&
            model.deploymentProfile !== "solo"
          }
          loginVisible={model.deploymentProfile !== "solo"}
          onOpenAdmin={() => {
            actions.navigate(adminHash("overview"));
          }}
          onOpenCommand={() => {
            setCommandOpen(true);
          }}
          onOpenSwitcher={() => {
            setSwitcherOpen(true);
          }}
        >
          <WorkspaceMain model={writableModel} actions={actions} />
        </AppShell>
      )}

      <DomSlot element={overlays.element} />

      {commandOpen ? (
        <CommandPanel
          model={model}
          actions={actions}
          onClose={() => {
            setCommandOpen(false);
          }}
        />
      ) : null}

      {switcherOpen ? (
        <WorkspaceSwitcher
          workspaces={snapshot.entries}
          activeId={snapshot.activeId}
          current={{
            origin: model.apiBaseUrl,
            projectId: model.projectId,
            projectName: model.snapshot?.project.name ?? null,
          }}
          projects={model.connection?.projects ?? []}
          recentProjectIds={model.recentProjectIds}
          busy={model.busy !== null || switching}
          switchMode={canNavigate ? "navigate" : "reconnect"}
          allowRemoteOrigins={allowRemoteOrigins}
          canManage={canManageCatalog}
          switchError={switchError}
          onSelect={selectWorkspace}
          onRemove={dropWorkspace}
          onAdd={addWorkspace}
          onOpenShell={catalog.openShell === undefined ? undefined : openShell}
          onOpenProject={(projectId) => {
            setSwitcherOpen(false);
            void actions.openProject(projectId);
          }}
          onBootstrapProject={(draft) => {
            // Creating a project ends in the new project, not in this panel:
            // the controller opens it and the shell re-renders behind us. The
            // panel closes first so a failure lands in the workspace feedback
            // (with its retry) instead of behind an open dialog.
            setSwitcherOpen(false);
            void actions.bootstrapProject(draft);
          }}
          onClose={() => {
            setSwitcherOpen(false);
          }}
        />
      ) : null}
    </div>
  );
}
