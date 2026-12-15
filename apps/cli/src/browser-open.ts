/**
 * Launching a URL in the machine's default browser.
 *
 * The authorize URL carries its parameters in a `key=value&key=value` query
 * inside a hash route, and on Windows the browser is started through
 * `cmd.exe`, where an unquoted `&` ends the command: the browser then receives
 * only the parameters before the first one and the console rejects the link
 * (browser authorization). Every platform therefore builds its command here, and the
 * Windows one passes a complete command line verbatim with the URL already
 * quoted, so the URL always reaches the browser as a single argument.
 *
 * The module only decides *how* the platform is asked to open a URL; whether a
 * browser should be opened at all stays with the command that owns the
 * `PM_NO_BROWSER` / `PM_SOLO_NO_BROWSER` switches.
 */
import { spawn } from "node:child_process";

/** One platform invocation, ready for `spawn`. */
export interface BrowserOpenCommand {
  readonly file: string;
  readonly args: readonly string[];
  /** True when the joined `args` are already a complete cmd.exe command line. */
  readonly windowsVerbatimArguments: boolean;
}

/**
 * Quotes one cmd.exe argument.
 *
 * A URL produced by `URLSearchParams` never contains a quote; a literal one is
 * percent-encoded anyway so a hand-built URL cannot end the quoted argument and
 * let the rest of it run as a command.
 */
export function quoteForCmd(value: string): string {
  return `"${value.replace(/"/gu, "%22")}"`;
}

/**
 * The invocation that opens `url`.
 *
 * `start` reads its first quoted argument as the window title, so an empty
 * title precedes the URL. Both are pre-quoted because the command line is
 * handed to cmd.exe verbatim, without the escaping Node applies to arguments.
 */
export function browserOpenCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): BrowserOpenCommand {
  if (platform === "win32") {
    return {
      file: "cmd.exe",
      args: ["/c", "start", '""', quoteForCmd(url)],
      windowsVerbatimArguments: true,
    };
  }
  if (platform === "darwin") {
    return { file: "open", args: [url], windowsVerbatimArguments: false };
  }
  return { file: "xdg-open", args: [url], windowsVerbatimArguments: false };
}

/** Starts the platform invocation without waiting for it. */
export function openInDefaultBrowser(
  url: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const command = browserOpenCommand(url, platform);
  spawn(command.file, [...command.args], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    windowsVerbatimArguments: command.windowsVerbatimArguments,
  }).unref();
}
