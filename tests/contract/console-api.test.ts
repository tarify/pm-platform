import { describe, expect, it } from "vitest";
import * as consoleApp from "@pm-platform/console";

describe("I012 built Console public root", () => {
  it("exposes mountConsole without automatically mounting or adding Node adapters", () => {
    expect(Object.keys(consoleApp)).toEqual(["mountConsole"]);
    expect(typeof consoleApp.mountConsole).toBe("function");
    expect("createPmClient" in consoleApp).toBe(false);
    expect("PostgresStorage" in consoleApp).toBe(false);
    expect("publishRelease" in consoleApp).toBe(false);
  });
});
