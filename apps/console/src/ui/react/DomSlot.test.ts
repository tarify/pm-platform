// @vitest-environment happy-dom
import { act, createElement, useState } from "react";
import { describe, expect, it } from "vitest";
import { mountReact } from "../../app/test-support.js";
import { DomSlot } from "./DomSlot.js";

function makeField(value: string): HTMLElement {
  const wrapper = document.createElement("div");
  const input = document.createElement("input");
  input.setAttribute("data-testid", "slot-field");
  input.value = value;
  wrapper.append(input);
  return wrapper;
}

/**
 * Mirrors the drawer: it marks one control as the initial focus target and
 * focuses it in a microtask while the node is being constructed.
 */
function makeForm(value: string): HTMLElement {
  const wrapper = document.createElement("div");
  const first = document.createElement("input");
  first.setAttribute("data-testid", "slot-first");
  first.setAttribute("data-autofocus", "true");
  const field = document.createElement("input");
  field.setAttribute("data-testid", "slot-field");
  field.value = value;
  wrapper.append(first, field);
  queueMicrotask(() => {
    if (wrapper.isConnected) {
      first.focus();
    }
  });
  return wrapper;
}

let setFormVersion: ((value: number) => void) | null = null;

function FormHost() {
  const [version, set] = useState(0);
  setFormVersion = set;
  return createElement(DomSlot, {
    element: makeForm(`value-${String(version)}`),
  });
}

let setVersion: ((value: number) => void) | null = null;

function Host() {
  const [version, set] = useState(0);
  setVersion = set;
  return createElement(DomSlot, { element: makeField(`value-${String(version)}`) });
}

describe("DomSlot", () => {
  it("restores focus and caret after the projection is replaced", async () => {
    const { container, unmount } = await mountReact(createElement(Host));
    const first = container.querySelector<HTMLInputElement>(
      '[data-testid="slot-field"]',
    );
    expect(first).not.toBeNull();
    if (first === null) {
      return;
    }
    first.focus();
    first.value = "abcdef";
    first.setSelectionRange(2, 4);

    await act(async () => {
      setVersion?.(1);
      await Promise.resolve();
    });

    const next = container.querySelector<HTMLInputElement>(
      '[data-testid="slot-field"]',
    );
    expect(next).not.toBeNull();
    expect(next).not.toBe(first);
    expect(document.activeElement).toBe(next);
    expect(next?.selectionStart).toBe(2);
    expect(next?.selectionEnd).toBe(4);
    await unmount();
  });

  it("does not steal focus from outside the slot", async () => {
    const outside = document.createElement("button");
    document.body.append(outside);
    const { unmount } = await mountReact(createElement(Host));
    outside.focus();
    await act(async () => {
      setVersion?.(2);
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(outside);
    outside.remove();
    await unmount();
  });

  it("wins over the rebuilt drawer's initial-focus microtask", async () => {
    const { container, unmount } = await mountReact(createElement(FormHost));
    const first = container.querySelector<HTMLInputElement>(
      '[data-testid="slot-field"]',
    );
    expect(first).not.toBeNull();
    if (first === null) {
      return;
    }
    first.focus();
    first.value = "abcdef";
    first.setSelectionRange(1, 3);

    await act(async () => {
      setFormVersion?.(1);
      await Promise.resolve();
    });

    const field = container.querySelector<HTMLInputElement>(
      '[data-testid="slot-field"]',
    );
    expect(document.activeElement).toBe(field);
    expect(field?.selectionStart).toBe(1);
    expect(field?.selectionEnd).toBe(3);
    await unmount();
  });
});
