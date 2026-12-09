import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('offset pages share the navigation-safe latest-request guard', async () => {
  const source = await readFile(new URL('./MessageList.tsx', import.meta.url), 'utf8');
  const loadMore = source.slice(source.indexOf('const loadMore = useCallback'), source.indexOf('  useEffect(() => {', source.indexOf('const loadMore = useCallback')));
  assert.match(loadMore, /await refreshRequest\.run\(\s*\(\) => api\.getMessages\(params, \{ signal \}\)/);
  assert.match(loadMore, /appendMessages\(applyDeleteGuard\(applyReadGuard\(data\.messages\)\)\)/);
  assert.match(loadMore, /setMessagesOffset\(currentOffset \+ data\.messages\.length\)/);
  assert.match(loadMore, /const signal = listAbortRef\.current\?\.signal/);
  assert.match(loadMore, /if \(!signal\?\.aborted && isCurrentListScope\(\)\) setLoadingMessages\(false\)/);
  assert.match(loadMore, /if \(!isCurrentListScope\(\)\) return;\s*appendMessages/);
  assert.match(loadMore, /if \(data\.hasMore !== undefined\) setHasMoreMessages\(data\.hasMore\)/);
  assert.doesNotMatch(loadMore, /const data = await api\.getMessages\(params, \{ signal \}\)/);
});

test('page metadata prefers the server hasMore and never erases a known total', async () => {
  const source = await readFile(new URL('./MessageList.tsx', import.meta.url), 'utf8');
  assert.match(source, /if \(data\.hasMore !== undefined\) setHasMoreMessages\(data\.hasMore\)/);
  assert.match(source, /if \(data\.total !== undefined\) setMessagesTotal\(data\.total\)/);
  assert.doesNotMatch(source, /\n\s*setMessagesTotal\(data\.total\);/);
  assert.doesNotMatch(source, /\n\s*setHasMoreMessages\(data\.messages\.length < data\.total\);/);
});
