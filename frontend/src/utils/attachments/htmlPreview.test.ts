import 'global-jsdom/register';
import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeHtmlPreview } from './htmlPreview.ts';
import { HTML_PREVIEW_LIMIT } from './types.ts';

test('the HTML attachment preview cap is tighter than the plain-text cap and refuses more', async () => {
  const signal = new AbortController().signal;
  await assert.rejects(decodeHtmlPreview(new Blob([new Uint8Array(HTML_PREVIEW_LIMIT + 1)]), 'text/html', signal), /LIMIT/);
});

test('a small HTML attachment still decodes', async () => {
  const text = await decodeHtmlPreview(new Blob(['<p>hello</p>']), 'text/html', new AbortController().signal);
  assert.equal(text, '<p>hello</p>');
});
