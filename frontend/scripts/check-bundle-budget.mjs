// Bundle budget for the first load.
//
// dist/index.html names the JavaScript the browser preloads before the app can
// run: the entry module plus every modulepreload. Their gzip size is what a
// cold visitor downloads before the first screen, so it is budgeted here and
// checked in CI after `npm run build`.
//
// Usage: node scripts/check-bundle-budget.mjs [distDir]
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

// Measured on the perf/frontend-startup-routing build (route-split startup):
// the pre-paint boot script plus the entry and modulepreloaded JS was
// 191.5 KB gzip (185.9 KB without the boot script; 364.3 KB before the split).
// The budget adds ~10% headroom so ordinary growth passes while a regression
// that pulls a heavy module back into the entry preload fails the build. Raise
// it deliberately, with a changelog entry.
export const DEFAULT_BUDGET_GZIP_KB = 210;

export const DEFAULT_DIST_DIR = 'dist';

function tags(html, name) {
  return [...html.matchAll(new RegExp(`<${name}\\b[^>]*>`, 'gi'))].map(match => match[0]);
}

function attribute(tag, name) {
  const doubleQuoted = tag.match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i'));
  if (doubleQuoted) return doubleQuoted[1];
  const singleQuoted = tag.match(new RegExp(`\\b${name}\\s*=\\s*'([^']*)'`, 'i'));
  return singleQuoted ? singleQuoted[1] : null;
}

const isJavaScript = url => url !== null && /\.js(\?.*)?$/.test(url);

/** JavaScript URLs preloaded by an index.html: module scripts and modulepreload links, deduped in order. */
export function preloadedScripts(html) {
  const urls = new Set();
  for (const tag of tags(html, 'script')) {
    const src = attribute(tag, 'src');
    if (isJavaScript(src)) urls.add(src);
  }
  for (const tag of tags(html, 'link')) {
    if ((attribute(tag, 'rel') || '').toLowerCase() !== 'modulepreload') continue;
    const href = attribute(tag, 'href');
    if (isJavaScript(href)) urls.add(href);
  }
  return [...urls];
}

/** Raw and gzip size of every preloaded script, plus their totals. */
export function measureBundle(distDir = DEFAULT_DIST_DIR) {
  const html = readFileSync(join(distDir, 'index.html'), 'utf8');
  const rows = preloadedScripts(html).map(url => {
    const bytes = readFileSync(join(distDir, url.replace(/^\//, '').split('?')[0]));
    return { url, rawBytes: bytes.length, gzipBytes: gzipSync(bytes, { level: 9 }).length };
  });
  return {
    rows,
    rawBytes: rows.reduce((total, row) => total + row.rawBytes, 0),
    gzipBytes: rows.reduce((total, row) => total + row.gzipBytes, 0),
  };
}

/** Measures dist and compares the preloaded JavaScript gzip total with the budget. */
export function checkBundleBudget({ distDir = DEFAULT_DIST_DIR, budgetGzipKB = DEFAULT_BUDGET_GZIP_KB } = {}) {
  const measured = measureBundle(distDir);
  if (measured.rows.length === 0) {
    throw new Error(`No preloaded JavaScript found in ${join(distDir, 'index.html')}`);
  }
  const gzipKB = measured.gzipBytes / 1024;
  return { ...measured, gzipKB, budgetGzipKB, ok: gzipKB <= budgetGzipKB };
}

function main() {
  const distDir = process.argv[2] || DEFAULT_DIST_DIR;
  const result = checkBundleBudget({ distDir });
  const summary = `${result.rows.length} preloaded scripts, ${(result.rawBytes / 1024).toFixed(1)} KB raw, `
    + `${result.gzipKB.toFixed(1)} KB gzip (budget ${result.budgetGzipKB} KB)`;
  if (!result.ok) {
    console.error(`Bundle budget exceeded: ${summary}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Bundle budget OK: ${summary}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
