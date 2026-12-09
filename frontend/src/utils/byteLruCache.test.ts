import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ByteLruCache, estimateMessageBodyBytes } from './byteLruCache.ts';

describe('byte-bounded LRU cache', () => {
  it('evicts the least recently used entry when the byte budget is exceeded', () => {
    const cache = new ByteLruCache<string>(10);
    cache.set('a', 'a', 4);
    cache.set('b', 'b', 4);
    assert.equal(cache.bytes, 8);
    cache.set('c', 'c', 4); // 12 > 10, evicts a
    assert.equal(cache.has('a'), false);
    assert.equal(cache.has('b'), true);
    assert.equal(cache.has('c'), true);
    assert.equal(cache.bytes, 8);
  });

  it('promotes a read entry so it is evicted last', () => {
    const cache = new ByteLruCache<string>(10);
    cache.set('a', 'a', 4);
    cache.set('b', 'b', 4);
    assert.equal(cache.get('a'), 'a'); // a becomes most recent
    cache.set('c', 'c', 4); // evicts b, not a
    assert.equal(cache.has('a'), true);
    assert.equal(cache.has('b'), false);
    assert.equal(cache.has('c'), true);
  });

  it('does not promote on peek (policy scans must not reorder the cache)', () => {
    const cache = new ByteLruCache<string>(10);
    cache.set('a', 'a', 4);
    cache.set('b', 'b', 4);
    assert.equal(cache.peek('a'), 'a');
    cache.set('c', 'c', 4); // still evicts a
    assert.equal(cache.has('a'), false);
    assert.equal(cache.has('b'), true);
  });

  it('refreshes an existing key without double counting its bytes', () => {
    const cache = new ByteLruCache<string>(10);
    cache.set('a', 'a', 4);
    cache.set('a', 'a2', 6);
    assert.equal(cache.size, 1);
    assert.equal(cache.bytes, 6);
    assert.equal(cache.peek('a'), 'a2');
  });

  it('skips entries larger than the whole budget instead of evicting everything', () => {
    const cache = new ByteLruCache<string>(10);
    cache.set('small', 'small', 4);
    assert.equal(cache.set('huge', 'huge', 11), false);
    assert.equal(cache.has('huge'), false);
    assert.equal(cache.has('small'), true);
    assert.equal(cache.bytes, 4);
  });

  it('keeps bytes and iteration order correct across delete and clear', () => {
    const cache = new ByteLruCache<number>(100);
    cache.set('a', 1, 10);
    cache.set('b', 2, 20);
    cache.set('c', 3, 30);
    assert.deepEqual([...cache.keys()], ['a', 'b', 'c']);
    assert.equal(cache.delete('b'), true);
    assert.equal(cache.delete('missing'), false);
    assert.equal(cache.bytes, 40);
    assert.deepEqual([...cache.entries()], [['a', 1], ['c', 3]]);
    cache.clear();
    assert.equal(cache.size, 0);
    assert.equal(cache.bytes, 0);
  });
});

describe('message body byte estimate', () => {
  it('counts html, text and attachment sizes', () => {
    const plain = estimateMessageBodyBytes({ text: 'abc' });
    assert.equal(plain, 256 + 3 * 2);
    const rich = estimateMessageBodyBytes({
      html: 'abcd',
      text: 'ab',
      attachments: [{ size: 1000 }, { filename: 'no-size.txt' }],
    });
    assert.equal(rich, 256 + 4 * 2 + 2 * 2 + 1000 + 256);
  });

  it('ignores absent or non-string content', () => {
    assert.equal(estimateMessageBodyBytes({ html: null, text: undefined }), 256);
  });
});
