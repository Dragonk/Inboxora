// Run with: node --import tsx --test src/App.routes.test.ts
//
// Source contract for the startup route boundaries. The lock screen must stay
// in the entry chunk: a lazy lock screen can be delayed or fail offline, which
// would leave a locked session showing the mail workspace. The mail workspace
// and login form are the heavy trees and stay split.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('./App.tsx', import.meta.url), 'utf8');

describe('App startup route boundaries', () => {
  it('keeps the lock screen eager and splits the mail workspace and login form', () => {
    assert.match(source, /^import LockScreen from '\.\/components\/LockScreen\.tsx';$/m);
    assert.doesNotMatch(source, /lazy\(\(\) => import\('\.\/components\/LockScreen\.tsx'\)\)/);
    assert.match(source, /const MailApp = lazy\(\(\) => import\('\.\/components\/MailApp\.tsx'\)\);/);
    assert.match(source, /const LoginPage = lazy\(\(\) => import\('\.\/components\/LoginPage\.tsx'\)\);/);
    assert.doesNotMatch(source, /^import MailApp from/m);
    assert.doesNotMatch(source, /^import LoginPage from/m);
  });

  it('replaces the mail workspace with the lock screen instead of overlaying it', () => {
    const route = source.match(/<Route path="\/\*" element=\{([^}]*)\}/)?.[1] ?? '';
    assert.match(route, /isLocked \? <LockScreen \/> : <McpLandingHome \/>/);
  });

  it('never defers the lock transition', () => {
    // A call, not the word: the lock comment explains why startTransition is avoided.
    assert.doesNotMatch(source, /startTransition\s*\(/);
  });

  it('wraps the routes in a Suspense boundary with a lightweight fallback', () => {
    assert.match(source, /<Suspense fallback=\{<RouteFallback \/>\}>/);
  });
});
