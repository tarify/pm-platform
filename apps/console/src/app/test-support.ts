import { act } from "react";
import { createRoot } from "react-dom/client";
import type { ReactNode } from "react";
import type {
  ConsoleActions,
  ConsoleController,
  ConsoleModel,
} from "../contracts.js";

interface ActEnvironment {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
}

export interface MountedReact {
  readonly container: HTMLElement;
  readonly unmount: () => Promise<void>;
}

/** Renders a React tree into the document and flushes effects. */
export async function mountReact(node: ReactNode): Promise<MountedReact> {
  (globalThis as ActEnvironment).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(node);
    await Promise.resolve();
  });
  return {
    container,
    unmount: async () => {
      await act(async () => {
        root.unmount();
        await Promise.resolve();
      });
      container.remove();
    },
  };
}

export async function click(element: Element | null): Promise<void> {
  if (element === null) {
    throw new Error("click target is missing.");
  }
  await act(async () => {
    (element as HTMLElement).click();
    await Promise.resolve();
  });
}

export async function type(
  input: HTMLInputElement,
  value: string,
): Promise<void> {
  await act(async () => {
    // React tracks the last value it rendered; assigning through the native
    // setter makes it observe the change and fire onChange.
    // eslint-disable-next-line @typescript-eslint/unbound-method -- the native setter must run with the input as `this`
    const setter = Object.getOwnPropertyDescriptor(
      globalThis.HTMLInputElement.prototype,
      "value",
    )?.set;
    if (setter === undefined) {
      input.value = value;
    } else {
      setter.call(input, value);
    }
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
}

export async function selectOption(
  select: HTMLSelectElement,
  value: string,
): Promise<void> {
  await act(async () => {
    // Same native-setter trick as `type`, so React sees the controlled change.
    // eslint-disable-next-line @typescript-eslint/unbound-method -- the native setter must run with the select as `this`
    const setter = Object.getOwnPropertyDescriptor(
      globalThis.HTMLSelectElement.prototype,
      "value",
    )?.set;
    if (setter === undefined) {
      select.value = value;
    } else {
      setter.call(select, value);
    }
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await Promise.resolve();
  });
}

export async function press(
  input: HTMLInputElement,
  key: string,
): Promise<void> {
  await act(async () => {
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
    );
    await Promise.resolve();
  });
}

export interface FakeController extends ConsoleController {
  emit(model: ConsoleModel): void;
}

export function createFakeController(
  initial: ConsoleModel,
  actions: ConsoleActions,
): FakeController {
  let model = initial;
  const listeners = new Set<(next: Readonly<ConsoleModel>) => void>();
  return {
    actions,
    getModel: () => model,
    getClient: () => null,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    destroy: () => {
      listeners.clear();
    },
    emit: (next) => {
      model = next;
      for (const listener of [...listeners]) {
        listener(model);
      }
    },
  };
}

export class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  public failing = false;

  get length(): number {
    return this.values.size;
  }

  clear(): void {
    this.values.clear();
  }

  getItem(key: string): string | null {
    if (this.failing) {
      throw new Error("storage unavailable");
    }
    return this.values.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    if (this.failing) {
      throw new Error("storage unavailable");
    }
    this.values.delete(key);
  }

  setItem(key: string, value: string): void {
    if (this.failing) {
      throw new Error("storage unavailable");
    }
    this.values.set(key, value);
  }
}
