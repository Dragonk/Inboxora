import { afterEach, describe, expect, it, vi } from 'vitest';

// The level is read once at module load, so each case imports a fresh copy.
async function loadLogger(level?: string) {
  vi.resetModules();
  if (level === undefined) vi.stubEnv('LOG_LEVEL', undefined as unknown as string);
  else vi.stubEnv('LOG_LEVEL', level);
  return (await import('./logger.js')).logger;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('logger', () => {
  it('defaults to info: debug is suppressed, the rest carry their prefix', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logger = await loadLogger();

    logger.debug('hidden');
    logger.info('visible', 1);
    logger.warn('careful');
    logger.error('broken');

    expect(log.mock.calls).toEqual([['[info]', 'visible', 1]]);
    expect(warn).toHaveBeenCalledWith('[warn]', 'careful');
    expect(error).toHaveBeenCalledWith('[error]', 'broken');
  });

  it('honours a configured level, case-insensitively', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logger = await loadLogger('WARN');

    logger.info('hidden');
    logger.debug('hidden');
    logger.warn('visible');

    expect(log).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('[warn]', 'visible');
  });

  it('opens debug when it is the configured level', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const logger = await loadLogger('debug');

    logger.debug('detail');

    expect(log).toHaveBeenCalledWith('[debug]', 'detail');
  });

  it('falls back to info for an unknown level', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const logger = await loadLogger('verbose');

    logger.debug('hidden');
    logger.info('visible');

    expect(log.mock.calls).toEqual([['[info]', 'visible']]);
  });
});
