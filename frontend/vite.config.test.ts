// Run with: node --import tsx --test vite.config.test.ts
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { describe, it } from 'node:test';
import viteConfig from './vite.config.ts';

type Alias = { find: RegExp; replacement: string };
type ConfigFactory = (env: { command: 'build' | 'serve'; mode: string }) => {
  resolve?: { alias?: Alias[] };
};

// defineConfig() returns the callback unchanged, so call it like Vite does.
const resolveConfig = viteConfig as unknown as ConfigFactory;

describe('vite config', () => {
  it('aliases react-router to its production entry in builds only', () => {
    const aliases = resolveConfig({ command: 'build', mode: 'production' }).resolve?.alias ?? [];
    const router = aliases.find(alias => alias.find.test('react-router'));
    const routerDom = aliases.find(alias => alias.find.test('react-router/dom'));
    assert.ok(router, 'react-router is aliased');
    assert.ok(routerDom, 'react-router/dom is aliased');
    assert.match(router.replacement, /react-router\/dist\/production\/index\.mjs$/);
    assert.match(routerDom.replacement, /react-router\/dist\/production\/dom-export\.mjs$/);
    assert.ok(existsSync(router.replacement), 'the aliased entry exists');
    assert.ok(existsSync(routerDom.replacement), 'the aliased dom entry exists');
    // The regexes must match the bare specifiers only, not subpaths like react-router/dom.
    assert.equal(router.find.test('react-router/dom'), false);
  });

  it('keeps the development entry (and its warnings) for the dev server', () => {
    const aliases = resolveConfig({ command: 'serve', mode: 'development' }).resolve?.alias ?? [];
    assert.deepEqual(aliases, []);
  });
});
