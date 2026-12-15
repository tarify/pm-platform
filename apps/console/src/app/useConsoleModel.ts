import { useLayoutEffect, useState } from "react";
import { flushSync } from "react-dom";
import type { ConsoleController, ConsoleModel } from "../contracts.js";

/**
 * Subscribes the React tree to the framework-agnostic controller.
 *
 * Controller notifications are applied with `flushSync` so the DOM is updated
 * before the notifying call returns, which keeps the previous synchronous
 * behaviour that E2E and conflict tests rely on.
 */
export function useConsoleModel(
  controller: ConsoleController,
): Readonly<ConsoleModel> {
  const [model, setModel] = useState<Readonly<ConsoleModel>>(() =>
    controller.getModel(),
  );

  useLayoutEffect(() => {
    const unsubscribe = controller.subscribe((next) => {
      flushSync(() => {
        setModel(next);
      });
    });
    const current = controller.getModel();
    setModel((previous) => (previous === current ? previous : current));
    return unsubscribe;
  }, [controller]);

  return model;
}
