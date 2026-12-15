import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ConsoleApp } from "./app/ConsoleApp.js";
import { clearEntityFocus } from "./app/views/focus.js";
import { resetViewState } from "./app/views/view-state.js";
import { createConsoleController } from "./application/controller.js";
import { createWebCatalogPort, createWebNavigationPort } from "./application/web-workspace-ports.js";
import {
  readAgentAuthorizeQuery,
  resetAgentAuthorizeState,
  setAgentAuthorizeQuery,
} from "./app/agent-authorize-state.js";
import type { ConsoleHandle, ConsoleMountOptions } from "./contracts.js";

/**
 * Mounts one isolated Console instance. No module-global PM state is created.
 *
 * The view-state and entity-focus stores are module scoped so that filters and
 * the selected entity survive a view unmount (I031 AC03); they are cleared here
 * so a new Console instance always starts from a clean session instead of
 * inheriting the previous one's filters.
 *
 * Workspace capability ports (local service): a host that injects none gets the Web
 * adapters — `localStorage` catalog plus disconnect-only navigation — so the
 * browser behaviour is unchanged. Desktop injects its own two adapters and the
 * shared `ConsoleApp` is none the wiser.
 *
 * The first render is flushed synchronously so callers observe a complete DOM
 * as soon as `mountConsole` returns, which the E2E and conflict tests rely on.
 */
export function mountConsole(options: ConsoleMountOptions): ConsoleHandle {
  const { root, ...controllerOptions } = options;
  if (!(root instanceof HTMLElement)) {
    throw new TypeError("mountConsole requires an HTMLElement root.");
  }

  resetViewState();
  clearEntityFocus();
  resetAgentAuthorizeState();
  // `#/agent-authorize?...` carries the CLI's request in the hash query. The
  // route only keeps the path, so the raw query is captured here, before the
  // controller parses the route (browser authorization).
  setAgentAuthorizeQuery(
    typeof window === "undefined"
      ? null
      : readAgentAuthorizeQuery(window.location.hash),
  );

  const controller = createConsoleController(controllerOptions);
  const catalog =
    controllerOptions.workspaceCatalogPort ??
    createWebCatalogPort(controllerOptions.storage);
  const navigation =
    controllerOptions.workspaceNavigationPort ?? createWebNavigationPort();
  const reactRoot = createRoot(root);
  let destroyed = false;

  flushSync(() => {
    reactRoot.render(
      <ConsoleApp controller={controller} catalog={catalog} navigation={navigation} />,
    );
  });

  return {
    actions: controller.actions,
    getModel: () => controller.getModel(),
    destroy: () => {
      if (destroyed) {
        return;
      }
      destroyed = true;
      reactRoot.unmount();
      controller.destroy();
      resetViewState();
      clearEntityFocus();
    },
  };
}
