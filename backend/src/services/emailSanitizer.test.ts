import { describe, it, expect } from 'vitest';
import {
  stripEmailHead,
  sanitizeEmail,
  sanitizeSignature,
  sanitizeComposeBody,
  hasRemoteImages,
  blockRemoteImages,
  rewriteEbayImageserUrls,
  rewriteAnchorHrefs,
  stripMsoConditionals,
  stripDarkModeCss,
  stripExternalUrlExpressions,
  blockExternalUrlExpressions,
  stripImportUrlExpressions,
} from './emailSanitizer.js';

// ── stripEmailHead ─────────────────────────────────────────────────────────

describe('stripEmailHead', () => {
  it('removes <head> and its text content', () => {
    const html = '<html><head><title>Newsletter</title></head><body>Hello</body></html>';
    expect(stripEmailHead(html)).not.toContain('Newsletter');
    expect(stripEmailHead(html)).not.toContain('<title>');
  });

  it('preserves <style> blocks found inside <head>', () => {
    const html = '<head><style>body { color: red; }</style><title>X</title></head><body/>';
    const out = stripEmailHead(html);
    expect(out).toContain('body { color: red; }');
    expect(out).not.toContain('<title>');
  });

  it('strips MSO conditional comments from head styles', () => {
    const html = '<head><style><!--[if gte mso 9]>mso-only{}<![endif]-->real{}</style></head>';
    const out = stripEmailHead(html);
    expect(out).toContain('real{}');
    expect(out).not.toContain('mso-only');
    expect(out).not.toContain('[if gte mso');
  });

  it('returns falsy input unchanged', () => {
    expect(stripEmailHead('')).toBe('');
    expect(stripEmailHead(null)).toBeNull();
    expect(stripEmailHead(undefined)).toBeUndefined();
  });

  it('leaves HTML with no <head> unchanged', () => {
    const html = '<body><p>Hello</p></body>';
    expect(stripEmailHead(html)).toBe(html);
  });
});

// ── sanitizeEmail ──────────────────────────────────────────────────────────

describe('sanitizeEmail — XSS prevention', () => {
  it('strips <script> tags and their content', () => {
    const out = sanitizeEmail('<p>Hi</p><script>alert(1)</script>');
    expect(out).not.toContain('<script');
    expect(out).not.toContain('alert(1)');
  });

  it('strips inline event handlers', () => {
    const out = sanitizeEmail('<p onclick="alert(1)">click me</p>');
    expect(out).not.toContain('onclick');
  });

  it('strips javascript: href values', () => {
    const out = sanitizeEmail('<a href="javascript:alert(1)">click</a>');
    expect(out).not.toContain('javascript:');
  });

  it('strips <iframe> tags', () => {
    const out = sanitizeEmail('<iframe src="https://evil.com"></iframe>');
    expect(out).not.toContain('<iframe');
  });

  it('strips <object> and <embed> tags', () => {
    expect(sanitizeEmail('<object data="x.swf"></object>')).not.toContain('<object');
    expect(sanitizeEmail('<embed src="x.swf">')).not.toContain('<embed');
  });
});

describe('sanitizeEmail — link handling', () => {
  it('adds rel="noopener noreferrer" to all links', () => {
    const out = sanitizeEmail('<a href="https://example.com">link</a>');
    expect(out).toContain('rel="noopener noreferrer"');
  });

  it('preserves valid https href', () => {
    const out = sanitizeEmail('<a href="https://example.com">link</a>');
    expect(out).toContain('href="https://example.com"');
  });

  it('preserves mailto href', () => {
    const out = sanitizeEmail('<a href="mailto:user@example.com">email</a>');
    expect(out).toContain('href="mailto:user@example.com"');
  });

  it('upgrades bare domain href to https', () => {
    const out = sanitizeEmail('<a href="benchmade.com">logo</a>');
    expect(out).toContain('href="https://benchmade.com"');
  });

  it('upgrades bare domain with path to https', () => {
    const out = sanitizeEmail('<a href="www.example.com/path?q=1">link</a>');
    expect(out).toContain('href="https://www.example.com/path?q=1"');
  });

  it('upgrades protocol-relative href to https', () => {
    const out = sanitizeEmail('<a href="//example.com/foo">link</a>');
    expect(out).toContain('href="https://example.com/foo"');
  });

  it('upgrades http href to https', () => {
    const out = sanitizeEmail('<a href="http://example.com">link</a>');
    expect(out).toContain('href="https://example.com"');
    expect(out).not.toContain('href="http://');
  });

  it('removes root-relative href', () => {
    const out = sanitizeEmail('<a href="/">home</a>');
    expect(out).not.toContain('href="/"');
  });

  it('removes path-relative href', () => {
    const out = sanitizeEmail('<a href="./page">link</a>');
    expect(out).not.toContain('href="./page"');
  });

  it('removes fragment href', () => {
    const out = sanitizeEmail('<a href="#section">link</a>');
    expect(out).not.toContain('href="#section"');
  });

  it('removes empty href', () => {
    const out = sanitizeEmail('<a href="">link</a>');
    expect(out).not.toContain('href=""');
  });
});

