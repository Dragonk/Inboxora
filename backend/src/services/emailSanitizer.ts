import sanitizeHtml from 'sanitize-html';

// Apply the same stored preference/whitelist policy to every body endpoint.
export interface RemoteImagePreferences {
  blockRemoteImages?: boolean;
  imageWhitelist?: { addresses?: unknown[]; domains?: unknown[] };
}

export function shouldBlockRemoteImages(preferences: RemoteImagePreferences = {}, message: { from_email?: string | null; [key: string]: unknown } = {}) {
  if (preferences?.blockRemoteImages === false) return false;
  const senderEmail = String(message.from_email || '').toLowerCase();
  const domain = senderEmail.includes('@') ? senderEmail.split('@').at(-1) : '';
  const whitelist = preferences?.imageWhitelist || {};
  const addresses = Array.isArray(whitelist.addresses) ? whitelist.addresses.map(String).map(v => v.toLowerCase()) : [];
  // Older clients could store a leading-dot spelling (".example.com"); it means the
  // same domain, and matching below already covers subdomains, so compare bare.
  const domains = Array.isArray(whitelist.domains) ? whitelist.domains.map(String).map(v => v.toLowerCase().replace(/^\.+/, '')).filter(Boolean) : [];
  if (senderEmail && addresses.includes(senderEmail)) return false;
  if (domain && domains.some(v => domain === v || domain.endsWith(`.${v}`))) return false;
  return true;
}

// Strip the <head> element from email HTML, preserving any <style> blocks inside it.
//
// Why: sanitize-html's 'discard' mode removes disallowed tags (e.g. <title>) but
// keeps their text content.  Non-whitespace text inside <head> is moved to <body>
// by the HTML5 parser (it treats it as an implicit body-start), so text like
// "Document" or "Buffalo Tech Systems" from a <title> tag renders visibly at the
// top of the email.  Stripping <head> entirely (while rescuing <style> blocks, which
// contain layout CSS) prevents this and has no effect on the visible email content.
//
// MSO conditional comments (<!--[if gte mso 9]>...<![endif]-->) are stripped before
// extracting <style> blocks so that Outlook-only CSS rules (e.g. mso-* properties,
// table layout overrides) are not applied in browser rendering, where they can break
// font sizes, spacing, and colors that the email author tuned for non-Outlook clients.
// Replace every `<tag …>content</tag>` span in linear time. A lazy
// `<tag\b[^>]*>[\s\S]*?</tag>` /g regex is O(n²) on hostile email HTML on TWO axes:
// the `[^>]*>` opener backtracks futilely when a tag has no `>`, and the lazy
// `[\s\S]*?` re-scans to end-of-string from every unmatched opener when a close is
// missing. A crafted body of many bare `<head>`/`<style>` froze the render path
// (found by eslint-plugin-redos). Node lacks possessive/atomic quantifiers, so we
// scan by hand: `openNameRe` is a fixed tag-name literal (e.g. /<style\b/gi, linear),
// the opening tag ends at the first `>` (indexOf — same as the quote-unaware `[^>]*>`),
// and content ends at the nearest close (indexOf — same as lazy `[\s\S]*?`). When no
// `>` or close exists at/after an opener, none exists for any later opener either
// (positions only advance), so we stop — exactly what the regex would leave unmatched.
function scanPaired(str: string, openNameRe: RegExp, closeLiteral: string, transform: (open: string, content: string, close: string) => string): string {
  const lower = str.toLowerCase();
  const close = closeLiteral.toLowerCase();
  let out = '';
  let pos = 0;
  let m;
  openNameRe.lastIndex = 0;
  while ((m = openNameRe.exec(str)) !== null) {
    const gt = str.indexOf('>', m.index);
    if (gt === -1) break; // unterminated opening tag — no match, like [^>]*> would fail
    const contentStart = gt + 1;
    const closeIdx = lower.indexOf(close, contentStart);
    if (closeIdx === -1) break;
    const spanEnd = closeIdx + closeLiteral.length;
    out += str.slice(pos, m.index) + transform(str.slice(m.index, contentStart), str.slice(contentStart, closeIdx), str.slice(closeIdx, spanEnd));
    pos = spanEnd;
    openNameRe.lastIndex = spanEnd;
  }
  return out + str.slice(pos);
}

// ── Linear-scan helpers ───────────────────────────────────────────────────
// Hostile email HTML made several regex-based passes quadratic: a nested
// quantifier re-scanned the rest of the document from every failed attempt.
// The scanners below reproduce those regexes by hand, with every cursor only
// moving forward, so total work stays linear in the input length.

// ASCII-only lower-casing for the literals scanned below (all of them ASCII).
function lowerAscii(code: number): number {
  return code >= 65 && code <= 90 ? code + 32 : code;
}

function startsWithAsciiCI(str: string, at: number, literal: string): boolean {
  if (at < 0 || at + literal.length > str.length) return false;
  for (let i = 0; i < literal.length; i++) {
    if (lowerAscii(str.charCodeAt(at + i)) !== literal.charCodeAt(i)) return false;
  }
  return true;
}

// Exact equivalent of JavaScript's `\s` character class.
function isWhitespaceCode(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13) || code === 0xa0 || code === 0x1680
    || (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029
    || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff;
}

// Memoised indexOf for scanners whose search positions only move forward.
// Reusing the previous hit keeps repeated failed searches from re-scanning the
// same tail, which is what makes the pass linear.
function forwardIndexFinder(text: string, needle: string): (from: number) => number {
  let cachedFrom = -1;
  let cachedAt = -2;
  return (from: number): number => {
    if (cachedAt !== -2 && from >= cachedFrom && (cachedAt === -1 || cachedAt >= from)) return cachedAt;
    const at = text.indexOf(needle, from);
    cachedFrom = from;
    cachedAt = at;
    return at;
  };
}

