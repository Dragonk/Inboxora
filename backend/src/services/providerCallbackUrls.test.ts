import { describe, expect, it } from 'vitest';
import { providerCallbackUrls, publicAppUrl } from './providerCallbackUrls.js';

const env = (overrides: Record<string, string | undefined>) => ({ NODE_ENV: 'production', APP_URL: 'https://mail.example.test', ...overrides }) as NodeJS.ProcessEnv;

describe('publicAppUrl', () => {
  it('keeps one canonical https origin without a trailing slash', () => {
    expect(publicAppUrl(env({ APP_URL: 'https://mail.example.test/' }))).toBe('https://mail.example.test');
    expect(publicAppUrl(env({ APP_URL: 'https://mail.example.test/inboxora' }))).toBe('https://mail.example.test/inboxora');
  });

  it('allows cleartext only for localhost outside production', () => {
    expect(publicAppUrl(env({ APP_URL: 'http://localhost:3000', NODE_ENV: 'development' }))).toBe('http://localhost:3000');
    expect(publicAppUrl(env({ APP_URL: 'http://127.0.0.1:3000', NODE_ENV: 'test' }))).toBe('http://127.0.0.1:3000');
    // Same address, but production must not advertise a cleartext callback.
    expect(publicAppUrl(env({ APP_URL: 'http://localhost:3000' }))).toBe('');
    expect(publicAppUrl(env({ APP_URL: 'http://mail.example.test', NODE_ENV: 'development' }))).toBe('');
  });

  it('refuses a URL with credentials, a query or a fragment', () => {
    for (const bad of ['https://user:pass@mail.example.test', 'https://mail.example.test/?x=1', 'https://mail.example.test/#top']) {
      expect(publicAppUrl(env({ APP_URL: bad }))).toBe('');
    }
  });

  it('returns empty for a missing or unparsable value', () => {
    expect(publicAppUrl(env({ APP_URL: undefined }))).toBe('');
    expect(publicAppUrl(env({ APP_URL: 'not a url' }))).toBe('');
  });
});

describe('providerCallbackUrls', () => {
  it('derives every callback and webhook from the one APP_URL', () => {
    expect(providerCallbackUrls(env({ APP_URL: 'https://mail.example.test' }))).toEqual({
      appUrl: 'https://mail.example.test',
      microsoftCallback: 'https://mail.example.test/oauth/microsoft/callback',
      googleCallback: 'https://mail.example.test/oauth/google/callback',
      legacyMicrosoftProviderCallback: 'https://mail.example.test/oauth/provider/microsoft/callback',
      microsoftWebhook: 'https://mail.example.test/api/provider-webhooks/microsoft',
      googleCalendarWebhook: 'https://mail.example.test/api/provider-webhooks/google-calendar',
      gmailWebhook: 'https://mail.example.test/api/provider-webhooks/gmail',
    });
  });

  it('never falls back to a historical redirect variable', () => {
    const urls = providerCallbackUrls(env({
      APP_URL: undefined,
      MS_REDIRECT_URI: 'https://legacy.example.test/oauth/microsoft/callback',
      GOOGLE_REDIRECT_URI: 'https://legacy.example.test/oauth/google/callback',
    }));
    expect(urls.appUrl).toBe('');
    expect(urls.microsoftCallback).toBe('');
    expect(urls.googleCallback).toBe('');
  });
});