// ── rewriteAnchorHrefs ─────────────────────────────────────────────────────

describe('rewriteAnchorHrefs', () => {
  it('upgrades bare domain href to absolute https', () => {
    const out = rewriteAnchorHrefs('<a href="benchmade.com">logo</a>');
    expect(out).toContain('href="https://benchmade.com"');
  });

  it('upgrades bare domain with path', () => {
    const out = rewriteAnchorHrefs('<a href="www.example.com/foo">x</a>');
    expect(out).toContain('href="https://www.example.com/foo"');
  });

  it('upgrades protocol-relative href', () => {
    const out = rewriteAnchorHrefs('<a href="//example.com">x</a>');
    expect(out).toContain('href="https://example.com"');
  });

  it('removes root-relative href', () => {
    const out = rewriteAnchorHrefs('<a href="/">x</a>');
    expect(out).not.toContain('href="/"');
  });

  it('leaves absolute https href unchanged', () => {
    const html = '<a href="https://example.com">x</a>';
    expect(rewriteAnchorHrefs(html)).toBe(html);
  });

  it('leaves mailto href unchanged', () => {
    const html = '<a href="mailto:a@b.com">x</a>';
    expect(rewriteAnchorHrefs(html)).toBe(html);
  });

  it('handles multiple anchors in one pass', () => {
    const out = rewriteAnchorHrefs(
      '<a href="benchmade.com">logo</a> <a href="https://safe.com">safe</a> <a href="/">bad</a>'
    );
    expect(out).toContain('href="https://benchmade.com"');
    expect(out).toContain('href="https://safe.com"');
    expect(out).not.toContain('href="/"');
  });

  it('returns falsy input unchanged', () => {
    expect(rewriteAnchorHrefs(null)).toBeNull();
    expect(rewriteAnchorHrefs('')).toBe('');
  });
});

describe('sanitizeEmail — image handling', () => {
  it('upgrades http:// img src to https://', () => {
    const out = sanitizeEmail('<img src="http://example.com/img.jpg">');
    expect(out).toContain('src="https://example.com/img.jpg"');
    expect(out).not.toContain('src="http://');
  });

  it('upgrades http:// in srcset to https://', () => {
    const out = sanitizeEmail('<img srcset="http://example.com/img.jpg 2x">');
    expect(out).not.toContain('srcset="http://');
  });

  it('adds loading="lazy" to remote images', () => {
    const out = sanitizeEmail('<img src="https://example.com/img.jpg">');
    expect(out).toContain('loading="lazy"');
  });

  it('does not add loading="lazy" to cid: images', () => {
    const out = sanitizeEmail('<img src="cid:part1@msg">');
    expect(out).not.toContain('loading="lazy"');
  });

  it('does not add loading="lazy" to data: images', () => {
    const out = sanitizeEmail('<img src="data:image/png;base64,abc">');
    expect(out).not.toContain('loading="lazy"');
  });

  it('unwraps eBay imageser URLs to the direct image URL', () => {
    const ebayUrl = 'https://svcs.ebay.com/imageser/1/render?imageUrl=https://i.ebayimg.com/thumb.jpg&w=200';
    const out = sanitizeEmail(`<img src="${ebayUrl}">`);
    expect(out).toContain('i.ebayimg.com');
    expect(out).not.toContain('svcs.ebay.com');
  });
});

describe('sanitizeEmail — CSS upgrades', () => {
  it('upgrades http:// url() in inline styles', () => {
    const out = sanitizeEmail('<div style="background:url(http://example.com/bg.jpg)">x</div>');
    expect(out).not.toContain('url(http://');
    expect(out).toContain('url(https://');
  });

  it('strips external url() in <style> blocks', () => {
    const out = sanitizeEmail('<style>body{background:url(http://example.com/bg.jpg)}</style>');
    expect(out).not.toContain('url(http://');
    expect(out).not.toContain('url(https://');
    expect(out).toContain('url()');
  });
});

// ── hasRemoteImages ────────────────────────────────────────────────────────

describe('hasRemoteImages', () => {
  it('detects https img src', () => {
    expect(hasRemoteImages('<img src="https://example.com/x.jpg">')).toBe(true);
  });

  it('detects http img src', () => {
    expect(hasRemoteImages('<img src="http://example.com/x.jpg">')).toBe(true);
  });

  it('detects https in srcset', () => {
    expect(hasRemoteImages('<img srcset="https://example.com/x.jpg 2x">')).toBe(true);
  });

  it('detects background attribute', () => {
    expect(hasRemoteImages('<table background="https://example.com/bg.jpg">')).toBe(true);
  });

  it('detects url() in CSS', () => {
    expect(hasRemoteImages('<style>div{background:url(https://example.com/bg.jpg)}</style>')).toBe(true);
  });

  it('detects @import with bare URL', () => {
    expect(hasRemoteImages('<style>@import "https://fonts.googleapis.com/css";</style>')).toBe(true);
  });

  it('returns false for no remote images', () => {
    expect(hasRemoteImages('<p>Hello world</p>')).toBe(false);
  });

  it('returns false for cid: images', () => {
    expect(hasRemoteImages('<img src="cid:part1@msg">')).toBe(false);
  });

  it('returns false for data: images', () => {
    expect(hasRemoteImages('<img src="data:image/png;base64,abc">')).toBe(false);
  });

  it('returns false for null/empty', () => {
    expect(hasRemoteImages(null)).toBe(false);
    expect(hasRemoteImages('')).toBe(false);
  });
});

