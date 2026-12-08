import { describe, expect, it } from 'vitest';
import { setTrustedRequestUser, trustedRequestUser } from './trustedRequestUser.js';

describe('trustedRequestUser', () => {
  it('returns the server-owned identity set on that request', () => {
    const request = {};
    setTrustedRequestUser(request, 'user-1');
    expect(trustedRequestUser(request)).toBe('user-1');
  });

  it('keeps requests independent of each other', () => {
    const first = {};
    const second = {};
    setTrustedRequestUser(first, 'user-1');
    expect(trustedRequestUser(second)).toBeUndefined();
    setTrustedRequestUser(second, 'user-2');
    expect(trustedRequestUser(first)).toBe('user-1');
    expect(trustedRequestUser(second)).toBe('user-2');
  });

  it('never derives the identity from request data such as headers', () => {
    const request = { headers: { 'x-user-id': 'attacker', authorization: 'Bearer attacker' }, body: { userId: 'attacker' } };
    expect(trustedRequestUser(request)).toBeUndefined();
  });

  it('lets a later set for the same request win', () => {
    const request = {};
    setTrustedRequestUser(request, 'user-1');
    setTrustedRequestUser(request, 'user-2');
    expect(trustedRequestUser(request)).toBe('user-2');
  });
});
