/**
 * Shared copy helper for the Console (I184, B056).
 *
 * Web on a secure context uses `navigator.clipboard.writeText` first. The
 * Electron shell loads the same Console over loopback, where the async
 * Clipboard API can still be denied or stall when the document is unfocused;
 * a hidden textarea + `execCommand("copy")` works inside the click gesture.
 * When neither path writes the clipboard, the caller gets a stable failure
 * message instead of silently dropping the user's click.
 */

export const CLIPBOARD_WRITE_TIMEOUT_MS = 1500;
export const CLIPBOARD_FAILURE_MESSAGE =
  "复制失败：当前环境无法写入剪贴板，请手动选中文本复制。";
export const CLIPBOARD_EMPTY_MESSAGE = "没有可复制的内容。";

export type CopyTextResult =
  | { readonly ok: true; readonly method: "clipboard-api" | "exec-command" }
  | { readonly ok: false; readonly message: string };

export interface CopyTextDeps {
  readonly nav?: Navigator | undefined;
  readonly doc?: Document | undefined;
  readonly timeoutMs?: number | undefined;
}

async function writeViaClipboardApi(
  clipboard: Pick<Clipboard, "writeText">,
  text: string,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const settled = await Promise.race([
      clipboard.writeText(text).then(
        () => true,
        () => false,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
    return settled;
  } catch {
    return false;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** Copies synchronously inside the click gesture, then restores focus/selection. */
function writeViaExecCommand(doc: Document, text: string): boolean {
  if (typeof doc.execCommand !== "function" || doc.body === null) {
    return false;
  }
  const active =
    doc.activeElement instanceof HTMLElement ? doc.activeElement : null;
  const selection = doc.defaultView?.getSelection() ?? null;
  const ranges: Range[] = [];
  if (selection !== null) {
    for (let index = 0; index < selection.rangeCount; index += 1) {
      ranges.push(selection.getRangeAt(index).cloneRange());
    }
  }
  const textarea = doc.createElement("textarea");
  textarea.value = text;
  textarea.readOnly = true;
  textarea.tabIndex = -1;
  textarea.setAttribute("aria-hidden", "true");
  textarea.style.position = "fixed";
  textarea.style.left = "-9999px";
  textarea.style.top = "0";
  textarea.style.opacity = "0";
  doc.body.appendChild(textarea);
  try {
    textarea.focus();
    textarea.select();
    return doc.execCommand("copy") === true;
  } catch {
    return false;
  } finally {
    textarea.remove();
    if (active !== null) {
      active.focus({ preventScroll: true });
    }
    if (selection !== null && ranges.length > 0) {
      selection.removeAllRanges();
      for (const range of ranges) {
        selection.addRange(range);
      }
    }
  }
}

export async function copyTextToClipboard(
  text: string,
  deps: CopyTextDeps = {},
): Promise<CopyTextResult> {
  if (text.length === 0) {
    return { ok: false, message: CLIPBOARD_EMPTY_MESSAGE };
  }
  const nav =
    deps.nav ?? (typeof navigator === "undefined" ? undefined : navigator);
  const doc =
    deps.doc ?? (typeof document === "undefined" ? undefined : document);
  if (
    nav?.clipboard !== undefined &&
    typeof nav.clipboard.writeText === "function" &&
    (await writeViaClipboardApi(
      nav.clipboard,
      text,
      deps.timeoutMs ?? CLIPBOARD_WRITE_TIMEOUT_MS,
    ))
  ) {
    return { ok: true, method: "clipboard-api" };
  }
  if (doc !== undefined && writeViaExecCommand(doc, text)) {
    return { ok: true, method: "exec-command" };
  }
  return { ok: false, message: CLIPBOARD_FAILURE_MESSAGE };
}