// ── blockRemoteImages ──────────────────────────────────────────────────────

describe('blockRemoteImages', () => {
  it('replaces remote img src with an SVG placeholder', () => {
    const out = blockRemoteImages('<img src="https://example.com/tracker.png">');
    expect(out).toContain('src="data:image/svg+xml,');
    expect(out).toContain('data-mailflow-remote-src="https://example.com/tracker.png"');
    expect(out).toContain('data-mailflow-remote-blocked="true"');
    expect(out).not.toMatch(/(?:^|\s)src="https:\/\/example\.com\/tracker\.png"/);
  });

  it('removes srcset containing remote URLs', () => {
    const out = blockRemoteImages('<img src="data:," srcset="https://example.com/img.jpg 2x">');
    expect(out).not.toContain('srcset=');
  });

  it('preserves srcset that contains no remote URLs', () => {
    const out = blockRemoteImages('<img srcset="cid:part1 2x">');
    expect(out).toContain('srcset=');
  });

  it('blanks remote background attribute', () => {
    const out = blockRemoteImages('<table background="https://example.com/bg.jpg">');
    expect(out).toContain('background=""');
    expect(out).not.toContain('example.com');
  });

  it('blocks url() in inline style attributes', () => {
    const out = blockRemoteImages('<div style="background:url(https://example.com/bg.jpg)">');
    expect(out).not.toContain('example.com');
    expect(out).toContain('url("data:,")');
  });

  it('strips @import in <style> blocks', () => {
    const out = blockRemoteImages('<style>@import "https://fonts.googleapis.com/css"; body{}</style>');
    expect(out).not.toContain('@import');
    expect(out).toContain('body{}');
  });

  it('replaces url() in <style> blocks with data:,', () => {
    const out = blockRemoteImages('<style>div{background:url(https://example.com/bg.jpg)}</style>');
    expect(out).not.toContain('example.com');
    expect(out).toContain('url("data:,")');
  });

  it('leaves cid: images intact', () => {
    const html = '<img src="cid:part1@msg">';
    expect(blockRemoteImages(html)).toContain('src="cid:part1@msg"');
  });

  it('leaves data: images intact', () => {
    const html = '<img src="data:image/png;base64,abc">';
    expect(blockRemoteImages(html)).toContain('src="data:image/png;base64,abc"');
  });

  it('returns null/undefined unchanged', () => {
    expect(blockRemoteImages(null)).toBeNull();
    expect(blockRemoteImages(undefined)).toBeUndefined();
  });
});

// ── rewriteEbayImageserUrls ────────────────────────────────────────────────

describe('rewriteEbayImageserUrls', () => {
  it('rewrites eBay imageser src to the direct imageUrl', () => {
    const html = '<img src="https://svcs.ebay.com/imageser/1/render?imageUrl=https://i.ebayimg.com/t.jpg&amp;w=200">';
    const out = rewriteEbayImageserUrls(html);
    expect(out).toContain('i.ebayimg.com');
    expect(out).not.toContain('svcs.ebay.com');
  });

  it('leaves non-eBay URLs unchanged', () => {
    const html = '<img src="https://example.com/img.jpg">';
    expect(rewriteEbayImageserUrls(html)).toBe(html);
  });

  it('returns HTML without imageser unchanged (fast path)', () => {
    const html = '<p>No images here</p>';
    expect(rewriteEbayImageserUrls(html)).toBe(html);
  });
});

// ── sanitizeComposeBody ────────────────────────────────────────────────────

describe('sanitizeComposeBody', () => {
  it('preserves inline data: images from the compose editor', () => {
    const html = '<p><span style="font-size:14px"><img src="data:image/png;base64,abc123" width="200">test</span></p>';
    const out = sanitizeComposeBody(html);
    expect(out).toContain('src="data:image/png;base64,abc123"');
    expect(out).toContain('test');
  });

  it('preserves https:// images', () => {
    const html = '<img src="https://example.com/photo.jpg" alt="photo">';
    const out = sanitizeComposeBody(html);
    expect(out).toContain('src="https://example.com/photo.jpg"');
    expect(out).toContain('alt="photo"');
  });

  it('strips http:// images (only https and data allowed)', () => {
    const out = sanitizeComposeBody('<img src="http://example.com/tracker.png">');
    expect(out).not.toContain('src="http://');
  });

  it('strips <script> tags', () => {
    const out = sanitizeComposeBody('<p>Hi</p><script>alert(1)</script>');
    expect(out).not.toContain('<script');
    expect(out).toContain('Hi');
  });

  it('returns falsy input unchanged', () => {
    expect(sanitizeComposeBody(null)).toBeNull();
    expect(sanitizeComposeBody('')).toBe('');
  });
});

