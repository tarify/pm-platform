// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLIPBOARD_EMPTY_MESSAGE,
  CLIPBOARD_FAILURE_MESSAGE,
  copyTextToClipboard,
} from "./clipboard.js";

describe("copyTextToClipboard (I184)", () => {
  afterEach(() => {
    document.body.replaceChildren();
    vi.useRealTimers();
  });

  it("uses the async Clipboard API first when it resolves", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const execCommand = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, "execCommand", {
      value: execCommand,
      configurable: true,
    });
    const nav = { clipboard: { writeText } } as unknown as Navigator;

    await expect(copyTextToClipboard("prj_123", { nav })).resolves.toEqual({
      ok: true,
      method: "clipboard-api",
    });
    expect(writeText).toHaveBeenCalledWith("prj_123");
    expect(execCommand).not.toHaveBeenCalled();
  });

  it("falls back to execCommand when the Clipboard API is missing or rejects", async () => {
    const execCommand = vi.fn((command: string) => command === "copy");
    Object.defineProperty(document, "execCommand", {
      value: execCommand,
      configurable: true,
    });
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    trigger.focus();
    const writeText = vi.fn().mockRejectedValue(new DOMException("denied", "NotAllowedError"));
    const nav = { clipboard: { writeText } } as unknown as Navigator;

    await expect(copyTextToClipboard("pnpm console:pair", { nav })).resolves.toEqual({
      ok: true,
      method: "exec-command",
    });
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(document.querySelector("textarea")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    const noApiNav = { clipboard: undefined } as unknown as Navigator;
    await expect(copyTextToClipboard("plain", { nav: noApiNav })).resolves.toMatchObject({
      ok: true,
      method: "exec-command",
    });
  });

  it("falls back when a hung Clipboard API write exceeds the timeout", async () => {
    vi.useFakeTimers();
    Object.defineProperty(document, "execCommand", {
      value: vi.fn().mockReturnValue(true),
      configurable: true,
    });
    const writeText = vi.fn().mockReturnValue(new Promise<void>(() => undefined));
    const nav = { clipboard: { writeText } } as unknown as Navigator;

    const pending = copyTextToClipboard("prj_hung", { nav, timeoutMs: 50 });
    await vi.advanceTimersByTimeAsync(50);
    await expect(pending).resolves.toEqual({ ok: true, method: "exec-command" });
  });

  it("returns an explicit failure when neither path can write", async () => {
    Object.defineProperty(document, "execCommand", {
      value: vi.fn().mockReturnValue(false),
      configurable: true,
    });
    const noApiNav = { clipboard: undefined } as unknown as Navigator;
    await expect(copyTextToClipboard("prj_123", { nav: noApiNav })).resolves.toEqual({
      ok: false,
      message: CLIPBOARD_FAILURE_MESSAGE,
    });

    await expect(copyTextToClipboard("", { nav: noApiNav })).resolves.toEqual({
      ok: false,
      message: CLIPBOARD_EMPTY_MESSAGE,
    });
  });
});
