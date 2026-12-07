import { beforeEach, describe, expect, it, vi } from 'vitest';

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('./db.js', () => ({ query }));

import { authLimiterConfig, reloadAuthSettings } from './authLimiter.js';

describe('reloadAuthSettings', () => {
  beforeEach(() => {
    query.mockReset();
    authLimiterConfig.maxRequests = 10;
    authLimiterConfig.windowMs = 15 * 60 * 1000;
  });

  it('applies a valid admin setting without a restart', async () => {
    query.mockResolvedValue({ rows: [{ key: 'auth_max_attempts', value: '4' }, { key: 'auth_window_minutes', value: '30' }] });

    await reloadAuthSettings();

    expect(authLimiterConfig).toEqual({ maxRequests: 4, windowMs: 30 * 60 * 1000 });
  });

  it('ignores out-of-range values and keeps the current limits', async () => {
    query.mockResolvedValue({ rows: [{ key: 'auth_max_attempts', value: '0' }, { key: 'auth_window_minutes', value: '9999' }] });

    await reloadAuthSettings();

    expect(authLimiterConfig).toEqual({ maxRequests: 10, windowMs: 15 * 60 * 1000 });
  });

  it('keeps serving with the current limits when the settings cannot be read', async () => {
    query.mockRejectedValue(new Error('database unavailable'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(reloadAuthSettings()).resolves.toBeUndefined();
      expect(authLimiterConfig).toEqual({ maxRequests: 10, windowMs: 15 * 60 * 1000 });
      expect(error).toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });
});
