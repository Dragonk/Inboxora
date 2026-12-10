// Run with: node --import tsx --test src/boot/appearanceBoot.test.ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { APPEARANCE_BOOT_FILE, buildAppearanceBootScript } from './appearanceBoot.ts';
import { THEMES } from '../themes.ts';
import { FONT_SETS } from '../fonts.ts';
import { LAYOUTS } from '../layouts.ts';

interface BootLink {
  tagName: 'LINK';
  rel: string;
  href: string;
  as: string;
  type: string;
  crossOrigin: string;
  attributes: Map<string, string>;
  setAttribute: (name: string, value: string) => void;
  getAttribute: (name: string) => string | null;
}

interface BootEnvironment {
  attributes: Map<string, string>;
  styleProperties: Map<string, string>;
  styles: Array<{ id: string; textContent: string }>;
  links: BootLink[];
}

function createLink(): BootLink {
  const attributes = new Map<string, string>();
  return {
    tagName: 'LINK', rel: '', href: '', as: '', type: '', crossOrigin: '',
    attributes,
    setAttribute: (name, value) => { attributes.set(name, value); },
    getAttribute: name => attributes.get(name) ?? null,
  };
}

// A minimal DOM/localStorage stand-in: the boot script is deliberately plain
// ES5 with no imports, so it can run in an isolated context exactly as the
// browser would execute it.
function runBoot(stored: Record<string, string>, { prefersDark = false }: { prefersDark?: boolean } = {}): BootEnvironment {
  const attributes = new Map<string, string>();
  const styleProperties = new Map<string, string>();
  const styles: Array<{ id: string; textContent: string }> = [];
  const links: BootLink[] = [];
  const documentElement = {
    setAttribute: (name: string, value: string) => { attributes.set(name, value); },
    style: { setProperty: (name: string, value: string) => { styleProperties.set(name, value); } },
  };
  const document = {
    documentElement,
    head: {
      appendChild: (element: { tagName?: string }) => {
        if (element.tagName === 'LINK') links.push(element as BootLink);
        else styles.push(element as { id: string; textContent: string });
        return element;
      },
    },
    createElement: (tag: string) => (tag === 'link' ? createLink() : { tagName: tag.toUpperCase(), id: '', textContent: '' }),
  };
  const window = {
    localStorage: { getItem: (key: string) => (Object.hasOwn(stored, key) ? stored[key] : null) },
    matchMedia: (query: string) => ({ matches: prefersDark && query.includes('dark') }),
  };
  runInNewContext(buildAppearanceBootScript(), { document, window });
  return { attributes, styleProperties, styles, links };
}

