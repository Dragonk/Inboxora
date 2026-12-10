import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversationRefreshConcerns } from './conversationRefreshScope.ts';

test('a generic inbox refresh concerns the reader', () => {
  assert.equal(conversationRefreshConcerns('inboxora:refresh', undefined, 'conv-1', 'a'), true);
});

test('refreshes for another account do not refetch this reader', () => {
  assert.equal(conversationRefreshConcerns('inboxora:refresh', { accountIds: ['b'] }, 'conv-1', 'a'), false);
  assert.equal(conversationRefreshConcerns('inboxora:refresh', { accountId: 'b' }, 'conv-1', 'a'), false);
  assert.equal(conversationRefreshConcerns('inboxora:refresh', { accountIds: ['b', 'a'] }, 'conv-1', 'a'), true);
  // The unified inbox has no single account to scope against.
  assert.equal(conversationRefreshConcerns('inboxora:refresh', { accountIds: ['b'] }, 'conv-1', null), true);
});

test('conversation refresh hints must name this conversation', () => {
  assert.equal(conversationRefreshConcerns('inboxora:conversation-refresh', { conversationId: 'conv-1' }, 'conv-1', 'a'), true);
  assert.equal(conversationRefreshConcerns('inboxora:conversation-refresh', { conversationId: 'conv-2' }, 'conv-1', 'a'), false);
  assert.equal(conversationRefreshConcerns('inboxora:conversation-refresh', {}, 'conv-1', 'a'), false);
  assert.equal(conversationRefreshConcerns('inboxora:conversation-refresh', { refreshThreads: true }, 'conv-1', 'a'), true);
});
