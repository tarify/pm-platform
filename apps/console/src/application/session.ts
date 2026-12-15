/**
 * In-memory console session (Console).
 *
 * The bearer token lives only in this object. It is read by the SDK's
 * `tokenProvider` on every request and is never placed on the model, the hash
 * route, localStorage or a log line. Refreshing the browser therefore requires
 * an explicit reconnect by design.
 */
export class ConsoleSession {
  private token: string | null = null;

  setToken(value: string): void {
    const trimmed = value.trim();
    this.token = trimmed.length > 0 ? trimmed : null;
  }

  getToken(): string | null {
    return this.token;
  }

  clear(): void {
    this.token = null;
  }

  /** Token provider passed to the SDK; always reads the current memory value. */
  tokenProvider(): string | null {
    return this.token;
  }
}