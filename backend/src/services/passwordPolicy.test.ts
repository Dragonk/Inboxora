import { describe, expect, it } from 'vitest';
import { MIN_PASSWORD_LENGTH, passwordPolicyError } from './passwordPolicy.js';

describe('password policy', () => {
  it('refuses a password below the shared minimum', () => {
    expect(passwordPolicyError('a'.repeat(MIN_PASSWORD_LENGTH - 1))).toBe(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
    expect(passwordPolicyError('')).not.toBeNull();
    expect(passwordPolicyError(undefined)).not.toBeNull();
  });

  it('accepts a password at the minimum and above', () => {
    expect(passwordPolicyError('a'.repeat(MIN_PASSWORD_LENGTH))).toBeNull();
    expect(passwordPolicyError('correct horse battery staple')).toBeNull();
  });
});
