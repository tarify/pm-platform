/**
 * Markup characters inside attribute values.
 *
 * A DOM attribute value is inert, but the browser serialises it verbatim:
 * `aria-label="<script>"` reappears as raw `<script>` in `innerHTML`,
 * `outerHTML` and in any HTML export or log of the DOM. Entity text (titles,
 * names, blocker reasons) reaches attributes as accessible names and tooltips,
 * so markup characters are dropped there.
 *
 * Text nodes are unaffected: React and `textContent` escape them properly, so
 * the visible string keeps every original character.
 */
const MARKUP_CHARACTERS = /[<>]/g;

export function attrText(value: string): string {
  return value.replace(MARKUP_CHARACTERS, "");
}

/**
 * Sanitised attribute value, or `undefined` when nothing readable is left — an
 * empty `aria-label` would override the element's own text with no name at all.
 */
export function attrTextOrUndefined(
  value: string | undefined,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const text = attrText(value);
  return text.length === 0 ? undefined : text;
}
