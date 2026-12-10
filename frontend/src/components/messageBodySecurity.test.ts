import 'global-jsdom/register';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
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
import {
  adaptEmailCssForDarkCanvas,
  adaptMessageForDarkCanvas,
  sanitizeEmailCss,
  sanitizeMessageHtml,
} from './messageBodySecurity.ts';

type CanvasColor = [number, number, number] | null;

const fragment = (html: string): DocumentFragment => {
  const template = document.createElement('template');
  template.innerHTML = html;
  return template.content;
};

// ── The pre-optimization dark-canvas walk, kept as the reference result ──────
// It re-reads every ancestor's style attribute for each styled descendant.

const readDeclarations = (styleText: string | null | undefined): Map<string, string> => {
  const found = new Map<string, string>();
  for (const declaration of String(styleText || '').split(';')) {
    const separator = declaration.indexOf(':');
    if (separator < 1) continue;
    const property = declaration.slice(0, separator).trim().toLowerCase();
    const value = declaration.slice(separator + 1).trim();
    if (property && value) found.set(property, value);
  }
  return found;
};

const writeDeclarations = (element: Element, declarations: Map<string, string>) => {
  if (!declarations.size) { element.removeAttribute('style'); return; }
  element.setAttribute('style', [...declarations].map(([property, value]) => `${property}:${value}`).join(';'));
};

const elementBackground = (element: Element, declarations: Map<string, string>): CanvasColor => {
  const declared = declarations.get('background-color') || declarations.get('background');
  const fromStyle = declared ? parseColor(findColorToken(declared)) : null;
  if (fromStyle) return fromStyle;
  return parseColor(element.getAttribute('bgcolor'));
};

const elementForeground = (declarations: Map<string, string>): CanvasColor => {
  const declared = declarations.get('color');
  return declared ? parseColor(findColorToken(declared)) : null;
};

const nearestPaintedBackground = (element: Element | null): CanvasColor => {
  for (let node = element; node; node = node.parentElement) {
    const declarations = readDeclarations(node.getAttribute('style'));
    const background = elementBackground(node, declarations);
    if (background) return background;
  }
  return null;
};

const legacyAdaptMessageForDarkCanvas = (root: ParentNode) => {
  for (const element of root.querySelectorAll('[style], [bgcolor]')) {
    const declarations = readDeclarations(element.getAttribute('style'));
    const ownBackground = elementBackground(element, declarations);
    let changed = false;
    let region = ownBackground;

    if (ownBackground && isLightBackground(ownBackground)) {
      const adapted = adaptBackgroundForDarkCanvas(ownBackground);
      const source = declarations.get('background-color') ? 'background-color' : declarations.get('background') ? 'background' : '';
      const token = source ? findColorToken(declarations.get(source) || '') : element.getAttribute('bgcolor');
      if (source && token) {
        const value = declarations.get(source);
        if (value !== undefined && value.includes(token)) declarations.set(source, value.split(token).join(rgbToHex(adapted)));
      } else {
        element.setAttribute('bgcolor', rgbToHex(adapted));
      }
      region = adapted;
      changed = true;
    }

    const effective = region || nearestPaintedBackground(element.parentElement);
    const lightRegion = Boolean(effective && isLightBackground(effective));
    const foreground = elementForeground(declarations);
    if (foreground) {
      if (needsDarkening(foreground, lightRegion)) {
        declarations.delete('color');
        declarations.set('color', rgbToHex(adaptTextForCanvas(foreground, true)));
        changed = true;
      } else if (needsLifting(foreground, lightRegion)) {
        declarations.delete('color');
        declarations.set('color', rgbToHex(adaptTextForCanvas(foreground, false)));
        changed = true;
      }
    }

    if (changed) writeDeclarations(element, declarations);
  }
};

const FIXTURES = [
  // A light wrapper, a dark band nested inside it, and text next to the band:
  // the band's own light text must not be judged by the wrapper.
  '<table style="background-color:#ffffff"><tr><td style="background-color:#111111;color:#eeeeee"><p style="color:#eeeeee">in band</p></td><td style="color:#222222">next to band</td></tr></table>',
  // Legacy bgcolor attributes and a background shorthand carrying a url().
  '<div bgcolor="#ffffff"><div bgcolor="#000000"><span style="color:#333333">x</span></div><p style="background: #fafafa url(https://cdn.example.test/a.png) no-repeat; color: #444444">y</p></div>',
  // Nested light cards and an already dark card.
  '<div style="background:#f0f0f0;color:#202020"><div style="background:#ffffff;color:#101010"><div style="background:#000000;color:#fafafa">deep</div><div style="color:#303030">sibling</div></div></div>',
];

