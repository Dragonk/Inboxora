import { describe, expect, it, vi } from 'vitest';
import { bindVerifiedLegacyGraphMessage, bindVerifiedLegacyGraphMessages, resolveGraphMessageIdentity } from './graphLegacyMessageBindings.js';

describe('Graph legacy message bindings', () => {
  it('uses a verified alias only for its exact account and connection', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ canonical_message_id: 'native-1', provider_message_id: 'graph-1', status: 'bound' }] });
    await expect(resolveGraphMessageIdentity({ query }, {
      messageId: 'legacy-1', accountId: 'account-1', connectionId: 'connection-1', directProviderMessageId: null,
    })).resolves.toEqual({ kind: 'resolved', canonicalMessageId: 'native-1', providerMessageId: 'graph-1' });
    expect(String(query.mock.calls[0]?.[0])).toContain('b.account_id = $2 AND b.connection_id = $3');
  });

  it('does not turn a missing or ambiguous alias into a Graph id', async () => {
    await expect(resolveGraphMessageIdentity({ query: vi.fn().mockResolvedValue({ rows: [] }) }, {
      messageId: 'legacy-1', accountId: 'account-1', connectionId: 'connection-1', directProviderMessageId: null,
    })).resolves.toEqual({ kind: 'identity_missing' });
    await expect(resolveGraphMessageIdentity({ query: vi.fn() }, {
      messageId: 'legacy-1', accountId: 'account-1', connectionId: null, directProviderMessageId: null,
    })).resolves.toEqual({ kind: 'account_connection_missing' });
  });

  it('binds only one candidate corroborated by RFC id, sender and date', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ id: 'legacy-1' }] })
      .mockResolvedValueOnce({ rows: [{ legacy_message_id: 'legacy-1' }] });
    await expect(bindVerifiedLegacyGraphMessage({ query }, {
      accountId: 'account-1', connectionId: 'connection-1', canonicalMessageId: 'native-1', providerMessageId: 'graph-1',
      rfcMessageId: '<x@example.test>', fromEmail: 'sender@example.test', date: '2026-09-23T09:00:00Z',
    })).resolves.toBe('bound');
    expect(String(query.mock.calls[0]?.[0])).toContain('m.from_email IS NOT DISTINCT FROM $3');
    expect(String(query.mock.calls[0]?.[0])).toContain('m.date IS NOT DISTINCT FROM $4::timestamptz');
  });

  it('fails closed for duplicate or absent RFC candidates', async () => {
    const ambiguous = vi.fn().mockResolvedValue({ rows: [{ id: 'legacy-1' }, { id: 'legacy-2' }] });
    await expect(bindVerifiedLegacyGraphMessage({ query: ambiguous }, {
      accountId: 'account-1', connectionId: 'connection-1', canonicalMessageId: 'native-1', providerMessageId: 'graph-1',
      rfcMessageId: '<x@example.test>', fromEmail: 'sender@example.test', date: '2026-09-23T09:00:00Z',
    })).resolves.toBe('ambiguous');
    await expect(bindVerifiedLegacyGraphMessage({ query: vi.fn() }, {
      accountId: 'account-1', connectionId: 'connection-1', canonicalMessageId: 'native-1', providerMessageId: 'graph-1',
      rfcMessageId: null, fromEmail: 'sender@example.test', date: '2026-09-23T09:00:00Z',
    })).resolves.toBe('none');
  });

  it('reads the page candidates once and keeps the binding writes in page order', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [
        { canonical_message_id: 'native-1', legacy_message_id: 'legacy-1' },
        { canonical_message_id: 'native-2', legacy_message_id: 'legacy-2' },
      ] })
      .mockResolvedValueOnce({ rows: [{ legacy_message_id: 'legacy-1' }] })
      .mockResolvedValueOnce({ rows: [{ legacy_message_id: 'legacy-2' }] });
    await bindVerifiedLegacyGraphMessages({ query }, {
      accountId: 'account-1', connectionId: 'connection-1', folderPath: 'INBOX',
      messages: [
        { canonicalMessageId: 'native-1', providerMessageId: 'graph-1', rfcMessageId: '<a@example.test>', fromEmail: 'a@example.test', date: '2026-09-23T09:00:00Z' },
        { canonicalMessageId: 'native-2', providerMessageId: 'graph-2', rfcMessageId: '<b@example.test>', fromEmail: 'b@example.test', date: '2026-09-23T10:00:00Z' },
      ],
    });
    // One candidate join for the page, then one binding write per matched row.
    expect(query).toHaveBeenCalledTimes(3);
    expect(String(query.mock.calls[0]?.[0])).toContain('legacy.folder = $6');
    expect(query.mock.calls[0]?.[1]).toEqual([
      'account-1',
      ['native-1', 'native-2'],
      ['<a@example.test>', '<b@example.test>'],
      ['a@example.test', 'b@example.test'],
      ['2026-09-23T09:00:00Z', '2026-09-23T10:00:00Z'],
      'INBOX',
    ]);
  });
});
