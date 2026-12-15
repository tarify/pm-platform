// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import {
  adminHash,
  consoleHash,
  parseConsoleRoute,
  sameConsoleRoute,
} from "./router.js";
import { ADMIN_SECTIONS } from "./contracts.js";
import type { ConsoleRoute } from "./contracts.js";

const WELCOME: ConsoleRoute = {
  section: "welcome",
  projectId: null,
  itemId: null,
};

describe("parseConsoleRoute", () => {
  it("treats empty, slash-only and welcome hashes as the welcome route", () => {
    expect(parseConsoleRoute("")).toEqual(WELCOME);
    expect(parseConsoleRoute("#")).toEqual(WELCOME);
    expect(parseConsoleRoute("#/")).toEqual(WELCOME);
    expect(parseConsoleRoute("#/welcome")).toEqual(WELCOME);
    expect(parseConsoleRoute("/welcome")).toEqual(WELCOME);
  });

  it("parses every project section", () => {
    for (const section of [
      "overview",
      "briefs",
      "items",
      "milestones",
      "releases",
      "activity",
      "agents",
    ] as const) {
      expect(parseConsoleRoute(`#/projects/prj_1/${section}`)).toEqual({
        section,
        projectId: "prj_1",
        itemId: null,
      });
    }
  });

  it("parses an item detail route", () => {
    expect(parseConsoleRoute("#/projects/prj_1/items/item_9")).toEqual({
      section: "items",
      projectId: "prj_1",
      itemId: "item_9",
    });
  });

  it("round-trips encoded stable IDs through consoleHash", () => {
    const projectId = "prj a/b#c?d%";
    const itemId = "item ü/1#frag";
    const hash = consoleHash("items", projectId, itemId);
    expect(hash).toBe(
      "#/projects/prj%20a%2Fb%23c%3Fd%25/items/item%20%C3%BC%2F1%23frag",
    );
    expect(parseConsoleRoute(hash)).toEqual({
      section: "items",
      projectId,
      itemId,
    });
    expect(parseConsoleRoute(hash.slice(1))).toEqual({
      section: "items",
      projectId,
      itemId,
    });
  });

  it("does not put a token or identity fields into route IDs", () => {
    // A query string is never part of the route contract; a bookmarked
    // `?token=` must not leak into the parsed model.
    expect(parseConsoleRoute("#/projects/prj_1/overview?token=s3cret")).toEqual(
      WELCOME,
    );
    expect(
      parseConsoleRoute("#/projects/prj_1/overview?actorId=someone"),
    ).toEqual(WELCOME);
  });

  it("accepts only the closed-set items view filter", () => {
    expect(parseConsoleRoute("#/projects/prj_1/items?filter=attention")).toEqual({
      section: "items",
      projectId: "prj_1",
      itemId: null,
      filter: "attention",
    });
    for (const hash of [
      "#/projects/prj_1/items?filter=token",
      "#/projects/prj_1/items?filter=attention&actorId=someone",
      "#/projects/prj_1/items?",
      "#/projects/prj_1/overview?filter=attention",
      "#/projects/prj_1/items/item_1?filter=attention",
    ]) {
      expect(parseConsoleRoute(hash), hash).toEqual(WELCOME);
    }
  });

  it("falls back to welcome for malformed or unsupported deep links", () => {
    const invalid = [
      "projects/prj_1/overview", // no leading slash
      "#/projects//overview", // empty project segment
      "#/projects/prj_1/", // trailing slash
      "#/projects/prj_1", // missing section
      "#/projects/prj_1/unknown", // unknown section
      "#/projects/prj_1/briefs/brief_1", // detail only valid for items
      "#/projects/prj_1/items/item_1/extra", // extra segment
      "#/projects/prj_1/items/", // missing item id
      "#/welcome/extra", // welcome has no children
      "#/projects/%E0%A4%A/overview", // invalid percent escape
      "#/projects/%20/overview", // whitespace-only project id
      "#/projects/prj_1/%2E%2E", // dot segment
      "#/projects/prj%00_1/overview", // control character
      "v1/projects/prj_1/overview",
    ];
    for (const hash of invalid) {
      expect(parseConsoleRoute(hash), hash).toEqual(WELCOME);
    }
  });

  it("never throws for arbitrary strings", () => {
    for (const value of [
      "%",
      "#%",
      "##",
      "#/projects/%/overview",
      "😀",
      "#/projects/😀/overview",
    ]) {
      expect(() => parseConsoleRoute(value)).not.toThrow();
    }
    expect(parseConsoleRoute("#/projects/😀/overview")).toEqual({
      section: "overview",
      projectId: "😀",
      itemId: null,
    });
  });
});

