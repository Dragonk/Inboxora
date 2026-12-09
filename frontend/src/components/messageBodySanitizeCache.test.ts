import 'global-jsdom/register';
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

// The sanitizer needs the DOM globals, so it is loaded after global-jsdom.
const { sanitizeMessageHtmlCached, clearSanitizedMessageHtmlCache, sanitizedMessageHtmlCacheStats } =
  await import('./messageBodySanitizeCache.ts');
const DOMPurify = (await import('dompurify')).default;

const html = '<div style="color:#222222;background:#ffffff"><p>hello</p></div>';

function countSanitizerCalls<T>(run: () => T): { result: T; calls: number } {
  const original = DOMPurify.sanitize;
  let calls = 0;
  (DOMPurify as unknown as { sanitize: typeof original }).sanitize = function (this: unknown, ...args: Parameters<typeof original>) {
    calls += 1;
    return original.apply(this, args);
  } as typeof original;
  try {
    return { result: run(), calls };
  } finally {
    (DOMPurify as unknown as { sanitize: typeof original }).sanitize = original;
  }
}

describe('sanitized message HTML memo', () => {
  beforeEach(() => clearSanitizedMessageHtmlCache());

  it('sanitizes once for repeated opens with the same message and policy', () => {
    const first = countSanitizerCalls(() => sanitizeMessageHtmlCached('msg-1', html, { remoteImages: false, tone: 'dark' }));
    assert.equal(first.calls, 1);
    const second = countSanitizerCalls(() => sanitizeMessageHtmlCached('msg-1', html, { remoteImages: false, tone: 'dark' }));
    assert.equal(second.calls, 0, 'a cached body must not run DOMPurify again');
    assert.equal(second.result, first.result);
    assert.deepEqual(sanitizedMessageHtmlCacheStats().entries, 1);
  });

  it('keeps one entry per policy/theme/remote-image combination', () => {
    sanitizeMessageHtmlCached('msg-1', html, { remoteImages: false, tone: 'dark' });
    sanitizeMessageHtmlCached('msg-1', html, { remoteImages: true, tone: 'dark' });
    sanitizeMessageHtmlCached('msg-1', html, { remoteImages: false, tone: 'light' });
    assert.equal(sanitizedMessageHtmlCacheStats().entries, 3);
  });

  it('never serves a stale result for different source HTML under the same key', () => {
    const first = sanitizeMessageHtmlCached('msg-1', html, { remoteImages: false });
    const second = sanitizeMessageHtmlCached('msg-1', `${html}<p>second part</p>`, { remoteImages: false });
    assert.notEqual(second, first);
    assert.match(second, /second part/);
  });
});
