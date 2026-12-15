// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import {
  append,
  classNames,
  clear,
  el,
  findByTestId,
  replaceChildren,
  textNode,
} from "./dom.js";

describe("dom helpers", () => {
  it("sets text through textContent without parsing markup", () => {
    const node = el("p", { text: '<img src=x onerror="alert(1)">' });
    expect(node.textContent).toBe('<img src=x onerror="alert(1)">');
    expect(node.querySelector("img")).toBeNull();
    expect(node.children).toHaveLength(0);
  });

  it("applies safe attributes, skipping false and undefined values", () => {
    const node = el("div", {
      class: "a b",
      testId: "demo",
      attrs: {
        title: "hello",
        "aria-hidden": true,
        "data-zero": 0,
        hidden: false,
        missing: undefined,
        absent: null,
      },
    });
    expect(node.className).toBe("a b");
    expect(node.getAttribute("data-testid")).toBe("demo");
    expect(node.getAttribute("title")).toBe("hello");
    expect(node.getAttribute("aria-hidden")).toBe("true");
    expect(node.getAttribute("data-zero")).toBe("0");
    expect(node.hasAttribute("hidden")).toBe(false);
    expect(node.hasAttribute("missing")).toBe(false);
    expect(node.hasAttribute("absent")).toBe(false);
  });

  it("flattens children, strings, numbers and ignores falsey slots", () => {
    const node = el(
      "div",
      {},
      "one",
      [textNode("two"), null, false, [el("span", { text: "three" })], 4],
      undefined,
    );
    expect(node.textContent).toBe("onetwothree4");
    expect(node.querySelectorAll("span")).toHaveLength(1);
  });

  it("finds test anchors verbatim, including quote characters", () => {
    const root = el("div", {}, el("span", { testId: 'row-"odd"' }), el("span", { testId: "row-normal" }));
    expect(findByTestId(root, 'row-"odd"')).not.toBeNull();
    expect(findByTestId(root, "row-normal")?.getAttribute("data-testid")).toBe(
      "row-normal",
    );
    expect(findByTestId(root, "missing")).toBeNull();
  });

  it("clears and replaces children", () => {
    const root = el("div", {}, "a", "b");
    clear(root);
    expect(root.childNodes).toHaveLength(0);
    append(root, ["c"]);
    replaceChildren(root, ["d", el("em", { text: "e" })]);
    expect(root.textContent).toBe("de");
  });

  it("joins class names without empty fragments", () => {
    expect(classNames("a", false, null, "b", undefined, "")).toBe("a b");
  });
});