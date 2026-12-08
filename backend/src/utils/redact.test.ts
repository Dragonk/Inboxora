import { describe, expect, it } from 'vitest';
import { redactEmail } from './redact.js';

describe('redactEmail', () => {
  it('keeps the first character and the domain so an account stays identifiable', () => {
    expect(redactEmail('jan@example.test')).toBe('j***@example.test');
    expect(redactEmail('a@b.c')).toBe('a***@b.c');
  });

  it('never returns more of the local part than its first character', () => {
    const redacted = redactEmail('very.secret.name@example.test');
    expect(redacted).not.toContain('very.secret');
    expect(redacted.endsWith('@example.test')).toBe(true);
  });

  it('falls back to a placeholder for a value that is not an address', () => {
    expect(redactEmail('not-an-email')).toBe('[email]');
    expect(redactEmail('')).toBe('[email]');
    expect(redactEmail(undefined as unknown as string)).toBe('[email]');
  });
});
