import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertConsoleBuild,
  createConsoleStaticHandler,
} from "./local-static.js";

let root: string;
let server: Server;
let origin: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "pm-console-static-"));
  await mkdir(join(root, "assets"));
  await writeFile(join(root, "index.html"), "<main>PM Console</main>", "utf8");
  await writeFile(join(root, "assets", "app.js"), "globalThis.pm = true;", "utf8");
  await writeFile(join(root, "assets", "app.js.map"), "secret source", "utf8");
  await assertConsoleBuild(root);
  const handler = createConsoleStaticHandler(root);
  server = createServer((request, response) => {
    void handler(request, response);
  });
  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected a TCP test listener.");
  }
  origin = `http://127.0.0.1:${String(address.port)}`;
});

afterAll(async () => {
  await new Promise<void>((resolveClose, rejectClose) => {
    server.close((error) => error === undefined ? resolveClose() : rejectClose(error));
  });
  await rm(root, { recursive: true, force: true });
});

describe("I025 Console static hosting", () => {
  it("serves the Console index and built assets with safe headers", async () => {
    const index = await fetch(`${origin}/`);
    expect(index.status).toBe(200);
    expect(index.headers.get("content-type")).toContain("text/html");
    expect(index.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await index.text()).toContain("PM Console");
    const asset = await fetch(`${origin}/assets/app.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("text/javascript");
  });

  it("supports HEAD without returning a response body", async () => {
    const response = await fetch(`${origin}/`, { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(Number(response.headers.get("content-length"))).toBeGreaterThan(0);
    expect(await response.text()).toBe("");
  });

  it.each([
    "/assets/app.js.map",
    "/..%5c..%5csecret.json",
    "/.env",
    "/missing.json",
  ])("does not expose %s", async (path) => {
    const response = await fetch(`${origin}${path}`);
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("secret source");
  });

  it("rejects non-read methods", async () => {
    const response = await fetch(`${origin}/`, { method: "POST" });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET, HEAD");
  });
});
