import { beforeEach, describe, expect, it, vi } from 'vitest';

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('./db.js', () => ({ query }));

import {
  getAccountAddresses,
  getOwnedAccount,
  getThreadKeysForMessageIdHeaders,
  getThreadKeysForMessageIds,
  getThreadKeysInFolders,
  listUserAccounts,
  loadOwnedMessage,
} from './mailAccess.js';

beforeEach(() => query.mockReset());

describe('ownership-scoped reads', () => {
  it('binds the user id to every user-entry read', async () => {
    query.mockResolvedValue({ rows: [] });
    await loadOwnedMessage('user-1', 'message-1');
    expect(query).toHaveBeenCalledWith(expect.stringContaining('a.user_id = $2'), ['message-1', 'user-1']);

    query.mockResolvedValue({ rows: [] });
    await getOwnedAccount('user-1', 'account-1');
    expect(query).toHaveBeenCalledWith(expect.stringContaining('user_id = $2'), ['account-1', 'user-1']);
  });

  it('returns the first row or null', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: 'm1' }] });
    await expect(loadOwnedMessage('user-1', 'm1')).resolves.toEqual({ id: 'm1' });
    query.mockResolvedValueOnce({ rows: [] });
    await expect(loadOwnedMessage('user-1', 'm2')).resolves.toBeNull();
  });

  it('lists the user accounts with the light column set', async () => {
    query.mockResolvedValue({ rows: [{ id: 'a1' }, { id: 'a2' }] });
    await expect(listUserAccounts('user-1')).resolves.toEqual([{ id: 'a1' }, { id: 'a2' }]);
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('WHERE user_id = $1');
    expect(sql).not.toContain('SELECT *');
    expect(params).toEqual(['user-1']);
  });

  it('collects the login address and every alias', async () => {
    query.mockResolvedValue({ rows: [{ addr: 'me@example.test' }, { addr: 'alias@example.test' }] });
    await expect(getAccountAddresses('account-1')).resolves.toEqual(['me@example.test', 'alias@example.test']);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('account_aliases'), ['account-1']);
  });
});

describe('account-scoped thread keys', () => {
  it('never queries for an empty input', async () => {
    await expect(getThreadKeysForMessageIds('account-1', [])).resolves.toEqual([]);
    await expect(getThreadKeysInFolders('account-1', [])).resolves.toEqual([]);
    await expect(getThreadKeysForMessageIdHeaders('account-1', [])).resolves.toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });

  it('scopes each query by the account and maps the thread keys', async () => {
    query.mockResolvedValue({ rows: [{ thread_key: 't1' }, { thread_key: 't2' }] });

    await expect(getThreadKeysForMessageIds('account-1', ['m1', 'm2'])).resolves.toEqual(['t1', 't2']);
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('account_id = $1 AND id = ANY'), ['account-1', ['m1', 'm2']]);

    await getThreadKeysInFolders('account-1', ['INBOX']);
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('folder = ANY'), ['account-1', ['INBOX']]);

    await getThreadKeysForMessageIdHeaders('account-1', ['<x@example.test>']);
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('message_id = ANY'), ['account-1', ['<x@example.test>']]);
  });
});
