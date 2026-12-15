/** Static hosting for the already-built unified Console (I025). */
import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml; charset=utf-8",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function isInside(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return (
    path.length === 0 ||
    (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path))
  );
}

function sendText(
  response: ServerResponse,
  status: number,
  text: string,
  headOnly = false,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  const body = Buffer.from(text, "utf8");
  response.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": body.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders,
  });
  response.end(headOnly ? undefined : body);
}

export async function assertConsoleBuild(consoleRoot: string): Promise<void> {
  const index = await stat(resolve(consoleRoot, "index.html"));
  if (!index.isFile()) {
    throw new Error("The Console build is missing index.html.");
  }
}

export interface ConsoleStaticHandler {
  (request: IncomingMessage, response: ServerResponse): Promise<void>;
}

export function createConsoleStaticHandler(
  consoleRoot: string,
): ConsoleStaticHandler {
  const root = resolve(consoleRoot);
  const realRoot = realpath(root);

  return async (request, response): Promise<void> => {
    const headOnly = request.method === "HEAD";
    if (request.method !== "GET" && !headOnly) {
      sendText(response, 405, "Method not allowed.", false, {
        allow: "GET, HEAD",
      });
      return;
    }

    let decodedPath: string;
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      decodedPath = decodeURIComponent(url.pathname);
    } catch {
      sendText(response, 400, "Invalid request path.", headOnly);
      return;
    }
    const segments = decodedPath.split("/");
    if (
      decodedPath.includes("\0") ||
      decodedPath.includes("\\") ||
      segments.some((segment) => segment.startsWith("."))
    ) {
      sendText(response, 404, "Not found.", headOnly);
      return;
    }

    const requestedPath = decodedPath === "/" ? "/index.html" : decodedPath;
    const contentType = CONTENT_TYPES[extname(requestedPath).toLowerCase()];
    if (contentType === undefined) {
      sendText(response, 404, "Not found.", headOnly);
      return;
    }

    try {
      const candidate = resolve(root, `.${requestedPath}`);
      if (!isInside(root, candidate)) {
        sendText(response, 404, "Not found.", headOnly);
        return;
      }
      const [canonicalRoot, canonicalFile] = await Promise.all([
        realRoot,
        realpath(candidate),
      ]);
      if (!isInside(canonicalRoot, canonicalFile)) {
        sendText(response, 404, "Not found.", headOnly);
        return;
      }
      const metadata = await stat(canonicalFile);
      if (!metadata.isFile()) {
        sendText(response, 404, "Not found.", headOnly);
        return;
      }
      response.writeHead(200, {
        "content-type": contentType,
        "content-length": metadata.size,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      });
      if (headOnly) {
        response.end();
        return;
      }
      await pipeline(createReadStream(canonicalFile), response);
    } catch {
      if (!response.headersSent) {
        sendText(response, 404, "Not found.", headOnly);
      } else {
        response.destroy();
      }
    }
  };
}
