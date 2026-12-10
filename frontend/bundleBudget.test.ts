// Run with: node --import tsx --test bundleBudget.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { checkBundleBudget, measureBundle, preloadedScripts } from './scripts/check-bundle-budget.mjs';

const ENTRY = 'console.log("entry");\n';
const CHUNK = 'export const shared = 1;\n';

function fixtureDist(): string {
  const dist = mkdtempSync(join(tmpdir(), 'inboxora-budget-'));
  mkdirSync(join(dist, 'assets'));
  writeFileSync(join(dist, 'assets', 'index-entry.js'), ENTRY);
  writeFileSync(join(dist, 'assets', 'shared-chunk.js'), CHUNK);
  writeFileSync(join(dist, 'index.html'), `<!DOCTYPE html>
<html><head>
  <script type="module" crossorigin src="/assets/index-entry.js"></script>
  <link rel="modulepreload" crossorigin href="/assets/shared-chunk.js">
  <link rel="stylesheet" crossorigin href="/assets/index.css">
  <link rel="icon" href="/favicon.png">
</head><body><div id="root"></div></body></html>
`);
  return dist;
}

test('preloadedScripts collects module scripts and modulepreload links only', () => {
  const html = `<script type="module" src="/assets/a.js"></script>
    <script src="/assets/legacy.js?v=2"></script>
    <link rel="modulepreload" href="/assets/b.js">
    <link rel="preload" as="script" href="/assets/c.js">
    <link rel="modulepreload" href="/assets/a.js">
    <link rel="stylesheet" href="/assets/a.css">`;
  assert.deepEqual(preloadedScripts(html), ['/assets/a.js', '/assets/legacy.js?v=2', '/assets/b.js']);
});

test('measureBundle adds up the raw and gzip size of every preloaded file', () => {
  const dist = fixtureDist();
  try {
    const measured = measureBundle(dist);
    assert.equal(measured.rows.length, 2);
    assert.equal(measured.rawBytes, Buffer.byteLength(ENTRY) + Buffer.byteLength(CHUNK));
    assert.equal(
      measured.gzipBytes,
      gzipSync(ENTRY, { level: 9 }).length + gzipSync(CHUNK, { level: 9 }).length,
    );
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});

test('checkBundleBudget passes at or under the budget and fails above it', () => {
  const dist = fixtureDist();
  try {
    const measured = measureBundle(dist);
    const gzipKB = measured.gzipBytes / 1024;
    assert.equal(checkBundleBudget({ distDir: dist, budgetGzipKB: gzipKB }).ok, true);
    assert.equal(checkBundleBudget({ distDir: dist, budgetGzipKB: gzipKB - 0.001 }).ok, false);
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});

test('checkBundleBudget rejects an index.html without preloaded JavaScript', () => {
  const dist = mkdtempSync(join(tmpdir(), 'inboxora-budget-empty-'));
  try {
    writeFileSync(join(dist, 'index.html'), '<html><head></head><body></body></html>');
    assert.throws(() => checkBundleBudget({ distDir: dist }), /No preloaded JavaScript/);
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});