describe('dark canvas adaptation', () => {
  it('produces exactly the legacy result on nested painted regions', () => {
    for (const html of FIXTURES) {
      const legacy = fragment(html);
      legacyAdaptMessageForDarkCanvas(legacy);
      const current = fragment(html);
      adaptMessageForDarkCanvas(current);
      assert.equal(current.textContent, legacy.textContent);
      assert.equal(
        [...current.querySelectorAll('*')].map(element => `${element.tagName}:${element.getAttribute('style') ?? ''}:${element.getAttribute('bgcolor') ?? ''}`).join('\n'),
        [...legacy.querySelectorAll('*')].map(element => `${element.tagName}:${element.getAttribute('style') ?? ''}:${element.getAttribute('bgcolor') ?? ''}`).join('\n'),
      );
    }
  });

  it('parses each style attribute once instead of once per descendant', () => {
    const root = fragment(FIXTURES[2]);
    const original = Element.prototype.getAttribute;
    let styleReads = 0;
    Element.prototype.getAttribute = function (this: Element, name: string) {
      if (name === 'style') styleReads += 1;
      return original.call(this, name);
    };
    try {
      adaptMessageForDarkCanvas(root);
    } finally {
      Element.prototype.getAttribute = original;
    }
    assert.equal(styleReads, root.querySelectorAll('[style]').length);
  });

  it('keeps a nested dark band from being judged by its light wrapper', () => {
    const root = fragment('<div style="background:#ffffff"><div style="background:#000000;color:#eeeeee">band</div></div>');
    adaptMessageForDarkCanvas(root);
    const band = root.querySelector('div > div') as HTMLElement;
    assert.match(band.getAttribute('style') || '', /color:#eeeeee/);
  });
});

describe('style block sanitization', () => {
  const CSS = '.card { background: #ffffff; color: #222222; } @media (prefers-color-scheme: dark) { .x { color: #ffffff; } } .bad { behavior: url(x); color: #333333; }';

  it('re-themes the same parsed block to the same CSS as the two-pass pipeline', () => {
    const expected = adaptEmailCssForDarkCanvas(sanitizeEmailCss(CSS));
    // A top-level <style> is parsed into the document head and dropped by the
    // sanitizer; a body-level style block is what a real message carries.
    const sanitized = sanitizeMessageHtml(`<div><style>${CSS}</style></div>`, { tone: 'dark' });
    const rendered = document.createElement('template');
    rendered.innerHTML = sanitized;
    assert.equal(rendered.content.querySelector('style')?.textContent, expected);
  });

  it('parses each style block once for sanitizing and adaptation', async () => {
    const postcss = (await import('postcss')).default;
    const original = postcss.parse;
    let parses = 0;
    postcss.parse = ((...args: Parameters<typeof original>) => {
      parses += 1;
      return original(...args);
    }) as typeof original;
    try {
      sanitizeMessageHtml(`<div><style>${CSS}</style></div>`, { tone: 'dark' });
    } finally {
      postcss.parse = original;
    }
    assert.equal(parses, 1);
  });

  it('parses a style block once in network-blocked mode instead of once per element', async () => {
    const postcss = (await import('postcss')).default;
    const original = postcss.parse;
    let parses = 0;
    postcss.parse = ((...args: Parameters<typeof original>) => {
      parses += 1;
      return original(...args);
    }) as typeof original;
    try {
      const inline = Array.from({ length: 40 }, (_, index) => `<span style="color:#12345${index % 10};font-weight:${index % 9}">x</span>`).join('');
      sanitizeMessageHtml(`<div><style>${CSS}</style>${inline}</div>`, { tone: 'dark', blockAllNetwork: true });
    } finally {
      postcss.parse = original;
    }
    assert.equal(parses, 1);
  });

  it('still strips resource-loading declarations in network-blocked mode', () => {
    const sanitized = sanitizeMessageHtml(`<div><style>.a{background:url(https://tracker.example/p.gif);color:#333333}</style><p style="background:url(https://tracker.example/q.gif);color:#444444">x</p></div>`, { blockAllNetwork: true });
    assert.doesNotMatch(sanitized, /tracker\.example/);
    assert.match(sanitized, /color:#333333/);
    assert.match(sanitized, /color:#444444/);
  });
});
