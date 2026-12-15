/**
 * Bounded DOM helpers for the I012 Console E2E suite (happy-dom).
 *
 * The Console is a plain-DOM application: every interaction here is a real DOM
 * user intent (value + input/change, click, form submit, hash change). Nothing
 * imports Controller internals or calls `handle.actions` for business writes.
 */
export const DEFAULT_WAIT_MS = 5_000;

export interface WaitOptions {
  readonly timeoutMs?: number;
}

function quoteAttribute(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

export function testIdSelector(testId: string): string {
  return `[data-testid="${quoteAttribute(testId)}"]`;
}

export function queryTestId(
  root: ParentNode,
  testId: string,
): HTMLElement | null {
  return root.querySelector<HTMLElement>(testIdSelector(testId));
}

function availableTestIds(root: ParentNode): string {
  const ids = Array.from(root.querySelectorAll("[data-testid]"))
    .map((element) => element.getAttribute("data-testid") ?? "")
    .filter((id) => id.length > 0);
  if (ids.length === 0) {
    return "(no [data-testid] elements in scope)";
  }
  const shown = ids.slice(0, 80);
  const suffix = ids.length > shown.length ? ` … (+${String(ids.length - shown.length)})` : "";
  return `${shown.join(", ")}${suffix}`;
}

export function requireTestId(root: ParentNode, testId: string): HTMLElement {
  const element = queryTestId(root, testId);
  if (element === null) {
    throw new Error(
      `Missing required [data-testid="${testId}"]. Present: ${availableTestIds(root)}`,
    );
  }
  return element;
}

/** Polls a predicate on a short bounded interval; no fixed sleep assertions. */
export async function waitFor<T>(
  description: string,
  predicate: () => T | false | null | undefined,
  options: WaitOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_MS;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = predicate();
    if (value !== false && value !== null && value !== undefined) {
      return value;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out after ${String(timeoutMs)}ms waiting for: ${description}`,
      );
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
  }
}

export function waitForTestId(
  root: ParentNode,
  testId: string,
  options: WaitOptions = {},
): Promise<HTMLElement> {
  return waitFor(
    `[data-testid="${testId}"]`,
    () => queryTestId(root, testId),
    options,
  );
}

export async function waitForTestIdGone(
  root: ParentNode,
  testId: string,
  options: WaitOptions = {},
): Promise<void> {
  await waitFor(
    `[data-testid="${testId}"] to disappear`,
    () => (queryTestId(root, testId) === null ? true : false),
    options,
  );
}

export async function waitForText(
  root: ParentNode,
  text: string | RegExp,
  options: WaitOptions = {},
): Promise<void> {
  await waitFor(
    `text ${String(text)}`,
    () => {
      const content = root.textContent ?? "";
      return typeof text === "string" ? content.includes(text) : text.test(content);
    },
    options,
  );
}

export function textOf(root: ParentNode, testId: string): string {
  return (requireTestId(root, testId).textContent ?? "").trim();
}

function dispatchInput(element: HTMLElement, value: string): void {
  const event =
    typeof InputEvent === "function"
      ? new InputEvent("input", {
          bubbles: true,
          data: value,
          inputType: "insertText",
        })
      : new Event("input", { bubbles: true });
  element.dispatchEvent(event);
  element.dispatchEvent(new Event("change", { bubbles: true }));
}

/**
 * Types into a controlled React input. Assigning through the native setter
 * makes React observe a real change instead of suppressing it via its value
 * tracker, which is exactly what a user keystroke does.
 */
export function typeControlledField(
  root: ParentNode,
  testId: string,
  value: string,
): void {
  const element = requireTestId(root, testId);
  if (!(element instanceof HTMLInputElement)) {
    throw new Error(`[data-testid="${testId}"] is not an input.`);
  }
  typeControlledInput(element, value);
}

export function typeControlledInput(
  input: HTMLInputElement,
  value: string,
): void {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- the native setter must run with the input as `this`
  const setter = Object.getOwnPropertyDescriptor(
    globalThis.HTMLInputElement.prototype,
    "value",
  )?.set;
  if (setter === undefined) {
    input.value = value;
  } else {
    setter.call(input, value);
  }
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

/** Types one character per pairing cell, left to right. */
export function typePairingCode(root: ParentNode, code: string): void {
  const inputs = Array.from(
    root.querySelectorAll<HTMLInputElement>(
      '[data-testid="pairing-code"] input',
    ),
  );
  if (inputs.length !== 8) {
    throw new Error(`pairing-code has ${String(inputs.length)} cells.`);
  }
  for (let index = 0; index < code.length; index += 1) {
    const input = inputs[index];
    if (input === undefined) {
      break;
    }
    typeControlledInput(input, code[index] ?? "");
  }
}

/** Fills a text/textarea/select field as a user would, including change events. */
export function fillField(
  root: ParentNode,
  testId: string,
  value: string,
): void {
  const element = requireTestId(root, testId);
  if (element instanceof HTMLSelectElement) {
    setSelectValue(element, testId, value);
    return;
  }
  if (
    element instanceof HTMLInputElement ||
    element instanceof HTMLTextAreaElement
  ) {
    element.focus();
    element.value = value;
    dispatchInput(element, value);
    return;
  }
  if (element.isContentEditable) {
    element.focus();
    element.textContent = value;
    dispatchInput(element, value);
    return;
  }
  throw new Error(
    `[data-testid="${testId}"] is not an input, textarea, select or contenteditable element.`,
  );
}

function setSelectValue(
  select: HTMLSelectElement,
  testId: string,
  value: string,
): void {
  const values = Array.from(select.options).map((option) => option.value);
  if (!values.includes(value)) {
    throw new Error(
      `[data-testid="${testId}"] has no option "${value}". Options: ${values.join(", ")}`,
    );
  }
  select.focus();
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

export function selectOption(
  root: ParentNode,
  testId: string,
  value: string,
): void {
  const element = requireTestId(root, testId);
  if (!(element instanceof HTMLSelectElement)) {
    throw new Error(`[data-testid="${testId}"] is not a <select>.`);
  }
  setSelectValue(element, testId, value);
}

/**
 * Clicks a button/label. Disabled controls are a hard failure: the E2E suite
 * must not silently "pass" by clicking something the UI refuses.
 */
export function clickTestId(root: ParentNode, testId: string): HTMLElement {
  const element = requireTestId(root, testId);
  if (
    (element instanceof HTMLButtonElement ||
      element instanceof HTMLInputElement) &&
    element.disabled
  ) {
    throw new Error(`[data-testid="${testId}"] is disabled.`);
  }
  element.click();
  return element;
}

/** Clicks an optional control; returns false when the selector is absent. */
export function clickTestIdIfPresent(
  root: ParentNode,
  testId: string,
): boolean {
  const element = queryTestId(root, testId);
  if (element === null) {
    return false;
  }
  if (element instanceof HTMLButtonElement && element.disabled) {
    return false;
  }
  element.click();
  return true;
}

export function isDisabled(root: ParentNode, testId: string): boolean {
  const element = requireTestId(root, testId);
  if (element instanceof HTMLButtonElement || element instanceof HTMLInputElement) {
    return element.disabled;
  }
  return element.getAttribute("aria-disabled") === "true";
}

/**
 * Submits an open dialog. The preferred interaction is a real click on the
 * form's submit control; when the implementation only exposes a form-level
 * submit handler, a bubbling `submit` event is dispatched instead.
 */
export function submitForm(
  root: ParentNode,
  formTestId: string,
  submitTestId: string,
): void {
  const form = requireTestId(root, formTestId);
  const submit = queryTestId(form, submitTestId) ?? queryTestId(root, submitTestId);
  if (submit !== null) {
    if (
      (submit instanceof HTMLButtonElement ||
        submit instanceof HTMLInputElement) &&
      submit.disabled
    ) {
      throw new Error(
        `[data-testid="${submitTestId}"] is disabled; refusing to submit.`,
      );
    }
    submit.click();
    return;
  }
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

export interface CheckControl {
  readonly checked: boolean;
  readonly disabled: boolean;
  toggle(checked: boolean): void;
}

/** Resolves a checkbox/radio by testid, including a label wrapper. */
export function checkControl(
  root: ParentNode,
  testId: string,
): CheckControl {
  const element = requireTestId(root, testId);
  const input =
    element instanceof HTMLInputElement
      ? element
      : element.querySelector<HTMLInputElement>('input[type="checkbox"], input[type="radio"]');
  if (input === null) {
    throw new Error(
      `[data-testid="${testId}"] does not contain a checkbox or radio input.`,
    );
  }
  return {
    checked: input.checked,
    disabled: input.disabled,
    toggle(checked: boolean): void {
      if (input.disabled) {
        throw new Error(`[data-testid="${testId}"] is disabled.`);
      }
      if (input.checked === checked) {
        return;
      }
      input.click();
      if (input.checked !== checked) {
        input.checked = checked;
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }
    },
  };
}

/** Finds a control by visible label text (accessibility-first fallback). */
export function findControlByLabel(
  root: ParentNode,
  pattern: RegExp,
): HTMLElement | null {
  for (const label of Array.from(root.querySelectorAll("label"))) {
    const text = label.textContent ?? "";
    if (!pattern.test(text)) {
      continue;
    }
    const nested = label.querySelector<HTMLElement>(
      "input, textarea, select, [contenteditable='true']",
    );
    if (nested !== null) {
      return nested;
    }
    const htmlFor = label.getAttribute("for");
    if (htmlFor !== null && htmlFor.length > 0) {
      const control = root.querySelector<HTMLElement>(
        `[id="${quoteAttribute(htmlFor)}"]`,
      );
      if (control !== null) {
        return control;
      }
    }
  }
  for (const element of Array.from(
    root.querySelectorAll<HTMLElement>("[aria-label]"),
  )) {
    const label = element.getAttribute("aria-label") ?? "";
    if (pattern.test(label)) {
      return element;
    }
  }
  return null;
}

/** Navigates the hash router the way a user following a deep link would. */
export function setHash(hash: string): void {
  if (window.location.hash !== hash) {
    window.location.hash = hash;
  }
  window.dispatchEvent(new Event("hashchange"));
}

export function currentHash(): string {
  return window.location.hash;
}

export function clearLocationHash(): void {
  if (window.location.hash.length > 0) {
    window.location.hash = "";
  }
}

export function clearBrowserStorage(): void {
  try {
    window.localStorage.clear();
    window.sessionStorage.clear();
  } catch {
    // happy-dom may expose storage lazily; nothing to clear if unavailable.
  }
}

/** Serializes localStorage/sessionStorage for leak assertions. */
export function browserStorageText(): string {
  const read = (storage: Storage): string => {
    const entries: string[] = [];
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key !== null) {
        entries.push(`${key}=${storage.getItem(key) ?? ""}`);
      }
    }
    return entries.join("\n");
  };
  return `${read(window.localStorage)}\n${read(window.sessionStorage)}`;
}