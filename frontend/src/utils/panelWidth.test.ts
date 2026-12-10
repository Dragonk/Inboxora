import 'global-jsdom/register';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { beginSidebarResize, SIDEBAR_WIDTH_MAX } from './panelWidth.ts';

// The drag gesture: painting during the move, one commit on release.
test('a sidebar drag paints on every move and commits once on release', () => {
  const commits: number[] = [];
  document.documentElement.style.setProperty('--sidebar-width', '250px');
  localStorage.removeItem('mailflow_sidebar_width');

  const cleanup = beginSidebarResize(
    { preventDefault() {}, clientX: 100 },
    { edge: 'right', onEnd: width => commits.push(width) },
  );
  try {
    document.dispatchEvent(new MouseEvent('mousemove', { clientX: 130 }));
    document.dispatchEvent(new MouseEvent('mousemove', { clientX: 150 }));

    // The gesture only writes the variable; nothing is committed or persisted.
    assert.equal(document.documentElement.style.getPropertyValue('--sidebar-width'), '300px');
    assert.deepEqual(commits, []);
    assert.equal(localStorage.getItem('mailflow_sidebar_width'), null);

    document.dispatchEvent(new MouseEvent('mouseup'));
    assert.deepEqual(commits, [300]);
    assert.equal(localStorage.getItem('mailflow_sidebar_width'), '300');
  } finally {
    cleanup();
    document.documentElement.style.removeProperty('--sidebar-width');
  }
});

test('a sidebar drag clamps to the supported range', () => {
  const commits: number[] = [];
  document.documentElement.style.setProperty('--sidebar-width', '250px');
  const cleanup = beginSidebarResize(
    { preventDefault() {}, clientX: 100 },
    { edge: 'right', onEnd: width => commits.push(width) },
  );
  try {
    document.dispatchEvent(new MouseEvent('mousemove', { clientX: 10_000 }));
    document.dispatchEvent(new MouseEvent('mouseup'));
    assert.deepEqual(commits, [SIDEBAR_WIDTH_MAX]);
  } finally {
    cleanup();
    document.documentElement.style.removeProperty('--sidebar-width');
  }
});

test('MailApp commits the sidebar width from the release callback, never from a move', () => {
  const source = readFileSync(new URL('../components/MailApp.tsx', import.meta.url), 'utf8');
  const start = source.indexOf('const handleSidebarResizeMouseDown');
  const end = source.indexOf('\n  };', start);
  assert.ok(start >= 0 && end > start, 'handler is present');
  const handler = source.slice(start, end);
  assert.match(handler, /beginSidebarResize\(e, \{/);
  assert.equal((handler.match(/setSidebarWidth\(/g) || []).length, 1);
  assert.match(handler, /onEnd: \(width\) => \{[\s\S]*setSidebarWidth\(width\)/);
});