// ── sanitizeSignature ──────────────────────────────────────────────────────

describe('sanitizeSignature', () => {
  it('strips <script> tags', () => {
    const out = sanitizeSignature('<b>Name</b><script>alert(1)</script>');
    expect(out).not.toContain('<script');
    expect(out).not.toContain('alert(1)');
  });

  it('strips event handlers', () => {
    const out = sanitizeSignature('<b onclick="alert(1)">Name</b>');
    expect(out).not.toContain('onclick');
  });

  it('adds rel and target to links', () => {
    const out = sanitizeSignature('<a href="https://example.com">Site</a>');
    expect(out).toContain('rel="noopener noreferrer"');
    expect(out).toContain('target="_blank"');
  });

  it('strips http:// links (only https allowed)', () => {
    const out = sanitizeSignature('<a href="http://example.com">link</a>');
    expect(out).not.toContain('href="http://');
  });

  it('allows https:// and mailto: links', () => {
    const out = sanitizeSignature(
      '<a href="https://example.com">web</a> <a href="mailto:a@b.com">email</a>'
    );
    expect(out).toContain('href="https://example.com"');
    expect(out).toContain('href="mailto:a@b.com"');
  });

  it('returns falsy input unchanged', () => {
    expect(sanitizeSignature(null)).toBeNull();
    expect(sanitizeSignature('')).toBe('');
  });
});

// ── linear scanners: adversarial performance and differential tests ──────
// The 2026-12 performance audit found quadratic regexes in the style url()
// stripper, the dark-mode CSS stripper, the MSO conditional stripper and the
// anchor href rewriter: hostile email HTML made each pass re-scan the rest of
// the document from every failed attempt.  The scanners are hand-written
// linear passes; the tests below pin that with wall-clock budgets and compare
// them against the legacy implementations over a deterministic corpus.

const MB = 1024 * 1024;
const STYLE_TEXT_CAP = 256 * 1024;
const FAST_MS = 2000;   // measured costs are 1-30 ms; generous for slow CI
const MIXED_MS = 5000;  // measured ~220 ms for the combined pass

function repeated(unit: string, bytes: number): string {
  return unit.repeat(Math.ceil(bytes / unit.length));
}

function elapsedMs(fn: () => unknown): number {
  const started = performance.now();
  fn();
  return performance.now() - started;
}

function bestElapsedMs(runs: number, fn: () => unknown): number {
  let best = Infinity;
  for (let i = 0; i < runs; i++) best = Math.min(best, elapsedMs(fn));
  return best;
}

// 16x the input: a linear pass is ~16x, a quadratic one ~256x.  The threshold
// sits between the two with a wide margin for timer noise and slow CI.
function expectLinearScaling(small: () => unknown, large: () => unknown): void {
  const smallMs = bestElapsedMs(3, small);
  const largeMs = bestElapsedMs(3, large);
  expect(largeMs).toBeLessThan(smallMs * 64 + 250);
  expect(largeMs).toBeLessThan(FAST_MS);
}

describe('linear scanners — adversarial wall-clock budgets (1 MB)', () => {
  it('strips external url() from repeated url(http://', () => {
    const css = repeated('url(http://', MB);
    expect(elapsedMs(() => stripExternalUrlExpressions(css))).toBeLessThan(FAST_MS);
  });

  it('strips dark-mode @media blocks from repeated @media', () => {
    const css = repeated('@media', MB);
    expect(elapsedMs(() => stripDarkModeCss(css))).toBeLessThan(FAST_MS);
  });

  it('strips Outlook attribute rules from repeated [data-og', () => {
    const css = repeated('[data-og', MB);
    expect(elapsedMs(() => stripDarkModeCss(css))).toBeLessThan(FAST_MS);
  });

  it('strips MSO conditionals from repeated <!--[if (with and without a late ])', () => {
    const noBracket = repeated('<!--[if', MB);
    const lateBracket = noBracket + ']';
    expect(elapsedMs(() => stripMsoConditionals(noBracket))).toBeLessThan(FAST_MS);
    expect(elapsedMs(() => stripMsoConditionals(lateBracket))).toBeLessThan(FAST_MS);
  });

  it('rewrites anchors from repeated <a without >', () => {
    const html = repeated('<a', MB);
    expect(elapsedMs(() => rewriteAnchorHrefs(html))).toBeLessThan(FAST_MS);
  });

  it('handles a mixed adversarial document', () => {
    const mixed = repeated("url(http://'@media[data-og<!--[if<a href='x", MB);
    expect(elapsedMs(() => {
      stripExternalUrlExpressions(mixed);
      stripDarkModeCss(mixed);
      stripMsoConditionals(mixed);
      rewriteAnchorHrefs(mixed);
    })).toBeLessThan(MIXED_MS);
  });

  it('sanitizes hostile style blocks end to end', () => {
    expect(elapsedMs(() => sanitizeEmail('<style>' + repeated('url(http://', MB) + '</style>'))).toBeLessThan(FAST_MS);
    expect(elapsedMs(() => sanitizeEmail('<style>' + repeated('@media', MB) + '</style>'))).toBeLessThan(FAST_MS);
    expect(elapsedMs(() => sanitizeEmail('<style>' + repeated('[data-og', MB) + '</style>'))).toBeLessThan(FAST_MS);
    expect(elapsedMs(() => stripEmailHead('<head>' + repeated('<!--[if', MB) + ']' + '</head>'))).toBeLessThan(FAST_MS);
  });
});

