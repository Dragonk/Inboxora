/**
 * Windowing arithmetic for the contact list.
 *
 * The list can grow to thousands of appended pages, so only the rows that can
 * intersect the scroll viewport are mounted. Row heights are not fixed (a row
 * with organization/book chips is taller), so the offsets are built from the
 * measured heights of rows that have been on screen and an estimate for the
 * rest. Everything here is pure so the bounds can be tested without a DOM.
 */

/** Estimated height of one contact row until it has been measured. */
export const CONTACT_ROW_ESTIMATE = 72;
/** Rows rendered beyond each edge of the viewport, so fast scrolling stays filled. */
export const CONTACT_ROW_OVERSCAN = 6;

/** A contact as far as layout is concerned: a stable id and nothing else. */
export interface ContactWindowItem { id: string }

/**
 * Cumulative offsets for `contacts`: `offsets[i]` is the top of row `i` and
 * `offsets[contacts.length]` is the total estimated height. Measured heights
 * win over the estimate, so the list keeps its real scroll position.
 */
export function contactOffsets(
  contacts: readonly ContactWindowItem[],
  measured: ReadonlyMap<string, number>,
  estimate: number = CONTACT_ROW_ESTIMATE,
): number[] {
  const offsets = new Array<number>(contacts.length + 1);
  offsets[0] = 0;
  for (let index = 0; index < contacts.length; index += 1) {
    const height = measured.get(contacts[index].id);
    offsets[index + 1] = offsets[index] + (height && height > 0 ? height : estimate);
  }
  return offsets;
}

export interface ContactWindow {
  /** First rendered row (inclusive). */
  start: number;
  /** Last rendered row (exclusive). */
  end: number;
  /** Spacer above the rendered rows, equal to the top of `start`. */
  paddingTop: number;
  /** Spacer below the rendered rows, so the scrollbar keeps the full length. */
  paddingBottom: number;
}

export interface ContactWindowInput {
  offsets: readonly number[];
  scrollTop: number;
  viewportHeight: number;
  overscan?: number;
}

/** The slice of rows to mount for the current scroll position. */
export function computeContactWindow({
  offsets,
  scrollTop,
  viewportHeight,
  overscan = CONTACT_ROW_OVERSCAN,
}: ContactWindowInput): ContactWindow {
  const count = Math.max(0, offsets.length - 1);
  if (count === 0) return { start: 0, end: 0, paddingTop: 0, paddingBottom: 0 };
  const total = offsets[count];
  // A list that shrank under the scroll position must clamp, not show blank space.
  const top = Math.min(Math.max(0, scrollTop), Math.max(0, total - viewportHeight));
  const viewport = Math.max(0, viewportHeight);
  // Binary search for the last row whose top is at or above the viewport.
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (offsets[middle] <= top) low = middle;
    else high = middle - 1;
  }
  const first = low;
  let last = first;
  while (last < count && offsets[last] < top + viewport) last += 1;
  const start = Math.max(0, first - overscan);
  const end = Math.min(count, last + overscan);
  return {
    start,
    end,
    paddingTop: offsets[start],
    paddingBottom: total - offsets[end],
  };
}
