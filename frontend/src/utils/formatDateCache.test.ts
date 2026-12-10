import { test } from 'node:test';
import assert from 'node:assert/strict';

const OriginalDateTimeFormat = Intl.DateTimeFormat;
let constructed = 0;
class CountingDateTimeFormat extends OriginalDateTimeFormat {
  constructor(...args: ConstructorParameters<typeof Intl.DateTimeFormat>) {
    super(...args);
    constructed += 1;
  }
}
Intl.DateTimeFormat = CountingDateTimeFormat as unknown as typeof Intl.DateTimeFormat;

const { formatDateTime } = await import('./formatDate.ts');

test('date-time formatting reuses one cached Intl formatter per locale', () => {
  const first = formatDateTime(new Date(2026, 0, 2, 3, 4));
  const second = formatDateTime(new Date(2026, 5, 7, 8, 9));
  assert.equal(constructed, 1);
  assert.notEqual(first, second);
  assert.match(first, /2026/);
});
