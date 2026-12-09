import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeContactWindow,
  contactOffsets,
  CONTACT_ROW_ESTIMATE,
  CONTACT_ROW_OVERSCAN,
} from './contactListWindow.ts';

const contacts = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `c${index}` }));

test('an empty list renders no rows and no spacers', () => {
  assert.deepEqual(
    computeContactWindow({ offsets: contactOffsets([], new Map()), scrollTop: 0, viewportHeight: 600 }),
    { start: 0, end: 0, paddingTop: 0, paddingBottom: 0 },
  );
});

test('the first viewport renders a bounded slice with the rest as bottom spacer', () => {
  const list = contacts(1000);
  const window = computeContactWindow({ offsets: contactOffsets(list, new Map()), scrollTop: 0, viewportHeight: 600 });
  const visible = Math.ceil(600 / CONTACT_ROW_ESTIMATE);
  assert.equal(window.start, 0);
  assert.equal(window.end, visible + CONTACT_ROW_OVERSCAN);
  assert.equal(window.paddingTop, 0);
  assert.equal(window.paddingBottom, (1000 - window.end) * CONTACT_ROW_ESTIMATE);
});

test('a scrolled window keeps overscan on both sides and a stable total height', () => {
  const list = contacts(1000);
  const offsets = contactOffsets(list, new Map());
  const window = computeContactWindow({ offsets, scrollTop: 7200, viewportHeight: 600 });
  assert.ok(window.start > 0);
  assert.ok(window.end < 1000);
  assert.ok(window.start <= Math.floor(7200 / CONTACT_ROW_ESTIMATE));
  assert.ok(window.end >= Math.ceil((7200 + 600) / CONTACT_ROW_ESTIMATE));
  assert.ok(window.end - window.start <= Math.ceil(600 / CONTACT_ROW_ESTIMATE) + 2 * CONTACT_ROW_OVERSCAN + 1);
  assert.equal(window.paddingTop + window.paddingBottom + (window.end - window.start) * CONTACT_ROW_ESTIMATE, 1000 * CONTACT_ROW_ESTIMATE);
});

test('a scroll position past the end clamps instead of showing blank space', () => {
  const list = contacts(100);
  const window = computeContactWindow({ offsets: contactOffsets(list, new Map()), scrollTop: 1_000_000, viewportHeight: 600 });
  assert.equal(window.end, 100);
  assert.equal(window.paddingBottom, 0);
  assert.ok(window.start < 100);
});

test('measured row heights replace the estimate for those rows', () => {
  const list = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const offsets = contactOffsets(list, new Map([['a', 100]]));
  assert.deepEqual(offsets, [0, 100, 172, 244]);
  // An invalid measurement falls back to the estimate instead of collapsing the row.
  assert.deepEqual(contactOffsets(list, new Map([['a', 0]])), [0, 72, 144, 216]);
});

test('the mounted row count stays bounded for any scroll position', () => {
  const list = contacts(5000);
  const offsets = contactOffsets(list, new Map());
  const bound = Math.ceil(600 / CONTACT_ROW_ESTIMATE) + 2 * CONTACT_ROW_OVERSCAN + 1;
  for (let scrollTop = 0; scrollTop < 5000 * CONTACT_ROW_ESTIMATE; scrollTop += 997) {
    const window = computeContactWindow({ offsets, scrollTop, viewportHeight: 600 });
    assert.ok(window.end - window.start <= bound, `${window.end - window.start} rows at ${scrollTop}`);
  }
});