// Same memoisation for "first character matching a predicate" scans (used by
// the url() token scanners, whose character class has several stops).
function forwardStopFinder(text: string, isStop: (code: number) => boolean): (from: number) => number {
  let cachedFrom = -1;
  let cachedAt = -2;
  return (from: number): number => {
    if (cachedAt !== -2 && from >= cachedFrom && (cachedAt === -1 || cachedAt >= from)) return cachedAt;
    let i = from;
    while (i < text.length && !isStop(text.charCodeAt(i))) i++;
    const at = i < text.length ? i : -1;
    cachedFrom = from;
    cachedAt = at;
    return at;
  };
}

// Strip MSO-positive conditional comments (<!--[if mso]>…<![endif]-->) linearly,
// preserving <!--[if !mso]> blocks (browser-targeted CSS). Mirrors the old regex
// /<!--\[if(?!\s*!)[^\]]*\]>[\s\S]*?<!\[endif\]-->/gi without its backtracking.
export function stripMsoConditionals(hc: string): string {
  if (!hc) return hc;
  const END = '<![endif]-->';
  const endLower = END.toLowerCase();
  const lower = hc.toLowerCase();
  const openRe = /<!--\[if/gi;
  // The ']' lookup is the quadratic axis: with many `<!--[if` and one late
  // `]`, each attempt used to scan to the end again.  The finder reuses the
  // previous hit until the search start moves past it.
  const nextBracket = forwardIndexFinder(hc, ']');
  let out = '';
  let pos = 0;
  let m;
  while ((m = openRe.exec(hc)) !== null) {
    const after = m.index + m[0].length;
    let k = after;
    while (k < hc.length && isWhitespaceCode(hc.charCodeAt(k))) k++;
    if (hc[k] === '!') { openRe.lastIndex = after; continue; } // <!--[if !mso]> — keep
    const rb = nextBracket(after);
    if (rb === -1) break;
    if (hc[rb + 1] !== '>') { openRe.lastIndex = after; continue; } // ']' not immediately '>' — no match
    const endIdx = lower.indexOf(endLower, rb + 2);
    if (endIdx === -1) break;
    out += hc.slice(pos, m.index);
    pos = endIdx + END.length;
    openRe.lastIndex = pos;
  }
  return out + hc.slice(pos);
}

// ── Hard caps for hostile input ───────────────────────────────────────────
// Email HTML is attacker-controlled.  Every pass below is linear, but the total
// work still grows with the input, so the CSS/head passes are bounded as well.
// Style text beyond the budget is dropped and head content beyond its cap is
// ignored; both are layout-only, so discarding them is safe.
const MAX_STYLE_TEXT_BYTES = 256 * 1024;
const MAX_HEAD_CONTENT_BYTES = 256 * 1024;

export function stripEmailHead<T extends string | null | undefined>(html: T): T | string {
  if (!html) return html;
  return scanPaired(html, /<head\b/gi, '</head>', (_open, headContent) => {
    const capped = headContent.length > MAX_HEAD_CONTENT_BYTES
      ? headContent.slice(0, MAX_HEAD_CONTENT_BYTES)
      : headContent;
    const noMso = stripMsoConditionals(capped);
    // Rescue <style> blocks (layout CSS) from the head; drop everything else.
    let styles = '';
    scanPaired(noMso, /<style\b/gi, '</style>', (open, content, close) => { styles += open + content + close; return ''; });
    return styles;
  });
}


function upgradeUrl(url: string): string {
  return typeof url === 'string' && url.startsWith('http://') ? 'https://' + url.slice(7) : url;
}

// Normalise an anchor href value to an absolute https/mailto/tel URL, or return
// null if the href cannot be safely resolved (relative paths, fragments, etc.).
// Returns null for hrefs that would resolve against the mailflow origin in a
// same-origin srcdoc iframe — callers should omit the href attribute entirely.
function normalizeHref(href: string): string | null {
  if (!href) return null;
  const h = href.trim();
  if (!h) return null;
  if (/^https:\/\//i.test(h)) return h;
  if (/^http:\/\//i.test(h)) return 'https://' + h.slice(7);
  if (/^(mailto:|cid:|tel:|sms:)/i.test(h)) return h;
  if (h.startsWith('//')) return 'https:' + h;
  // Fragment, root-relative, path-relative, query-only — unsafe to resolve in iframe
  if (/^[#/?.]/i.test(h)) return null;
  // Explicitly block dangerous schemes even if they somehow reach this point
  if (/^(javascript|data|vbscript):/i.test(h)) return null;
  // Bare domain (e.g. "benchmade.com", "www.example.com/path") — no scheme, has a dot
  if (/^[a-z0-9]/i.test(h) && h.includes('.')) return 'https://' + h;
  return null;
}

// Rewrite anchor hrefs in already-cached HTML — applied at serve-time for emails
// stored before href normalisation was added to sanitizeEmail().
//
// Linear equivalent of /(<a\b[^>]*?\s)href=(["'])([^"']*)\2/gi.  The lazy
// `[^>]*?` used to re-scan to the end of the document for every `<a` when no `>`
// followed, which hostile HTML (`<a` repeated) can trigger.  Here each anchor is
// visited once: the first usable href before the tag's `>` is rewritten, a match
// consumes through its closing quote, and a failed anchor skips to after the
// tag's `>` because every later `<a` before that `>` sees the same region.
export function rewriteAnchorHrefs<T extends string | null | undefined>(html: T): T | string {
  if (!html) return html;
  const n = html.length;
  const anchorRe = /<a\b/gi;
  const nextGt = forwardIndexFinder(html, '>');
  let out = '';
  let pos = 0;
  let m: RegExpExecArray | null;
  while ((m = anchorRe.exec(html)) !== null) {
    const start = m.index;
    const gt = nextGt(start + 2);
    const limit = gt === -1 ? n : gt;
    // Lazy [^>]*?: try every whitespace position before '>' in order.
    let hrefAt = -1;
    let quote = '';
    let value = '';
    let closeQuote = -1;
    for (let p = start + 2; p < limit; p++) {
      if (!isWhitespaceCode(html.charCodeAt(p)) || !startsWithAsciiCI(html, p + 1, 'href=')) continue;
      const q = html.charCodeAt(p + 6);
      if (q !== 34 && q !== 39) continue;
      let k = p + 7;
      while (k < n) {
        const c = html.charCodeAt(k);
        if (c === 34 || c === 39) break;
        k++;
      }
      if (k < n && html.charCodeAt(k) === q) {
        hrefAt = p; quote = html[p + 6]; value = html.slice(p + 7, k); closeQuote = k;
        break;
      }
    }
    if (hrefAt === -1) {
      if (gt === -1) break;
      anchorRe.lastIndex = gt + 1;
      continue;
    }
    const normalized = normalizeHref(value);
    out += html.slice(pos, start);
    if (normalized === null) out += html.slice(start, hrefAt + 1); // keep the prefix, drop the href attribute
    else if (normalized === value) out += html.slice(start, closeQuote + 1);
    else out += `${html.slice(start, hrefAt + 1)}href=${quote}${normalized}${quote}`;
    pos = closeQuote + 1;
    anchorRe.lastIndex = pos;
  }
  return out + html.slice(pos);
}

// eBay's imageser service (svcs.ebay.com/imageser) wraps real product images
// behind a session-authenticated rendering layer.  Cross-site iframe requests
// never carry eBay cookies (SameSite policy), so imageser returns 1 byte instead
// of the actual image.  The real URL is always in the `imageUrl` query parameter
// and is publicly accessible from i.ebayimg.com.  Extract and use it directly.
function unwrapEbayImgUrl(url: string): string {
  if (!url || !url.includes('svcs.ebay.com/imageser')) return url;
  try {
    const u = new URL(url);
    if (u.hostname === 'svcs.ebay.com' && u.pathname.startsWith('/imageser/')) {
      const direct = u.searchParams.get('imageUrl');
      if (direct && direct.startsWith('https://')) return direct;
    }
  } catch { /* invalid URL — return as-is */ }
  return url;
}

// Rewrite any eBay imageser src URLs remaining in already-cached HTML.
// Applied at serve-time for emails stored before this fix was deployed.
// The src attribute value in stored HTML has & escaped as &amp;, so we decode
// it before parsing the URL.
//
// Linear equivalent of /(<img\b[^>]*?\s)src=(["'])(https:\/\/svcs\.ebay\.com\/imageser\/[^"']*)\2/gi.
// The lazy `[^>]*?` used to re-scan to the end of the document for every `<img`
// when no `>` followed.  A failed <img> now skips past its '>' (every later
// <img> before that '>' sees the same, smaller region) and a match consumes
// through its closing quote, so each character is visited once.
export function rewriteEbayImageserUrls(html: string): string {
  if (!html || !html.includes('svcs.ebay.com/imageser')) return html;
  const n = html.length;
  const PREFIX = 'https://svcs.ebay.com/imageser/';
  const imgRe = /<img\b/gi;
  const nextGt = forwardIndexFinder(html, '>');
  let out = '';
  let pos = 0;
  let m: RegExpExecArray | null;
  while ((m = imgRe.exec(html)) !== null) {
    const start = m.index;
    const gt = nextGt(start + 4);
    const limit = gt === -1 ? n : gt;
    let attrAt = -1;
    let valueEnd = -1;
    for (let p = start + 4; p < limit; p++) {
      if (!isWhitespaceCode(html.charCodeAt(p)) || !startsWithAsciiCI(html, p + 1, 'src=')) continue;
      const q = html.charCodeAt(p + 5);
      if (q !== 34 && q !== 39) continue;
      if (!startsWithAsciiCI(html, p + 6, PREFIX)) continue;
      let k = p + 6 + PREFIX.length;
      while (k < n) {
        const c = html.charCodeAt(k);
        if (c === 34 || c === 39) break;
        k++;
      }
      if (k < n && html.charCodeAt(k) === q) { attrAt = p; valueEnd = k; break; }
    }
    if (attrAt === -1) {
      if (gt === -1) break;
      imgRe.lastIndex = gt + 1;
      continue;
    }
    const quote = html[attrAt + 5];
    const url = html.slice(attrAt + 6, valueEnd);
    let rewritten: string | null = null;
    try {
      const cleanUrl = url.replace(/&amp;/g, '&');
      const u = new URL(cleanUrl);
      if (u.hostname === 'svcs.ebay.com' && u.pathname.startsWith('/imageser/')) {
        const direct = u.searchParams.get('imageUrl');
        if (direct && direct.startsWith('https://')) rewritten = `${html.slice(start, attrAt + 1)}src=${quote}${direct}${quote}`;
      }
    } catch { /* invalid URL — leave src unchanged */ }
    out += html.slice(pos, start) + (rewritten ?? html.slice(start, valueEnd + 1));
    pos = valueEnd + 1;
    imgRe.lastIndex = pos;
  }
  return out + html.slice(pos);
}

// Upgrade http:// → https:// inside CSS url() expressions.
// Handles both quoted (url('http://...'), url("http://...")) and unquoted (url(http://...)) forms.
// (Single-pass pattern with no nested quantifier: linear.)
function upgradeStyleUrls(style: string): string {
  if (!style) return style;
  return style.replace(/url\(\s*(['"]?)http:\/\//gi, (_, q) => `url(${q}https://`);
}

// Remove external http(s) url() expressions from style-block CSS in one linear
// pass.  Equivalent to replacing /url\s*\(\s*(['"]?)https?:\/\/[^)]*\1\s*\)/gi
// with url(), but without the quadratic backtracking: on `url(http://` repeated
// (no closing parenthesis) the old pattern re-scanned the whole tail from every
// occurrence.  Semantics kept exactly: optional quote captured and required
// again before the closing parenthesis (or no quote at all), and the expression
// ends at the first ')'.
export function stripExternalUrlExpressions(css: string): string {
  if (!css) return css;
  const n = css.length;
  const urlRe = /url/gi;
  // First ')' at/after a position, memoised: attempts share one ')' without
  // re-scanning, so the pass stays linear.
  const nextParen = forwardIndexFinder(css, ')');
  let out = '';
  let pos = 0;
  let m: RegExpExecArray | null;
  while ((m = urlRe.exec(css)) !== null) {
    const start = m.index;
    let j = start + 3;
    while (j < n && isWhitespaceCode(css.charCodeAt(j))) j++;
    if (css.charCodeAt(j) !== 40 /* ( */) continue;
    j++;
    while (j < n && isWhitespaceCode(css.charCodeAt(j))) j++;
    let quote = 0;
    const q = css.charCodeAt(j);
    if (q === 34 /* " */ || q === 39 /* ' */) { quote = q; j++; }
    if (!startsWithAsciiCI(css, j, 'http')) continue;
    j += 4;
    if (lowerAscii(css.charCodeAt(j)) === 115 /* s */) j++;
    if (css.charCodeAt(j) !== 58 /* : */ || css.charCodeAt(j + 1) !== 47 /* / */ || css.charCodeAt(j + 2) !== 47 /* / */) continue;
    j += 3;
    const close = nextParen(j);
    if (close === -1) break; // no ')' anywhere later: no later url() can match either
    if (quote !== 0) {
      // `[^)]*` is greedy, so the backreference must sit on the last
      // non-whitespace character before the ')'.
      let e = close - 1;
      while (e >= j && isWhitespaceCode(css.charCodeAt(e))) e--;
      if (e < j || css.charCodeAt(e) !== quote) continue;
    }
    out += css.slice(pos, start) + 'url()';
    pos = close + 1;
    urlRe.lastIndex = pos;
  }
  return out + css.slice(pos);
}

// Strip external http/https url() expressions from <style> block CSS at sanitize time.
// This prevents CSS-based exfiltration (loading pixel beacons or fonts) regardless of
// the user's remote image blocking preference.  data: and cid: URIs are left intact.
function stripExternalStyleBlockUrls(html: string): string {
  if (!html) return html;
  return scanPaired(html, /<style\b/gi, '</style>', (open, content, close) =>
    open + stripExternalUrlExpressions(content) + close
  );
}

// Post-process sanitized HTML to upgrade http:// URLs inside <style> blocks.
// sanitize-html only transforms attributes, not element text content, so <style>
// block CSS must be handled separately after sanitization.
function upgradeStyleBlocks(html: string): string {
  if (!html) return html;
  return scanPaired(html, /<style\b/gi, '</style>', (open, content, close) =>
    open + content.replace(/url\(\s*(['"]?)http:\/\//gi, (_, q) => `url(${q}https://`) + close
  );
}

// Remove @media (prefers-color-scheme: dark) { ... } blocks in linear time.
// Equivalent to /@media\b[^{]*prefers-color-scheme\s*:\s*dark[^{]*\{(?:[^{}]|\{[^{}]*\})*\}/gi.
// The old pattern was quadratic on `@media` repeated without a `{`: every
// occurrence scanned the rest of the string hunting for the block.
function stripDarkModeMediaBlocks(css: string): string {
  const n = css.length;
  if (!n) return css;
  // matchBrace[p] = the '}' that ends the block whose content starts at p under
  // the old pattern's grammar (`[^{}]` or a one-level `{...}` group, then '}'),
  // or -1 when it cannot close.  Computed right to left in one pass:
  //   '}' at p            -> p
  //   '{' at p            -> matchBrace[firstBraceAfter(p) + 1] when that is '}'
  //   anything else       -> matchBrace[p + 1]
  const matchBrace = new Int32Array(n + 1).fill(-1);
  let nextBrace = -1;
  for (let p = n - 1; p >= 0; p--) {
    const c = css.charCodeAt(p);
    if (c === 125 /* } */) matchBrace[p] = p;
    else if (c === 123 /* { */) matchBrace[p] = nextBrace !== -1 && css.charCodeAt(nextBrace) === 125 ? matchBrace[nextBrace + 1] : -1;
    else matchBrace[p] = matchBrace[p + 1];
    if (c === 123 || c === 125) nextBrace = p;
  }

  // Start positions of `prefers-color-scheme\s*:\s*dark`.
  const prefersAt: number[] = [];
  const prefersRe = /prefers-color-scheme/gi;
  let pm: RegExpExecArray | null;
  while ((pm = prefersRe.exec(css)) !== null) {
    let k = pm.index + pm[0].length;
    while (k < n && isWhitespaceCode(css.charCodeAt(k))) k++;
    if (css.charCodeAt(k) !== 58 /* : */) continue;
    k++;
    while (k < n && isWhitespaceCode(css.charCodeAt(k))) k++;
    if (startsWithAsciiCI(css, k, 'dark')) prefersAt.push(pm.index);
  }

  const nextOpenBrace = forwardIndexFinder(css, '{');
  let ip = 0;
  let out = '';
  let pos = 0;
  const mediaRe = /@media\b/gi;
  let mm: RegExpExecArray | null;
  while ((mm = mediaRe.exec(css)) !== null) {
    const s = mm.index;
    if (s < pos) continue;
    while (ip < prefersAt.length && prefersAt[ip] < s) ip++;
    if (ip >= prefersAt.length) break; // no prefers-…-dark left for any later @media
    const open = nextOpenBrace(s);
    if (open === -1) break;
    if (prefersAt[ip] > open) continue; // [^{]* cannot cross the next '{'
    const end = matchBrace[open + 1];
    if (end === -1) continue;
    out += css.slice(pos, s);
    pos = end + 1;
    mediaRe.lastIndex = pos;
  }
  return out + css.slice(pos);
}

// Remove rules scoped to Outlook dark-mode attribute selectors ([data-ogsc],
// [data-ogsb], ...) in linear time.  Equivalent to /\[[^\]]*data-og[^\]]*\][^{]*\{[^}]*\}/gi.
// The old pattern was quadratic on `[data-og` repeated without a `]`.
function stripDarkModeAttributeRules(css: string): string {
  if (!css) return css;
  const dataAt: number[] = [];
  const dataRe = /data-og/gi;
  let dm: RegExpExecArray | null;
  while ((dm = dataRe.exec(css)) !== null) dataAt.push(dm.index);
  if (dataAt.length === 0) return css;
  const nextCloseBracket = forwardIndexFinder(css, ']');
  const nextOpenBrace = forwardIndexFinder(css, '{');
  const nextCloseBrace = forwardIndexFinder(css, '}');
  let dp = 0;
  let out = '';
  let pos = 0;
  let search = 0;
  while (true) {
    const s = css.indexOf('[', search);
    if (s === -1) break;
    const closeBracket = nextCloseBracket(s + 1);
    if (closeBracket === -1) break; // no ']' left for any later '['
    while (dp < dataAt.length && dataAt[dp] <= s) dp++;
    if (dp >= dataAt.length) break;
    if (dataAt[dp] + 7 > closeBracket) { search = s + 1; continue; } // data-og not fully inside the brackets
    const open = nextOpenBrace(closeBracket + 1);
    if (open === -1) break;
    const close = nextCloseBrace(open + 1);
    if (close === -1) break;
    out += css.slice(pos, s);
    pos = close + 1;
    search = pos;
  }
  return out + css.slice(pos);
}

// Strip dark-mode CSS from a <style> block's text content.
// Targets @media (prefers-color-scheme: dark) blocks, Outlook dark-mode attribute
// selectors, and properties that invert or override the forced-light background.
export function stripDarkModeCss(css: string): string {
  if (!css) return css;
  // Remove @media (prefers-color-scheme: dark) { ... } blocks (one level of
  // brace nesting, sufficient for email CSS), then Outlook dark-mode rules.
  let out = stripDarkModeMediaBlocks(css);
  out = stripDarkModeAttributeRules(out);
  // The two patterns below are single-pass (no nested quantifier) and stay
  // regexes.  Strip color-scheme declarations — the iframe meta tag controls
  // this instead.
  out = out.replace(/\bcolor-scheme\s*:[^;!}]+;?/gi, '');
  // Strip filter:invert(...) — used to simulate dark mode by inverting the page,
  // which breaks rendering on our forced-white background.
  out = out.replace(/\bfilter\s*:\s*invert\([^)]*\)[^;]*;?/gi, '');
  return out;
}

function stripDarkModeStyleBlocks(html: string): string {
  if (!html) return html;
  return scanPaired(html, /<style\b/gi, '</style>', (open, content, close) =>
    open + stripDarkModeCss(content) + close
  );
}

// Bound the total <style> text handed to the CSS passes.  Hostile emails can
// otherwise make each pass work over megabytes of CSS.  Excess is truncated at
// the last complete declaration/rule inside the budget when there is one (an
// incomplete trailing CSS rule is ignored by browsers anyway), and blocks
// beyond the budget are emptied, so the passes always see at most
// MAX_STYLE_TEXT_BYTES.
function capStyleBlockText(html: string, maxBytes: number): string {
  if (!html) return html;
  let remaining = maxBytes;
  return scanPaired(html, /<style\b/gi, '</style>', (open, content, close) => {
    if (remaining <= 0) return open + close;
    let kept = content;
    if (kept.length > remaining) {
      const head = kept.slice(0, remaining);
      const boundary = Math.max(head.lastIndexOf('}'), head.lastIndexOf(';'));
      kept = boundary >= 0 ? head.slice(0, boundary + 1) : head;
    }
    remaining -= kept.length;
    return open + kept + close;
  });
}

// Sanitize HTML email body — permissive but safe.
export function sanitizeEmail(html: string): string {
  const sanitized = sanitizeHtml(stripEmailHead(html), {
    allowVulnerableTags: true,
    allowedTags: [
      'div','span','p','br','hr',
      'h1','h2','h3','h4','h5','h6',
      'ul','ol','li','dl','dt','dd',
      'table','thead','tbody','tfoot','tr','th','td','caption','colgroup','col',
      'a','img','figure','figcaption',
      'strong','b','em','i','u','s','del','ins','sub','sup','small','big',
      'blockquote','pre','code','tt','kbd','samp',
      'center','font','strike',
      'style',
    ],
    allowedAttributes: {
      '*': ['style', 'class', 'id', 'align', 'valign', 'width', 'height',
             'bgcolor', 'color', 'border', 'cellpadding', 'cellspacing',
             'colspan', 'rowspan', 'nowrap', 'dir', 'lang',
             // 'background' is an old HTML attribute used on table/td/tr for
             // background images — common in marketing emails.
             'background'],
      'a': ['href', 'name', 'target', 'title', 'rel'],
      'img': ['src', 'alt', 'width', 'height', 'border',
              // srcset is required for responsive images — many senders
              // (LinkedIn, etc.) use srcset as the primary image source and
              // put a 1×1 tracking pixel in src as the fallback.  Without
              // srcset, only the tracker is visible.
              'srcset', 'sizes',
              'loading', 'decoding'],
      'table': ['summary'],
      'td': ['abbr', 'axis', 'headers', 'scope'],
      'th': ['abbr', 'axis', 'headers', 'scope'],
    },
    transformTags: {
      // Ensure all links open safely.  Also normalise bare-domain hrefs like
      // "benchmade.com" → "https://benchmade.com" so they work as expected in
      // the sandboxed iframe, and strip relative/fragment hrefs that would
      // otherwise resolve to the mailflow origin.
      'a': (tagName, attribs) => {
        const out = { ...attribs, rel: 'noopener noreferrer' };
        if ('href' in out) {
          const normalized = normalizeHref(String(out.href));
          if (normalized === null) delete out.href;
          else out.href = normalized;
        }
        return { tagName, attribs: out };
      },
      // Upgrade http:// → https:// for image sources and inline style url() refs.
      // Many marketing emails still use plain-http image URLs which are blocked as
      // mixed content on an https host, causing images to silently fail.
      'img': (tagName, attribs) => {
        const out = { ...attribs };
        if (out.src)    out.src    = unwrapEbayImgUrl(upgradeUrl(out.src));
        // Simple regex replacement avoids split(',') corrupting data: URIs that
        // contain commas (e.g. data:image/png;base64,abc 2x).
        if (out.srcset) out.srcset = out.srcset.replace(/\bhttp:\/\//g, 'https://');
        if (out.background) out.background = upgradeUrl(out.background);
        if (out.style) out.style = upgradeStyleUrls(out.style);
        // Defer loading of remote images; skip cid:/data: which are already local.
        const isLocal = out.src && /^(cid:|data:)/i.test(out.src);
        if (!isLocal) out.loading = 'lazy';
        out.decoding = 'async';
        return { tagName, attribs: out };
      },
      // Wildcard: upgrade background attribute and inline style url() for all
      // elements that don't have a specific transform above.  sanitize-html uses
      // the specific-tag transform when one exists and falls back to '*', so this
      // fires for <table>, <td>, <tr>, <div>, <body>, etc. — all the elements
      // that marketing emails (like eBay's) use for table-based background images
      // and CSS background-image declarations.
      '*': (tagName, attribs) => {
        const out = { ...attribs };
        if (out.background) out.background = upgradeUrl(out.background);
        if (out.style) out.style = upgradeStyleUrls(out.style);
        return { tagName, attribs: out };
      },
    },
    allowedSchemes: ['http', 'https', 'mailto', 'cid'],
    allowedSchemesByTag: {
      img: ['http', 'https', 'cid', 'data'],
    },
    disallowedTagsMode: 'discard',
  });

  // Upgrade http:// URLs in <style> block CSS content — sanitize-html's transformTags
  // only handles attributes, so CSS url() inside <style> blocks must be fixed afterward.
  // Then strip dark-mode CSS that would override the forced-light rendering environment.
  // The style text is capped first so every pass below is bounded on hostile input.
  const capped = capStyleBlockText(sanitized, MAX_STYLE_TEXT_BYTES);
  return stripDarkModeStyleBlocks(upgradeStyleBlocks(stripExternalStyleBlockUrls(capped)));
}

// Sanitize user-authored compose body HTML — allows rich formatting and inline
// images (data: or https:) but strips scripts and event handlers.
export function sanitizeComposeBody<T extends string | null | undefined>(html: T): T | string {
  if (!html) return html;
  return sanitizeHtml(html, {
    allowedTags: [
      'a', 'b', 'strong', 'i', 'em', 'u', 's', 'del',
      'p', 'br', 'div', 'span', 'img',
      'ul', 'ol', 'li',
      'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr',
      'blockquote', 'pre', 'code',
      'table', 'thead', 'tbody', 'tr', 'th', 'td',
      'font', 'center',
    ],
    allowedAttributes: {
      '*': ['style', 'class'],
      'a': ['href', 'target', 'rel'],
      'img': ['src', 'alt', 'width', 'height', 'title'],
      'font': ['color', 'size', 'face'],
      'td': ['colspan', 'rowspan', 'align', 'valign', 'width', 'height', 'bgcolor'],
      'th': ['colspan', 'rowspan', 'align', 'valign'],
      'table': ['width', 'cellpadding', 'cellspacing', 'border', 'align', 'bgcolor'],
      'code': ['class'],
    },
    allowedSchemes: ['https', 'mailto'],
    allowedSchemesByTag: { img: ['https', 'data'] },
    transformTags: {
      'a': (tagName, attribs) => ({
        tagName,
        attribs: { ...attribs, rel: 'noopener noreferrer', target: '_blank' },
      }),
    },
    disallowedTagsMode: 'discard',
  });
}

// Sanitize user-authored signature HTML — allows common formatting and images
// but strips all event handlers and scripts. Stricter than sanitizeEmail().
export function sanitizeSignature<T extends string | null | undefined>(html: T): T | string {
  if (!html) return html;
  return sanitizeHtml(html, {
    allowedTags: [
      'a', 'b', 'strong', 'i', 'em', 'u', 's', 'del',
      'p', 'br', 'div', 'span', 'img',
      'ul', 'ol', 'li',
      'h1', 'h2', 'h3', 'hr',
      'table', 'thead', 'tbody', 'tr', 'th', 'td',
      'font', 'center',
    ],
    allowedAttributes: {
      '*': ['style', 'class'],
      'a': ['href', 'target', 'rel'],
      'img': ['src', 'alt', 'width', 'height'],
      'font': ['color', 'size', 'face'],
      'td': ['colspan', 'rowspan', 'align', 'valign', 'width', 'height', 'bgcolor'],
      'th': ['colspan', 'rowspan', 'align', 'valign'],
      'table': ['width', 'cellpadding', 'cellspacing', 'border', 'align', 'bgcolor'],
    },
    allowedSchemes: ['https', 'mailto'],
    allowedSchemesByTag: { img: ['https', 'data'] },
    transformTags: {
      'a': (tagName, attribs) => ({
        tagName,
        attribs: { ...attribs, rel: 'noopener noreferrer', target: '_blank' },
      }),
    },
    disallowedTagsMode: 'discard',
  });
}

// Returns true if the sanitized HTML contains any remote http/https image references,
// including CSS @import with a bare quoted URL (not wrapped in url()) which bypasses
// the url() pattern check but still causes an outbound stylesheet request.
export function hasRemoteImages<T extends string | null | undefined>(html: T): boolean {
  if (!html) return false;
  return (
    /<img\b[^>]*\ssrc=["']https?:\/\//i.test(html) ||
    /<img\b[^>]*\ssrcset=["'][^"']*https?:\/\//i.test(html) ||
    /\sbackground=["']https?:\/\//i.test(html) ||
    /url\(\s*['"]?https?:\/\//i.test(html) ||
    /@import\s+["']https?:\/\//i.test(html)
  );
}

// ── Remote-image blocking scanners ───────────────────────────────────────
// blockRemoteImages() runs on every mail open when remote images are blocked
// (the default), on stored HTML that can still contain hostile fragments: a
// <style> text node is not parsed as tags, so `<img`, `url(`, `@import` and
// friends inside it reach these patterns verbatim.  Each scanner below is the
// forward-only equivalent of the regex it replaced.

// End index of an `https?://` scheme starting at `at`, or -1.
function httpSchemeEnd(str: string, at: number): number {
  if (!startsWithAsciiCI(str, at, 'http')) return -1;
  let i = at + 4;
  if (lowerAscii(str.charCodeAt(i)) === 115 /* s */) i++;
  if (str.charCodeAt(i) !== 58 /* : */ || str.charCodeAt(i + 1) !== 47 /* / */ || str.charCodeAt(i + 2) !== 47 /* / */) return -1;
  return i + 3;
}

// Rewrite external http(s) url() values to url("data:,") in one linear pass.
// Equivalent to /url\(\s*(['"]?)https?:\/\/[^'")]+\1\s*\)/gi replaced by
// 'url("data:,")'.  Only the url() token is rewritten; surrounding CSS is
// copied verbatim.
export function blockExternalUrlExpressions(css: string): string {
  if (!css) return css;
  const n = css.length;
  const urlRe = /url/gi;
  const nextStop = forwardStopFinder(css, (c) => c === 39 || c === 34 || c === 41);
  let out = '';
  let pos = 0;
  let m: RegExpExecArray | null;
  while ((m = urlRe.exec(css)) !== null) {
    const start = m.index;
    // Note: this pattern is `url\(` — no whitespace between `url` and `(`.
    let j = start + 3;
    if (css.charCodeAt(j) !== 40 /* ( */) continue;
    j++;
    while (j < n && isWhitespaceCode(css.charCodeAt(j))) j++;
    let quote = 0;
    const q = css.charCodeAt(j);
    if (q === 34 /* " */ || q === 39 /* ' */) { quote = q; j++; }
    const schemeEnd = httpSchemeEnd(css, j);
    if (schemeEnd === -1) continue;
    const stop = nextStop(schemeEnd);
    if (stop === -1) break; // no quote or ')' later: no later url() can match either
    if (stop === schemeEnd) continue; // [^'")]+ needs at least one character
    let end = -1;
    if (quote === 0) {
      if (css.charCodeAt(stop) === 41 /* ) */) end = stop;
    } else if (css.charCodeAt(stop) === quote) {
      let k = stop + 1;
      while (k < n && isWhitespaceCode(css.charCodeAt(k))) k++;
      if (css.charCodeAt(k) === 41) end = k;
    }
    if (end === -1) continue;
    out += css.slice(pos, start) + 'url("data:,")';
    pos = end + 1;
    urlRe.lastIndex = pos;
  }
  return out + css.slice(pos);
}

// Remove `@import url(http(s)://...)` statements in one linear pass.
// Equivalent to /@import\s+url\(\s*["']?https?:\/\/[^"')]*["']?\s*\)\s*;?/gi.
export function stripImportUrlExpressions(css: string): string {
  if (!css) return css;
  const n = css.length;
  const importRe = /@import/gi;
  const nextStop = forwardStopFinder(css, (c) => c === 39 || c === 34 || c === 41);
  let out = '';
  let pos = 0;
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(css)) !== null) {
    let j = m.index + 7;
    if (!isWhitespaceCode(css.charCodeAt(j))) continue; // \s+ needs one
    while (j < n && isWhitespaceCode(css.charCodeAt(j))) j++;
    if (!startsWithAsciiCI(css, j, 'url')) continue;
    j += 3;
    if (css.charCodeAt(j) !== 40 /* ( */) continue;
    j++;
    while (j < n && isWhitespaceCode(css.charCodeAt(j))) j++;
    const q = css.charCodeAt(j);
    if (q === 34 || q === 39) j++;
    const schemeEnd = httpSchemeEnd(css, j);
    if (schemeEnd === -1) continue;
    const stop = nextStop(schemeEnd);
    if (stop === -1) break;
    let k = stop;
    if (css.charCodeAt(k) === 34 || css.charCodeAt(k) === 39) k++;
    while (k < n && isWhitespaceCode(css.charCodeAt(k))) k++;
    if (css.charCodeAt(k) !== 41 /* ) */) continue;
    k++;
    while (k < n && isWhitespaceCode(css.charCodeAt(k))) k++;
    if (css.charCodeAt(k) === 59 /* ; */) k++;
    out += css.slice(pos, m.index);
    pos = k;
    importRe.lastIndex = pos;
  }
  return out + css.slice(pos);
}

// Linear equivalent of /(<img\b[^>]*?)\ssrc=(["'])(https?:\/\/[^\s"']*)\2/gi
// plus the placeholder replacement.  A failed <img> skips past its '>' (every
// later <img> before that '>' sees the same, smaller region), and a match
// consumes through its closing quote, so each character is visited once.
function replaceRemoteImgSrc(html: string): string {
  const n = html.length;
  const imgRe = /<img\b/gi;
  const nextGt = forwardIndexFinder(html, '>');
  let out = '';
  let pos = 0;
  let m: RegExpExecArray | null;
  while ((m = imgRe.exec(html)) !== null) {
    const start = m.index;
    const gt = nextGt(start + 4);
    const limit = gt === -1 ? n : gt;
    let attrAt = -1;
    let valueEnd = -1;
    for (let p = start + 4; p < limit; p++) {
      if (!isWhitespaceCode(html.charCodeAt(p)) || !startsWithAsciiCI(html, p + 1, 'src=')) continue;
      const q = html.charCodeAt(p + 5);
      if (q !== 34 && q !== 39) continue;
      const schemeEnd = httpSchemeEnd(html, p + 6);
      if (schemeEnd === -1) continue;
      let k = schemeEnd;
      while (k < n) {
        const c = html.charCodeAt(k);
        if (c === 34 || c === 39 || isWhitespaceCode(c)) break;
        k++;
      }
      if (k < n && html.charCodeAt(k) === q) { attrAt = p; valueEnd = k; break; }
    }
    if (attrAt === -1) {
      if (gt === -1) break;
      imgRe.lastIndex = gt + 1;
      continue;
    }
    const pre = html.slice(start, attrAt);
    const wMatch = pre.match(/\bwidth=["']?(\d+)["']?/i);
    const hMatch = pre.match(/\bheight=["']?(\d+)["']?/i);
    const w = wMatch ? parseInt(wMatch[1], 10) : 600;
    const h = hMatch ? parseInt(hMatch[1], 10) : 200;
    const svg = encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="#e8e8e8"/></svg>`
    );
    const encodedRemoteSrc = html.slice(attrAt + 6, valueEnd).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    out += html.slice(pos, start)
      + `${pre} data-mailflow-remote-src="${encodedRemoteSrc}" data-mailflow-remote-blocked="true" src="data:image/svg+xml,${svg}"`;
    pos = valueEnd + 1;
    imgRe.lastIndex = pos;
  }
  return out + html.slice(pos);
}

// Linear equivalent of /(<img\b[^>]*?)\ssrcset=(["'])([^"']*)\2/gi: a srcset
// carrying any remote URL is dropped, every other srcset is kept verbatim.
function replaceRemoteImgSrcset(html: string): string {
  const n = html.length;
  const imgRe = /<img\b/gi;
  const nextGt = forwardIndexFinder(html, '>');
  let out = '';
  let pos = 0;
  let m: RegExpExecArray | null;
  while ((m = imgRe.exec(html)) !== null) {
    const start = m.index;
    const gt = nextGt(start + 4);
    const limit = gt === -1 ? n : gt;
    let attrAt = -1;
    let valueEnd = -1;
    for (let p = start + 4; p < limit; p++) {
      if (!isWhitespaceCode(html.charCodeAt(p)) || !startsWithAsciiCI(html, p + 1, 'srcset=')) continue;
      const q = html.charCodeAt(p + 8);
      if (q !== 34 && q !== 39) continue;
      let k = p + 9;
      while (k < n) {
        const c = html.charCodeAt(k);
        if (c === 34 || c === 39) break;
        k++;
      }
      if (k < n && html.charCodeAt(k) === q) { attrAt = p; valueEnd = k; break; }
    }
    if (attrAt === -1) {
      if (gt === -1) break;
      imgRe.lastIndex = gt + 1;
      continue;
    }
    const remote = /https?:\/\//i.test(html.slice(attrAt + 9, valueEnd));
    out += html.slice(pos, start) + (remote ? html.slice(start, attrAt) : html.slice(start, valueEnd + 1));
    pos = valueEnd + 1;
    imgRe.lastIndex = pos;
  }
  return out + html.slice(pos);
}

// Rewrite remote http/https image references so the browser makes no network requests.
// data: and cid: sources are always left intact.
// Never call this on HTML that will be written back to the database — apply only at
// response time so the canonical cached body remains unmodified.
export function blockRemoteImages<T extends string | null | undefined>(html: T): T | string {
  if (!html) return html;

  // Block <img src="https://..."> — replace with a dimension-preserving SVG placeholder
  // so no network request fires.  A plain data:, produces a 0×0 image; emails that use
  // height:auto CSS (like marketing templates) would then collapse all images to 0px tall,
  // making the entire email appear blank.  Reading the explicit width/height attributes
  // lets us generate a grey rectangle that matches the layout slot the author intended.
  let out = replaceRemoteImgSrc(html);

  // Remove img srcset entirely when it contains any remote URLs.
  out = replaceRemoteImgSrcset(out);

  // Blank background="https://..." attribute (table-based marketing email layouts).
  out = out.replace(
    /(\s)background=(["'])(https?:\/\/[^\s"']*)\2/gi,
    '$1background=$2$2'
  );

  // Block CSS url(https://...) in inline style= attributes.
  out = out.replace(
    /\sstyle="([^"]*)"/gi,
    (_, styleVal) => ` style="${blockExternalUrlExpressions(styleVal)}"`
  );

  // Block remote CSS loads inside <style> blocks:
  // 1. Strip @import "https://..." (bare quoted form — not caught by url() pattern).
  // 2. Strip @import url(https://...) (url() form).
  // 3. Replace remaining url(https://...) CSS property values with data:,.
  out = scanPaired(out, /<style\b/gi, '</style>', (open, content, close) => {
    const blocked = blockExternalUrlExpressions(
      stripImportUrlExpressions(
        content.replace(/@import\s+["']https?:\/\/[^"']*["']\s*;?/gi, '')
      )
    );
    return open + blocked + close;
  });

  return out;
}
