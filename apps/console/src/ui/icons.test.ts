// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { icon } from "./icons.js";

describe("inline icon set", () => {
  it("creates namespaced SVG shapes with the shared 1.7 stroke", () => {
    const node = icon("milestone", { size: 20 });
    expect(node.namespaceURI).toBe("http://www.w3.org/2000/svg");
    expect(node.tagName.toLowerCase()).toBe("svg");
    expect(node.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(node.getAttribute("width")).toBe("20");
    expect(node.getAttribute("stroke-width")).toBe("1.7");
    expect(node.getAttribute("stroke-linecap")).toBe("round");
    expect(node.getAttribute("aria-hidden")).toBe("true");
    expect(node.querySelectorAll("path").length).toBeGreaterThan(0);
  });

  it("renders every icon as inline paths without external references", () => {
    const names = [
      "brand",
      "overview",
      "brief",
      "items",
      "milestone",
      "releases",
      "activity",
      "refresh",
      "plus",
      "close",
      "chevron",
      "check",
      "arrowRight",
      "arrowUpRight",
      "link",
      "alert",
      "info",
      "clock",
      "block",
      "play",
      "cancel",
      "logout",
      "user",
      "calendar",
      "lock",
      "shield",
      "branch",
      "command",
      "sparkle",
      "inbox",
      "dot",
    ] as const;
    for (const name of names) {
      const svg = icon(name);
      const markup = svg.outerHTML;
      expect(markup).not.toContain("href=");
      expect(markup).not.toContain("url(");
      expect(markup).not.toContain("onerror");
      expect(svg.querySelector("image")).toBeNull();
      expect(svg.querySelectorAll("path").length).toBeGreaterThan(0);
    }
  });

  it("applies an optional class name", () => {
    expect(icon("check", { className: "ok" }).getAttribute("class")).toBe("ok");
  });
});