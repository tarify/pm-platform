/**
 * Strict `SdkFetch` transport used by the I012 E2E suite.
 *
 * happy-dom's global fetch is intentionally not used for API traffic: this
 * adapter performs a real Node HTTP request against the `node:http` server,
 * preserves method/headers/body, refuses redirects (`redirect: "error"`) and
 * surfaces transport errors instead of faking a business response.
 */
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { ClientRequest, IncomingHttpHeaders, IncomingMessage } from "node:http";
import type { SdkFetch, SdkRequest, SdkResponse } from "@pm-platform/sdk";

export interface RealHttpFetchOptions {
  readonly timeoutMs?: number;
}

function headerValue(
  headers: IncomingHttpHeaders,
  name: string,
): string | null {
  const value = headers[name.toLowerCase()];
  if (value === undefined) {
    return null;
  }
  return Array.isArray(value) ? value.join(", ") : value;
}

function collectBody(response: IncomingMessage): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    response.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    response.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    response.on("error", reject);
  });
}

export interface CookieJar {
  value: string | null;
}

/**
 * Wraps a transport with a minimal browser-like cookie jar for the console
 * session cookie. It only stores the name=value pair, never other attributes.
 */
export function withCookieJar(inner: SdkFetch, jar: CookieJar): SdkFetch {
  return async (request) => {
    const headers: Record<string, string> = { ...request.headers };
    if (jar.value !== null && headers["Authorization"] === undefined) {
      headers["Cookie"] = jar.value;
    }
    const response = await inner({ ...request, headers });
    const setCookie = response.headers.get("set-cookie");
    if (setCookie !== null) {
      const match = /^pm_console_session=([^;]*)/u.exec(setCookie);
      jar.value = match?.[1] ? `pm_console_session=${match[1]}` : null;
    }
    return response;
  };
}

/**
 * Returns a transport that always talks to a real HTTP endpoint. A 3xx answer
 * is rejected because the SDK contract requires `redirect: "error"`; following
 * it could leak Authorization, bodies or idempotency keys.
 */
export function createRealHttpFetch(
  options: RealHttpFetchOptions = {},
): SdkFetch {
  const timeoutMs = options.timeoutMs ?? 15_000;
  return async (request: SdkRequest): Promise<SdkResponse> => {
    if (request.redirect !== "error") {
      throw new Error(
        `Refusing an SDK request with redirect=${String(request.redirect)}; only "error" is allowed.`,
      );
    }
    const url = new URL(request.url);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error(`Refusing non-HTTP request URL ${request.url}.`);
    }
    const transport = url.protocol === "https:" ? httpsRequest : httpRequest;
    const port = url.port === "" ? undefined : Number(url.port);
    const body = request.body;
    return await new Promise<SdkResponse>((resolve, reject) => {
      let settled = false;
      const settle = (action: () => void): void => {
        if (!settled) {
          settled = true;
          action();
        }
      };
      const clientRequest: ClientRequest = transport(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          path: `${url.pathname}${url.search}`,
          method: request.method,
          headers: { ...request.headers, connection: "close" },
          ...(port === undefined ? {} : { port }),
          agent: false,
        },
        (response: IncomingMessage) => {
          const status = response.statusCode ?? 0;
          void collectBody(response).then(
            (text) => {
              if (status >= 300 && status < 400) {
                settle(() => {
                  reject(
                    new Error(
                      `Redirect ${String(status)} from ${request.url} was rejected (redirect: "error").`,
                    ),
                  );
                });
                return;
              }
              settle(() => {
                resolve({
                  status,
                  ok: status >= 200 && status < 300,
                  headers: {
                    get: (name: string): string | null =>
                      headerValue(response.headers, name),
                  },
                  text: () => Promise.resolve(text),
                });
              });
            },
            (error: unknown) => {
              settle(() => {
                reject(error instanceof Error ? error : new Error(String(error)));
              });
            },
          );
        },
      );
      clientRequest.setTimeout(timeoutMs, () => {
        clientRequest.destroy(
          new Error(
            `HTTP request to ${request.url} exceeded ${String(timeoutMs)}ms.`,
          ),
        );
      });
      clientRequest.on("error", (error: Error) => {
        settle(() => {
          reject(error);
        });
      });
      if (body !== undefined) {
        clientRequest.write(body, "utf8");
      }
      clientRequest.end();
    });
  };
}