describe("consoleHash", () => {
  it("returns welcome for welcome or a missing project", () => {
    expect(consoleHash("welcome")).toBe("#/welcome");
    expect(consoleHash("welcome", "prj_1")).toBe("#/welcome");
    expect(consoleHash("overview")).toBe("#/welcome");
    expect(consoleHash("overview", "")).toBe("#/welcome");
    expect(consoleHash("overview", "   ")).toBe("#/welcome");
  });

  it("only adds an item ID to the items section", () => {
    expect(consoleHash("items", "prj_1", "item_1")).toBe(
      "#/projects/prj_1/items/item_1",
    );
    expect(consoleHash("overview", "prj_1", "item_1")).toBe(
      "#/projects/prj_1/overview",
    );
    expect(consoleHash("items", "prj_1", null)).toBe(
      "#/projects/prj_1/items",
    );
  });

  it("appends a closed-set filter only to a plain items route", () => {
    expect(consoleHash("items", "prj_1", null, "done")).toBe(
      "#/projects/prj_1/items?filter=done",
    );
    expect(consoleHash("items", "prj_1", "item_1", "done")).toBe(
      "#/projects/prj_1/items/item_1",
    );
    expect(consoleHash("overview", "prj_1", null, "done")).toBe(
      "#/projects/prj_1/overview",
    );
    expect(consoleHash("items", "prj_1", null, "nope")).toBe(
      "#/projects/prj_1/items",
    );
  });
});

describe("admin routes", () => {
  it("round-trips every admin section through adminHash", () => {
    for (const section of ADMIN_SECTIONS) {
      const hash = adminHash(section);
      expect(hash).toBe(`#/admin/${section}`);
      expect(parseConsoleRoute(hash)).toEqual({
        section: "admin",
        projectId: null,
        itemId: null,
        adminSection: section,
      });
      expect(parseConsoleRoute(hash.slice(1))).toEqual(
        parseConsoleRoute(hash),
      );
    }
  });

  it("falls back to welcome for malformed admin routes", () => {
    for (const hash of [
      "#/admin",
      "#/admin/members/extra",
      "#/admin/nope",
      "#/admin/members?filter=done",
    ]) {
      expect(parseConsoleRoute(hash)).toEqual(WELCOME);
    }
  });

  it("compares adminSection and never builds admin links with consoleHash", () => {
    const members = parseConsoleRoute(adminHash("members"));
    expect(sameConsoleRoute(members, parseConsoleRoute("#/admin/members"))).toBe(
      true,
    );
    expect(sameConsoleRoute(members, parseConsoleRoute("#/admin/audit"))).toBe(
      false,
    );
    expect(consoleHash("admin")).toBe("#/welcome");
  });
});

describe("sameConsoleRoute", () => {
  it("compares all route fields", () => {
    const route: ConsoleRoute = {
      section: "items",
      projectId: "prj_1",
      itemId: "item_1",
    };
    expect(sameConsoleRoute(route, { ...route })).toBe(true);
    expect(sameConsoleRoute(route, { ...route, itemId: null })).toBe(false);
    expect(sameConsoleRoute(route, { ...route, projectId: "prj_2" })).toBe(
      false,
    );
    expect(sameConsoleRoute(route, WELCOME)).toBe(false);
    expect(
      sameConsoleRoute(
        { ...route, itemId: null, filter: "done" },
        { ...route, itemId: null, filter: "todo" },
      ),
    ).toBe(false);
  });
});

describe("agent authorization route", () => {
  const CLI_QUERY =
    "client_id=pm-cli&redirect_uri=http%3A%2F%2F127.0.0.1%3A51742%2Fcallback&code_challenge=" +
    `${"a".repeat(43)}` +
    "&code_challenge_method=S256&state=state-0123456789";

  it("parses #/agent-authorize with and without the CLI query", () => {
    const expected: ConsoleRoute = {
      section: "agent-authorize",
      projectId: null,
      itemId: null,
    };
    expect(parseConsoleRoute("#/agent-authorize")).toEqual(expected);
    expect(parseConsoleRoute("#/agent-authorize?")).toEqual(expected);
    expect(parseConsoleRoute(`#/agent-authorize?${CLI_QUERY}`)).toEqual(expected);
    expect(parseConsoleRoute(`/agent-authorize?${CLI_QUERY}`)).toEqual(expected);
  });

  it("never lets the authorization query leak into the parsed route", () => {
    const route = parseConsoleRoute(`#/agent-authorize?${CLI_QUERY}`);
    expect(JSON.stringify(route)).not.toContain("code_challenge");
    expect(JSON.stringify(route)).not.toContain("state=");
  });

  it("keeps the authorization path out of every other route shape", () => {
    for (const hash of [
      "#/agent-authorize/extra",
      "#/projects/prj_1/agent-authorize",
      "#/local-settings",
    ]) {
      expect(parseConsoleRoute(hash), hash).toEqual(WELCOME);
    }
  });

  it("still refuses an unknown query on a project route", () => {
    expect(
      parseConsoleRoute("#/projects/prj_1/overview?client_id=pm-cli"),
    ).toEqual(WELCOME);
  });

  it("never builds an agent-authorize link through consoleHash", () => {
    expect(consoleHash("agent-authorize")).toBe("#/welcome");
    expect(consoleHash("agent-authorize", "prj_1")).toBe("#/welcome");
  });

  it("compares the authorization route like any other route", () => {
    const route = parseConsoleRoute("#/agent-authorize");
    expect(
      sameConsoleRoute(route, parseConsoleRoute("#/agent-authorize?client_id=pm-cli")),
    ).toBe(true);
    expect(sameConsoleRoute(route, WELCOME)).toBe(false);
  });
});
