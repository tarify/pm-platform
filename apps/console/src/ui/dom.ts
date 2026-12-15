/**
 * Small, dependency-free DOM construction helpers.
 *
 * Every dynamic string in the Console goes through `textContent` or a DOM text
 * node. There is deliberately no `innerHTML` helper: API and user supplied text
 * must never be parsed as markup.
 */

import { attrText } from "./attr.js";

/**
 * Attributes whose value is human text (accessible names, tooltips) rather
 * than a machine token. Their values are sanitised so entity text can never
 * resurface as markup in a serialised DOM.
 */
const TEXT_ATTRIBUTES: ReadonlySet<string> = new Set([
  "alt",
  "aria-label",
  "aria-valuetext",
  "placeholder",
  "title",
]);

export type Child =
  | Node
  | string
  | number
  | null
  | undefined
  | false
  | readonly Child[];

export type AttributeValue =
  | string
  | number
  | boolean
  | null
  | undefined;

export interface ElementOptions {
  readonly class?: string | undefined;
  readonly text?: string | undefined;
  readonly testId?: string | undefined;
  readonly attrs?: Readonly<Record<string, AttributeValue>> | undefined;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options: ElementOptions = {},
  ...children: readonly Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (options.class !== undefined && options.class.length > 0) {
    node.className = options.class;
  }
  if (options.text !== undefined) {
    node.textContent = options.text;
  }
  if (options.testId !== undefined) {
    node.setAttribute("data-testid", options.testId);
  }
  if (options.attrs !== undefined) {
    applyAttrs(node, options.attrs);
  }
  append(node, children);
  return node;
}

export function applyAttrs(
  element: Element,
  attrs: Readonly<Record<string, AttributeValue>>,
): void {
  for (const [name, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) {
      continue;
    }
    const text = value === true ? "true" : String(value);
    element.setAttribute(
      name,
      TEXT_ATTRIBUTES.has(name) ? attrText(text) : text,
    );
  }
}

export function append(parent: Node, children: readonly Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) {
      continue;
    }
    if (Array.isArray(child)) {
      append(parent, child as readonly Child[]);
      continue;
    }
    if (typeof child === "string" || typeof child === "number") {
      parent.appendChild(document.createTextNode(String(child)));
      continue;
    }
    parent.appendChild(child as Node);
  }
}

export function textNode(value: string): Text {
  return document.createTextNode(value);
}

export function clear(node: Node): void {
  while (node.firstChild !== null) {
    node.removeChild(node.firstChild);
  }
}

export function replaceChildren(parent: Node, children: readonly Child[]): void {
  clear(parent);
  append(parent, children);
}

/**
 * Finds a stable test anchor without CSS-escaping arbitrary entity ids.
 * Test ids are compared verbatim rather than interpolated into a selector.
 */
export function findByTestId(
  root: ParentNode,
  testId: string,
): HTMLElement | null {
  for (const element of root.querySelectorAll<HTMLElement>("[data-testid]")) {
    if (element.getAttribute("data-testid") === testId) {
      return element;
    }
  }
  return null;
}

export function classNames(
  ...values: readonly (string | false | null | undefined)[]
): string {
  return values.filter((value): value is string => Boolean(value)).join(" ");
}