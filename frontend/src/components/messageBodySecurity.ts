import DOMPurifyModule from 'dompurify';
import postcss from 'postcss';
import {
  adaptBackgroundForDarkCanvas,
  adaptTextForCanvas,
  findColorToken,
  isLightBackground,
  needsDarkening,
  needsLifting,
  parseColor,
  rgbToHex,
} from '../utils/emailCanvas.ts';

function purifier() {
  if (typeof DOMPurifyModule?.sanitize === 'function') return DOMPurifyModule;
  if (typeof DOMPurifyModule === 'function' && typeof window !== 'undefined') return DOMPurifyModule(window);
  throw new Error('DOMPurify requires a browser document');
}


const SAFE_PROPERTIES = new Set(['background','background-color','background-image','background-position','background-repeat','background-size','border','border-top','border-right','border-bottom','border-left','border-radius','border-collapse','border-spacing','color','display','float','clear','font','font-family','font-size','font-style','font-weight','letter-spacing','line-height','height','min-height','max-height','width','min-width','max-width','margin','margin-top','margin-right','margin-bottom','margin-left','padding','padding-top','padding-right','padding-bottom','padding-left','text-align','text-decoration','text-transform','text-indent','vertical-align','white-space','word-break','overflow','overflow-x','overflow-y','opacity','table-layout','visibility','mso-line-height-rule','-webkit-text-size-adjust','direction','unicode-bidi']);
const DOCUMENT_PROPERTIES = new Set(['break-before', 'break-after', 'break-inside', 'page-break-before', 'page-break-after', 'page-break-inside', 'box-sizing', 'box-shadow', 'flex', 'flex-flow', 'flex-direction', 'flex-shrink', 'align-items', 'justify-content', 'gap', 'column-count', 'column-gap', 'column-rule']);
const BAD_CSS = /(?:expression\s*\(|behavior\s*:|-moz-binding\s*:|javascript\s*:|vbscript\s*:|@import\b)/i;
const URL_RE = /url\(\s*(['"]?)(.*?)\1\s*\)/gi;
function safeCssUrl(value: string) { let bad = false; const next = value.replace(URL_RE, (_all, _q, raw) => { const url = String(raw || '').trim(); if (/^(https?:|\/\/|cid:|data:image\/)/i.test(url)) return `url("${url.replace(/"/g, '%22')}")`; bad = true; return 'none'; }); return bad ? null : next; }
export function sanitizeInlineStyle(style: string | null = '', documentLayout = false) { const kept: unknown[] = []; for (const declaration of String(style).split(';')) { const i = declaration.indexOf(':'); if (i < 1) continue; const property = declaration.slice(0, i).trim().toLowerCase(); let value: string | null = declaration.slice(i + 1).trim(); if (!(SAFE_PROPERTIES.has(property) || documentLayout && DOCUMENT_PROPERTIES.has(property)) || !value || BAD_CSS.test(value)) continue; value = safeCssUrl(value); if (value != null) kept.push(`${property}:${value}`); } return kept.join(';'); }

// One parsed style block, sanitised in place. The message sanitizer reuses the
// same tree for the dark-canvas adaptation instead of parsing the CSS twice.
type StyleRoot = ReturnType<typeof postcss.parse>;
function parseSanitizedEmailCss(css: string, documentLayout: boolean): StyleRoot | null {
  let root;
  try { root = postcss.parse(String(css)); } catch { return null; }
  root.walkAtRules(rule => { if (!['media','supports', ...(documentLayout ? ['page'] : [])].includes(rule.name.toLowerCase()) || BAD_CSS.test(rule.params)) rule.remove(); });
  root.walkDecls(declaration => { const property = declaration.prop.toLowerCase(); const value = safeCssUrl(declaration.value); if (!(SAFE_PROPERTIES.has(property) || documentLayout && DOCUMENT_PROPERTIES.has(property)) || BAD_CSS.test(declaration.value) || value == null) declaration.remove(); else declaration.value = value; });
  return root;
}
export function sanitizeEmailCss(css = '', documentLayout = false) { const root = parseSanitizedEmailCss(css, documentLayout); return root ? root.toString() : ''; }

// A value can only load a resource (or hide one behind a CSS escape) when it
// matches this; plain colour/typography declarations never need a postcss pass.
const RESOURCE_CSS = /(?:url|image-set|cross-fade|paint|element)\s*\(|\\/i;
function hasResourceCss(value: string) { return RESOURCE_CSS.test(value); }
/** Drops at-rules and declarations that could make the passive preview fetch. */
function stripResourceDeclarations(root: StyleRoot): void {
  root.walkAtRules(rule => { if (!['media','supports'].includes(rule.name.toLowerCase())) rule.remove(); });
  root.walkDecls(declaration => { if (hasResourceCss(declaration.value)) declaration.remove(); });
}

// Shared email HTML security policy. This is a leaf module so browser tests and
// both React renderers exercise the exact same sanitizer/CSP/srcDoc implementation.
export const EMAIL_SANITIZE_POLICY = {
  ADD_ATTR: ['target'],
  ADD_TAGS: ['style'],
  FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'video', 'audio', 'source', 'track'],
  FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover'],
};

function preserveCid(html: string) {
  return html.replace(/(src|href)=("|')cid:/gi, '$1=$2cid:');
}

// ── Adapting a message to the app's dark canvas ───────────────────────────────
//

// Applied only in the dark appearance, Gmail-style: a message authored for a light page
// is re-themed to the dark canvas rather than kept glaring white. The walk rewrites the
// declarations that carry the light scheme:
//
//   * a light background a message paints - inline background-color, the background
//     shorthand or the legacy bgcolor attribute - is mirrored into the dark band;
//   * dark text on the now-dark canvas is lifted to a readable light colour; light text
//     is already correct on it and is left alone;
//   * parents are rewritten before their children are visited, so a child judges its
//     region by the repainted card above it, not by the white one the author chose.
//
// <style> rules carry the same light scheme, so their colour declarations are re-themed
// by the same helpers in adaptEmailCssForDarkCanvas - except rules a message wrote for a
// dark scheme of its own (prefers-color-scheme: dark), which already suit this canvas.

function readDeclarations(styleText: string | null | undefined): Map<string, string> {
  const found = new Map();
  for (const declaration of String(styleText || '').split(';')) {
    const separator = declaration.indexOf(':');
    if (separator < 1) continue;
    const property = declaration.slice(0, separator).trim().toLowerCase();
    const value = declaration.slice(separator + 1).trim();
    if (property && value) found.set(property, value);
  }
  return found;
}

function writeDeclarations(element: Element, declarations: Map<string, string>) {
  if (!declarations.size) { element.removeAttribute('style'); return; }
  element.setAttribute('style', [...declarations].map(([property, value]) => `${property}:${value}`).join(';'));
}

// The colour an element paints behind its content: the inline background, else the legacy
// bgcolor attribute that table-based mail still uses.
function elementBackground(element: Element, declarations: Map<string, string>) {
  const declared = declarations.get('background-color') || declarations.get('background');
  const fromStyle = declared ? parseColor(findColorToken(declared)) : null;
  if (fromStyle) return fromStyle;
  return parseColor(element.getAttribute('bgcolor'));
}

function elementForeground(declarations: Map<string, string>) {
  const declared = declarations.get('color');
  return declared ? parseColor(findColorToken(declared)) : null;
}

function setColorDeclaration(declarations: Map<string, string>, color: [number, number, number]) {
  declarations.delete('color');
  declarations.set('color', rgbToHex(color));
}

// What SHOW_ELEMENT means in the DOM's whatToShow bitmask.
const SHOW_ELEMENT = 0x1;

/**
 * Re-themes an already-sanitised message to the app's dark canvas, the way Gmail does:
 * light backgrounds become their dark mirrors and dark text is lifted to stay readable.
 * Mutates the nodes in place. Exported so the contract can be exercised directly in a
 * browser test.
 *
 * One document-order walk keeps the painted background in effect on a stack, so each
 * element's style attribute is parsed once and a descendant never re-reads its
 * ancestors. The old version asked every styled descendant for its nearest painted
 * ancestor and re-parsed that whole chain each time (O(elements × depth)).
 */
export function adaptMessageForDarkCanvas(root: ParentNode | null) {
  if (!root) return;
  const rootNode = root as Node;
  const doc = rootNode.nodeType === 9 ? rootNode as Document : rootNode.ownerDocument ?? document;
  const whatToShow = doc.defaultView?.NodeFilter?.SHOW_ELEMENT ?? SHOW_ELEMENT;
  const walker = doc.createTreeWalker(rootNode, whatToShow);
  // Painted background in effect for each open element: the parent of the current node
  // is always the top entry, so no ancestor chain is ever walked.
  const painted: Array<{ element: Element; region: [number, number, number] | null }> = [];
  if (rootNode.nodeType === 1) {
    // The old descendant-only walk still let descendants judge themselves against the
    // root element's painted background, which was never adapted itself. Seed that
    // context so the stack starts at the root instead of at its children.
    const rootElement = rootNode as Element;
    let seed: [number, number, number] | null = null;
    for (let node: Element | null = rootElement; node; node = node.parentElement) {
      const background = elementBackground(node, readDeclarations(node.getAttribute('style')));
      if (background) { seed = background; break; }
    }
    painted.push({ element: rootElement, region: seed });
  }
  let element = walker.nextNode() as Element | null;
  // A walker rooted at an element yields the root itself; the old descendant-only
  // querySelectorAll never adapted the root.
  if (element && element === rootNode) element = walker.nextNode() as Element | null;
  while (element) {
    const parent = element.parentElement;
    while (painted.length && painted[painted.length - 1].element !== parent) painted.pop();
    const inherited = painted.length ? painted[painted.length - 1].region : null;
    let region = inherited;

    if (element.hasAttribute('style') || element.hasAttribute('bgcolor')) {
      const declarations = readDeclarations(element.getAttribute('style'));
      const ownBackground = elementBackground(element, declarations);
      let changed = false;
      let ownRegion = ownBackground;

      if (ownBackground && isLightBackground(ownBackground)) {
        // The author's light card becomes its dark mirror - the single change that keeps a
        // light-designed newsletter from glaring white on the dark canvas.
        const adapted = adaptBackgroundForDarkCanvas(ownBackground);
        const source = declarations.get('background-color') ? 'background-color' : declarations.get('background') ? 'background' : '';
        const token = source ? findColorToken(declarations.get(source) || '') : element.getAttribute('bgcolor');
        if (source && token) repaintBackgroundDeclaration(declarations, source, token, adapted);
        else element.setAttribute('bgcolor', rgbToHex(adapted));
        ownRegion = adapted;
        changed = true;
      }

      // The region the text is read in: the element's own (possibly repainted)
      // background, else the nearest painted ancestor - already repainted, because the
      // walk visits parents before their children. Text without a region falls back to
      // the dark canvas.
      const effective = ownRegion || inherited;
      const lightRegion = Boolean(effective && isLightBackground(effective));
      const foreground = elementForeground(declarations);
      if (foreground) {
        if (needsDarkening(foreground, lightRegion)) { setColorDeclaration(declarations, adaptTextForCanvas(foreground, true)); changed = true; }
        else if (needsLifting(foreground, lightRegion)) { setColorDeclaration(declarations, adaptTextForCanvas(foreground, false)); changed = true; }
      }

      if (changed) writeDeclarations(element, declarations);
      region = effective;
    }

    painted.push({ element, region });
    element = walker.nextNode() as Element | null;
  }
}

// Replaces the colour token that painted an element's background with its dark mirror,
// in the property the region was read from - including the background shorthand, so a
// url() keeps its place next to the repainted colour.
function repaintBackgroundDeclaration(declarations: Map<string, string>, property: string, token: string, adapted: [number, number, number]) {
  const value = declarations.get(property);
  if (value === undefined || !value.includes(token)) return;
  declarations.set(property, value.split(token).join(rgbToHex(adapted)));
}

// Rules a message wrote for a dark scheme of its own already suit this canvas; re-theming
// them would invert a design that is already dark.
function inAuthoredDarkScheme(node: { parent?: unknown }): boolean {
  let parent = node.parent as { type?: string; params?: unknown; parent?: unknown } | undefined;
  while (parent) {
    if (parent.type === 'atrule' && /prefers-color-scheme:\s*dark/i.test(String(parent.params || ''))) return true;
    parent = parent.parent as { type?: string; params?: unknown; parent?: unknown } | undefined;
  }
  return false;
}

/** Adapts an already parsed (and sanitised) style block in place. */
function adaptEmailCssRootForDarkCanvas(root: StyleRoot): void {
  root.walkDecls(declaration => {
    if (inAuthoredDarkScheme(declaration)) return;
    const property = declaration.prop.toLowerCase();
    if (property !== 'color' && property !== 'background' && property !== 'background-color') return;
    const token = findColorToken(declaration.value);
    const parsed = token ? parseColor(token) : null;
    if (!token || !parsed) return;
    if (property === 'color') {
      if (needsLifting(parsed, false)) declaration.value = declaration.value.split(token).join(rgbToHex(adaptTextForCanvas(parsed, false)));
    } else if (isLightBackground(parsed)) {
      declaration.value = declaration.value.split(token).join(rgbToHex(adaptBackgroundForDarkCanvas(parsed)));
    }
  });
}

/** Re-themes the colour declarations of a message's own <style> rules for the dark canvas. */
export function adaptEmailCssForDarkCanvas(css = ''): string {
  let root;
  try { root = postcss.parse(String(css)); } catch { return String(css); }
  adaptEmailCssRootForDarkCanvas(root);
  return root.toString();
}

export function sanitizeMessageHtml(html: unknown = '', { remoteImages = false, tone = null, blockAllNetwork = false, documentLayout = false }: { remoteImages?: boolean; tone?: string | null; blockAllNetwork?: boolean; documentLayout?: boolean } = {}): string {
  const purify = purifier();
  const sanitized = purify.sanitize(preserveCid(String(html)), {
    ...EMAIL_SANITIZE_POLICY,
    ADD_ATTR: [...EMAIL_SANITIZE_POLICY.ADD_ATTR, 'data-mailflow-remote-src', 'data-mailflow-remote-blocked'],
    ALLOW_UNKNOWN_PROTOCOLS: false,
  });
  const template = document.createElement('template');
  template.innerHTML = sanitized;
  for (const element of template.content.querySelectorAll('[style]')) {
    const safe = sanitizeInlineStyle(element.getAttribute('style'), documentLayout);
    if (safe) element.setAttribute('style', safe); else element.removeAttribute('style');
  }
  // After sanitising, so adaptation can never reintroduce a property the sanitizer stripped.
  if (tone === 'dark') adaptMessageForDarkCanvas(template.content);
  for (const style of template.content.querySelectorAll('style')) {
    // One parse for every pass: sanitise the tree, re-theme it for the dark
    // tone and strip resource-loading declarations for network-blocked
    // previews. Parsing the sanitised string again for each pass (the old
    // sanitizeEmailCss → adaptEmailCssForDarkCanvas → resourceCss chain)
    // produced the same CSS.
    const root = parseSanitizedEmailCss(style.textContent || '', documentLayout);
    if (!root) { style.remove(); continue; }
    if (tone === 'dark') adaptEmailCssRootForDarkCanvas(root);
    if (blockAllNetwork) stripResourceDeclarations(root);
    const safe = root.toString();
    if (safe) style.textContent = safe; else style.remove();
  }
  for (const image of template.content.querySelectorAll('img')) {
    const currentSrc = image.getAttribute('src') || '';
    const preservedSrc = image.getAttribute('data-mailflow-remote-src') || '';
    const remoteSrc = /^(?:https?:)?\/\//i.test(currentSrc) ? currentSrc : preservedSrc;
    if (!remoteSrc) continue;
    const normalizedSrc = remoteSrc.startsWith('//') ? `https:${remoteSrc}` : remoteSrc;
    if (remoteImages) {
      image.setAttribute('src', normalizedSrc);
      image.removeAttribute('data-mailflow-remote-blocked');
    } else {
      image.setAttribute('data-mailflow-remote-src', normalizedSrc);
      image.setAttribute('data-mailflow-remote-blocked', 'true');
      if (/^(?:https?:)?\/\//i.test(currentSrc)) image.removeAttribute('src');
      image.removeAttribute('srcset');
    }
  }
  if (blockAllNetwork) {
    // CSP is a second boundary; passive previews should contain no automatic resource requests.
    const resourceCss = (css: string): string => {
      let root;
      try { root = postcss.parse(css); } catch { return ''; }
      stripResourceDeclarations(root);
      return root.toString();
    };
    for (const element of template.content.querySelectorAll('*')) {
      if (['LINK', 'BASE', 'META'].includes(element.tagName)) { element.remove(); continue; }
      for (const attribute of [...element.attributes]) {
        if (['srcset', 'background', 'poster', 'data', 'data-mailflow-remote-src'].includes(attribute.name)) element.removeAttributeNode(attribute);
        else if (attribute.localName === 'src' && !(element.tagName === 'IMG' && /^data:image\//i.test(attribute.value))) element.removeAttributeNode(attribute);
        else if (attribute.localName === 'href' && element.tagName !== 'A' && !attribute.value.startsWith('#')) element.removeAttributeNode(attribute);
      }
      // <style> blocks were already stripped in the single style pass above.
      // For inline styles, postcss can only remove something when a resource
      // function or an escape is present; most attributes skip the parse.
      if (element.hasAttribute('style')) {
        const style = element.getAttribute('style') || '';
        if (hasResourceCss(style)) element.setAttribute('style', resourceCss(style));
      }
    }
  }
  return template.innerHTML;
}


export function escapeMessageText(text = '') {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function emailCsp({ remoteImages = false, blockAllNetwork = false } = {}) {
  if (blockAllNetwork) return "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'";
  return remoteImages
    ? "default-src 'none'; img-src 'self' data: cid: https:; style-src 'unsafe-inline'; media-src 'self' data:"
    : "default-src 'none'; img-src 'self' data: cid:; style-src 'unsafe-inline'; media-src 'self' data:";
}

export const EMAIL_BASE_TAG = '<base target="_blank" rel="noopener noreferrer">';

// A mail body's own document cannot inherit the app's custom properties, and its
// user-agent defaults (black text in a light colour scheme) follow the operating
// system rather than the app theme. Without an explicit surface an unstyled message
// therefore renders black-on-dark whenever the app is in a dark appearance. The
// caller passes the surface in (see getEmailSurface) and this turns it into the
// frame's defaults.
//
// The values are re-checked here rather than trusted, so the exported helper stays
// safe for any caller: only a plain CSS colour can reach the frame's stylesheet.
const CSS_COLOR_RE = /^(?:#[0-9a-f]{3,8}|rgba?\(\s*[\d.%,\s/]+\)|hsla?\(\s*[\d.%,\s/deg]+\)|[a-z]{3,20})$/i;
function safeCssColor(value: unknown) {
  const candidate = String(value ?? '').trim();
  return CSS_COLOR_RE.test(candidate) ? candidate : null;
}

// Resolves the surface painted into the frame.
//
// The canvas always follows the app theme. Deciding it from the message instead — "this
// one carries colours of its own, so paint it white" — was far too blunt: virtually every
// real message contains at least one dark colour (a footer, a legal line), so a dark theme
// rendered every message white. Conflicts are resolved per declaration by
// adaptMessageForDarkCanvas instead.
type EmailSurfaceLike = { tone?: string; background?: unknown; foreground?: unknown };

function resolveEmailSurface(surface: EmailSurfaceLike | null | undefined) {
  if (!surface || (surface.tone !== 'light' && surface.tone !== 'dark')) return null;
  // The light appearance already inherits the panel behind the frame, which paints the
  // theme surface. Adding a background here would only switch text from grayscale to
  // subpixel antialiasing and churn every light-mode capture for no visible gain.
  if (surface.tone === 'light') return { tone: 'light' };
  return surface;
}

function emailSurfaceCss(surface: EmailSurfaceLike | null | undefined) {
  if (!surface || (surface.tone !== 'light' && surface.tone !== 'dark')) return '';
  const tone = surface.tone;
  const background = safeCssColor(surface.background);
  const foreground = safeCssColor(surface.foreground);
  // The colour scheme always follows the canvas being painted. This is the declaration the
  // backend relies on when it strips an email's own `color-scheme`: it is what stops the
  // frame's user-agent defaults — default text colour, form controls, scrollbars,
  // prefers-color-scheme — from following the operating system instead of Inboxora.
  const rules = [`  html { color-scheme: ${tone}; }`];
  const declarations: unknown[] = [];
  if (background) declarations.push(`background-color: ${background};`);
  // A dark canvas must state its text colour: leaving it to the user agent is exactly what
  // followed the operating system. A light canvas keeps the user agent's dark default,
  // which is the text the light appearance has always rendered.
  if (tone === 'dark' && foreground) declarations.push(`color: ${foreground};`);
  if (declarations.length) rules.push(`  html, body { ${declarations.join(' ')} }`);
  return `\n  /* Mail body surface, declared from the app theme. Scoped to this document only. */\n${rules.join('\n')}`;
}

export function buildSrcDoc(html: unknown, { remoteImages = false, surface = null, blockAllNetwork = false, documentLayout = false }: { remoteImages?: boolean; surface?: EmailSurfaceLike | null; blockAllNetwork?: boolean; documentLayout?: boolean } = {}): string {
  const csp = emailCsp({ remoteImages, blockAllNetwork });
  const resolved = resolveEmailSurface(surface);
  const surfaceCss = emailSurfaceCss(resolved);
  // The colour-scheme meta is the documented counterpart of the backend stripping an
  // email's own `color-scheme` declarations: a message must not choose the frame's
  // scheme, the app does. It also drives form controls, scrollbars and the
  // prefers-color-scheme media query inside the frame.
  const colorSchemeMeta = resolved && surfaceCss
    ? `<meta name="color-scheme" content="${resolved.tone === 'dark' ? 'dark' : 'light'}">\n`
    : '';
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${colorSchemeMeta}<meta http-equiv="Content-Security-Policy" content="${csp}">
${EMAIL_BASE_TAG}
<style>
  /* Shared mobile fit contract: first let the email reflow (fluid widths,
     wrapping, narrow-viewport table normalisation); whatever still overflows
     is scaled down to the frame width by the renderer fit-to-width pass, so
     nothing is clipped and no horizontal scrolling is needed. */
  html { margin: 0; padding: 0; max-width: 100%; overflow-x: auto; box-sizing: border-box; }
  body { margin: 0; padding: 8px; max-width: 100%; box-sizing: border-box; word-wrap: break-word; overflow-wrap: anywhere; -webkit-user-select: text; user-select: text; -webkit-touch-callout: default; }
  ${documentLayout ? '' : '@media (max-width: 767px) { table { width: 100% !important; max-width: 100% !important; } }'}
  img, svg, video, canvas { max-width: 100%; height: auto; }
  pre, code { max-width: 100%; white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; }
  a { overflow-wrap: anywhere; word-break: break-word; }
  blockquote { max-width: 100%; margin-left: 1em; border-left: 3px solid var(--border, #ddd); padding-left: 1em; color: inherit; opacity: 0.8; }
  pre[data-mailflow-plain-text] { white-space: pre-wrap; margin: 0; font: inherit; }
  .mailflow-quote-collapsed { display: none !important; }
  .mailflow-quote-toggle { display: inline-flex; align-items: center; justify-content: center; min-width: 34px; margin: 8px 0; padding: 2px 9px; border: 1px solid #c7c7c7; border-radius: 999px; background: #f3f3f3; color: #555; font: 12px/1.5 system-ui, sans-serif; cursor: pointer; }
  .mailflow-quote-toggle:hover { background: #e8e8e8; }
  .mailflow-quote-toggle:focus-visible { outline: 2px solid #4c8bf5; outline-offset: 2px; }
${surfaceCss}
${documentLayout ? 'html,body{max-width:none;min-width:100%;width:max-content}body{padding:0;color:#000;background:#eee;color-scheme:light}.docx-wrapper{min-width:max-content}.docx-wrapper>section.docx{box-sizing:border-box;flex-shrink:0}' : ''}
</style>
</head><body>${html}</body></html>`;
}
