import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * I034 slice 4b-1 — the responsive table contract, stylesheet half.
 *
 * The console is a browser package, so its own tests may not import a Node
 * builtin; the rules the mobile layout is built from are therefore pinned here,
 * next to the other source-level contracts. The DOM half of the same contract
 * lives in `apps/console/src/app/views/responsive-tables.test.ts`.
 *
 * The contract slice 4b-2 adopts for the governance and settings tables:
 *   1. every `<td>` carries a static Chinese `data-label` (`TableCell`);
 *   2. at <= 860px the same table DOM becomes stacked cards and each cell
 *      prints `attr(data-label)` in front of its value;
 *   3. `.cx-table--head-control` keeps one compact header row — the first
 *      `<th>` only — so a batch control in the header stays reachable;
 *   4. `.cx-table tr[hidden] { display: none }` is the last `display` rule on a
 *      table row, so a filtered-out row can never be resurrected;
 *   5. every control inside `.cx-page` keeps a 44px touch target.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const STYLESHEET = resolve(ROOT, "apps/console/src/styles/console.css");
const css = readFileSync(STYLESHEET, "utf8");

interface Rule {
  readonly selector: string;
  readonly body: string;
}

/** Every rule of every `@media (max-width: 860px)` block, in source order. */
function mobileRules(): Rule[] {
  const rules: Rule[] = [];
  const media = /@media\s*\(max-width:\s*860px\)\s*\{/gu;
  let start = media.exec(css);
  while (start !== null) {
    let depth = 1;
    let index = start.index + start[0].length;
    const from = index;
    while (index < css.length && depth > 0) {
      const character = css[index];
      if (character === "{") {
        depth += 1;
      } else if (character === "}") {
        depth -= 1;
      }
      index += 1;
    }
    const block = css.slice(from, index - 1).replace(/\/\*[\s\S]*?\*\//gu, "");
    const rule = /([^{}]+)\{([^{}]*)\}/gu;
    let entry = rule.exec(block);
    while (entry !== null) {
      rules.push({
        selector: (entry[1] ?? "").trim().replace(/\s+/gu, " "),
        body: (entry[2] ?? "").trim().replace(/\s+/gu, " "),
      });
      entry = rule.exec(block);
    }
    start = media.exec(css);
  }
  return rules;
}

const RULES = mobileRules();

/** Every rule that matches, in source order. */
function rulesFor(selector: string): Rule[] {
  return RULES.filter((rule) =>
    rule.selector.split(",").some((part) => part.trim() === selector),
  );
}

/** The last rule that matches — later rules win in the cascade. */
function ruleFor(selector: string): Rule | undefined {
  const matches = rulesFor(selector);
  return matches[matches.length - 1];
}

describe("console responsive table stylesheet contract", () => {
  it("keeps a filtered-out row hidden after every other row display rule", () => {
    const rowRules = RULES.filter(
      (rule) => /\btr\b/u.test(rule.selector) && /display\s*:/u.test(rule.body),
    );
    expect(rowRules.length).toBeGreaterThan(0);
    const last = rowRules[rowRules.length - 1];
    expect(last?.selector).toBe(".cx-table tr[hidden]");
    expect(last?.body).toBe("display: none;");
  });

  it("prints the field name from data-label and drops the header row", () => {
    expect(ruleFor(".cx-table td::before")?.body).toContain(
      "content: attr(data-label)",
    );
    expect(ruleFor(".cx-table thead")?.body).toBe("display: none;");
    // One DOM: the same table, the same rows, laid out as blocks.
    expect(ruleFor(".cx-table td")?.body).toContain("display: flex");
  });

  it("keeps only the first header cell of a table that carries a batch control", () => {
    expect(ruleFor(".cx-table--head-control thead")?.body).toBe("display: block;");
    expect(ruleFor(".cx-table--head-control thead th")?.body).toContain(
      "display: none",
    );
    expect(ruleFor(".cx-table--head-control thead th:first-child")?.body).toContain(
      "display: flex",
    );
  });

  it("gives every control inside a page a 44px touch target", () => {
    for (const selector of [
      ".cx-page .cx-btn",
      ".cx-page .cx-input",
      ".cx-page .cx-select",
      ".cx-page .cx-seg__btn",
      ".cx-page .cx-chip",
      ".cx-page a.cx-link",
      ".cx-page summary",
      // Slice 4b-2: the row title that opens a decision drawer.
      ".cx-page .cx-row-action",
    ]) {
      const bodies = rulesFor(selector).map((rule) => rule.body).join(" ");
      expect(bodies, selector).toContain("min-height: 44px");
    }
    const checkbox = ruleFor('.cx-page input[type="checkbox"]')?.body ?? "";
    expect(checkbox).toContain("width: 44px");
    expect(checkbox).toContain("height: 44px");
  });

  it("uses no experimental CSS in the mobile block", () => {
    const mobile = RULES.map((rule) => `${rule.selector} { ${rule.body} }`).join("\n");
    for (const forbidden of [
      ":has(",
      "@property",
      "view-transition",
      "animation-timeline",
      "scroll-timeline",
      "@container",
      "@layer",
    ]) {
      expect(mobile).not.toContain(forbidden);
    }
  });
});

/**
 * I034 slice 4b-2 — the focus-visibility half of the same source-level contract.
 *
 * The acceptance criterion is "焦点可见": nothing may remove the focus ring
 * without an equally visible replacement. The cheapest way to keep that true is
 * to make it impossible to express — the stylesheet may not suppress an outline
 * at all, so every focused control keeps either the global `:focus-visible`
 * ring or the explicit ring its own rule draws.
 */
describe("console focus stylesheet contract", () => {
  it("never suppresses an outline anywhere in the console stylesheet", () => {
    const suppressed = css.match(/outline\s*:\s*(?:none|0)\s*;/gu) ?? [];
    expect(suppressed).toEqual([]);
  });

  it("keeps a visible ring on every focusable surface", () => {
    const rules = [
      ...css.replace(/\/\*[\s\S]*?\*\//gu, "").matchAll(/([^{}]+)\{([^{}]*)\}/gu),
    ].map((entry) => ({
      selector: (entry[1] ?? "").trim().replace(/\s+/gu, " "),
      body: (entry[2] ?? "").trim().replace(/\s+/gu, " "),
    }));

    const global = rules.find((rule) => rule.selector === ".cx-root :focus-visible");
    expect(global?.body).toContain("outline: 2px solid");

    // A form control may not rely on `:focus-visible` alone: a mouse click on a
    // `<select>` does not match it in every target browser.
    const controls = rules.find(
      (rule) => rule.selector === ".cx-input:focus, .cx-select:focus, .cx-textarea:focus",
    );
    expect(controls?.body).toContain("outline: 2px solid");

    // The command panel clips its own overflow, so its field draws the ring
    // inside the box instead of outside it.
    const command = rules.find((rule) => rule.selector === ".cx-cmd__input:focus");
    expect(command?.body).toContain("outline: 2px solid");
    expect(command?.body).toContain("outline-offset: -2px");
  });
});
