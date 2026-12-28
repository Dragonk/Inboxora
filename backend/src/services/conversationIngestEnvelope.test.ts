import { describe, expect, it } from 'vitest';
import { conversationPersistedFields, conversationRawHeaders } from './conversationIngestEnvelope.js';

describe('conversation ingest envelope', () => {
  it('preserves raw headers and provider thread fields without credentials', () => {
    const fields = conversationPersistedFields({
      headers: new Map([['Message-ID', '<m@x>'], ['References', '<p@x>']]),
      attributes: { emailId: 7n, threadId: 42n },
    }, { id: 'a1', imap_host: 'imap.gmail.com', email_address: 'me@example' });
    expect(fields.conversation_raw_headers).toContain('Message-ID: <m@x>');
    expect(fields.provider.providerThreadId).toBe('42');
    expect(JSON.stringify(fields)).not.toMatch(/password|token|secret/i);
  });

  it('includes delivery identities from case-insensitive Map headers', async () => {
    const { resolveOwnIdentityAddresses } = await import('./conversationIngestEnvelope.js');
    const db = { query: async () => ({ rows: [{ email_address: 'me@example', aliases: [] }] }) };
    await expect(resolveOwnIdentityAddresses(db, 'a1', {
      headers: new Map([['Delivered-To', 'catchall@example.com']]),
    })).resolves.toContain('catchall@example.com');
  });

  it('recognizes enabled catch-all domain addresses without granting arbitrary external domains', async () => {
    const { resolveOwnIdentityAddresses } = await import('./conversationIngestEnvelope.js');
    const db = { query: async () => ({ rows: [{ email_address: 'me@example', aliases: [], catch_all_domains: ['catch.example'], folder_mappings: { sent: 'Sent' } }] }) };
    await expect(resolveOwnIdentityAddresses(db, 'a1', {
      folder: 'Sent',
      from_email: 'Shop <shop@catch.example>',
      to_addresses: [{ email: 'support@catch.example' }, { email: 'outside@other.example' }],
      cc_addresses: JSON.stringify(['sales@catch.example']),
    })).resolves.toEqual(expect.arrayContaining(['shop@catch.example', 'support@catch.example', 'sales@catch.example']));
    const resolved = await resolveOwnIdentityAddresses(db, 'a1', {
      folder: 'INBOX',
      from_email: 'Shop <shop@catch.example>', to_addresses: [{ email: 'outside@other.example' }],
    });
    expect(resolved).not.toContain('outside@other.example');
    expect(resolved).not.toContain('shop@catch.example');
    const disabledDb = { query: async () => ({ rows: [{ email_address: 'me@example', aliases: [] }] }) };
    await expect(resolveOwnIdentityAddresses(disabledDb, 'a1', {
      from_email: 'shop@catch.example', to_addresses: ['support@catch.example'],
    })).resolves.toEqual(['me@example']);
  });

  it('does not let another mailbox on an enabled domain become an own identity', async () => {
    const { resolveOwnIdentityAddresses } = await import('./conversationIngestEnvelope.js');
    const db = { query: async () => ({ rows: [{ email_address: 'me@example.com', aliases: [], catch_all_domains: ['example.com'], folder_mappings: { sent: 'Sent' } }] }) };
    await expect(resolveOwnIdentityAddresses(db, 'a1', {
      folder: 'INBOX', from_email: 'colleague@example.com', to_addresses: ['me@example.com'],
    })).resolves.toEqual(expect.arrayContaining(['me@example.com']));
    await expect(resolveOwnIdentityAddresses(db, 'a1', {
      folder: 'INBOX', from_email: 'colleague@example.com', to_addresses: ['me@example.com'],
    })).resolves.not.toContain('colleague@example.com');
  });

  it('persists Outlook MIME threading headers from the parsed ingest shape', () => {
    const fields = conversationPersistedFields({
      parsedHeaders: { 'thread-index': 'abc', 'thread-topic': 'Topic' },
      headers: { 'Thread-Index': 'abc', 'Thread-Topic': 'Topic' },
    }, { id: 'a1', imap_host: 'outlook.office365.com' });
    expect(fields.conversation_thread_index).toBe('abc');
    expect(fields.conversation_thread_topic).toBe('Topic');
  });
});


describe('IMAP binary header storage (issue #16)', () => {
  const raw = 'Received: from mx.example.test\r\n'
    + '\tby inbox.example.test\r\nMessage-ID: <m@example.test>\r\n'
    + 'Subject: Zażółć gęślą jaźń\r\nX-Repeated: one\r\nX-Repeated: two\r\n';

  it('stores a real ImapFlow Buffer as RFC headers, not indexed decimal bytes', () => {
    const input = Buffer.from(raw, 'utf8');
    const stored = conversationRawHeaders({ headers: input });
    expect(stored).toBe(raw);
    expect(Buffer.byteLength(stored!)).toBe(input.byteLength);
  });

  it('decodes only the supplied Uint8Array view, not its entire backing buffer', () => {
    const input = Buffer.from(`prefix${raw}suffix`);
    const view = new Uint8Array(input.buffer, input.byteOffset + 6, Buffer.byteLength(raw));
    expect(conversationRawHeaders({ headers: view })).toBe(raw);
  });

  it('preserves raw strings, header folding, duplicate fields and Unicode', () => {
    expect(conversationRawHeaders({ headers: raw })).toBe(raw);
  });

  it('keeps empty and absent input semantics', () => {
    expect(conversationRawHeaders({ headers: Buffer.alloc(0) })).toBe('');
    expect(conversationRawHeaders({ headers: null })).toBeNull();
    expect(conversationRawHeaders(undefined)).toBeNull();
  });
});