describe('appearance boot script', () => {
  it('applies the stored light theme and its palette before the app loads', () => {
    const boot = runBoot({ mailflow_theme_mode: 'light', mailflow_theme_light: 'parchment', mailflow_theme_dark: 'nord' });
    assert.equal(boot.attributes.get('data-mailflow-theme'), 'parchment');
    assert.equal(boot.attributes.get('data-inboxora-surface'), 'light');
    const [style] = boot.styles;
    assert.equal(style.id, 'mailflow-theme-boot');
    for (const [name, value] of Object.entries(THEMES.parchment.vars)) {
      assert.ok(style.textContent.includes(`${name}:${value};`), `missing ${name} in boot palette`);
    }
    assert.match(style.textContent, /^:root:root\{/);
  });

  it('follows the OS colour scheme in system mode', () => {
    const stored = { mailflow_theme_mode: 'system', mailflow_theme_light: 'ink', mailflow_theme_dark: 'gruvbox' };
    assert.equal(runBoot(stored, { prefersDark: true }).attributes.get('data-mailflow-theme'), 'gruvbox');
    assert.equal(runBoot(stored, { prefersDark: false }).attributes.get('data-mailflow-theme'), 'ink');
  });

  it('migrates the legacy single theme key like the runtime does', () => {
    const boot = runBoot({ mailflow_theme: 'gruvbox' });
    assert.equal(boot.attributes.get('data-mailflow-theme'), 'gruvbox');
    assert.equal(boot.attributes.get('data-inboxora-surface'), 'dark');
  });

  it('falls back to the shipped defaults for unknown stored values', () => {
    const boot = runBoot({ mailflow_theme_mode: 'dark', mailflow_theme_dark: 'does_not_exist' });
    assert.equal(boot.attributes.get('data-mailflow-theme'), 'dark_ink');
  });

  it('applies the saved font set and the theme-paired retro font', () => {
    const saved = runBoot({ mailflow_font: 'editorial' });
    assert.equal(saved.styleProperties.get('--font-sans'), FONT_SETS.editorial.vars['--font-sans']);
    const retro = runBoot({ mailflow_theme_mode: 'light', mailflow_theme_light: 'winxp', mailflow_font: 'editorial' });
    assert.equal(retro.styleProperties.get('--font-sans'), FONT_SETS.winxp.vars['--font-sans']);
  });

  it('loads only the active font set stylesheets and preloads its latin faces', () => {
    const editorial = runBoot({ mailflow_font: 'editorial' });
    const sheets = editorial.links.filter(link => link.rel === 'stylesheet');
    assert.deepEqual(
      sheets.map(link => link.attributes.get('data-font-family')),
      ['Lato', 'Fira Code', 'Playfair Display', 'JetBrains Mono'],
    );
    assert.ok(sheets.every(link => /^\/fonts\/families\/[a-z0-9-]+\.css\?v=[0-9a-f]{8}$/.test(link.href)));
    const preloads = editorial.links.filter(link => link.rel === 'preload');
    assert.equal(preloads.length, 4);
    for (const link of preloads) {
      assert.equal(link.as, 'font');
      assert.equal(link.type, 'font/woff2');
      assert.equal(link.crossOrigin, 'anonymous');
      assert.match(link.href, /^\/fonts\/[a-z0-9]+\/[^/]+\.woff2$/);
    }
    // Families of another set are not requested at boot.
    const requested = editorial.links.map(link => link.href).join('\n');
    assert.ok(!requested.includes('/fonts/families/dm-sans.css'));
    assert.ok(!requested.includes('/fonts/families/fraunces.css'));
  });

  it('loads no bundled family for a system-font set beyond the chrome font', () => {
    const windowsXp = runBoot({ mailflow_theme_mode: 'light', mailflow_theme_light: 'winxp', mailflow_font: 'editorial' });
    const families = windowsXp.links
      .filter(link => link.rel === 'stylesheet')
      .map(link => link.attributes.get('data-font-family'));
    assert.deepEqual(families, ['JetBrains Mono']);
  });

  it('applies the saved layout and list width', () => {
    const boot = runBoot({ mailflow_layout: 'compact', mailflow_list_width: '480' });
    assert.equal(boot.styleProperties.get('--layout-row-py'), `${LAYOUTS.compact.rowPy}px`);
    assert.equal(boot.styleProperties.get('--layout-row-px'), `${LAYOUTS.compact.rowPx}px`);
    assert.equal(boot.styleProperties.get('--list-width'), '480px');
    const preset = runBoot({ mailflow_layout: 'wide' });
    assert.equal(preset.styleProperties.get('--list-width'), `${LAYOUTS.wide.listWidth}px`);
  });

  it('keeps the committed public script in sync with the generator', () => {
    const committed = readFileSync(new URL(`../../${APPEARANCE_BOOT_FILE}`, import.meta.url), 'utf8');
    assert.equal(committed, buildAppearanceBootScript(), 'run `npm run appearance:boot`');
  });

  it('is served revalidated instead of the immutable asset cache', () => {
    // It is not content-hashed and changes with the theme data, so both nginx
    // server blocks must keep it out of the 1-year immutable .js rule.
    const nginx = readFileSync(new URL('../../nginx.conf', import.meta.url), 'utf8');
    const exceptions = nginx.match(/location = \/appearance-boot\.js/g) ?? [];
    assert.equal(exceptions.length, 2, 'both nginx server blocks need the cache exception');
  });
});
