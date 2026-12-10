import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { FONT_SETS, THEME_FONT, fontFamiliesForSet, isRetroFont, isThemeFont } from './fonts.ts';
import { FONT_FAMILY_LATIN_REGULAR, FONT_FAMILY_STYLESHEETS } from './fonts.generated.ts';

function publicFile(url: string): string {
  const pathname = new URL(url, 'http://localhost').pathname;
  return readFileSync(new URL(`../public${pathname}`, import.meta.url), 'utf8');
}

describe('fonts', () => {
  describe('isThemeFont', () => {
    it('returns true for valid THEME_FONT keys', () => {
      assert.strictEqual(isThemeFont('winxp'), true);
      assert.strictEqual(isThemeFont('win9x'), true);
    });

    it('returns false for invalid string keys', () => {
      assert.strictEqual(isThemeFont('default'), false);
      assert.strictEqual(isThemeFont('ubuntu'), false);
      assert.strictEqual(isThemeFont(''), false);
    });

    it('returns false for non-string inputs', () => {
      assert.strictEqual(isThemeFont(null), false);
      assert.strictEqual(isThemeFont(undefined), false);
      assert.strictEqual(isThemeFont(123), false);
      assert.strictEqual(isThemeFont({}), false);
      assert.strictEqual(isThemeFont([]), false);
      assert.strictEqual(isThemeFont(() => {}), false);
    });
  });

  describe('isRetroFont', () => {
    it('returns true for known retro fonts', () => {
      for (const font of Object.values(THEME_FONT)) {
        assert.equal(isRetroFont(font), true, `Expected ${font} to be a retro font`);
      }
    });

    it('returns false for standard fonts and unknown values', () => {
      const retroFonts = new Set<string>(Object.values(THEME_FONT));
      for (const font of Object.keys(FONT_SETS)) {
        if (retroFonts.has(font)) continue;
        assert.equal(isRetroFont(font), false, `Expected standard font ${font} to not be a retro font`);
      }

      assert.equal(isRetroFont('default'), false);
      assert.equal(isRetroFont('editorial'), false);
      assert.equal(isRetroFont(''), false);
      assert.equal(isRetroFont('random'), false);
    });
  });

  describe('self-hosted font stylesheets', () => {
    it('is split per family and cache-busted by the stylesheet content hash', () => {
      for (const [family, url] of Object.entries(FONT_FAMILY_STYLESHEETS)) {
        assert.match(url, /^\/fonts\/families\/[a-z0-9-]+\.css\?v=[0-9a-f]{8}$/, family);
        const css = publicFile(url);
        const digest = createHash('sha256').update(css).digest('hex').slice(0, 8);
        assert.ok(url.endsWith(`?v=${digest}`), `${family} URL hash matches its stylesheet`);
        assert.match(css, /font-display: swap;/, family);
        assert.match(css, /unicode-range:/, family);
      }
    });

    it('references exactly the bundled families from the font sets (no orphans)', () => {
      const referenced = new Set<string>();
      for (const key of Object.keys(FONT_SETS)) {
        for (const family of fontFamiliesForSet(key)) referenced.add(family);
      }
      assert.deepEqual([...referenced].sort(), Object.keys(FONT_FAMILY_STYLESHEETS).sort());
    });

    it('resolves the default set to its three families and a system-font set to none', () => {
      assert.deepEqual(new Set(fontFamiliesForSet('default')), new Set(['DM Sans', 'Fraunces', 'JetBrains Mono']));
      assert.deepEqual(fontFamiliesForSet('winxp'), []);
      assert.deepEqual(fontFamiliesForSet('not-a-set'), fontFamiliesForSet('default'));
    });

    it('has a latin regular face to preload for every family', () => {
      for (const family of Object.keys(FONT_FAMILY_STYLESHEETS)) {
        assert.match(FONT_FAMILY_LATIN_REGULAR[family] ?? '', /^\/fonts\/[a-z0-9]+\/[^/]+\.woff2$/, family);
      }
    });

    it('does not link the monolithic stylesheet from index.html', () => {
      const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
      assert.ok(!html.includes('/fonts/fonts.css'));
      assert.ok(html.includes('/appearance-boot.js'));
    });
  });
});