// ── legacy implementations, kept only as the differential reference ───────

function legacyStripExternalUrls(css: string): string {
  return css.replace(/url\s*\(\s*(['"]?)https?:\/\/[^)]*\1\s*\)/gi, 'url()');
}

function legacyStripDarkModeCss(css: string): string {
  let out = css.replace(/@media\b[^{]*prefers-color-scheme\s*:\s*dark[^{]*\{(?:[^{}]|\{[^{}]*\})*\}/gi, '');
  out = out.replace(/\[[^\]]*data-og[^\]]*\][^{]*\{[^}]*\}/gi, '');
  out = out.replace(/\bcolor-scheme\s*:[^;!}]+;?/gi, '');
  out = out.replace(/\bfilter\s*:\s*invert\([^)]*\)[^;]*;?/gi, '');
  return out;
}

function legacyStripMsoConditionals(hc: string): string {
  const END = '<![endif]-->';
  const lower = hc.toLowerCase();
  const openRe = /<!--\[if/gi;
  let out = '';
  let pos = 0;
  let m;
  while ((m = openRe.exec(hc)) !== null) {
    const after = m.index + m[0].length;
    let k = after;
    while (k < hc.length && /\s/.test(hc[k])) k++;
    if (hc[k] === '!') { openRe.lastIndex = after; continue; }
    const rb = hc.indexOf(']', after);
    if (rb === -1) break;
    if (hc[rb + 1] !== '>') { openRe.lastIndex = after; continue; }
    const endIdx = lower.indexOf(END.toLowerCase(), rb + 2);
    if (endIdx === -1) break;
    out += hc.slice(pos, m.index);
    pos = endIdx + END.length;
    openRe.lastIndex = pos;
  }
  return out + hc.slice(pos);
}

function legacyNormalizeHref(href: string): string | null {
  if (!href) return null;
  const h = href.trim();
  if (!h) return null;
  if (/^https:\/\//i.test(h)) return h;
  if (/^http:\/\//i.test(h)) return 'https://' + h.slice(7);
  if (/^(mailto:|cid:|tel:|sms:)/i.test(h)) return h;
  if (h.startsWith('//')) return 'https:' + h;
  if (/^[#/?.]/i.test(h)) return null;
  if (/^(javascript|data|vbscript):/i.test(h)) return null;
  if (/^[a-z0-9]/i.test(h) && h.includes('.')) return 'https://' + h;
  return null;
}

function legacyRewriteAnchorHrefs(html: string): string {
  return html.replace(/(<a\b[^>]*?\s)href=(["'])([^"']*)\2/gi, (match, pre, q, raw) => {
    const normalized = legacyNormalizeHref(raw);
    if (normalized === null) return pre;
    if (normalized === raw) return match;
    return `${pre}href=${q}${normalized}${q}`;
  });
}

// Deterministic mulberry32 so a failure is reproducible from the seed alone.
function makeRandomTokens(seed: number, tokens: string[] = ADVERSARIAL_TOKENS): () => string {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return () => {
    const count = 1 + Math.floor(next() * 40);
    let out = '';
    for (let i = 0; i < count; i++) out += tokens[Math.floor(next() * tokens.length)];
    return out;
  };
}

const ADVERSARIAL_TOKENS = [
  'url(', 'url (', 'URL(', 'http://', 'https://', 'HTTP://', "https://", "'", '"', ')', '(', ' ',
  '@media', ' @media ', 'prefers-color-scheme', ':', 'dark', '{', '}', '[', ']', 'data-og', 'DATA-OG', 'sc',
  '<a', '<a ', '<A', 'href=', 'href="', "href='", '>', '<!--[if', '<![endif]-->', '!', 'mso', 'x', 'y', '/',
  '\n', '\t', ';', '=', '@', 'media', '<style>', '</style>', '<head>', '</head>',
];

const RANDOM_CORPUS: string[] = (() => {
  const random = makeRandomTokens(0x5eed);
  return Array.from({ length: 300 }, () => random());
})();

function expectScanner(input: string, legacy: (input: string) => string, scanner: (input: string) => string): string {
  const expected = legacy(input);
  let actual = '';
  // No input may throw.
  expect(() => { actual = scanner(input); }).not.toThrow();
  expect(actual).toBe(expected);
  return actual;
}

describe('linear scanners — differential against the legacy regexes', () => {
  const urlAdversarial = [
    repeated('url(http://', 200),
    'url(http://x)url("https://y")URL(HTTP://Z)',
    "url( 'http://x' )",
    'url(http://x)y)',
    'url(http://a url(http://b))',
    "url('http://x'y)",
    'url(http://x" )',
    'url()',
    'url(data:image/png;base64,abc)',
    'url(\nhttp://x\t)',
    'url(http://' + 'a'.repeat(100),
  ];
  const externalUrl = /url\s*\(\s*(['"]?)https?:\/\/[^)]*\1\s*\)/i;

  it('strips external style url() exactly like the legacy regex', () => {
    for (const input of [...RANDOM_CORPUS, ...urlAdversarial]) {
      const actual = expectScanner(input, legacyStripExternalUrls, stripExternalUrlExpressions);
      // Security invariant: the new pass may never leave an external url()
      // behind when the legacy pass removed it.
      if (!externalUrl.test(legacyStripExternalUrls(input))) expect(externalUrl.test(actual)).toBe(false);
    }
  });

  it('strips dark-mode CSS exactly like the legacy regexes', () => {
    const darkAdversarial = [
      repeated('@media', 100),
      '@media (prefers-color-scheme: dark) { body { background: #000 } }',
      '@media screen { @media (prefers-color-scheme: dark) { a { color: red } } }',
      '[data-ogsc] .x { color: red }',
      repeated('[data-og', 100),
      '[a[data-og{b}]x{y}',
      '@media(prefers-color-scheme:dark){a{b:c}}@media(prefers-color-scheme:dark){d{e:f}}',
      '@media (prefers-color-scheme : dark) { a { b { c } } }',
      '@media (prefers-color-scheme: dark) { a { b { c { d } } } }',
      '[data-ogsc] .x { color-scheme: dark; filter: invert(1); }',
      'color-scheme:dark;filter:invert(0.9) contrast(1);',
    ];
    for (const input of [...RANDOM_CORPUS, ...darkAdversarial]) {
      expectScanner(input, legacyStripDarkModeCss, stripDarkModeCss);
    }
  });

  it('strips MSO conditionals exactly like the legacy scanner', () => {
    const msoAdversarial = [
      repeated('<!--[if', 100),
      repeated('<!--[if', 100) + ']',
      '<!--[if mso]>x<![endif]-->',
      '<!--[if !mso]>y<![endif]-->',
      '<!--[if gte mso 9]><style>a{}</style><![endif]-->keep',
      '<!--[if mso]>a<![endif]--><!--[if mso]>b<![endif]-->',
      '<!--[if mso]>a<!--[if mso]>b<![endif]-->',
      '<!--[if] not a conditional',
      '<!--[if mso]x',
    ];
    for (const input of [...RANDOM_CORPUS, ...msoAdversarial]) {
      expectScanner(input, legacyStripMsoConditionals, stripMsoConditionals);
    }
  });

  it('rewrites anchors exactly like the legacy regex', () => {
    const anchorAdversarial = [
      repeated('<a', 100),
      '<a href="benchmade.com">x</a>',
      "<a class=\"x\" href='benchmade.com'>x</a>",
      '<a href="">x</a>',
      '<a href="javascript:alert(1)">x</a>',
      '<a <a href="x.com">',
      '<a href="x\' y">',
      '<A HREF="Example.com">',
      '<ab href="x.com">',
      '<a\thref="x.com">',
      '<a href="x.com" href="y.com">',
      '<a href=x.com>',
      '<a href="x.com>',
      '<a href="x.com"><a href="/root">',
    ];
    for (const input of [...RANDOM_CORPUS, ...anchorAdversarial]) {
      expectScanner(input, legacyRewriteAnchorHrefs, rewriteAnchorHrefs);
    }
  });

  it('rewrites well-formed anchors to the same result', () => {
    const hrefs = [
      'https://example.com', 'http://example.com/a?b=1&c=2', 'mailto:a@b.com', 'cid:part1@msg',
      'tel:+48123', 'sms:+1', 'benchmade.com', 'www.example.com/path', '//cdn.example.com/x',
      'example.com', '/root', './rel', '#frag', '?q=1', '', 'javascript:alert(1)',
      'data:text/html,x', 'vbscript:x',
    ];
    for (const href of hrefs) {
      for (const quote of ['"', "'"]) {
        const html = `<a class="c" href=${quote}${href}${quote}>link</a>`;
        expect(rewriteAnchorHrefs(html)).toBe(legacyRewriteAnchorHrefs(html));
      }
    }
    const multi = '<a href="benchmade.com">a</a> <a href="https://safe.com">b</a> <a href="/">c</a>';
    expect(rewriteAnchorHrefs(multi)).toBe(legacyRewriteAnchorHrefs(multi));
  });
});

describe('style and head caps', () => {
  it('caps total style text before the CSS passes', () => {
    const out = sanitizeEmail(`<style>${repeated('body{color:red}', MB)}</style>`);
    const total = [...out.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)]
      .reduce((sum, match) => sum + (match[1] ?? '').length, 0);
    expect(total).toBeGreaterThan(0);
    expect(total).toBeLessThanOrEqual(STYLE_TEXT_CAP);
  });

  it('processes at most 256 KB of head content', () => {
    // A style block beyond the head cap is dropped.
    const beyond = stripEmailHead(`<head>${'x'.repeat(STYLE_TEXT_CAP + 10)}<style>body{color:red}</style></head>`);
    expect(beyond).not.toContain('color:red');
    // A style block inside the cap is kept.
    const inside = stripEmailHead(`<head><style>body{color:red}</style>${'x'.repeat(STYLE_TEXT_CAP)}</head>`);
    expect(inside).toContain('color:red');
  });

  it('still strips external url() from the capped prefix', () => {
    const out = sanitizeEmail(`<style>${repeated('url(http://evil.example)', 300 * 1024)}</style>`);
    expect(out).not.toMatch(/url\s*\(\s*(['"]?)https?:\/\/[^)]*\1\s*\)/i);
  });
});

// ── blockRemoteImages scanners ────────────────────────────────────────────
// blockRemoteImages runs on every mail open when remote images are blocked
// (the default), on stored HTML that can still carry hostile fragments inside
// <style> text.  Its url()/@import and <img> rewrites are linear scanners; the
// tests below pin their output against the legacy regexes and their speed.

function legacyBlockUrl(css: string): string {
  return css.replace(/url\(\s*(['"]?)https?:\/\/[^'")]+\1\s*\)/gi, 'url("data:,")');
}

function legacyImportUrl(css: string): string {
  return css.replace(/@import\s+url\(\s*["']?https?:\/\/[^"')]*["']?\s*\)\s*;?/gi, '');
}

function legacyBlockImgAttributes(html: string): string {
  let out = html.replace(
    /(<img\b[^>]*?)\ssrc=(["'])(https?:\/\/[^\s"']*)\2/gi,
    (match, pre) => {
      const wMatch = pre.match(/\bwidth=["']?(\d+)["']?/i);
      const hMatch = pre.match(/\bheight=["']?(\d+)["']?/i);
      const w = wMatch ? parseInt(wMatch[1], 10) : 600;
      const h = hMatch ? parseInt(hMatch[1], 10) : 200;
      const svg = encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="#e8e8e8"/></svg>`
      );
      const remoteSrc = match.match(/\ssrc=(["'])(https?:\/\/[^\s"']*)\1/i)?.[2] || '';
      const encodedRemoteSrc = remoteSrc.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
      return `${pre} data-mailflow-remote-src="${encodedRemoteSrc}" data-mailflow-remote-blocked="true" src="data:image/svg+xml,${svg}"`;
    }
  );
  return out.replace(
    /(<img\b[^>]*?)\ssrcset=(["'])([^"']*)\2/gi,
    (_, pre, q, val) => /https?:\/\//i.test(val) ? pre : `${pre} srcset=${q}${val}${q}`
  );
}

const CSS_TOKENS = [
  'url(', 'url (', 'URL(', 'http://', 'https://', 'HTTP://', "'", '"', ')', '(', ' ', 'x', '\n', ';',
  '@import', '@import ', '@IMPORT ', 'url("', "url('", 'data:', 'cid:', ',', 'https://a.b/c', "'x'", '"y"',
];
const IMG_TOKENS = [
  '<img', '<IMG', '<img ', ' src=', ' srcset=', 'src="', "src='", 'srcset="', "srcset='", '"', "'",
  'https://', 'http://', ' ', '>', 'x', 'width="10"', 'height="20"', '=', '2x', ',', 'data:', 'cid:',
];

describe('blockRemoteImages scanners', () => {
  it('blocks external url() exactly like the legacy regex', () => {
    const random = makeRandomTokens(0xb10c, CSS_TOKENS);
    for (let i = 0; i < 1000; i++) {
      const input = random();
      expectScanner(input, legacyBlockUrl, blockExternalUrlExpressions);
    }
    for (const input of [repeated('url(https://', 200), 'url("https://x")', "url ('https://x')", 'url(https://a b)']) {
      expectScanner(input, legacyBlockUrl, blockExternalUrlExpressions);
    }
  });

  it('strips @import url() exactly like the legacy regex', () => {
    const random = makeRandomTokens(0x1a90, CSS_TOKENS);
    for (let i = 0; i < 1000; i++) expectScanner(random(), legacyImportUrl, stripImportUrlExpressions);
    for (const input of [repeated('@import url(https://', 200), '@import url("https://x") ;', '@import url( https://x );']) {
      expectScanner(input, legacyImportUrl, stripImportUrlExpressions);
    }
  });

  it('rewrites <img> attributes exactly like the legacy regexes', () => {
    // No <style>, style=, background= or @import tokens: the remaining passes
    // of blockRemoteImages are then no-ops and the legacy img regexes are the
    // only reference needed.
    const random = makeRandomTokens(0x1234, IMG_TOKENS);
    for (let i = 0; i < 1000; i++) {
      const input = random();
      expect(blockRemoteImages(input)).toBe(legacyBlockImgAttributes(input));
    }
    for (const input of [
      repeated('<img', 200),
      repeated('<img src="https://', 200),
      repeated('<img srcset="https://', 200),
      '<img width="100" height="50" src="http://cdn.example/x.png">',
      '<img srcset="https://a 2x" src="cid:x">',
    ]) {
      expect(blockRemoteImages(input)).toBe(legacyBlockImgAttributes(input));
    }
  });

  it('scales linearly on repeated url(https:// beyond 64 KB', () => {
    expectLinearScaling(
      () => blockRemoteImages('<style>' + repeated('url(https://', 64 * 1024) + '</style>'),
      () => blockRemoteImages('<style>' + repeated('url(https://', MB) + '</style>'),
    );
  });

  it('blocks 1 MB of hostile remote-image HTML within the budget', () => {
    const cases = [
      '<style>' + repeated('url(https://', MB) + '</style>',
      '<style>' + repeated('@import url(https://', MB) + '</style>',
      repeated('<img', MB),
      repeated('<img src="https://', MB),
      repeated('<img srcset="https://', MB),
      '<div style="' + repeated('url(https://', MB) + '">x</div>',
    ];
    for (const html of cases) {
      expect(elapsedMs(() => blockRemoteImages(html))).toBeLessThan(FAST_MS);
    }
  });
});

// ── rewriteEbayImageserUrls scanner ───────────────────────────────────────
// Serve-time rewrite of cached eBay imageser URLs; the lazy [^>]*? was
// quadratic on repeated `<img` without `>`.

function legacyRewriteEbayImageserUrls(html: string): string {
  return html.replace(
    /(<img\b[^>]*?\s)src=(["'])(https:\/\/svcs\.ebay\.com\/imageser\/[^"']*)\2/gi,
    (match, pre, q, url) => {
      try {
        const cleanUrl = url.replace(/&amp;/g, '&');
        const u = new URL(cleanUrl);
        if (u.hostname === 'svcs.ebay.com' && u.pathname.startsWith('/imageser/')) {
          const direct = u.searchParams.get('imageUrl');
          if (direct && direct.startsWith('https://')) return `${pre}src=${q}${direct}${q}`;
        }
      } catch { /* invalid URL — leave src unchanged */ }
      return match;
    }
  );
}

const EBAY_TOKENS = [
  '<img', '<IMG', '<img ', ' ', 'src=', 'SRC=', 'src="', "src='", '"', "'", '>', 'x', '=',
  'https://svcs.ebay.com/imageser/', 'HTTPS://SVCS.EBAY.COM/IMAGESER/', 'https://svcs.ebay.com/other/',
  '?imageUrl=https://i.ebayimg.com/a.jpg', '&amp;w=200', '&w=200', 'imageUrl=https://i.ebayimg.com/b.jpg',
  '?imageUrl=http://insecure/x', '?imageUrl=', '?x=1', 'data:', 'cid:',
];

describe('rewriteEbayImageserUrls scanner', () => {
  it('rewrites exactly like the legacy regex', () => {
    const random = makeRandomTokens(0xeb42, EBAY_TOKENS);
    for (let i = 0; i < 1000; i++) expectScanner(random(), legacyRewriteEbayImageserUrls, rewriteEbayImageserUrls);
    for (const input of [
      repeated('<img', 200),
      repeated('<img src="https://svcs.ebay.com/imageser/', 100),
      '<img src="https://svcs.ebay.com/imageser/1/render?imageUrl=https://i.ebayimg.com/t.jpg&amp;w=200">',
      '<img src="https://svcs.ebay.com/imageser/1/render?imageUrl=https://i.ebayimg.com/t.jpg&w=200">',
      '<img src="https://svcs.ebay.com/other?imageUrl=https://x/y.jpg">',
      '<img src="https://svcs.ebay.com/imageser/1/render?imageUrl=http://insecure/x">',
    ]) {
      expectScanner(input, legacyRewriteEbayImageserUrls, rewriteEbayImageserUrls);
    }
  });

  it('scales linearly on repeated <img without >', () => {
    const tail = ' svcs.ebay.com/imageser';
    expectLinearScaling(
      () => rewriteEbayImageserUrls(repeated('<img', 64 * 1024) + tail),
      () => rewriteEbayImageserUrls(repeated('<img', MB) + tail),
    );
  });

  it('rewrites 1 MB of hostile HTML within the budget', () => {
    expect(elapsedMs(() => rewriteEbayImageserUrls(repeated('<img', MB) + ' svcs.ebay.com/imageser'))).toBeLessThan(FAST_MS);
  });
});
