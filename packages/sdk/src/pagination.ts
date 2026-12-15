/**
 * Cursor pagination helper. Each page is still bounded by the server (max 100);
 * the iterator only forwards `nextCursor` and stops when it is `null`. It never
 * hides or swallows a per-page error, and it rejects a repeated non-null cursor
 * instead of looping forever.
 */
import type { ApiEntityList, ApiEntityRecord } from "./types.js";

export async function* paginate<T>(
  listPage: (
    cursor: string | undefined,
  ) => Promise<ApiEntityList<T>>,
): AsyncIterableIterator<ApiEntityRecord<T>> {
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await listPage(cursor);
    for (const record of page.items) {
      yield record;
    }
    if (page.nextCursor === null) {
      return;
    }
    if (seenCursors.has(page.nextCursor)) {
      throw new Error(
        "paginate received a repeated cursor; refusing to loop forever.",
      );
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}