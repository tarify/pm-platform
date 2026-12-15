// @vitest-environment happy-dom
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandPanel } from "./CommandPanel.js";
import { click, mountReact, press, type } from "./test-support.js";
import {
  PROJECT_ID,
  createActions,
  createReadyModel,
} from "../views/test-support.js";

afterEach(() => {
  document.body.replaceChildren();
});

async function render(): Promise<{
  container: HTMLElement;
  calls: ReturnType<typeof createActions>["calls"];
  onClose: ReturnType<typeof vi.fn>;
  input: HTMLInputElement;
}> {
  const { actions, calls } = createActions();
  const model = createReadyModel();
  const onClose = vi.fn();
  const { container } = await mountReact(
    createElement(CommandPanel, { model, actions, onClose }),
  );
  const input = container.querySelector<HTMLInputElement>(
    '[data-testid="command-input"]',
  );
  if (input === null) {
    throw new Error("command input is missing.");
  }
  return { container, calls, onClose, input };
}

describe("command panel", () => {
  it("lists views, actions and loaded entities", async () => {
    const { container } = await render();
    expect(container.querySelector('[data-testid="command-item-view-items"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="command-item-action-refresh"]')).not.toBeNull();
    expect(container.textContent).toContain("Unified console core flow");
  });

  it("filters by keyword and runs the highlighted entry with Enter", async () => {
    const { container, calls, input } = await render();
    await type(input, "工作项");
    await press(input, "Enter");
    expect(calls.navigate).toEqual([[`#/projects/${PROJECT_ID}/items`]]);
    expect(container.querySelectorAll(".cx-cmd__item").length).toBeGreaterThan(0);
  });

  it("moves the selection with arrow keys before running", async () => {
    const { calls, input } = await render();
    await press(input, "ArrowDown");
    await press(input, "Enter");
    expect(calls.navigate).toEqual([[`#/projects/${PROJECT_ID}/briefs`]]);
  });

  it("opens an item deep link", async () => {
    const { container, calls } = await render();
    await click(container.querySelector('[data-testid="command-item-item-item_item01"]'));
    expect(calls.navigate).toEqual([
      [`#/projects/${PROJECT_ID}/items/item_item01`],
    ]);
  });

  it("closes on Escape and reports no match", async () => {
    const { container, onClose, input } = await render();
    await type(input, "zzzz-no-match");
    expect(container.textContent).toContain("没有匹配项");
    await press(input, "Escape");
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
