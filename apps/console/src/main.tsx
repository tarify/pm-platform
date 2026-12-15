import { mountConsole } from "./mount.js";

const root = document.querySelector<HTMLElement>("#app");
if (root === null) {
  throw new Error("The Console root element #app is missing.");
}

// local access: the Console is delivered to a standard browser only. There is
// no desktop shell, no preload bridge and no injected local-settings port, so a
// mounted Console can never reach local file or IPC capabilities.
mountConsole({
  root,
  apiBaseUrl: window.location.origin,
});
