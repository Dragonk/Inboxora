import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Mock } from 'vitest';

vi.mock('imapflow', () => ({ ImapFlow: vi.fn() }));
vi.mock('./mailBodyPrefetch.js', () => ({ prefetchVisibleBodies: vi.fn(), readNativePrefetchBody: vi.fn() }));
import { prefetchVisibleBodies, readNativePrefetchBody } from './mailBodyPrefetch.js';
// These existing socket/flag unit cases isolate database lifecycle IO. The real
// tenant/generation fences are exercised by imapTransportGuard.integration and
// imapManager.nativeCutover rather than assuming an empty mocked DB is current.
vi.mock('./imapTransportGuard.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./imapTransportGuard.js')>();
  return {
    ...actual,
    assertCurrentImapAccount: vi.fn(async (account: import('./imapManager.js').EmailAccountRow) => actual.assertImapAccount(account)),
    readCurrentImapAccount: vi.fn(async (account: import('./imapManager.js').EmailAccountRow) => actual.isImapAccount(account) ? account : null),
  };
});
vi.mock('./db.js', () => {
  const query = vi.fn();
  return { query, withTransaction: vi.fn(async (callback: (client: { query: typeof query }) => Promise<unknown>) => callback({ query })) };
});
vi.mock('./mailFlagState.js', () => ({ deferMailFlagReadback: vi.fn(async () => {}), enqueueMailFlagIntent: vi.fn(async () => ({})) }));
import { deferMailFlagReadback, enqueueMailFlagIntent } from './mailFlagState.js';
vi.mock('./messageParser.js', () => ({ parseMessage: vi.fn(), buildSnippetFromHtml: vi.fn(), snippetFromBody: vi.fn(), decodeMimeWords: vi.fn(), detectBulkFromParsedHeaders: vi.fn(), parseRawHeaders: vi.fn(), enrichParsedMetadata: vi.fn((parsed) => parsed) }));
vi.mock('../routes/oauth.js', () => ({ refreshMicrosoftToken: vi.fn() }));
vi.mock('./emailSanitizer.js', () => ({ sanitizeEmail: vi.fn() }));
vi.mock('./encryption.js', () => ({ decrypt: vi.fn() }));
vi.mock('./aiProvider.js', () => ({ getAiStatus: vi.fn(), completeText: vi.fn() }));
vi.mock('./pushDispatcher.js', () => ({ dispatchMailNotification: vi.fn() }));
vi.mock('../utils/redact.js', () => ({ redactEmail: vi.fn() }));
vi.mock('./hostValidation.js', () => ({ resolveForConnection: vi.fn() }));
vi.mock('./connectionPolicy.js', () => ({ getConnectionPolicy: vi.fn() }));

import type { CollectedParts, EmailAccountRow } from './imapManager.js';
import { ImapManager, providerProfile, makeClientCfg, attachmentTransferEncoding, insertCopiedSibling, deleteMessageCopyRow, emitSectionsChanged, ensureMailbox, createKeyedSemaphore, isConnectionRefusal, connectCooldownMs, effectiveSyncIntervalMs, folderSyncDue, planModseqSync, connectStaggerFor, walkStructure, shouldFallbackToTextPart, persistInboundCalendarInvitationFromMessage, looksLikeTextPayload, parsePersistentCap, resolvePersistentCap, persistentEligible, shouldRetryIPv4, classifyMoveBySearch, evaluateFolderStatusChange, runWithSyncDeadline, decideReconcileSearch, planRelocateRepairFolders, planUidEpochRecoveryFolders, backfillCompleteKey, isBackfillMarkedComplete, uidEpochRecheckKey } from './imapManager.js';
import { parseInboundCalendarInvitation } from './inboundCalendarInvitation.js';
import { pluginRegistry } from '../plugins/registry.js';
import { EventEmitter } from 'node:events';
import { ImapFlow as __mock_ImapFlow } from 'imapflow';
import { query as __mock_query, withTransaction as __mock_withTransaction } from './db.js';
import { resolveForConnection as __mock_resolveForConnection } from './hostValidation.js';
import { getConnectionPolicy as __mock_getConnectionPolicy } from './connectionPolicy.js';
import { invalidateGtdConfigCache } from '../plugins/gtd/gtdConfig.js';
import { parseMessage as __mock_parseMessage } from './messageParser.js';
import { decrypt as __mock_decrypt } from './encryption.js';
import { dispatchMailNotification as __mock_dispatchMailNotification } from './pushDispatcher.js';
import { mockImapClient } from '../test/imapClient.js';
const fakeImapClient = () => mockImapClient(new EventEmitter());

// Cast mocked module exports so their vitest mock helpers type-check.
const ImapFlow = vi.mocked(__mock_ImapFlow);
const query = vi.mocked(__mock_query);
const withTransaction = vi.mocked(__mock_withTransaction);
const resolveForConnection = vi.mocked(__mock_resolveForConnection);
const getConnectionPolicy = vi.mocked(__mock_getConnectionPolicy);
const parseMessage = vi.mocked(__mock_parseMessage);
const decrypt = vi.mocked(__mock_decrypt);
const dispatchMailNotification = vi.mocked(__mock_dispatchMailNotification);

const account = (imap_host: string, oauth_provider: string | null = null) => ({ id: 'acct-1', user_id: 'user-1', email_address: 'a@example.com', imap_host, oauth_provider });

const resolved = { host: '127.0.0.1', servername: null };
const baseAccount = { id: 'acct-1', user_id: 'user-1', email_address: 'a@example.com', imap_host: '127.0.0.1', imap_port: 1143, imap_tls: true, imap_skip_tls_verify: false, auth_user: 'user', auth_pass: 'enc' };

// ── providerProfile — host detection ─────────────────────────────────────────

describe('providerProfile — host detection', () => {
  it.each([
    ['imap.gmail.com'],
    ['imap.googlemail.com'],
    ['smtp.gmail.com'],
  ])('detects google for %s', host => {
    expect(providerProfile(account(host)).pushesFlags).toBe(false);
    expect(providerProfile(account(host)).speculativeFetch).toBe(false);
    expect(providerProfile(account(host)).snippetIndex).toBe(false);
  });

  it.each([
    ['imap.mail.yahoo.com'],
    ['imap.ymail.com'],
    ['smtp.mail.yahoo.com'],
  ])('detects yahoo for %s', host => {
    expect(providerProfile(account(host)).speculativeFetch).toBe(false);
    expect(providerProfile(account(host)).pushesFlags).toBe(true);
    expect(providerProfile(account(host)).snippetIndex).toBe(true);
  });

  it.each([
    ['imap.mail.me.com'],
    ['imap.icloud.com'],
    ['imap.apple.com'],
  ])('detects apple for %s', host => {
    expect(providerProfile(account(host)).speculativeFetch).toBe(true);
    expect(providerProfile(account(host)).batchSize).toBe(200);
  });

  it.each([
    ['outlook.office365.com'],
    ['imap.hotmail.com'],
    ['imap.live.com'],
  ])('detects microsoft for %s', host => {
    expect(providerProfile(account(host)).speculativeFetch).toBe(true);
    expect(providerProfile(account(host)).pushesFlags).toBe(true);
  });

  it.each([
    ['imap.purelymail.com'],
    ['mail.purelymail.com'],
  ])('detects purelymail (IDLE-based profile) for %s', host => {
    const p = providerProfile(account(host));
    // IDLE-first with an aggressive keepalive: one long-lived IDLE connection pushes new
    // mail, re-issued every 4 min so it never goes deaf; the periodic tick is a light
    // backstop. Body work stays conservative (no snippet indexing / speculative fetch,
    // user body fetches bypass the pool) — see PROVIDERS.purelymail.
    expect(p.snippetIndex).toBe(false);
    expect(p.speculativeFetch).toBe(false);
    expect(p.preferFreshBodyFetch).toBe(true);
    expect(p.freshInboxSync).toBe(false);
    expect(p.autoBackfillExistingOnConnect).toBe(false);
    expect(p.usesIdle).toBe(true);
    expect(p.idleKeepaliveMs).toBe(4 * 60 * 1000);
    expect(p.pushesFlags).toBe(false);
    expect(p.maxSyncIntervalMs).toBe(120000);
    expect(p.flagPollEveryTicks).toBe(6);
    expect(p.prefetchNewBodies).toBe(true);
    expect(p.prefetchNewBodiesLimit).toBe(1);
  });

  it.each([
    ['imap.fastmail.com'],
    ['imap.protonmail.com'],
  ])('falls back to generic for unknown host %s', host => {
    const p = providerProfile(account(host));
    expect(p.speculativeFetch).toBe(true);
    expect(p.pushesFlags).toBe(true);
    expect(p.snippetIndex).toBe(true);
  });

  it.each([
    ['acme.com'],
    ['olive.com'],
    ['snapple.com'],
    ['webgmail.ru'],
  ])('does not false-positive on %s', host => {
    expect(providerProfile(account(host))).toBe(providerProfile(account('generic.example.com')));
  });
});

// ── providerProfile — oauth_provider detection ────────────────────────────────

describe('providerProfile — oauth_provider fallback', () => {
  it('detects microsoft via oauth_provider (only supported OAuth flow)', () => {
    expect(providerProfile(account('', 'microsoft')).pushesFlags).toBe(true);
  });

  it('does not detect google via oauth_provider alone — host-based only', () => {
    expect(providerProfile(account('', 'google'))).toBe(providerProfile(account('generic.example.com')));
  });
});

// ── providerProfile — skipFolderPatterns ─────────────────────────────────────

describe('providerProfile — skipFolderPatterns', () => {
  it('google skips All Mail, Starred, Important', () => {
    const { skipFolderPatterns } = providerProfile(account('imap.gmail.com'));
    expect(skipFolderPatterns.some(p => '[Gmail]/All Mail'.toLowerCase().includes(p))).toBe(true);
    expect(skipFolderPatterns.some(p => '[Gmail]/Starred'.toLowerCase().includes(p))).toBe(true);
    expect(skipFolderPatterns.some(p => '[Gmail]/Important'.toLowerCase().includes(p))).toBe(true);
  });

  it('yahoo has no skip patterns', () => {
    expect(providerProfile(account('imap.mail.yahoo.com')).skipFolderPatterns).toHaveLength(0);
  });

  it('generic has no skip patterns', () => {
    // Use a genuinely-unknown host — purelymail.com now routes to its own profile.
    expect(providerProfile(account('imap.fastmail.com')).skipFolderPatterns).toHaveLength(0);
  });
});

// ── providerProfile — robustness ──────────────────────────────────────────────

describe('providerProfile — robustness', () => {
  it('handles an omitted imap_host gracefully', () => {
    expect(() => providerProfile({ oauth_provider: null })).not.toThrow();
  });

  it('handles missing fields gracefully', () => {
    expect(() => providerProfile({})).not.toThrow();
  });

  it('is case-insensitive for host matching', () => {
    expect(providerProfile(account('IMAP.GMAIL.COM')).pushesFlags).toBe(false);
  });
});

describe('looksLikeTextPayload', () => {
  it.each([
    '<p>Dzie=C5=84 dobry</p>',
    '=3Cp=20class=3D"greeting"=3EDzie=\r\n=C5=84=3C/p=3E',
    '&lt;article&gt;treść wiadomości&lt;/article&gt;',
  ])('rejects literal HTML, quoted-printable HTML, and entity-encoded HTML: %s', payload => {
    expect(looksLikeTextPayload(Buffer.from(payload, 'ascii'))).toBe(true);
  });

  it('does not reject binary image data containing generic quoted-printable or header-like bytes', () => {
    const pngLikeBinary = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
      Buffer.from('\r\nContent-Type:image/png <img src="cid:logo">', 'ascii'),
    ]);
    expect(looksLikeTextPayload(pngLikeBinary)).toBe(false);
  });

  it('does not reject unknown binary data with incidental HTML-looking bytes', () => {
    const binaryWithHtml = Buffer.concat([
      Buffer.alloc(64, 0),
      Buffer.from('<p>incidental metadata</p>', 'ascii'),
      Buffer.alloc(64, 0xFF),
    ]);
    expect(looksLikeTextPayload(binaryWithHtml)).toBe(false);
  });

  it('still recognizes MIME headers only at a header line boundary', () => {
    expect(looksLikeTextPayload(Buffer.from('Content-Type: text/html\r\n\r\n<body>hello</body>', 'ascii'))).toBe(true);
    expect(looksLikeTextPayload(Buffer.from('binary payload Content-Transfer-Encoding: base64', 'ascii'))).toBe(false);
  });
});

// ── makeClientCfg — TLS enforcement ──────────────────────────────────────────

describe('makeClientCfg — TLS enforcement', () => {
  it('throws for plain-text IMAP when allowInsecureTls is false', () => {
    expect(() =>
      makeClientCfg({ ...baseAccount, imap_tls: false }, resolved, { policy: { allowInsecureTls: false } })
    ).toThrow(/plain-text IMAP/i);
  });

  it('throws for plain-text IMAP when policy is empty (default)', () => {
    expect(() =>
      makeClientCfg({ ...baseAccount, imap_tls: false }, resolved)
    ).toThrow(/plain-text IMAP/i);
  });

  it('does not throw for plain-text IMAP when allowInsecureTls is true', () => {
    expect(() =>
      makeClientCfg({ ...baseAccount, imap_tls: false }, resolved, { policy: { allowInsecureTls: true } })
    ).not.toThrow();
  });

  it('does not throw for TLS IMAP regardless of allowInsecureTls', () => {
    expect(() =>
      makeClientCfg({ ...baseAccount, imap_tls: true }, resolved, { policy: { allowInsecureTls: false } })
    ).not.toThrow();
    expect(() =>
      makeClientCfg({ ...baseAccount, imap_tls: true }, resolved, { policy: { allowInsecureTls: true } })
    ).not.toThrow();
  });

  it('uses Microsoft OAuth without decrypting its absent IMAP password', () => {
    decrypt.mockReset();
    decrypt.mockReturnValueOnce('oauth-access-token');

    const cfg = makeClientCfg({
      ...baseAccount,
      auth_pass: undefined,
      oauth_provider: 'microsoft',
      oauth_access_token: 'enc:v1:token',
    }, resolved);

    expect(cfg.auth).toEqual({ user: 'user', accessToken: 'oauth-access-token' });
    expect(decrypt).toHaveBeenCalledTimes(1);
    expect(decrypt).toHaveBeenCalledWith('enc:v1:token');
  });
});

describe('explicit IDLE configuration', () => {
  it('disables delayed auto-IDLE and keeps an explicit keepalive on persistent clients', () => {
    const cfg = makeClientCfg(baseAccount, resolved, { enableIdle: true, idleKeepaliveMs: 240000 });
    expect(cfg.disableAutoIdle).toBe(true);
    expect(cfg.maxIdleTime).toBe(240000);
  });

  it('starts IDLE immediately for a connected, non-idling account', async () => {
    const client = mockImapClient({ idling: false, idle: vi.fn().mockResolvedValue(true) });
    const mgr = {
      connections: new Map([['acct-idle', client]]),
      idleAttemptedAt: new Map<string, number>(),
      idleEnteredAt: new Map<string, number>(),
      idleInflights: new Map<string, Promise<void>>(),
      idleHealthWarned: new Set<string>(['acct-idle']),
    };
    const idleAccount = { id: 'acct-idle', user_id: 'user-1', email_address: 'a@example.com', imap_host: 'imap.example.com' };

    ImapManager.prototype._enterExplicitIdle.call(mgr, client, idleAccount);
    expect(mgr.idleInflights.has('acct-idle')).toBe(true);
    await Promise.resolve();
    expect(client.idle).toHaveBeenCalledTimes(1);
    expect(mgr.idleAttemptedAt.has('acct-idle')).toBe(true);
    expect(mgr.idleHealthWarned.has('acct-idle')).toBe(false);
  });

  it('does not issue a second IDLE command while one is already in flight', () => {
    const client = mockImapClient({ idling: false, idle: vi.fn() });
    const inflight = new Promise<void>(() => {});
    const mgr = {
      connections: new Map([['acct-idle', client]]),
      idleAttemptedAt: new Map<string, number>(),
      idleEnteredAt: new Map<string, number>(),
      idleInflights: new Map<string, Promise<void>>([['acct-idle', inflight]]),
      idleHealthWarned: new Set<string>(),
    };
    ImapManager.prototype._enterExplicitIdle.call(mgr, client, { id: 'acct-idle', user_id: 'user-1', imap_host: 'imap.example.com' });
    expect(client.idle).not.toHaveBeenCalled();
  });

  it('coalesces two concurrent _enterExplicitIdle calls into a single idle()', async () => {
    // The guard must be installed synchronously before the first idle()
    // resolves, otherwise two callers could both pass the client.idling check
    // and issue duplicate IDLE commands for one connection.
    const idle = vi.fn().mockImplementation(async function (this: { idling: boolean }) { this.idling = true; });
    const client = mockImapClient({ idling: false, idle });
    const mgr = {
      connections: new Map([['acct-idle', client]]),
      idleAttemptedAt: new Map<string, number>(),
      idleEnteredAt: new Map<string, number>(),
      idleInflights: new Map<string, Promise<void>>(),
      idleHealthWarned: new Set<string>(),
    };
    const idleAccount = { id: 'acct-idle', user_id: 'user-1', imap_host: 'imap.example.com' };

    ImapManager.prototype._enterExplicitIdle.call(mgr, client, idleAccount);
    ImapManager.prototype._enterExplicitIdle.call(mgr, client, idleAccount);

    await vi.waitFor(() => expect(mgr.idleInflights.has('acct-idle')).toBe(false), { timeout: 3000 });
    expect(idle).toHaveBeenCalledTimes(1);
  });

  it('records idleEnteredAt when the server acknowledges IDLE via exists', () => {
    const client = mockImapClient(new EventEmitter());
    client.idling = true;
    const mgr = {
      connections: new Map([['acct-idle', client]]),
      idleAttemptedAt: new Map<string, number>(),
      idleEnteredAt: new Map<string, number>(),
      idleInflights: new Map<string, Promise<void>>(),
      idleHealthWarned: new Set<string>(['acct-idle']),
      broadcast: vi.fn(),
      syncingAccounts: new Set<string>(),
      _pendingInboxSync: new Set<string>(),
      _syncTick: vi.fn().mockResolvedValue(undefined),
    };
    const idleAccount = { id: 'acct-idle', user_id: 'user-1', imap_host: 'imap.example.com' };
    ImapManager.prototype._attachIdleListeners.call(mgr, client, idleAccount);
    client.emit('exists', { count: 12, prevCount: 11 });
    expect(mgr.idleEnteredAt.has('acct-idle')).toBe(true);
    expect(mgr.idleHealthWarned.has('acct-idle')).toBe(false);
  });

  it('does not issue a second IDLE command while one is already in flight', () => {
    const client = mockImapClient({ idling: false, idle: vi.fn() });
    const inflight = new Promise<void>(() => {});
    const mgr = {
      connections: new Map([['acct-idle', client]]),
      idleAttemptedAt: new Map<string, number>(),
      idleEnteredAt: new Map<string, number>(),
      idleInflights: new Map<string, Promise<void>>([['acct-idle', inflight]]),
      idleHealthWarned: new Set<string>(),
    };
    ImapManager.prototype._enterExplicitIdle.call(mgr, client, { id: 'acct-idle', user_id: 'user-1', imap_host: 'imap.example.com' });
    expect(client.idle).not.toHaveBeenCalled();
  });

  it('records idleEnteredAt when the server acknowledges IDLE via exists', () => {
    const client = mockImapClient(new EventEmitter());
    client.idling = true;
    const mgr = {
      connections: new Map([['acct-idle', client]]),
      idleAttemptedAt: new Map<string, number>(),
      idleEnteredAt: new Map<string, number>(),
      idleInflights: new Map<string, Promise<void>>(),
      idleHealthWarned: new Set<string>(['acct-idle']),
      broadcast: vi.fn(),
      syncingAccounts: new Set<string>(),
      _pendingInboxSync: new Set<string>(),
      _syncTick: vi.fn().mockResolvedValue(undefined),
    };
    const idleAccount = { id: 'acct-idle', user_id: 'user-1', imap_host: 'imap.example.com' };
    ImapManager.prototype._attachIdleListeners.call(mgr, client, idleAccount);
    client.emit('exists', { count: 12, prevCount: 11 });
    expect(mgr.idleEnteredAt.has('acct-idle')).toBe(true);
    expect(mgr.idleHealthWarned.has('acct-idle')).toBe(false);
  });

  it('records idleEnteredAt from the bounded post-start check without any event', async () => {
    const client = mockImapClient({ idling: false, idle: vi.fn().mockImplementation(async function (this: { idling: boolean }) {
      this.idling = true;
    }) });
    const mgr = {
      connections: new Map([['acct-idle', client]]),
      idleAttemptedAt: new Map<string, number>(),
      idleEnteredAt: new Map<string, number>(),
      idleInflights: new Map<string, Promise<void>>(),
      idleHealthWarned: new Set<string>(['acct-idle']),
    };
    ImapManager.prototype._enterExplicitIdle.call(
      mgr, client, { id: 'acct-idle', user_id: 'user-1', imap_host: 'imap.example.com' },
    );
    await vi.waitFor(() => expect(mgr.idleEnteredAt.has('acct-idle')).toBe(true), { timeout: 3000 });
    expect(mgr.idleHealthWarned.has('acct-idle')).toBe(false);
  });

  it('does not mark entered when idle() rejects', async () => {
    const client = mockImapClient({ idling: false, idle: vi.fn().mockRejectedValue(new Error('IDLE refused')) });
    const mgr = {
      connections: new Map([['acct-idle', client]]),
      idleAttemptedAt: new Map<string, number>(),
      idleEnteredAt: new Map<string, number>(),
      idleInflights: new Map<string, Promise<void>>(),
      idleHealthWarned: new Set<string>(),
    };
    const events: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => { events.push(String(args[0])); };
    try {
      ImapManager.prototype._enterExplicitIdle.call(
        mgr, client, { id: 'acct-idle', user_id: 'user-1', imap_host: 'imap.example.com' },
      );
      expect(mgr.idleAttemptedAt.has('acct-idle')).toBe(true);
      await vi.waitFor(() => expect(mgr.idleInflights.has('acct-idle')).toBe(false), { timeout: 3000 });
      await new Promise(r => setTimeout(r, 1200));
      expect(mgr.idleEnteredAt.has('acct-idle')).toBe(false);
    } finally {
      console.warn = origWarn;
    }
  });
});

// ── makeClientCfg — rejectUnauthorized ───────────────────────────────────────

describe('makeClientCfg — rejectUnauthorized', () => {
  it('sets rejectUnauthorized true by default (no policy)', () => {
    const cfg = makeClientCfg(baseAccount, resolved);
    expect(cfg.tls.rejectUnauthorized).toBe(true);
  });

  it('sets rejectUnauthorized true when allowInsecureTls is false even if skip_tls_verify is set', () => {
    const cfg = makeClientCfg(
      { ...baseAccount, imap_skip_tls_verify: true },
      resolved,
      { policy: { allowInsecureTls: false } }
    );
    expect(cfg.tls.rejectUnauthorized).toBe(true);
  });

  it('sets rejectUnauthorized false when allowInsecureTls is true and imap_skip_tls_verify is true', () => {
    const cfg = makeClientCfg(
      { ...baseAccount, imap_skip_tls_verify: true },
      resolved,
      { policy: { allowInsecureTls: true } }
    );
    expect(cfg.tls.rejectUnauthorized).toBe(false);
  });

  it('sets rejectUnauthorized true when allowInsecureTls is true but imap_skip_tls_verify is false', () => {
    const cfg = makeClientCfg(
      { ...baseAccount, imap_skip_tls_verify: false },
      resolved,
      { policy: { allowInsecureTls: true } }
    );
    expect(cfg.tls.rejectUnauthorized).toBe(true);
  });

  it('sets servername from resolved when present', () => {
    const cfg = makeClientCfg(baseAccount, { host: '142.250.80.46', servername: 'imap.gmail.com' });
    expect(cfg.tls.servername).toBe('imap.gmail.com');
  });

  it('does not set servername when resolved.servername is null', () => {
    const cfg = makeClientCfg(baseAccount, resolved);
    expect(cfg.tls.servername).toBeUndefined();
  });

  it('uses the original hostname with a pinned multi-address lookup', () => {
    const lookup = vi.fn();
    const cfg = makeClientCfg(baseAccount, {
      host: '203.0.113.1',
      servername: 'imap.example.com',
      addresses: ['203.0.113.1', '203.0.113.2'],
      lookup,
    });
    expect(cfg.host).toBe('imap.example.com');
    expect(cfg.tls.lookup).toBe(lookup);
    expect(cfg.tls.autoSelectFamily).toBe(true);
    expect(cfg.tls.autoSelectFamilyAttemptTimeout).toBe(1000);
  });
});

// ── copyMessage DB side — insertCopiedSibling ────────────────────────────────
// The IMAP COPY itself runs through withFreshClient (not unit-testable without a
// live pool), so the destination-sibling INSERT is extracted here and tested with
// the UID a UIDPLUS copyuid map would yield — same seam as gtdRelocateGuard in 1a.

/** The recorded query containing the fragment; fails loudly when it never ran. */
const findCall = (frag: string) => {
  const call = query.mock.calls.find((args: unknown[]) => String(args[0]).includes(frag));
  if (!call) throw new Error(`no query containing ${frag}`);
  return call;
};
const countAdjusts = () => query.mock.calls.filter(([sql]) => sql.includes('UPDATE folders'));

describe('insertCopiedSibling', () => {
  beforeEach(() => query.mockReset());

  it('inserts the destination sibling from the source row with the copied UID', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: 'row-new', is_read: true }] });
    query.mockResolvedValue({ rows: [] });

    await insertCopiedSibling('acct-1', 100, 'INBOX', 'Todo', 5001);

    const ins = findCall('INSERT INTO messages');
    expect(ins).toBeTruthy();
    // Content columns come from the source row; only uid ($4) and folder ($5) change.
    expect(ins[0]).toContain('FROM messages');
    expect(ins[0]).toContain('WHERE account_id = $1 AND folder = $2 AND uid = $3');
    // Idempotent against the next destination-folder sync.
    expect(ins[0]).toContain('ON CONFLICT (account_id, uid, folder) DO NOTHING');
    expect(ins[1]).toEqual(['acct-1', 'INBOX', 100, 5001, 'Todo']);
    // delivery_addresses is copied verbatim from the source row, same as list_unsubscribe.
    expect(ins[0]).toContain('delivery_addresses');
  });

  it('increments destination unread only when the copied message is unread', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: 'row-new', is_read: false }] });
    query.mockResolvedValue({ rows: [] });
    await insertCopiedSibling('acct-1', 100, 'INBOX', 'Todo', 5001);
    // total +1, unread +1 for an unread copy.
    expect(countAdjusts()[0][1]).toEqual([1, 1, 'acct-1', 'Todo']);
  });

  it('counts total but not unread for a read copy', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: 'row-new', is_read: true }] });
    query.mockResolvedValue({ rows: [] });
    await insertCopiedSibling('acct-1', 100, 'INBOX', 'Todo', 5001);
    expect(countAdjusts()[0][1]).toEqual([1, 0, 'acct-1', 'Todo']);
  });

  it('adjusts no counts when a prior sync already inserted the sibling (ON CONFLICT hit)', async () => {
    query.mockResolvedValueOnce({ rows: [] }); // DO NOTHING → no RETURNING row
    await insertCopiedSibling('acct-1', 100, 'INBOX', 'Todo', 5001);
    expect(countAdjusts()).toHaveLength(0);
  });

  it('uses the shared projection for CE metadata on partial Sent/repair envelopes', async () => {
    // The projection moved to `conversationRowIngest.ts` so the Graph adapter can call
    // it without importing the mail manager; the merge it pins is unchanged, so the
    // assertion follows the code rather than being deleted with it. The second
    // assertion is what makes the move safe: the mail manager must still *call* the
    // shared function instead of having grown a second copy.
    const sourceText = await import('node:fs').then(({ readFileSync }) => readFileSync(new URL('./conversationRowIngest.ts', import.meta.url), 'utf8'));
    expect(sourceText).toContain('const persistenceMessage = { ...result.rows[0], ...raw };');
    const managerText = await import('node:fs').then(({ readFileSync }) => readFileSync(new URL('./imapManager.ts', import.meta.url), 'utf8'));
    expect(managerText).toContain("import { persistConversationCopyForRow } from './conversationRowIngest.js';");
  });
});

// ── removeMessageCopy DB side — deleteMessageCopyRow ─────────────────────────

describe('deleteMessageCopyRow', () => {
  beforeEach(() => query.mockReset());

  it('deletes exactly one folder copy, scoped by (account_id, uid, folder)', async () => {
    query.mockResolvedValueOnce({ rows: [{ is_read: true }] });
    query.mockResolvedValue({ rows: [] });

    await deleteMessageCopyRow('acct-1', 100, 'Todo');

    const del = findCall('DELETE FROM messages');
    expect(del[0]).toContain('WHERE account_id = $1 AND uid = $2 AND folder = $3');
    // Never keyed on message_id — sibling rows in other folders are left intact.
    expect(del[0]).not.toContain('message_id');
    expect(del[1]).toEqual(['acct-1', 100, 'Todo']);
  });

  it('decrements the folder count, dropping unread only if the removed copy was unread', async () => {
    query.mockResolvedValueOnce({ rows: [{ is_read: false }] });
    query.mockResolvedValue({ rows: [] });
    await deleteMessageCopyRow('acct-1', 100, 'Todo');
    expect(countAdjusts()[0][1]).toEqual([-1, -1, 'acct-1', 'Todo']);
  });

  it('adjusts no counts when the row was already gone', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    await deleteMessageCopyRow('acct-1', 100, 'Todo');
    expect(countAdjusts()).toHaveLength(0);
  });
});


// ── ensureMailbox — provider-correct folder creation ─────────────────────────
// The namespace matrix (no-prefix + '/', 'INBOX.' + '.') is resolved INSIDE imapflow's
// normalizePath, which runs on mailboxCreate. So the unit here mocks mailboxCreate and
// asserts (a) we hand imapflow an ARRAY split on '/' — letting it join with the server
// delimiter and prepend the namespace prefix rather than us hand-joining — and (b) we
// surface imapflow's reported real path + created flag, treating already-exists (both the
// { created:false } return and a thrown "already exists") as success-not-created.

describe('ensureMailbox — namespace + already-exists matrix', () => {
  const clientReturning = (result: unknown) => mockImapClient({ mailboxCreate: vi.fn().mockResolvedValue(result) });
  const clientThrowing = (err: unknown) => mockImapClient({ mailboxCreate: vi.fn().mockRejectedValue(err) });

  it('flat server (no prefix, "/" delimiter): passes ["Todo"], surfaces the flat path as created', async () => {
    const client = clientReturning({ path: 'Todo', created: true });
    const res = await ensureMailbox(client, 'Todo');
    expect(client.mailboxCreate).toHaveBeenCalledWith(['Todo']);
    expect(res).toEqual({ path: 'Todo', created: true });
  });

  it('prefixed server ("INBOX." + "."): imapflow prefixes the array, we surface the real INBOX.Todo path', async () => {
    // imapflow's normalizePath turns ['Todo'] into 'INBOX.Todo' on a prefixed namespace
    // and returns it — we must report that, not the bare requested name.
    const client = clientReturning({ path: 'INBOX.Todo', created: true });
    const res = await ensureMailbox(client, 'Todo');
    expect(client.mailboxCreate).toHaveBeenCalledWith(['Todo']);
    expect(res).toEqual({ path: 'INBOX.Todo', created: true });
  });

  it('splits a nested name on "/" so imapflow joins with the server delimiter', async () => {
    const client = clientReturning({ path: 'INBOX.Work.Todo', created: true });
    const res = await ensureMailbox(client, 'Work/Todo');
    expect(client.mailboxCreate).toHaveBeenCalledWith(['Work', 'Todo']);
    expect(res).toEqual({ path: 'INBOX.Work.Todo', created: true });
  });

  it('already-exists via imapflow ALREADYEXISTS return: created=false with the real path', async () => {
    // imapflow catches ALREADYEXISTS and returns { created:false } + the normalized path
    // (covers a case-insensitive server reporting an existing "todo" for a requested "Todo").
    const client = clientReturning({ path: 'INBOX.todo', created: false });
    const res = await ensureMailbox(client, 'Todo');
    expect(res).toEqual({ path: 'INBOX.todo', created: false });
  });

  it('already-exists via a thrown NO with serverResponseCode ALREADYEXISTS: treated as created=false', async () => {
    // Real imapflow shape (lib/tools.js enhanceCommandError + lib/imap-flow.js NO/BAD
    // handling): err.message is always the generic 'Command failed'; the server's text
    // lands in err.responseText and the RFC 5530 code in err.serverResponseCode.
    const client = clientThrowing(
      Object.assign(new Error('Command failed'), {
        responseText: 'Mailbox already exists',
        serverResponseCode: 'ALREADYEXISTS',
      })
    );
    const res = await ensureMailbox(client, 'Todo');
    expect(res).toEqual({ path: 'Todo', created: false });
  });

  it('already-exists via a thrown NO with only responseText (non-RFC5530 server): treated as created=false', async () => {
    const client = clientThrowing(
      Object.assign(new Error('Command failed'), { responseText: 'Mailbox already exists' })
    );
    const res = await ensureMailbox(client, 'Watch');
    expect(res).toEqual({ path: 'Watch', created: false });
  });

  it('re-throws an unrelated failure with a realistic responseText/serverResponseCode shape', async () => {
    const client = clientThrowing(
      Object.assign(new Error('Command failed'), {
        responseText: 'Quota exceeded',
        serverResponseCode: 'OVERQUOTA',
      })
    );
    await expect(ensureMailbox(client, 'Todo')).rejects.toThrow('Command failed');
  });

  it('re-throws an unrelated failure (e.g. over quota) rather than swallowing it', async () => {
    const client = clientThrowing(new Error('Over quota'));
    await expect(ensureMailbox(client, 'Todo')).rejects.toThrow('Over quota');
  });

  it('falls back to the requested name when imapflow returns no path', async () => {
    const client = clientReturning(undefined);
    const res = await ensureMailbox(client, 'Reference');
    expect(res).toEqual({ path: 'Reference', created: false });
  });
});

// ── ensureMailbox — case-insensitive casing resolution ────────────────────────
// On a case-insensitive server an existing "TODO" satisfies a "Todo" CREATE, but imapflow's
// already-exists result echoes the REQUESTED casing. Persisting that (planGtdFolderPersist)
// never case-matches the synced rows' folder value. With resolvePath set (only /folders/ensure,
// which persists), the already-exists branches resolve the real casing from the folder LIST;
// classify/snooze leave it off so they skip the extra round-trip.
describe('ensureMailbox — case-insensitive casing resolution', () => {
  it('ALREADYEXISTS return + resolvePath: resolves the server casing from LIST', async () => {
    const client = mockImapClient({
      mailboxCreate: vi.fn().mockResolvedValue({ path: 'Todo', created: false }),
      list: vi.fn().mockResolvedValue([{ path: 'INBOX' }, { path: 'TODO' }]),
    });
    const res = await ensureMailbox(client, 'Todo', { resolvePath: true });
    expect(res).toEqual({ path: 'TODO', created: false });
    expect(client.list).toHaveBeenCalledTimes(1);
  });

  it('plain-NO throw + resolvePath: resolves the casing from the bare requested name', async () => {
    const client = mockImapClient({
      mailboxCreate: vi.fn().mockRejectedValue(
        Object.assign(new Error('Command failed'), { responseText: 'Mailbox already exists' })
      ),
      list: vi.fn().mockResolvedValue([{ path: 'TODO' }]),
    });
    const res = await ensureMailbox(client, 'Todo', { resolvePath: true });
    expect(res).toEqual({ path: 'TODO', created: false });
  });

  it('does NOT list without resolvePath — the hot classify path skips the round-trip', async () => {
    const client = mockImapClient({
      mailboxCreate: vi.fn().mockResolvedValue({ path: 'Todo', created: false }),
      list: vi.fn().mockResolvedValue([{ path: 'TODO' }]),
    });
    const res = await ensureMailbox(client, 'Todo');
    expect(res).toEqual({ path: 'Todo', created: false });
    expect(client.list).not.toHaveBeenCalled();
  });

  it('falls back to the known path when the LIST has no case-insensitive match', async () => {
    const client = mockImapClient({
      mailboxCreate: vi.fn().mockResolvedValue({ path: 'Todo', created: false }),
      list: vi.fn().mockResolvedValue([{ path: 'Inbox' }, { path: 'Sent' }]),
    });
    expect(await ensureMailbox(client, 'Todo', { resolvePath: true })).toEqual({ path: 'Todo', created: false });
  });

  it('never throws when the LIST itself fails — falls back to the input path', async () => {
    const client = mockImapClient({
      mailboxCreate: vi.fn().mockResolvedValue({ path: 'Todo', created: false }),
      list: vi.fn().mockRejectedValue(new Error('LIST failed')),
    });
    expect(await ensureMailbox(client, 'Todo', { resolvePath: true })).toEqual({ path: 'Todo', created: false });
  });

  it('a freshly-created folder never triggers a lookup, even with resolvePath', async () => {
    const client = mockImapClient({
      mailboxCreate: vi.fn().mockResolvedValue({ path: 'INBOX.Todo', created: true }),
      list: vi.fn(),
    });
    expect(await ensureMailbox(client, 'Todo', { resolvePath: true })).toEqual({ path: 'INBOX.Todo', created: true });
    expect(client.list).not.toHaveBeenCalled();
  });
});

// ── ensureMailbox — flat-namespace hierarchy guard ────────────────────────────
// A server whose personal-namespace delimiter is null cannot represent nesting: imapflow would
// join ['Projects','Todo'] with '' into "ProjectsTodo". Guard nested paths loudly, but only when
// the namespace is KNOWN to be flat (an unfetched namespace is left to imapflow).
describe('ensureMailbox — flat-namespace hierarchy guard', () => {
  it('throws a clear error for a nested path when the namespace delimiter is null', async () => {
    const client = mockImapClient({ namespace: { prefix: '', delimiter: null }, mailboxCreate: vi.fn() });
    await expect(ensureMailbox(client, 'Projects/Todo')).rejects.toThrow(/hierarchy/i);
    expect(client.mailboxCreate).not.toHaveBeenCalled();
  });

  it('allows a single-segment name on a flat-namespace server', async () => {
    const client = mockImapClient({ namespace: { prefix: '', delimiter: null }, mailboxCreate: vi.fn().mockResolvedValue({ path: 'Todo', created: true }) });
    expect(await ensureMailbox(client, 'Todo')).toEqual({ path: 'Todo', created: true });
  });

  it('allows a nested path when the server advertises a hierarchy delimiter', async () => {
    const client = mockImapClient({ namespace: { prefix: 'INBOX.', delimiter: '.' }, mailboxCreate: vi.fn().mockResolvedValue({ path: 'INBOX.Work.Todo', created: true }) });
    const res = await ensureMailbox(client, 'Work/Todo');
    expect(client.mailboxCreate).toHaveBeenCalledWith(['Work', 'Todo']);
    expect(res).toEqual({ path: 'INBOX.Work.Todo', created: true });
  });

  it('does not guard a nested path when the namespace is unknown (bare client)', async () => {
    const client = mockImapClient({ mailboxCreate: vi.fn().mockResolvedValue({ path: 'INBOX.Work.Todo', created: true }) });
    expect(await ensureMailbox(client, 'Work/Todo')).toEqual({ path: 'INBOX.Work.Todo', created: true });
  });
});

// ── emitSectionsChanged — generic label-feed refresh dispatch ─────────────────
// Core's generic notify: an ordinary mail mutation (delete/purge/backfill/flag flip) changed
// the messages table outside a label plugin's tick, so core dispatches the `sectionsChanged`
// hook and each active plugin decides whether to broadcast its own refresh. The wrapper's only
// job is the cheap changedCount gate + the dispatch; the GTD-specific enabled-gate + broadcast
// live in the plugin handler (see plugins/gtd/hooks.test.js). Here we assert the dispatch
// contract by spying on the registry.
describe('emitSectionsChanged', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('dispatches the sectionsChanged hook with the mutation context when rows changed', async () => {
    const spy = vi.spyOn(pluginRegistry, 'runHook').mockResolvedValue([]);
    const mgr = { broadcast: vi.fn() };
    const account = { id: 'acct-sc-on', user_id: 'user-1' };
    await emitSectionsChanged(mgr, account, 4);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith('sectionsChanged', { mgr, account, changedCount: 4 });
  });

  it('never dispatches — no plugin work at all — when nothing changed', async () => {
    const spy = vi.spyOn(pluginRegistry, 'runHook').mockResolvedValue([]);
    await emitSectionsChanged({ broadcast: vi.fn() }, { id: 'acct-sc-zero', user_id: 'user-1' }, 0);
    expect(spy).not.toHaveBeenCalled();
  });
});

// ── _startPluginSyncTimers / _stopPluginSyncTimers — plugin background ticks ──
// The GTD label-folder tick is now a plugin-declared background task; core just arms/tears down
// a jittered timer per active plugin, keyed `${accountId}::${pluginId}`. These assert the generic
// scheduler: it honors sync.isActive, fires the tick, and tears down per-account independently.

describe('_startPluginSyncTimers / _stopPluginSyncTimers', () => {
  const makeMgr = () => { const m = Object.create(ImapManager.prototype); m.pluginSyncIntervals = new Map(); m.pluginFacade = { __facade: true }; return m; };
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(Math, 'random').mockReturnValue(0); });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it('arms a jittered first fire then a steady interval for an active plugin tick', async () => {
    const tick = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(pluginRegistry, 'list').mockReturnValue([
      { id: 'fake', name: 'Fake', version: '1.0.0', tier: 1, sync: { intervalMs: 1000, isActive: () => true, tick } },
    ]);
    const mgr = makeMgr();
    const account = { id: 'a1', user_id: 'u1', email_address: 'e@x' };
    await mgr._startPluginSyncTimers(account); // isActive is awaited before arming
    expect(tick).not.toHaveBeenCalled();     // still waiting on the (zeroed) jitter delay
    vi.advanceTimersByTime(1);               // jitter fires
    expect(tick).toHaveBeenCalledTimes(1);
    expect(tick).toHaveBeenCalledWith({ mgr: mgr.pluginFacade, account }); // facade, not the raw engine
    vi.advanceTimersByTime(1000);            // one steady interval later
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it('arms nothing for a plugin whose sync.isActive rejects the account', async () => {
    const tick = vi.fn();
    vi.spyOn(pluginRegistry, 'list').mockReturnValue([
      { id: 'gated', name: 'Gated', version: '1.0.0', tier: 1, sync: { intervalMs: 1000, isActive: (ctx) => ctx.account !== undefined && ctx.account.on === true, tick } },
    ]);
    const mgr = makeMgr();
    await mgr._startPluginSyncTimers({ id: 'a2', on: false });
    expect(mgr.pluginSyncIntervals.size).toBe(0);
    vi.advanceTimersByTime(5000);
    expect(tick).not.toHaveBeenCalled();
  });

  it('ignores a plugin with no sync descriptor', async () => {
    vi.spyOn(pluginRegistry, 'list').mockReturnValue([{ id: 'routeronly', name: 'Router only', version: '1.0.0', tier: 1 }]);
    const mgr = makeMgr();
    await mgr._startPluginSyncTimers({ id: 'a3' });
    expect(mgr.pluginSyncIntervals.size).toBe(0);
  });

  it('tears down only the given account\'s timers', async () => {
    const tick = vi.fn();
    vi.spyOn(pluginRegistry, 'list').mockReturnValue([
      { id: 'fake', name: 'Fake', version: '1.0.0', tier: 1, sync: { intervalMs: 1000, isActive: () => true, tick } },
    ]);
    const mgr = makeMgr();
    await mgr._startPluginSyncTimers({ id: 'a1', user_id: 'u1' });
    await mgr._startPluginSyncTimers({ id: 'a2', user_id: 'u1' });
    expect(mgr.pluginSyncIntervals.size).toBe(2);
    mgr._stopPluginSyncTimers('a1');
    expect(mgr.pluginSyncIntervals.has('a1::fake')).toBe(false);
    expect(mgr.pluginSyncIntervals.has('a2::fake')).toBe(true);
    expect(mgr.pluginSyncIntervals.size).toBe(1);
  });
});

// ── createKeyedSemaphore — per-host backfill concurrency cap ───────────────────

describe('createKeyedSemaphore', () => {
  it('runs up to `limit` holders per key concurrently', async () => {
    const sem = createKeyedSemaphore(2);
    await sem.acquire('h');
    await sem.acquire('h');
    expect(sem.activeCount('h')).toBe(2);
    expect(sem.waitingCount('h')).toBe(0);
  });

  it('queues acquirers beyond the limit until a release', async () => {
    const sem = createKeyedSemaphore(1);
    await sem.acquire('h');
    let entered = false;
    const p = sem.acquire('h').then(() => { entered = true; });
    await Promise.resolve();
    expect(sem.waitingCount('h')).toBe(1);
    expect(entered).toBe(false);
    sem.release('h');
    await p;
    expect(entered).toBe(true);
    expect(sem.waitingCount('h')).toBe(0);
    expect(sem.activeCount('h')).toBe(1);
  });

  it('hands slots to waiters in FIFO order', async () => {
    const sem = createKeyedSemaphore(1);
    await sem.acquire('h');
    const order: string[] = [];
    const a = sem.acquire('h').then(() => order.push('a'));
    const b = sem.acquire('h').then(() => order.push('b'));
    await Promise.resolve();
    sem.release('h');
    await a;
    sem.release('h');
    await b;
    expect(order).toEqual(['a', 'b']);
  });

  it('treats different keys independently', async () => {
    const sem = createKeyedSemaphore(1);
    await sem.acquire('h1');
    await sem.acquire('h2'); // different host — not blocked by h1 being full
    expect(sem.activeCount('h1')).toBe(1);
    expect(sem.activeCount('h2')).toBe(1);
  });

  it('cleans up the entry once fully released', async () => {
    const sem = createKeyedSemaphore(1);
    await sem.acquire('h');
    sem.release('h');
    expect(sem.activeCount('h')).toBe(0);
    expect(sem.waitingCount('h')).toBe(0);
  });

  it('release is a safe no-op for an unknown key', () => {
    const sem = createKeyedSemaphore(1);
    expect(() => sem.release('never-acquired')).not.toThrow();
  });
});

// ── connection-refusal cooldown ───────────────────────────────────────────────

describe('isConnectionRefusal', () => {
  it.each([
    'Connection not available',
    'Too many simultaneous connections',
    'Maximum number of connections exceeded',
    'Please try again later',
    'Account temporarily locked',
    'THROTTLED: too many requests',
    'rate limit exceeded',
    'Fresh sync connect timeout (30000ms)',
  ])('flags a refusal: %s', (msg) => {
    expect(isConnectionRefusal(msg)).toBe(true);
  });

  it.each([
    ['Invalid credentials'],
    ['Mailbox does not exist'],
    ['ECONNRESET'],
    // Mid-operation timeouts are NOT connection-limit signals — must stay retry-normal.
    ['Socket timeout'],
    ['Fresh sync wall-clock timeout (55000ms)'],
    [''],
    [null],
    [undefined],
  ])('does not flag a non-refusal: %s', (msg) => {
    expect(isConnectionRefusal(msg)).toBe(false);
  });
});

describe('parsePersistentCap', () => {
  it('parses a positive integer as the cap', () => {
    expect(parsePersistentCap('5')).toBe(5);
    expect(parsePersistentCap('1')).toBe(1);
  });
  it.each(['0', '-3', '', 'abc', null, undefined, ' '])('treats %s as unlimited', (raw) => {
    expect(parsePersistentCap(raw)).toBe(Infinity);
  });
});

describe('resolvePersistentCap', () => {
  it('is unlimited when neither env nor profile caps', () => {
    expect(resolvePersistentCap(Infinity, undefined)).toBe(Infinity);
  });
  it('uses whichever cap is set', () => {
    expect(resolvePersistentCap(Infinity, 4)).toBe(4);
    expect(resolvePersistentCap(6, undefined)).toBe(6);
  });
  it('takes the tighter of the two', () => {
    expect(resolvePersistentCap(10, 3)).toBe(3);
    expect(resolvePersistentCap(2, 8)).toBe(2);
  });
  it('ignores non-positive caps', () => {
    expect(resolvePersistentCap(0, 0)).toBe(Infinity);
  });
});

describe('persistentEligible', () => {
  const host = ['a', 'b', 'c', 'd']; // stable order (created_at, then id)
  it('is always eligible when the cap is unlimited or non-positive', () => {
    expect(persistentEligible(host, 'd', Infinity)).toBe(true);
    expect(persistentEligible(host, 'd', 0)).toBe(true);
  });
  it('keeps the first `cap` accounts persistent and demotes the rest', () => {
    expect(persistentEligible(host, 'a', 2)).toBe(true);
    expect(persistentEligible(host, 'b', 2)).toBe(true);
    expect(persistentEligible(host, 'c', 2)).toBe(false); // surplus → poll-only
    expect(persistentEligible(host, 'd', 2)).toBe(false);
  });
  it('fails safe to eligible for an account not in the host list', () => {
    expect(persistentEligible(host, 'zz', 2)).toBe(true);
  });
});

describe('shouldRetryIPv4', () => {
  const dual = ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'];
  it('retries IPv4-only on a timeout for a dual-stack host', () => {
    expect(shouldRetryIPv4('IMAP connect timeout (30000ms)', dual)).toBe(true);
    expect(shouldRetryIPv4('Reconnect timeout (40000ms)', dual)).toBe(true);
  });
  it('does not retry when the failure was not a timeout (auth/refusal/cert)', () => {
    expect(shouldRetryIPv4('Invalid credentials', dual)).toBe(false);
    expect(shouldRetryIPv4('Too many simultaneous connections', dual)).toBe(false);
    expect(shouldRetryIPv4('self signed certificate', dual)).toBe(false);
  });
  it('does not retry when the host is single-family (nothing to fall back to)', () => {
    expect(shouldRetryIPv4('connect timeout', ['93.184.216.34'])).toBe(false);            // v4-only
    expect(shouldRetryIPv4('connect timeout', ['2606:2800:220:1::1'])).toBe(false);       // v6-only
    expect(shouldRetryIPv4('connect timeout', [])).toBe(false);
    expect(shouldRetryIPv4('connect timeout', undefined)).toBe(false);
  });
  it('handles empty/nullish error messages', () => {
    expect(shouldRetryIPv4('', dual)).toBe(false);
    expect(shouldRetryIPv4(null, dual)).toBe(false);
  });
  it('does not retry when a provider refusal was seen during the attempt (#384)', () => {
    // A timeout on a dual-stack host would normally retry, but a refusal means back off instead.
    expect(shouldRetryIPv4('connect timeout', dual, true)).toBe(false);
    expect(shouldRetryIPv4('connect timeout', dual, false)).toBe(true);
  });
});

describe('connectCooldownMs', () => {
  it('grows exponentially from 30s and caps at 15 min', () => {
    expect(connectCooldownMs(1)).toBe(30_000);
    expect(connectCooldownMs(2)).toBe(60_000);
    expect(connectCooldownMs(3)).toBe(120_000);
    expect(connectCooldownMs(4)).toBe(240_000);
    expect(connectCooldownMs(5)).toBe(480_000);
    expect(connectCooldownMs(6)).toBe(900_000); // 960k clamped to the 15-min cap
    expect(connectCooldownMs(20)).toBe(900_000);
  });

  it('treats 0 / negative failures as at least one', () => {
    expect(connectCooldownMs(0)).toBe(30_000);
    expect(connectCooldownMs(-3)).toBe(30_000);
  });
});

// ── effectiveSyncIntervalMs — provider interval clamp ─────────────────────────

describe('effectiveSyncIntervalMs', () => {
  it('clamps to the provider cap when the requested interval is longer', () => {
    // PurelyMail uses IDLE for instant push; the periodic tick is only a ~2-min backstop cap.
    expect(effectiveSyncIntervalMs(account('imap.purelymail.com'), 300000)).toBe(120000);
  });

  it('leaves a faster-than-cap request untouched', () => {
    expect(effectiveSyncIntervalMs(account('imap.purelymail.com'), 5000)).toBe(5000);
  });

  it('passes the requested interval through for providers without a cap', () => {
    expect(effectiveSyncIntervalMs(account('imap.fastmail.com'), 60000)).toBe(60000);
    expect(effectiveSyncIntervalMs(account('imap.gmail.com'), 120000)).toBe(120000);
  });
});

// ── folderSyncDue — periodic folder-structure sync gate ──────────────────────

describe('folderSyncDue', () => {
  it('is due immediately when the account has never folder-synced', () => {
    expect(folderSyncDue(1800000, undefined, 5000000)).toBe(true);
  });

  it('is not due again within the interval', () => {
    expect(folderSyncDue(1800000, 5000000, 5000000 + 1799999)).toBe(false);
  });

  it('is due once the interval has elapsed', () => {
    expect(folderSyncDue(1800000, 5000000, 5000000 + 1800000)).toBe(true);
  });

  it('never fires when disabled (0 = never)', () => {
    expect(folderSyncDue(0, undefined, Number.MAX_SAFE_INTEGER)).toBe(false);
  });
});

// ── connectStaggerFor — initial connect pacing (#218) ─────────────────────────

describe('connectStaggerFor', () => {
  it('spaces a connection-sensitive provider (PurelyMail) wider than a lenient one (Gmail)', () => {
    const pm = providerProfile(account('imap.purelymail.com'));
    const gmail = providerProfile(account('imap.gmail.com'));
    expect(connectStaggerFor(pm, 1)).toBeGreaterThan(connectStaggerFor(gmail, 1));
  });

  it('widens the gap as account count grows, capped at 2x the base', () => {
    const pm = providerProfile(account('imap.purelymail.com'));
    expect(connectStaggerFor(pm, 100)).toBeGreaterThan(connectStaggerFor(pm, 1));
    expect(connectStaggerFor(pm, 100)).toBe(2400); // 1200 base x capped factor 2
  });

  it('defaults to a 200ms base for providers without an explicit stagger (Gmail)', () => {
    const gmail = providerProfile(account('imap.gmail.com'));
    expect(connectStaggerFor(gmail, 1)).toBe(208); // 200 x (1 + 1/25)
  });

  it('never drops below the base for an empty account list', () => {
    const pm = providerProfile(account('imap.purelymail.com'));
    expect(connectStaggerFor(pm, 0)).toBe(1200);
  });
});

// ── planModseqSync — CONDSTORE delta-sync strategy decision ────────────────────

describe('planModseqSync', () => {
  it('forces a full sync when the local cache is empty but a nonempty server has an equal modseq', () => {
    expect(planModseqSync({
      storedModseq: '100',
      serverModseq: '100',
      uidValidityChanged: false,
      maxKnownUid: 0,
      serverExists: 1,
    })).toBe('full');
  });

  it('forces a full sync when the local cache is empty and the server modseq advanced', () => {
    expect(planModseqSync({
      storedModseq: '100',
      serverModseq: '101',
      uidValidityChanged: false,
      maxKnownUid: 0,
      serverExists: 1,
    })).toBe('full');
  });

  it('leaves an empty local cache and empty server unchanged when the modseqs match', () => {
    expect(planModseqSync({
      storedModseq: '100',
      serverModseq: '100',
      uidValidityChanged: false,
      maxKnownUid: 0,
      serverExists: 0,
    })).toBe('unchanged');
  });

  it('retains the existing CONDSTORE plans when the local cache has a UID watermark', () => {
    const localState = { maxKnownUid: 50, serverExists: 50 };
    expect(planModseqSync({ ...localState, storedModseq: '100', serverModseq: '100', uidValidityChanged: false })).toBe('unchanged');
    expect(planModseqSync({ ...localState, storedModseq: '100', serverModseq: '101', uidValidityChanged: false })).toBe('delta');
    expect(planModseqSync({ ...localState, storedModseq: '100', serverModseq: '100', uidValidityChanged: true })).toBe('full');
    expect(planModseqSync({ ...localState, storedModseq: null, serverModseq: '100', uidValidityChanged: false })).toBe('full');
    expect(planModseqSync({ ...localState, storedModseq: '100', serverModseq: null, uidValidityChanged: false })).toBe('full');
  });

  it('falls back to full sync when there is no stored baseline (first sync / seed)', () => {
    expect(planModseqSync({ storedModseq: null, serverModseq: '42', uidValidityChanged: false })).toBe('full');
  });

  it('falls back to full sync when the server has no modseq (no CONDSTORE)', () => {
    expect(planModseqSync({ storedModseq: '42', serverModseq: null, uidValidityChanged: false })).toBe('full');
    expect(planModseqSync({ storedModseq: null, serverModseq: null, uidValidityChanged: false })).toBe('full');
  });

  it('forces full sync on a UIDVALIDITY change even when the modseqs happen to match', () => {
    // modseq is only comparable within a UIDVALIDITY epoch — a matching value across a
    // reset must NOT be treated as "nothing changed".
    expect(planModseqSync({ storedModseq: '100', serverModseq: '100', uidValidityChanged: true })).toBe('full');
    expect(planModseqSync({ storedModseq: '100', serverModseq: '200', uidValidityChanged: true })).toBe('full');
  });

  it('returns "unchanged" when the stored watermark equals the server modseq', () => {
    expect(planModseqSync({ storedModseq: '500', serverModseq: '500', uidValidityChanged: false })).toBe('unchanged');
  });

  it('returns "delta" when the server modseq has advanced', () => {
    expect(planModseqSync({ storedModseq: '500', serverModseq: '501', uidValidityChanged: false })).toBe('delta');
  });

  it('accepts BigInt and string interchangeably (ImapFlow yields BigInt, pg yields string)', () => {
    expect(planModseqSync({ storedModseq: '77', serverModseq: 77n, uidValidityChanged: false })).toBe('unchanged');
    expect(planModseqSync({ storedModseq: 77n, serverModseq: '78', uidValidityChanged: false })).toBe('delta');
  });

  it('compares in BigInt so values above 2^53 stay exact (a JS Number would collapse them)', () => {
    // 9007199254740993 and ...992 are indistinguishable as JS Numbers (both round to 2^53).
    const a = '9007199254740992';
    const b = '9007199254740993';
    expect(Number(a) === Number(b)).toBe(true);            // the trap we must avoid
    expect(planModseqSync({ storedModseq: a, serverModseq: b, uidValidityChanged: false })).toBe('delta');
    expect(planModseqSync({ storedModseq: b, serverModseq: b, uidValidityChanged: false })).toBe('unchanged');
  });
});

// ── syncMessages — empty-cache/modseq wiring ─────────────────────────────────

describe('syncMessages — empty local cache vs nonempty server (wiring)', () => {
  beforeEach(() => {
    query.mockReset();
    parseMessage.mockReset();
    ['acct-sync-empty-cache', 'acct-sync-watermark'].forEach(invalidateGtdConfigCache);
  });

  it('empty cache forces the full metadata scan', async () => {
    const account = {
      id: 'acct-sync-empty-cache',
      user_id: 'user-1',
      email_address: 'me@example.com',
      gtd_enabled: false,
      categorization_enabled: false,
      imap_host: 'imap.example.com',
    };
    const client = mockImapClient({
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      mailbox: { exists: 1, uidValidity: 100, highestModseq: 500n },
      fetch: vi.fn(async function* (_range: string, _options?: unknown, _third?: unknown) { yield { uid: 501 }; }),
    });
    query.mockImplementation((sql) => {
      if (sql.includes('SELECT uid_validity, highest_modseq FROM folders')) {
        return Promise.resolve({ rows: [{ uid_validity: 100, highest_modseq: '500' }] });
      }
      if (sql.includes('COUNT(*) FILTER (WHERE is_read = false)')) return Promise.resolve({ rows: [{ n: 0 }] });
      if (sql.includes('INSERT INTO folders')) return Promise.resolve({ rows: [] });
      if (sql.includes('COALESCE(MAX(uid), 0)')) return Promise.resolve({ rows: [{ max_uid: 0 }] });
      if (sql.includes('SELECT gtd_enabled, gtd_folders FROM email_accounts')) {
        return Promise.resolve({ rows: [{ gtd_enabled: false, gtd_folders: {} }] });
      }
      if (sql.includes("preferences->>'categorizationEnabled'")) return Promise.resolve({ rows: [{ val: false }] });
      if (sql.includes('INSERT INTO messages')) return Promise.resolve({ rows: [{ id: 'msg-1', is_new: true }] });
      if (sql.includes('UPDATE folders SET highest_modseq')) return Promise.resolve({ rows: [] });
      if (sql.includes('UPDATE email_accounts SET last_sync')) return Promise.resolve({ rows: [] });
      return Promise.resolve({ rows: [] });
    });
    parseMessage.mockResolvedValue({
      deliveryAddresses: [],
      attributes: { emailId: null, threadId: null },
      senderName: 'External',
      senderEmail: 'them@example.com',
      uid: 501,
      messageId: null,
      subject: 'Watch first message',
      fromName: 'External',
      fromEmail: 'them@example.com',
      to: [],
      cc: [],
      replyTo: [],
      inReplyTo: null,
      references: null,
      date: new Date('2026-07-17T10:00:00Z'),
      snippet: 'hi',
      isRead: true,
      isStarred: false,
      hasAttachments: false,
      flags: ['\\Seen'],
      isBulk: false,
      parsedHeaders: {},
    });

    const result = await ImapManager.prototype.syncMessages.call({}, account, client, 'Watch', 50, false, true);

    expect(client.fetch).toHaveBeenCalledTimes(1);
    expect(vi.mocked(client.fetch).mock.calls[0][0]).toBe('1:*');
    expect(vi.mocked(client.fetch).mock.calls[0][1]).toEqual(expect.objectContaining({
      envelope: true,
      bodyStructure: true,
      flags: true,
      uid: true,
    }));
    expect(vi.mocked(client.fetch).mock.calls[0][2]).toBeUndefined();
    const insertIndex = query.mock.calls.findIndex(([sql]) => sql.includes('INSERT INTO messages'));
    const modseqUpdateIndex = query.mock.calls.findIndex(([sql]) => sql.includes('UPDATE folders SET highest_modseq'));
    expect(insertIndex).toBeGreaterThanOrEqual(0);
    expect(modseqUpdateIndex).toBeGreaterThan(insertIndex);
    expect(result).toEqual(expect.objectContaining({ insertedCount: 1 }));
  });

  it('populated cache keeps the old UID-watermark behavior', async () => {
    const account = {
      id: 'acct-sync-watermark',
      user_id: 'user-1',
      email_address: 'me@example.com',
      gtd_enabled: false,
      categorization_enabled: false,
      imap_host: 'imap.example.com',
    };
    const client = mockImapClient({
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      mailbox: { exists: 50, uidValidity: 100, highestModseq: 500n },
      fetch: vi.fn(async function* () {}),
    });
    query.mockImplementation((sql) => {
      if (sql.includes('SELECT uid_validity, highest_modseq FROM folders')) {
        return Promise.resolve({ rows: [{ uid_validity: 100, highest_modseq: '500' }] });
      }
      if (sql.includes('COUNT(*) FILTER (WHERE is_read = false)')) return Promise.resolve({ rows: [{ n: 0 }] });
      if (sql.includes('INSERT INTO folders')) return Promise.resolve({ rows: [] });
      if (sql.includes('COALESCE(MAX(uid), 0)')) return Promise.resolve({ rows: [{ max_uid: 50 }] });
      if (sql.includes('SELECT gtd_enabled, gtd_folders FROM email_accounts')) {
        return Promise.resolve({ rows: [{ gtd_enabled: false, gtd_folders: {} }] });
      }
      if (sql.includes('UPDATE email_accounts SET last_sync')) return Promise.resolve({ rows: [] });
      return Promise.resolve({ rows: [] });
    });

    await ImapManager.prototype.syncMessages.call({}, account, client, 'Watch', 50, false, true);

    expect(client.fetch).toHaveBeenCalledTimes(1);
    expect(client.fetch).toHaveBeenCalledWith(
      '51:150',
      expect.objectContaining({ envelope: true, bodyStructure: true }),
      { uid: true }
    );
    expect(query.mock.calls.some(([sql]) => sql.includes('UPDATE folders SET highest_modseq'))).toBe(false);
  });

  it('recovers from a possible stale UID epoch without deleting the folder', async () => {
    const account = {
      id: 'acct-sync-stale-epoch',
      user_id: 'user-1',
      email_address: 'me@example.com',
      gtd_enabled: false,
      categorization_enabled: false,
      imap_host: 'imap.example.com',
    };
    const client = mockImapClient({
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      // UIDNEXT 10 is below the stored max UID 999. That can be an old epoch,
      // but it can also be a concurrent arrival, so it must never delete rows.
      mailbox: { exists: 5, uidValidity: 200, highestModseq: 700n, uidNext: 10 },
      fetch: vi.fn(async function* () {}),
    });
    query.mockImplementation((sql) => {
      if (sql.includes('SELECT uid_validity, highest_modseq FROM folders')) {
        return Promise.resolve({ rows: [{ uid_validity: null, highest_modseq: null }] });
      }
      if (sql.includes('COUNT(*) FILTER (WHERE is_read = false)')) return Promise.resolve({ rows: [{ n: 0 }] });
      if (sql.includes('INSERT INTO folders')) return Promise.resolve({ rows: [] });
      if (sql.includes('COALESCE(MAX(uid), 0)')) return Promise.resolve({ rows: [{ max_uid: 999 }] });
      if (sql.includes('SELECT gtd_enabled, gtd_folders FROM email_accounts')) {
        return Promise.resolve({ rows: [{ gtd_enabled: false, gtd_folders: {} }] });
      }
      if (sql.includes('UPDATE email_accounts SET last_sync')) return Promise.resolve({ rows: [] });
      return Promise.resolve({ rows: [] });
    });

    const queueBackfill = vi.fn();
    await ImapManager.prototype.syncMessages.call({ pluginFacade: undefined, _queueFolderBackfill: queueBackfill, _bumpFolderRecoveryGeneration: vi.fn() }, account, client, 'INBOX', 50, false, true);

    // Nothing is deleted: a folder-wide purge would also remove a concurrent
    // arrival and cascade its pending flag intents away.
    expect(query.mock.calls.some(([sql]) => String(sql).includes('DELETE FROM messages WHERE account_id = $1 AND folder = $2'))).toBe(false);
    // The watermark is not trusted: the full recent sequence scan runs...
    expect(client.fetch).toHaveBeenCalledWith('1:*', expect.anything());
    // ...and the historical gap is handed to one background backfill.
    expect(queueBackfill).toHaveBeenCalledWith(account, 'INBOX', { once: true, force: true });
  });

  it('hands a newly-inserted INBOX row to the inboxIngest hook when a plugin is active', async () => {
    // wire: an active inbox-ingest plugin makes syncMessages collect the new row's id and
    // dispatch runHook('inboxIngest', …). We spy the registry rather than register a real
    // plugin so the singleton stays clean for other suites.
    const hasActive = vi.spyOn(pluginRegistry, 'hasActiveAsync').mockImplementation(async (name) => name === 'inboxIngest');
    const runHook = vi.spyOn(pluginRegistry, 'runHook').mockResolvedValue([]);
    try {
      const account = {
        id: 'acct-ingest', user_id: 'user-1', email_address: 'me@example.com',
        gtd_enabled: true, categorization_enabled: false, imap_host: 'imap.example.com',
      };
      const client = mockImapClient({
        getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
        mailbox: { exists: 1, uidValidity: 100, highestModseq: 500n },
        fetch: vi.fn(async function* () { yield { uid: 501 }; }),
      });
      query.mockImplementation((sql) => {
        if (sql.includes('SELECT uid_validity, highest_modseq FROM folders')) {
          return Promise.resolve({ rows: [{ uid_validity: 100, highest_modseq: '500' }] });
        }
        if (sql.includes('COUNT(*) FILTER (WHERE is_read = false)')) return Promise.resolve({ rows: [{ n: 0 }] });
        if (sql.includes('INSERT INTO folders')) return Promise.resolve({ rows: [] });
        if (sql.includes('COALESCE(MAX(uid), 0)')) return Promise.resolve({ rows: [{ max_uid: 0 }] });
        if (sql.includes('SELECT gtd_enabled, gtd_folders FROM email_accounts')) {
          return Promise.resolve({ rows: [{ gtd_enabled: true, gtd_folders: {} }] });
        }
        if (sql.includes('INSERT INTO messages')) return Promise.resolve({ rows: [{ id: 'ingest-1', is_new: true }] });
        if (sql.includes('UPDATE folders SET highest_modseq')) return Promise.resolve({ rows: [] });
        if (sql.includes('UPDATE email_accounts SET last_sync')) return Promise.resolve({ rows: [] });
        return Promise.resolve({ rows: [] });
      });
      // Arrived already \Seen, so it never enters the unread notification list — it must still
      // reach inboxIngest via the read-inclusive candidate set.
      parseMessage.mockResolvedValue({
      deliveryAddresses: [],
      attributes: { emailId: null, threadId: null },
      senderName: 'External',
      senderEmail: 'them@example.com',
        uid: 501, messageId: '<in1@x>', subject: 'Reply', fromName: 'External', fromEmail: 'them@example.com',
        to: [], cc: [], replyTo: [], inReplyTo: null, references: null, date: new Date('2026-07-17T10:00:00Z'),
        snippet: 'hi', isRead: true, isStarred: false, hasAttachments: false, flags: ['\\Seen'], isBulk: false, parsedHeaders: {},
      });

      const mgr = { pluginFacade: { __facade: true } };
      await ImapManager.prototype.syncMessages.call(mgr, account, client, 'INBOX', 50, false, true);

      expect(hasActive).toHaveBeenCalledWith('inboxIngest', { account });
      // The hook receives the bounded facade, never the raw engine (`this`).
      expect(runHook).toHaveBeenCalledWith('inboxIngest', {
        mgr: mgr.pluginFacade, account, newInboxIds: ['ingest-1'], deletedIds: new Set(),
      });
    } finally {
      hasActive.mockRestore();
      runHook.mockRestore();
    }
  });

  it('does not dispatch inboxIngest when no ingest plugin is active', async () => {
    const hasActive = vi.spyOn(pluginRegistry, 'hasActiveAsync').mockResolvedValue(false);
    const runHook = vi.spyOn(pluginRegistry, 'runHook').mockResolvedValue([]);
    try {
      const account = {
        id: 'acct-no-ingest', user_id: 'user-1', email_address: 'me@example.com',
        gtd_enabled: false, categorization_enabled: false, imap_host: 'imap.example.com',
      };
      const client = mockImapClient({
        getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
        mailbox: { exists: 1, uidValidity: 100, highestModseq: 500n },
        fetch: vi.fn(async function* () { yield { uid: 501 }; }),
      });
      query.mockImplementation((sql) => {
        if (sql.includes('SELECT uid_validity, highest_modseq FROM folders')) return Promise.resolve({ rows: [{ uid_validity: 100, highest_modseq: '500' }] });
        if (sql.includes('COUNT(*) FILTER (WHERE is_read = false)')) return Promise.resolve({ rows: [{ n: 0 }] });
        if (sql.includes('COALESCE(MAX(uid), 0)')) return Promise.resolve({ rows: [{ max_uid: 0 }] });
        if (sql.includes('INSERT INTO messages')) return Promise.resolve({ rows: [{ id: 'x', is_new: true }] });
        return Promise.resolve({ rows: [] });
      });
      parseMessage.mockResolvedValue({
      deliveryAddresses: [],
      attributes: { emailId: null, threadId: null },
      senderName: 'External',
      senderEmail: 'them@example.com',
        uid: 501, messageId: '<in2@x>', subject: 'Reply', fromName: 'External', fromEmail: 'them@example.com',
        to: [], cc: [], replyTo: [], inReplyTo: null, references: null, date: new Date('2026-07-17T10:00:00Z'),
        snippet: 'hi', isRead: true, isStarred: false, hasAttachments: false, flags: ['\\Seen'], isBulk: false, parsedHeaders: {},
      });

      await ImapManager.prototype.syncMessages.call({}, account, client, 'INBOX', 50, false, true);
      expect(runHook).not.toHaveBeenCalledWith('inboxIngest', expect.anything());
    } finally {
      hasActive.mockRestore();
      runHook.mockRestore();
    }
  });
});

// ── syncMessages — batched page ingest (perf audit C13/C14) ─────────────────

describe('syncMessages — batched page ingest', () => {
  // Each entry is one transaction's statements in order. The mocked withTransaction
  // hands the page code a client whose query is recorded here, so transaction
  // boundaries are observable instead of inferred from a flat query log.
  const transactions: string[][] = [];
  const batchAccount = {
    id: 'acct-batch-ingest', user_id: 'user-1', email_address: 'me@example.com',
    gtd_enabled: false, categorization_enabled: false, imap_host: 'imap.example.com',
  };
  // Returned UID for every physical-copy insert; tests override individual rows.
  const persistedUids = new Set<string>();

  const parsedMessage = (uid: number, overrides: Record<string, unknown> = {}) => ({
    deliveryAddresses: [], attributes: { emailId: null, threadId: null },
    senderName: 'External', senderEmail: 'them@example.com',
    uid, messageId: `<m${uid}@x>`, subject: `Message ${uid}`, fromName: 'External', fromEmail: 'them@example.com',
    to: [], cc: [], replyTo: [], inReplyTo: null, references: null, date: new Date('2026-07-17T10:00:00Z'),
    snippet: 'hi', isRead: true, isStarred: false, hasAttachments: false, flags: ['\\Seen'], isBulk: false, parsedHeaders: {},
    ...overrides,
  });

  const installBaseQueryMock = (maxKnownUid: number, onInsert?: (uids: string[]) => { rows: Array<Record<string, unknown>> } | null) => {
    query.mockReset();
    query.mockImplementation((sql: string, params?: unknown[]) => {
      if (sql.includes('SELECT uid_validity, highest_modseq FROM folders')) return Promise.resolve({ rows: [{ uid_validity: 100, highest_modseq: '500' }] });
      if (sql.includes('COUNT(*) FILTER (WHERE is_read = false)')) return Promise.resolve({ rows: [{ n: 0 }] });
      if (sql.includes('INSERT INTO folders')) return Promise.resolve({ rows: [] });
      if (sql.includes('COALESCE(MAX(uid), 0)')) return Promise.resolve({ rows: [{ max_uid: maxKnownUid }] });
      if (sql.includes('SELECT gtd_enabled, gtd_folders FROM email_accounts')) return Promise.resolve({ rows: [{ gtd_enabled: false, gtd_folders: {} }] });
      if (sql.includes("preferences->>'categorizationEnabled'")) return Promise.resolve({ rows: [{ val: false }] });
      if (sql.includes('SELECT message_id, thread_id FROM messages')) return Promise.resolve({ rows: [] });
      if (sql.includes('UPDATE messages SET thread_id')) return Promise.resolve({ rows: [] });
      if (sql.includes('UPDATE folders SET highest_modseq')) return Promise.resolve({ rows: [] });
      if (sql.includes('UPDATE email_accounts SET last_sync')) return Promise.resolve({ rows: [] });
      if (sql.includes('SELECT id, (')) return Promise.resolve({ rows: [] });
      if (sql.includes('SELECT m.*, a.user_id')) return Promise.resolve({ rows: [] });
      if (sql.includes('INSERT INTO messages')) {
        const uids: string[] = [];
        for (let i = 1; i < (params?.length ?? 0); i += 29) uids.push(String(params![i]));
        const overridden = onInsert?.(uids);
        if (overridden) return Promise.resolve(overridden);
        for (const uid of uids) persistedUids.add(uid);
        return Promise.resolve({ rows: uids.map(uid => ({ id: `row-${uid}`, uid, is_new: true })) });
      }
      return Promise.resolve({ rows: [] });
    });
  };

  const batchClient = (uids: number[], mailbox: Record<string, unknown> = { exists: uids.length, uidNext: (uids.at(-1) ?? 0) + 1, uidValidity: 100, highestModseq: 500n }) =>
    mockImapClient({
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      mailbox,
      fetch: vi.fn(async function* (range: string, _fields?: unknown, options?: { changedSince?: bigint }) {
        if (options?.changedSince !== undefined) return; // delta flag scan: no flag changes
        if (range.startsWith('51') || range.startsWith('101')) for (const uid of uids) yield { uid };
      }),
    });

  beforeEach(() => {
    transactions.length = 0;
    persistedUids.clear();
    query.mockReset();
    parseMessage.mockReset();
    withTransaction.mockImplementation(async (callback: (client: never) => Promise<unknown>) => {
      const statements: string[] = [];
      transactions.push(statements);
      const client = {
        query: async (sql: string, params?: unknown[]) => {
          statements.push(sql);
          return query(sql, params);
        },
      };
      return callback(client as never);
    });
  });

  afterEach(() => {
    withTransaction.mockImplementation(async (callback: (client: never) => Promise<unknown>) => callback({ query } as never));
  });

  it('runs one transaction per FETCH page and projects conversations after it commits', async () => {
    installBaseQueryMock(50);
    parseMessage.mockImplementation(async message => parsedMessage(Number((message as { uid: number }).uid)) as never);
    const client = batchClient([51, 52, 53]);

    await ImapManager.prototype.syncMessages.call({}, batchAccount, client, 'Watch', 50, false, true);

    const pageTx = transactions.filter(tx => tx.some(sql => sql.includes('INSERT INTO messages')));
    expect(pageTx).toHaveLength(1);
    // The whole page went in as ONE multi-row upsert (29 params per row).
    const inserts = query.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO messages'));
    expect(inserts).toHaveLength(1);
    expect(inserts[0][1]).toHaveLength(3 * 29);
    // The flag observation is one statement for every UID of the page.
    const observations = pageTx[0].filter(sql => sql.includes('SELECT id, ('));
    expect(observations).toHaveLength(1);
    // Conversation projection opens its own transaction, strictly after the page one.
    const pageIndex = transactions.indexOf(pageTx[0]);
    const conversationIndexes = transactions
      .map((tx, index) => (tx.some(sql => sql.includes('SELECT m.*, a.user_id')) ? index : -1))
      .filter(index => index >= 0);
    expect(conversationIndexes).toHaveLength(3);
    expect(Math.min(...conversationIndexes)).toBeGreaterThan(pageIndex);
  });

  it('isolates a failing row with a SAVEPOINT instead of discarding the page', async () => {
    // Bulk statement fails on the bad row, then the per-row fallback isolates it.
    query.mockImplementation((sql: string, params?: unknown[]) => {
      if (sql.includes('INSERT INTO messages')) {
        const uids: string[] = [];
        for (let i = 1; i < (params?.length ?? 0); i += 29) uids.push(String(params![i]));
        if (uids.includes('52')) return Promise.reject(Object.assign(new Error('duplicate key value'), { code: '23505' }));
        for (const uid of uids) persistedUids.add(uid);
        return Promise.resolve({ rows: uids.map(uid => ({ id: `row-${uid}`, uid, is_new: true })) });
      }
      if (sql.includes('SELECT uid_validity, highest_modseq FROM folders')) return Promise.resolve({ rows: [{ uid_validity: 100, highest_modseq: '500' }] });
      if (sql.includes('COUNT(*) FILTER (WHERE is_read = false)')) return Promise.resolve({ rows: [{ n: 0 }] });
      if (sql.includes('COALESCE(MAX(uid), 0)')) return Promise.resolve({ rows: [{ max_uid: 50 }] });
      if (sql.includes("preferences->>'categorizationEnabled'")) return Promise.resolve({ rows: [{ val: false }] });
      return Promise.resolve({ rows: [] });
    });
    parseMessage.mockImplementation(async message => parsedMessage(Number((message as { uid: number }).uid)) as never);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = batchClient([51, 52, 53]);

    try {
      await ImapManager.prototype.syncMessages.call({}, batchAccount, client, 'Watch', 50, false, true);
    } finally {
      errors.mockRestore();
    }

    const statements = transactions.flat();
    expect(statements).toContain('SAVEPOINT imap_ingest_0');
    expect(statements).toContain('ROLLBACK TO SAVEPOINT imap_ingest_1');
    expect(statements).toContain('RELEASE SAVEPOINT imap_ingest_0');
    expect(statements).toContain('RELEASE SAVEPOINT imap_ingest_2');
    // The good rows survived the bad one; the failed row was never projected.
    expect([...persistedUids].sort()).toEqual(['51', '53']);
    const projected = query.mock.calls.filter(([sql]) => String(sql).includes('SELECT m.*, a.user_id'));
    expect(projected).toHaveLength(2);
  });

  it('bounds the new-mail FETCH to one page and jumps over a larger UID hole', async () => {
    installBaseQueryMock(50);
    parseMessage.mockResolvedValue(parsedMessage(51) as never);
    const ranges: string[] = [];
    const client = mockImapClient({
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      mailbox: { exists: 1, uidNext: 1000, uidValidity: 100, highestModseq: 500n },
      fetch: vi.fn(async function* (range: string, _fields?: unknown, options?: { changedSince?: bigint }) {
        // The delta flag scan passes changedSince; answer with one no-op flag row.
        if (options?.changedSince !== undefined) { yield { uid: 1, flags: new Set<string>() }; return; }
        ranges.push(range);
      }),
    });

    await ImapManager.prototype.syncMessages.call({}, batchAccount, client, 'Watch', 50, false, true);

    // Newest-page bound: maxKnown=50, limit 100, highest UID 999.
    expect(ranges[0]).toBe('51:150');
    // The first page sat entirely in a UID hole, so the newest page is fetched instead.
    expect(ranges[1]).toBe('900:999');
    expect(ranges.every(range => !range.endsWith(':*'))).toBe(true);
  });

  it('does not advance the UID watermark for a failed message', async () => {
    persistedUids.clear();
    query.mockImplementation((sql: string, _params?: unknown[]) => {
      if (sql.includes('INSERT INTO messages')) return Promise.reject(Object.assign(new Error('invalid byte sequence'), { code: '22021' }));
      if (sql.includes('SELECT uid_validity, highest_modseq FROM folders')) return Promise.resolve({ rows: [{ uid_validity: 100, highest_modseq: '500' }] });
      if (sql.includes('COUNT(*) FILTER (WHERE is_read = false)')) return Promise.resolve({ rows: [{ n: 0 }] });
      if (sql.includes('COALESCE(MAX(uid), 0)')) return Promise.resolve({ rows: [{ max_uid: 50 }] });
      if (sql.includes("preferences->>'categorizationEnabled'")) return Promise.resolve({ rows: [{ val: false }] });
      return Promise.resolve({ rows: [] });
    });
    parseMessage.mockResolvedValue(parsedMessage(51) as never);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = batchClient([51], { exists: 1, uidNext: 52, uidValidity: 100, highestModseq: 500n });

    try {
      await ImapManager.prototype.syncMessages.call({}, batchAccount, client, 'Watch', 50, false, true);
    } finally {
      errors.mockRestore();
    }

    // No row was persisted for the failed UID, so MAX(uid) cannot move past it.
    expect(persistedUids.size).toBe(0);
    expect(query.mock.calls.some(([sql]) => String(sql).includes('SELECT m.*, a.user_id'))).toBe(false);
  });
});

// ── runWithSyncDeadline ──────────────────────────────────────────────────────

describe('runWithSyncDeadline', () => {
  it('returns the work result before the deadline without touching the client', async () => {
    const close = vi.fn();
    await expect(runWithSyncDeadline(Promise.resolve('ok'), { close }, 1000)).resolves.toBe('ok');
    expect(close).not.toHaveBeenCalled();
  });

  it('closes the connection and waits for the abandoned work before rejecting', async () => {
    const order: string[] = [];
    let settle!: () => void;
    const work = new Promise<void>((_, reject) => {
      settle = () => { order.push('work settled'); reject(new Error('aborted')); };
    });
    const client = { close: vi.fn(() => { order.push('closed'); settle(); }) };

    await expect(runWithSyncDeadline(work, client, 5)).rejects.toThrow('Sync wall-clock timeout');
    expect(client.close).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['closed', 'work settled']);
  });

  it('stays bounded when the work ignores the close', async () => {
    const close = vi.fn();
    const started = Date.now();
    await expect(runWithSyncDeadline(new Promise<never>(() => {}), { close }, 5, 20))
      .rejects.toThrow('Sync wall-clock timeout');
    expect(close).toHaveBeenCalledTimes(1);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('syncMessages — physical copy identity', () => {
  it('inserts separate Sent and INBOX physical rows with the same Message-ID', async () => {
    const active = vi.spyOn(pluginRegistry, 'hasActiveAsync').mockResolvedValue(false);
    const account = {
      id: 'acct-physical-copies', user_id: 'user-1', email_address: 'me@example.com',
      gtd_enabled: false, categorization_enabled: false, imap_host: 'imap.example.com',
    };
    const makeClient = (uid: number) => mockImapClient({
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      mailbox: { exists: 1, uidValidity: 100, highestModseq: 500n },
      fetch: vi.fn(async function* () { yield { uid }; }),
    });
    try {
      query.mockReset();
      query.mockImplementation((sql) => {
        if (sql.includes('SELECT uid_validity, highest_modseq FROM folders')) return Promise.resolve({ rows: [{ uid_validity: 100, highest_modseq: '500' }] });
        if (sql.includes('COUNT(*) FILTER (WHERE is_read = false)')) return Promise.resolve({ rows: [{ n: 0 }] });
        if (sql.includes('COALESCE(MAX(uid), 0)')) return Promise.resolve({ rows: [{ max_uid: 0 }] });
        if (sql.includes('INSERT INTO messages')) return Promise.resolve({ rows: [{ id: `copy-${query.mock.calls.length}`, is_new: true }] });
        return Promise.resolve({ rows: [] });
      });
      parseMessage.mockImplementation(async (message) => ({
        deliveryAddresses: [], attributes: { emailId: null, threadId: null }, senderName: 'Me', senderEmail: 'me@example.com',
        uid: Number(message.uid), messageId: '<self-sent@example.test>', subject: 'Self sent', fromName: 'Me', fromEmail: 'me@example.com',
        to: [], cc: [], replyTo: [], inReplyTo: null, references: null, date: new Date('2026-09-01T10:00:00Z'),
        snippet: 'copy', isRead: true, isStarred: false, hasAttachments: false, flags: ['\\Seen'], isBulk: false, parsedHeaders: {},
      }));

      await ImapManager.prototype.syncMessages.call({ pluginFacade: {} }, account, makeClient(123), 'Sent', 50, false, true);
      await ImapManager.prototype.syncMessages.call({ pluginFacade: {} }, account, makeClient(874), 'INBOX', 50, false, true);

      const inserts = query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO messages'));
      expect(inserts).toHaveLength(2);
      const insertParams = inserts.map((call) => call[1] as unknown[]);
      expect(insertParams.map((params) => [params[1], params[2], params[3]])).toEqual([
        [123, 'Sent', '<self-sent@example.test>'],
        [874, 'INBOX', '<self-sent@example.test>'],
      ]);
      expect(query.mock.calls.some(([sql]) => sql.includes('UPDATE messages SET\n    folder ='))).toBe(false);
    } finally {
      active.mockRestore();
    }
  });
});

describe('syncMessages — Web Push branding', () => {
  beforeEach(() => {
    query.mockReset();
    parseMessage.mockReset();
    dispatchMailNotification.mockReset().mockResolvedValue({ dispatched: false, webPush: 'skipped', native: { delivered: 0, live: 0, invalid: 0, retry: 0, disabled: 0, skipped: null } });
  });

  it('broadcasts new mail before scanning old flags and uses the canonical push icon', async () => {
    const account = {
      id: 'acct-push-branding', user_id: 'user-1', email_address: 'me@example.com',
      gtd_enabled: false, categorization_enabled: false, imap_host: 'imap.example.com',
    };
    const broadcast = vi.fn();
    const client = mockImapClient({
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      mailbox: { exists: 1, uidValidity: 100, highestModseq: 501n },
      fetch: vi.fn(async function* (_range, request) {
        if (request.headers) yield { uid: 501 };
        else {
          expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({ type: 'new_messages' }), 'user-1');
          yield { uid: 501, flags: new Set() };
        }
      }),
    });
    query.mockImplementation((sql) => {
      if (sql.includes('SELECT uid_validity, highest_modseq FROM folders')) return Promise.resolve({ rows: [{ uid_validity: 100, highest_modseq: '500' }] });
      if (sql.includes('COUNT(*) FILTER (WHERE is_read = false)')) return Promise.resolve({ rows: [{ n: 0 }] });
      if (sql.includes('COALESCE(MAX(uid), 0)')) return Promise.resolve({ rows: [{ max_uid: 0 }] });
      if (sql.includes('INSERT INTO messages')) return Promise.resolve({ rows: [{ id: 'msg-push', is_new: true }] });
      if (sql.includes('SELECT COUNT(*)::int AS total FROM messages')) return Promise.resolve({ rows: [{ total: 1 }] });
      return Promise.resolve({ rows: [] });
    });
    parseMessage.mockResolvedValue({
      deliveryAddresses: [],
      attributes: { emailId: null, threadId: null },
      senderName: 'External',
      senderEmail: 'them@example.com',
      uid: 501, messageId: '<push@x>', subject: 'New mail', fromName: 'Sender', fromEmail: 'sender@example.com',
      to: [], cc: [], replyTo: [], inReplyTo: null, references: null, date: new Date('2026-09-01T10:00:00Z'),
      snippet: 'hi', isRead: false, isStarred: false, hasAttachments: false, flags: [], isBulk: false, parsedHeaders: {},
    });

    await ImapManager.prototype.syncMessages.call({
      broadcast,
      pluginFacade: {},
      prefetchNewMessageBodies: vi.fn().mockResolvedValue(undefined),
      upsertAutoContacts: vi.fn().mockResolvedValue(undefined),
    }, account, client, 'INBOX', 50, false, true);
    await vi.waitFor(() => expect(dispatchMailNotification).toHaveBeenCalled());

    expect(dispatchMailNotification).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'user-1',
      eventId: 'msg-push',
      webPush: expect.objectContaining({ icon: '/inboxora-envelope-512.png', unreadCount: 1 }),
      native: { type: 'mail.changed', eventId: 'msg-push' },
    }));
  });
});

describe('syncMessages — unread_count recompute ordering (folder badge fix)', () => {
  it('recomputes folders.unread_count from rows AFTER inserting new messages', async () => {
    // The provisional unread_count written before the fetch left on-demand folders (e.g. Junk)
    // showing a stale badge until their next sync. syncMessages must recompute from actual rows
    // AFTER the INSERT so the cached count reflects the just-synced messages.
    const hasActive = vi.spyOn(pluginRegistry, 'hasActiveAsync').mockResolvedValue(false);
    const runHook = vi.spyOn(pluginRegistry, 'runHook').mockResolvedValue([]);
    try {
      const account = {
        id: 'acct-junk', user_id: 'user-1', email_address: 'me@example.com',
        gtd_enabled: false, categorization_enabled: false, imap_host: 'imap.example.com',
      };
      const client = mockImapClient({
        getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
        mailbox: { exists: 1, uidValidity: 100, highestModseq: 500n },
        fetch: vi.fn(async function* () { yield { uid: 501 }; }),
      });
      query.mockReset();
      query.mockImplementation((sql) => {
        if (sql.includes('SELECT uid_validity, highest_modseq FROM folders')) return Promise.resolve({ rows: [{ uid_validity: 100, highest_modseq: '500' }] });
        if (sql.includes('COUNT(*) FILTER (WHERE is_read = false)') && !sql.includes('UPDATE folders')) return Promise.resolve({ rows: [{ n: 0 }] });
        if (sql.includes('COALESCE(MAX(uid), 0)')) return Promise.resolve({ rows: [{ max_uid: 0 }] });
        if (sql.includes('INSERT INTO messages')) return Promise.resolve({ rows: [{ id: 'new-1', is_new: true }] });
        return Promise.resolve({ rows: [] });
      });
      parseMessage.mockReset();
      // Already-\Seen so the message doesn't enter the new-mail notification path (which needs a
      // broadcast stub); it is still INSERTed, which is all the ordering assertion needs.
      parseMessage.mockResolvedValue({
      deliveryAddresses: [],
      attributes: { emailId: null, threadId: null },
      senderName: 'External',
      senderEmail: 'them@example.com',
        uid: 501, messageId: '<n1@x>', subject: 'Spam', fromName: 'Sketchy', fromEmail: 's@x.com',
        to: [], cc: [], replyTo: [], inReplyTo: null, references: null, date: new Date('2026-08-20T10:00:00Z'),
        snippet: 'hi', isRead: true, isStarred: false, hasAttachments: false, flags: ['\\Seen'], isBulk: false, parsedHeaders: {},
      });

      await ImapManager.prototype.syncMessages.call({ pluginFacade: {} }, account, client, 'Junk', 100, false, true);

      const calls = query.mock.calls.map(c => c[0]);
      const insertIdx = calls.findIndex(sql => sql.includes('INSERT INTO messages'));
      const recomputeIdx = calls.findIndex(sql =>
        sql.includes('UPDATE folders') && sql.includes('unread_count = (SELECT COUNT(*) FILTER (WHERE m.is_read = false)'));
      expect(insertIdx).toBeGreaterThanOrEqual(0);
      expect(recomputeIdx).toBeGreaterThanOrEqual(0);
      expect(recomputeIdx).toBeGreaterThan(insertIdx);            // recompute strictly after insert
      expect(query.mock.calls[recomputeIdx][1]).toEqual(['acct-junk', 'Junk']); // scoped to this folder
    } finally {
      hasActive.mockRestore();
      runHook.mockRestore();
    }
  });
});

describe('_syncSpamFolder — periodic spam poll guards', () => {
  const account = { id: 'a1', user_id: 'u1', folder_mappings: null, imap_host: 'imap.example.com' };

  it('no-ops when the account has no resolvable spam folder', async () => {
    query.mockReset();
    query.mockResolvedValue({ rows: [] }); // resolveSpamFolder finds nothing
    const ctx = { onDemandSyncing: new Set(), broadcast: vi.fn(), syncMessages: vi.fn() };
    await ImapManager.prototype._syncSpamFolder.call(ctx, account);
    expect(ctx.syncMessages).not.toHaveBeenCalled();
    expect(ctx.broadcast).not.toHaveBeenCalled();
  });

  it('skips when an on-demand sync of that spam folder is already running (no collision)', async () => {
    query.mockReset();
    // resolveSpamFolder's special-use lookup (identified by its name-regex clause) yields "Junk".
    query.mockImplementation((sql) =>
      sql.includes('lower(name) ~') ? Promise.resolve({ rows: [{ path: 'Junk' }] }) : Promise.resolve({ rows: [] }));
    const ctx = { onDemandSyncing: new Set(['a1:Junk']), broadcast: vi.fn(), syncMessages: vi.fn() };
    await ImapManager.prototype._syncSpamFolder.call(ctx, account);
    expect(ctx.syncMessages).not.toHaveBeenCalled();
    expect(ctx.broadcast).not.toHaveBeenCalled();
    expect(ctx.onDemandSyncing.has('a1:Junk')).toBe(true); // guard left intact for the running sync
  });
});

describe('walkStructure attachment classification', () => {
  const walk = (node: Parameters<typeof walkStructure>[0]) => {
    const results: CollectedParts = { textParts: [], attachments: [], calendarParts: [] };
    walkStructure(node, results);
    return results;
  };

  it('treats an attached HTML file as an attachment, not body text', () => {
    const results = walk({
      type: 'multipart/mixed',
      childNodes: [
        { part: '1', type: 'text/plain', encoding: 'quoted-printable', parameters: { charset: 'utf-8' } },
        {
          part: '2', type: 'text/html', encoding: 'base64',
          disposition: 'attachment',
          dispositionParameters: { filename: 'report.html' },
          size: 2048,
        },
      ],
    });
    expect(results.textParts).toHaveLength(1);
    expect(results.textParts[0].type).toBe('text/plain');
    expect(results.attachments).toHaveLength(1);
    expect(results.attachments[0]).toMatchObject({
      part: '2', filename: 'report.html', type: 'text/html', encoding: 'base64',
    });
  });

  it('treats an attached text file as an attachment', () => {
    const results = walk({
      part: '2', type: 'text/plain', encoding: 'base64',
      disposition: 'attachment',
      dispositionParameters: { filename: 'server.log' },
    });
    expect(results.textParts).toHaveLength(0);
    expect(results.attachments).toHaveLength(1);
    expect(results.attachments[0].filename).toBe('server.log');
  });

  it('still treats undisposed HTML parts as the message body', () => {
    const results = walk({
      type: 'multipart/alternative',
      childNodes: [
        { part: '1', type: 'text/plain', encoding: '7bit' },
        { part: '2', type: 'text/html', encoding: 'quoted-printable' },
      ],
    });
    expect(results.textParts.map(p => p.type)).toEqual(['text/plain', 'text/html']);
    expect(results.attachments).toHaveLength(0);
  });

  it('attachment-disposed images are attachments; cid images stay inline', () => {
    const results = walk({
      type: 'multipart/related',
      childNodes: [
        { part: '1', type: 'text/html', encoding: '7bit' },
        { part: '2', type: 'image/png', encoding: 'base64', id: '<logo@x>' },
        {
          part: '3', type: 'image/jpeg', encoding: 'base64',
          disposition: 'attachment', dispositionParameters: { filename: 'photo.jpg' },
        },
      ],
    });
    expect(results.inlineImages).toHaveLength(1);
    const inlineImages = results.inlineImages;
    if (!inlineImages) throw new Error('expected inline image collection');
    const inlineImage = inlineImages[0];
    if (!inlineImage) throw new Error('expected inline image');
    expect(inlineImage.cid).toBe('logo@x');
    expect(results.attachments).toHaveLength(1);
    const [attachment] = results.attachments;
    if (!attachment) throw new Error('expected attachment');
    expect(attachment.filename).toBe('photo.jpg');
  });

  it('named non-text parts without a disposition are still attachments', () => {
    const results = walk({
      part: '2', type: 'application/pdf', encoding: 'base64',
      parameters: { name: 'invoice.pdf' },
    });
    expect(results.attachments).toHaveLength(1);
    expect(results.attachments[0].filename).toBe('invoice.pdf');
  });

  it.each([...Array.from({ length: 5 }, (_, i) => String.fromCodePoint(0x202A + i)), ...Array.from({ length: 4 }, (_, i) => String.fromCodePoint(0x2066 + i)), '\u200F', '\u061C'])('removes bidi control U+%s from attachment names', control => {
    const results = walk({
      part: '2', type: 'application/pdf', encoding: 'base64', disposition: 'attachment',
      dispositionParameters: { filename: `invoice${control}.pdf` },
    });
    expect(results.attachments[0]?.filename).toBe('invoice.pdf');
  });

  it('uses a safe fallback when a filename contains only bidi controls', () => {
    const results = walk({
      part: '2', type: 'application/pdf', encoding: 'base64', disposition: 'attachment',
      dispositionParameters: { filename: '\u202E\u2066\u200F\u061C' },
    });
    expect(results.attachments[0]?.filename).toBe('attachment');
  });

  it('collects calendar MIME parts separately from body text and attachments', () => {
    const results = walk({
      type: 'multipart/mixed',
      childNodes: [
        { part: '1', type: 'text/plain', encoding: '7bit' },
        {
          part: '2', type: 'text/calendar', encoding: 'base64', disposition: 'attachment',
          parameters: { charset: 'utf-8' }, dispositionParameters: { filename: 'invite.ics' },
        },
        { part: '3', type: 'application/ics', encoding: 'quoted-printable', disposition: 'inline' },
      ],
    });

    expect(results.textParts.map(part => part.part)).toEqual(['1']);
    expect(results.attachments).toHaveLength(2);
    expect(results.attachments[0]).toMatchObject({ type: 'text/calendar', part: '2' });
    expect(results.calendarParts).toEqual([
      { part: '2', type: 'text/calendar', encoding: 'base64', charset: 'utf-8' },
      { part: '3', type: 'application/ics', encoding: 'quoted-printable', charset: 'utf-8' },
    ]);
    expect(shouldFallbackToTextPart(results)).toBe(false);
  });

  it('uses a plain-text fallback only when no calendar MIME part was discovered', () => {
    expect(shouldFallbackToTextPart({ textParts: [], calendarParts: [] })).toBe(true);
    expect(shouldFallbackToTextPart({ textParts: [], attachments: [] })).toBe(true);
    expect(shouldFallbackToTextPart({ textParts: [], calendarParts: [{ part: '1', type: 'text/calendar', encoding: 'base64' }] })).toBe(false);
  });

  // Regression: an invitation received by mail could not be read or imported
  // ("Nie udało się odczytać lub zapisać zaproszenia"). The calendar part was
  // listed as an attachment without its transfer encoding, so the attachment
  // fetcher lost the 'base64' default and handed the parser still-encoded text.
  it('carries the transfer encoding on the attachment entry of a calendar part', () => {
    const results = walk({
      type: 'multipart/mixed',
      childNodes: [
        { part: '1', type: 'text/plain', encoding: '7bit' },
        {
          part: '2', type: 'text/calendar', encoding: 'base64', disposition: 'attachment',
          parameters: { charset: 'utf-8' }, dispositionParameters: { filename: 'invitation.ics' },
        },
      ],
    });
    expect(results.attachments[0]).toMatchObject({ part: '2', type: 'text/calendar', encoding: 'base64' });
    expect(attachmentTransferEncoding(results, '2')).toBe('base64');
  });

  it('keeps the caller default when a part declares no transfer encoding', () => {
    const declared = walk({
      type: 'multipart/mixed',
      childNodes: [{ part: '2', type: 'text/calendar', disposition: 'attachment', dispositionParameters: { filename: 'invitation.ics' } }],
    });
    // No declared encoding: the base64 default must survive instead of being
    // overwritten with undefined (which skipped decoding entirely).
    expect(attachmentTransferEncoding(declared, '2')).toBe('base64');
    expect(attachmentTransferEncoding(declared, '9')).toBe('base64');
    expect(attachmentTransferEncoding({ attachments: [] }, '2', '7bit')).toBe('7bit');
    expect(attachmentTransferEncoding(undefined, '2')).toBe('base64');
  });

  it('decodes a real base64 invitation attachment into parseable iCalendar', async () => {
    const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'METHOD:REQUEST', 'BEGIN:VEVENT', 'UID:invite-1',
      'DTSTAMP:20260911T120000Z', 'DTSTART:20260911T130000Z', 'DTEND:20260911T140000Z',
      'ORGANIZER:mailto:sender@example.test', 'SUMMARY:Testowe wydarzenie',
      'ATTENDEE;ROLE=REQ-PARTICIPANT:mailto:admin@kmms.ovh', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
    const bodyStructure = {
      type: 'multipart/mixed',
      childNodes: [
        { part: '1', type: 'text/plain', encoding: '7bit' },
        {
          part: '2', type: 'text/calendar', encoding: 'base64', disposition: 'attachment',
          parameters: { charset: 'utf-8' }, dispositionParameters: { filename: 'invitation.ics' },
        },
      ],
    };
    // The wire carries the .ics base64-encoded, exactly like the invitation this
    // app emails out. The fetcher must decode it before anyone parses it.
    const rawParts = new Map([['2', Buffer.from(Buffer.from(ics, 'utf8').toString('base64'), 'utf8')]]);
    ImapFlow.mockImplementation(function () {
      return mockImapClient(Object.assign(new EventEmitter(), {
        authenticated: true,
        connect: vi.fn(async () => {}),
        logout: vi.fn(async () => {}),
        close: vi.fn(),
        mailbox: { exists: 1, uidValidity: 1n, path: 'INBOX' },
        getMailboxLock: vi.fn(async () => ({ release: vi.fn() })),
        fetchOne: vi.fn(async () => ({ uid: 42, bodyStructure, bodyParts: rawParts })),
        list: vi.fn(async () => []),
      }));
    });
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true, allowNonstandardPorts: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    query.mockResolvedValue({ rows: [] });

    const manager = new ImapManager({ clients: new Set() });
    clearInterval(manager._healthCheckTimer);
    clearInterval(manager._snippetSchedulerTimer);
    const buffer = await manager.fetchAttachment({ id: 'account-1', user_id: 'user-1', imap_host: 'imap.example.test', imap_port: 993, imap_tls: true, auth_user: 'u', auth_pass: 'p' }, 42, 'INBOX', '2');

    if (!buffer) throw new Error('expected a calendar attachment buffer');
    const raw = buffer.toString('utf8');
    expect(raw.startsWith('BEGIN:VCALENDAR')).toBe(true);
    expect(parseInboundCalendarInvitation(raw)).toMatchObject({
      method: 'REQUEST', uid: 'invite-1', summary: 'Testowe wydarzenie', organizer: 'mailto:sender@example.test',
    });
  });
});

describe('persistInboundCalendarInvitationFromMessage', () => {
  const rawInvitation = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'METHOD:REQUEST', 'BEGIN:VEVENT', 'UID:meeting-123', 'SEQUENCE:0', 'DTSTAMP:20260901T070000Z', 'DTSTART:20260908T090000Z', 'DTEND:20260908T100000Z', 'ORGANIZER:mailto:taylor@example.test', 'ATTENDEE:mailto:sam@example.test', 'END:VEVENT', 'END:VCALENDAR', ''].join(String.fromCharCode(10));

  beforeEach(() => query.mockReset());

  it('fetches a discovered calendar MIME part and persists its validated projection for the physical message', async () => {
    const client = { fetch: vi.fn(async function* () { yield { bodyParts: new Map([['2', Buffer.from(rawInvitation)]]) }; }) };
    query.mockResolvedValue({ rowCount: 1, rows: [] });

    const persisted = await persistInboundCalendarInvitationFromMessage({
      client,
      message: { uid: 42, bodyStructure: { type: 'multipart/mixed', childNodes: [{ part: '2', type: 'text/calendar', encoding: '7bit', parameters: { charset: 'utf-8' } }] } },
      messageId: '4b7b090d-ec0f-4ef3-a94f-2fb6017dfbcd',
    });

    expect(persisted).toBe(true);
    expect(client.fetch).toHaveBeenCalledWith('42', { uid: true, bodyParts: ['2'] }, { uid: true });
    expect(query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO inbound_calendar_invitations'), expect.arrayContaining([
      '4b7b090d-ec0f-4ef3-a94f-2fb6017dfbcd', 'REQUEST', 'meeting-123', rawInvitation,
    ]));
  });

  it('fails closed when multiple MIME parts contain valid but competing invitations', async () => {
    const client = { fetch: vi.fn(async function* (_uid, request) { const part = request.bodyParts[0]; const raw = part === '2' ? rawInvitation : rawInvitation.replace('UID:meeting-123', 'UID:meeting-456'); yield { bodyParts: new Map([[part, Buffer.from(raw)]]) }; }) };

    await expect(persistInboundCalendarInvitationFromMessage({
      client,
      message: { uid: 42, bodyStructure: { type: 'multipart/mixed', childNodes: [{ part: '2', type: 'text/calendar', encoding: '7bit' }, { part: '3', type: 'application/ics', encoding: '7bit' }] } },
      messageId: '4b7b090d-ec0f-4ef3-a94f-2fb6017dfbcd',
    })).resolves.toBe(false);

    expect(query).not.toHaveBeenCalled();
  });
});

// ── _shouldAutoBackfillOnConnect — auto-backfill gate (#354) ──────────────────
// The gate itself was always correct; #354 was the connect flow evaluating it
// AFTER the initial INBOX sync inserted rows. These lock the gate contract:
// providers without the flag always backfill; PurelyMail backfills only when the
// account is genuinely empty (which connectAccount now captures pre-sync).

describe('_shouldAutoBackfillOnConnect (#354)', () => {
  const gate = (acct: EmailAccountRow) => ImapManager.prototype._shouldAutoBackfillOnConnect.call({}, acct);
  beforeEach(() => vi.clearAllMocks());

  it('backfills a provider without autoBackfillExistingOnConnect:false when no folder is marked complete', async () => {
    query.mockResolvedValueOnce({ rows: [{ path: 'INBOX', uid_validity: 7 }] });
    query.mockResolvedValueOnce({ rows: [] });
    await expect(gate({ id: 'a1', user_id: 'u1', imap_host: 'mail.example.com' })).resolves.toBe(true);
  });

  it('skips the reconnect backfill once every folder is complete for its UIDVALIDITY', async () => {
    query.mockResolvedValueOnce({ rows: [
      { path: 'INBOX', uid_validity: 7 },
      { path: 'Archive', uid_validity: 8 },
    ] });
    query.mockResolvedValueOnce({ rows: [
      { key: backfillCompleteKey('INBOX', 7) },
      { key: backfillCompleteKey('Archive', 8) },
    ] });
    await expect(gate({ id: 'a1', user_id: 'u1', imap_host: 'mail.example.com' })).resolves.toBe(false);
  });

  it('backfills when a stale-epoch recheck is pending even if every folder is marked complete', async () => {
    query.mockResolvedValueOnce({ rows: [{ path: 'INBOX', uid_validity: 7 }] });
    query.mockResolvedValueOnce({ rows: [
      { key: backfillCompleteKey('INBOX', 7) },
      { key: uidEpochRecheckKey('INBOX') },
    ] });
    await expect(gate({ id: 'a1', user_id: 'u1', imap_host: 'mail.example.com' })).resolves.toBe(true);
  });

  it('backfills when a folder is complete for a different UIDVALIDITY epoch', async () => {
    query.mockResolvedValueOnce({ rows: [{ path: 'INBOX', uid_validity: 8 }] });
    query.mockResolvedValueOnce({ rows: [{ key: backfillCompleteKey('INBOX', 7) }] });
    await expect(gate({ id: 'a1', user_id: 'u1', imap_host: 'mail.example.com' })).resolves.toBe(true);
  });

  it('still backfills when there are no known folders yet (fresh account)', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    await expect(gate({ id: 'a1', user_id: 'u1', imap_host: 'mail.example.com' })).resolves.toBe(true);
  });

  it('ignores duplicate-view folders the backfill never walks', async () => {
    query.mockResolvedValueOnce({ rows: [
      { path: 'INBOX', uid_validity: 7 },
      { path: '[Gmail]/All Mail', uid_validity: 9 },
    ] });
    query.mockResolvedValueOnce({ rows: [{ key: backfillCompleteKey('INBOX', 7) }] });
    // All Mail is skipped by the Gmail profile, so it must not keep re-enabling the walk.
    await expect(gate({ id: 'a1', user_id: 'u1', imap_host: 'imap.gmail.com' })).resolves.toBe(false);
  });

  it('backfills rather than suppressing when the marker check fails', async () => {
    query.mockRejectedValueOnce(new Error('db down'));
    await expect(gate({ id: 'a1', user_id: 'u1', imap_host: 'mail.example.com' })).resolves.toBe(true);
  });

  it('backfills a fresh PurelyMail account with no cached messages', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    await expect(gate({ id: 'a1', user_id: 'u1', imap_host: 'imap.purelymail.com' })).resolves.toBe(true);
  });

  it('skips backfill for a PurelyMail account that already has cached messages', async () => {
    query.mockResolvedValueOnce({ rows: [{ exists: 1 }] });
    query.mockResolvedValueOnce({ rows: [] });
    await expect(gate({ id: 'a1', user_id: 'u1', imap_host: 'imap.purelymail.com' })).resolves.toBe(false);
  });

  it('backfills a PurelyMail account with cached messages when a recheck is pending', async () => {
    query.mockResolvedValueOnce({ rows: [{ exists: 1 }] });
    query.mockResolvedValueOnce({ rows: [{ exists: 1 }] });
    await expect(gate({ id: 'a1', user_id: 'u1', imap_host: 'imap.purelymail.com' })).resolves.toBe(true);
  });
});

// ── #360: 'error' listener attached before connect() ─────────────────────────
// An ImapFlow 'error' emitted during the connection handshake (e.g. a socket timeout,
// raised from a detached timer callback) with no listener is an unhandled EventEmitter
// error — Node throws and the whole process dies, taking every account down, not just the
// one connecting. connectAccount must therefore register its 'error' handler BEFORE it
// awaits connect(). This test locks in that ordering: it inspects listenerCount('error')
// at the exact moment connect() is invoked and confirms a handshake-time emission is
// absorbed rather than thrown.
describe("connectAccount attaches 'error' before connect (#360)", () => {
  beforeEach(() => vi.clearAllMocks());

  it('has an error listener at connect() time and absorbs a handshake error', async () => {
    let errorListenersAtConnect = -1;
    let emitThrew = false;

    ImapFlow.mockImplementation(function () {
      const client = Object.assign(new EventEmitter(), {
        connect: vi.fn(() => {
          errorListenersAtConnect = client.listenerCount('error');
          // Simulate a transport 'error' during the handshake. With the listener already
          // attached this is a logged no-op; without it, emit() throws synchronously —
          // which is exactly the process-killing #360 crash.
          try { client.emit('error', new Error('Socket timeout')); } catch { emitThrew = true; }
          return Promise.resolve();
        }),
        logout: vi.fn(() => Promise.resolve()),
        close: vi.fn(),
      });
      return mockImapClient(client);
    });

    // PurelyMail host: preferFreshBodyFetch skips the pool pre-warm and its private
    // acquirePooledClient (which would build a second mock client), keeping this test to
    // the single connectAccount code path under test.
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true, allowNonstandardPorts: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    query.mockResolvedValue({ rows: [] });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._healthCheckTimer);
    clearInterval(mgr._snippetSchedulerTimer);
    // Stub the post-connect fan-out — this test asserts only the listener-ordering
    // invariant, not folder/message sync behavior.
    mgr.disconnectAccount = vi.fn(() => Promise.resolve());
    mgr._attachIdleListeners = vi.fn();
    mgr.syncFolders = vi.fn(() => Promise.resolve());
    vi.spyOn(mgr, 'syncMessages').mockResolvedValue({ insertedCount: 0, broadcastedNewMessages: false });
    mgr._shouldAutoBackfillOnConnect = vi.fn(() => Promise.resolve(false));
    mgr.backfillAllFolders = vi.fn(async () => ({ ran: true, failedFolders: 0, skippedFolders: 0 }));
    mgr._startSyncInterval = vi.fn();
    mgr.broadcast = vi.fn();

    const acct = { id: 'acct-1', user_id: 'user-1', imap_host: 'imap.purelymail.com', imap_port: 993, imap_tls: true, auth_user: 'u', auth_pass: 'enc' };
    const ok = await mgr.connectAccount(acct);

    expect(ok).toBe(true);
    expect(ImapFlow).toHaveBeenCalledTimes(1);
    expect(errorListenersAtConnect).toBeGreaterThanOrEqual(1);
    expect(emitThrew).toBe(false);
  });
});

// The connection lock is installed before disconnect/credential/DNS setup so concurrent
// callers still coalesce. Every failure before the IMAP handshake must nevertheless
// pass through connectAccount's outer finally and release that lock.
describe('connectAccount preamble lock cleanup', () => {
  const acct = { id: 'acct-preamble', user_id: 'user-1', email_address: 'a@example.com', imap_host: 'imap.example.com', imap_port: 993, imap_tls: true, auth_user: 'u', auth_pass: 'enc' };

  function manager() {
    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._healthCheckTimer);
    clearInterval(mgr._snippetSchedulerTimer);
    mgr._recordAccountError = vi.fn().mockResolvedValue(undefined);
    return mgr;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => { vi.restoreAllMocks(); });

  it('keeps duplicate callers coalesced while disconnect fails, then releases the lock', async () => {
    const mgr = manager();
    let rejectDisconnect: (error: Error) => void = () => undefined;
    mgr.disconnectAccount = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectDisconnect = reject; }));

    const first = mgr.connectAccount(acct);
    expect(mgr.connectingAccounts.has(acct.id)).toBe(true);
    await expect(mgr.connectAccount(acct)).resolves.toBe(false);
    expect(mgr.disconnectAccount).toHaveBeenCalledTimes(1);

    rejectDisconnect(new Error('disconnect preamble failed'));
    await expect(first).resolves.toBe(false);
    expect(mgr.connectingAccounts.has(acct.id)).toBe(false);
  });

  it('releases the lock when asynchronous host resolution fails before connect', async () => {
    const mgr = manager();
    mgr.disconnectAccount = vi.fn().mockResolvedValue(undefined);
    getConnectionPolicy.mockRejectedValueOnce(new Error('policy lookup failed'));

    await expect(mgr.connectAccount(acct)).resolves.toBe(false);
    expect(mgr.connectingAccounts.has(acct.id)).toBe(false);
  });
});


describe('reconcileDeletes folder source', () => {
  it('considers only folders the server still advertises', async () => {
    // Second line of defence for the same loop: a stranded message row must not be able to
    // resurrect a deleted mailbox as something to open.
    query.mockReset();
    query.mockResolvedValue({ rows: [] });
    await ImapManager.prototype.reconcileDeletes.call({}, { id: 'acct-1', user_id: 'user-1', email_address: 'a@example.com' });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM folders f');
    expect(sql).toContain('f.path = m.folder');
    expect(params).toEqual(['acct-1']);
  });
});

describe('syncFolders pruning', () => {
  beforeEach(() => {
    query.mockReset();
    query.mockResolvedValue({ rows: [] });
  });

  const account: EmailAccountRow = { id: 'acct-1', user_id: 'user-1', email_address: 'a@example.com' };

  it('deletes DB rows for folders missing from LIST (ghosts after external rename)', async () => {
    const client = mockImapClient({
      list: vi.fn().mockResolvedValue([
        { path: 'INBOX', name: 'INBOX', delimiter: '/' },
        { path: 'Projects-Renamed', name: 'Projects-Renamed', delimiter: '/' },
        { path: 'Projects-Renamed/Sub', name: 'Sub', delimiter: '/' },
      ]),
    });
    await ImapManager.prototype.syncFolders.call({}, account, client);

    const del = findCall('DELETE FROM folders');
    expect(del).toBeTruthy();
    expect(del[0]).toContain("path != 'INBOX'");
    expect(del[1]).toEqual(['acct-1', ['INBOX', 'Projects-Renamed', 'Projects-Renamed/Sub']]);
  });

  it('never prunes on an empty LIST response', async () => {
    const client = mockImapClient({ list: vi.fn().mockResolvedValue([]) });
    await ImapManager.prototype.syncFolders.call({}, account, client);
    expect(query.mock.calls.some(([sql]) => sql.includes('DELETE FROM folders'))).toBe(false);
  });

  it('drops the cached messages of a folder the server no longer has', async () => {
    // The self-sustaining loop this closes: pruning the folder row but stranding its message
    // rows left reconcileDeletes (which derives its folder list from messages) opening a
    // mailbox the server had deleted. That open failed every cycle, and because it failed it
    // could never learn the messages were gone, so the rows kept the error alive forever.
    query.mockImplementation(async sql => sql.includes('DELETE FROM folders')
      ? { rows: [{ path: 'Newsletter' }], rowCount: 1 } : { rows: [], rowCount: 0 });
    const client = mockImapClient({ list: vi.fn().mockResolvedValue([{ path: 'INBOX', name: 'INBOX', delimiter: '/' }]) });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await ImapManager.prototype.syncFolders.call({}, account, client);

    const del = findCall('DELETE FROM messages');
    expect(del).toBeTruthy();
    expect(del[1]).toEqual(['acct-1', ['Newsletter']]);
  });

  it('touches no message rows when no folder was pruned', async () => {
    query.mockImplementation(async () => ({ rows: [], rowCount: 0 }));
    const client = mockImapClient({ list: vi.fn().mockResolvedValue([{ path: 'INBOX', name: 'INBOX', delimiter: '/' }]) });
    await ImapManager.prototype.syncFolders.call({}, account, client);
    expect(query.mock.calls.some(([sql]) => sql.includes('DELETE FROM messages'))).toBe(false);
  });

  it('never deletes messages on an empty LIST, because nothing was pruned', async () => {
    const client = mockImapClient({ list: vi.fn().mockResolvedValue([]) });
    await ImapManager.prototype.syncFolders.call({}, account, client);
    expect(query.mock.calls.some(([sql]) => sql.includes('DELETE FROM messages'))).toBe(false);
  });

  it('still upserts every listed folder before pruning', async () => {
    const client = mockImapClient({
      list: vi.fn().mockResolvedValue([
        { path: 'Archive', name: 'Archive', delimiter: '/', specialUse: '\\Archive' },
      ]),
    });
    await ImapManager.prototype.syncFolders.call({}, account, client);
    const inserts = query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO folders'));
    // The listed folder + the implicit INBOX row.
    expect(inserts.length).toBe(2);
    const del = findCall('DELETE FROM folders');
    const delParams = del[1];
    if (!delParams) throw new Error('DELETE FROM folders ran without params');
    expect(delParams[1]).toEqual(['Archive']);
  });
});

// ── _deleteAllInFolder — chunked, throttle-tolerant empty ─────────────────────
describe('_deleteAllInFolder — chunked delete', () => {
  const run = (
    client: Parameters<typeof ImapManager.prototype._deleteAllInFolder>[0],
    opts: NonNullable<Parameters<typeof ImapManager.prototype._deleteAllInFolder>[2]> = {},
  ) =>
    ImapManager.prototype._deleteAllInFolder.call(ImapManager.prototype, client, 'Trash', { retryBackoffMs: 0, ...opts });

  it('deletes in UID-addressed chunks of chunkSize and returns the total', async () => {
    const uids = Array.from({ length: 1200 }, (_, i) => i + 1);
    const client = mockImapClient({
      search: vi.fn().mockResolvedValue(uids),
      messageDelete: vi.fn().mockResolvedValue(true),
    });
    const deleted = await run(client, { chunkSize: 500 });

    expect(deleted).toBe(1200);
    expect(client.search).toHaveBeenCalledWith({ all: true }, { uid: true });
    expect(client.messageDelete).toHaveBeenCalledTimes(3); // 500 + 500 + 200
    // Every call is UID-addressed, and the chunks together cover exactly all UIDs, in order.
    const seen = [];
    for (const [range, options] of client.messageDelete.mock.calls) {
      expect(options).toEqual({ uid: true });
      seen.push(...range.split(',').map(Number));
    }
    expect(seen).toEqual(uids);
  });

  it('is a no-op when the folder is already empty', async () => {
    const client = mockImapClient({
      search: vi.fn().mockResolvedValue([]),
      messageDelete: vi.fn(),
    });
    const deleted = await run(client);
    expect(deleted).toBe(0);
    expect(client.messageDelete).not.toHaveBeenCalled();
  });

  it('retries a chunk once after the server declines it, then succeeds', async () => {
    const client = mockImapClient({
      search: vi.fn().mockResolvedValue([1, 2, 3]),
      messageDelete: vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true),
    });
    const deleted = await run(client);
    expect(deleted).toBe(3);
    expect(client.messageDelete).toHaveBeenCalledTimes(2); // one decline, one retry
  });

  it('throws with progress when a chunk keeps failing after the retry', async () => {
    const client = mockImapClient({
      search: vi.fn().mockResolvedValue([1, 2, 3]),
      messageDelete: vi.fn().mockResolvedValue(false),
    });
    await expect(run(client)).rejects.toThrow(/messageDelete could not be confirmed/);
    expect(client.messageDelete).toHaveBeenCalledTimes(2); // initial attempt + one retry
  });

  it('surfaces the underlying error if the retry attempt throws', async () => {
    const client = mockImapClient({
      search: vi.fn().mockResolvedValue([1, 2, 3]),
      messageDelete: vi.fn()
        .mockResolvedValueOnce(false)
        .mockRejectedValueOnce(new Error('Socket timeout')),
    });
    await expect(run(client)).rejects.toThrow(/Socket timeout/);
    expect(client.messageDelete).toHaveBeenCalledTimes(2);
  });
});

// ── _markSeenInFolder — chunked mark-all-read ────────────────────────────────
describe('_markSeenInFolder — chunked mark-all-read', () => {
  const run = (
    client: Parameters<typeof ImapManager.prototype._markSeenInFolder>[0],
    opts: NonNullable<Parameters<typeof ImapManager.prototype._markSeenInFolder>[2]> = {},
  ) =>
    ImapManager.prototype._markSeenInFolder.call(ImapManager.prototype, client, 'INBOX', { retryBackoffMs: 0, ...opts });

  it('adds \\Seen to UNSEEN messages in UID-addressed chunks', async () => {
    const uids = Array.from({ length: 1100 }, (_, i) => i + 1);
    const client = mockImapClient({
      search: vi.fn().mockResolvedValue(uids),
      messageFlagsAdd: vi.fn().mockResolvedValue(true),
    });
    const flagged = await run(client, { chunkSize: 500 });

    expect(flagged).toBe(1100);
    // Only unread messages are targeted, and the return is UID-addressed.
    expect(client.search).toHaveBeenCalledWith({ seen: false }, { uid: true });
    expect(client.messageFlagsAdd).toHaveBeenCalledTimes(3); // 500 + 500 + 100
    for (const [range, flags, options] of client.messageFlagsAdd.mock.calls) {
      expect(flags).toEqual(['\\Seen']);
      expect(options).toEqual({ uid: true });
      expect(range.split(',').length).toBeLessThanOrEqual(500);
    }
  });

  it('is a no-op when nothing is unread', async () => {
    const client = mockImapClient({
      search: vi.fn().mockResolvedValue([]),
      messageFlagsAdd: vi.fn(),
    });
    expect(await run(client)).toBe(0);
    expect(client.messageFlagsAdd).not.toHaveBeenCalled();
  });

  it('retries a chunk once, then throws with progress if it keeps failing', async () => {
    const client = mockImapClient({
      search: vi.fn().mockResolvedValue([1, 2, 3]),
      messageFlagsAdd: vi.fn().mockResolvedValue(false),
    });
    await expect(run(client)).rejects.toThrow(/messageFlagsAdd could not be confirmed/);
    expect(client.messageFlagsAdd).toHaveBeenCalledTimes(2);
  });
});

describe('classifyMoveBySearch (#407 empty-uidMap reconciliation)', () => {
  it('clean move: all left source, all arrived -> succeeded + mappable', () => {
    const r = classifyMoveBySearch([4, 5, 6], /*remaining*/ [], /*destArrived*/ 3);
    expect(r.succeeded).toEqual([4, 5, 6]);
    expect(r.failed).toEqual([]);
    expect(r.staleCount).toBe(0);
    expect(r.mappable).toBe(true);
  });

  it('stale UID in batch: fewer arrived than left -> ALL failed, no wrong-deletion', () => {
    // 2,3 were stale (moved away earlier), 4,5,6 really moved. All 5 are gone from source,
    // but only 3 arrived in the destination -> conservatively report all failed.
    const r = classifyMoveBySearch([2, 3, 4, 5, 6], /*remaining*/ [], /*destArrived*/ 3);
    expect(r.succeeded).toEqual([]);
    expect(r.failed).toEqual([2, 3, 4, 5, 6]);
    expect(r.staleCount).toBe(2);
    expect(r.mappable).toBe(false);
  });

  it('partial move failure: some still in source -> those are failed, the rest succeeded', () => {
    // 5,6 still in source (not moved), 4 moved and arrived.
    const r = classifyMoveBySearch([4, 5, 6], /*remaining*/ [5, 6], /*destArrived*/ 1);
    expect(r.succeeded).toEqual([4]);
    expect(r.failed).toEqual([5, 6]);
    expect(r.staleCount).toBe(0);
    expect(r.mappable).toBe(true);
  });

  it('nothing left the source -> all failed (move did not happen)', () => {
    const r = classifyMoveBySearch([7, 8], /*remaining*/ [7, 8], /*destArrived*/ 0);
    expect(r.succeeded).toEqual([]);
    expect(r.failed).toEqual([7, 8]);
    expect(r.staleCount).toBe(0);
  });

  it('destination not verifiable (null) -> trust source-absence, not mappable, stale unknown', () => {
    const r = classifyMoveBySearch([4, 5, 6], /*remaining*/ [], /*destArrived*/ null);
    expect(r.succeeded).toEqual([4, 5, 6]);
    expect(r.failed).toEqual([]);
    expect(r.staleCount).toBeNull();
    expect(r.mappable).toBe(false);
  });
});

// ── sync_error recording — every path that gives up records, every success clears ──────────

describe('_recordAccountError / _clearAccountError', () => {
  const acct = { id: 'a1', user_id: 'u1', email_address: 'x@example.com' };

  const mgr = () => {
    const m = new ImapManager({ clients: new Set() });
    clearInterval(m._healthCheckTimer);
    clearInterval(m._snippetSchedulerTimer);
    m.broadcast = vi.fn();
    return m;
  };

  beforeEach(() => {
    query.mockReset();
    query.mockResolvedValue({ rows: [{ id: 'a1' }] });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  it('persists the error and broadcasts it', async () => {
    const m = mgr();
    await m._recordAccountError(acct, 'IMAP connect timeout (30000ms)');
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("AND (mail_transport IS NULL OR mail_transport = 'imap_smtp') AND transport_generation = $4::bigint"),
      ['IMAP connect timeout (30000ms)', 'a1', 'u1', '1'],
    );
    expect(m.broadcast).toHaveBeenCalledWith(
      { type: 'account_error', accountId: 'a1', error: 'IMAP connect timeout (30000ms)' }, 'u1',
    );
  });

  it('does not rewrite an unchanged error — a host down for hours writes once', async () => {
    const m = mgr();
    for (let i = 0; i < 5; i++) await m._recordAccountError(acct, 'read ETIMEDOUT');
    expect(query).toHaveBeenCalledTimes(1);
    expect(m.broadcast).toHaveBeenCalledTimes(1);
  });

  it('writes again when the error text changes', async () => {
    const m = mgr();
    await m._recordAccountError(acct, 'read ETIMEDOUT');
    await m._recordAccountError(acct, 'Reconnect timeout (30000ms)');
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('clears a recorded error and tells the client', async () => {
    const m = mgr();
    await m._recordAccountError(acct, 'read ETIMEDOUT');
    vi.mocked(m.broadcast).mockClear();
    await m._clearAccountError(acct);
    expect(query).toHaveBeenLastCalledWith(
      expect.stringContaining("AND (mail_transport IS NULL OR mail_transport = 'imap_smtp') AND transport_generation = $3::bigint"), ['a1', 'u1', '1'],
    );
    expect(m.broadcast).toHaveBeenCalledWith({ type: 'account_connected', accountId: 'a1' }, 'u1');
  });

  it('writes through on the first clear after a restart, when the DB may hold a stale error', async () => {
    const m = mgr();
    await m._clearAccountError(acct);
    expect(query).toHaveBeenCalledTimes(1);
    // ...but stays silent: nothing was showing, so there is no transition to announce.
    expect(m.broadcast).not.toHaveBeenCalled();
  });

  it('skips the redundant UPDATE once known-clear — the sync tick must not write every 10s', async () => {
    const m = mgr();
    await m._clearAccountError(acct);
    query.mockClear();
    for (let i = 0; i < 10; i++) await m._clearAccountError(acct);
    expect(query).not.toHaveBeenCalled();
  });

  it('never throws when the DB write fails, and retries the write next time', async () => {
    const m = mgr();
    query.mockRejectedValueOnce(new Error('deadlock detected'));
    await expect(m._recordAccountError(acct, 'read ETIMEDOUT')).resolves.toBeUndefined();
    expect(m.broadcast).not.toHaveBeenCalled();
    query.mockResolvedValue({ rows: [{ id: 'a1' }] });
    await m._recordAccountError(acct, 'read ETIMEDOUT');
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('forgets cached state on disconnect so a re-added account writes through', async () => {
    const m = mgr();
    await m._clearAccountError(acct);
    await m.disconnectAccount('a1');
    query.mockClear();
    await m._clearAccountError(acct);
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe('account removal quiescence', () => {
  const makeManager = () => {
    const m = new ImapManager({ clients: new Set() });
    clearInterval(m._healthCheckTimer);
    clearInterval(m._snippetSchedulerTimer);
    m.broadcast = vi.fn();
    return m;
  };

  it('bounds LOGOUT on an unresponsive server and closes the socket', async () => {
    vi.useFakeTimers();
    try {
      const m = makeManager();
      const close = vi.fn();
      const client = mockImapClient({
        logout: vi.fn(() => new Promise<void>(() => {})), // never answers
        close,
      });
      m.connections.set('a1', client);
      const disconnected = m.disconnectAccount('a1');
      await vi.advanceTimersByTimeAsync(10001);
      await expect(disconnected).resolves.toBeUndefined();
      expect(close).toHaveBeenCalled();
      expect(m.connections.has('a1')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for a running backfill before reporting quiescence', async () => {
    vi.useFakeTimers();
    try {
      const m = makeManager();
      m.backfillRunning.add('a1:INBOX');
      const waiting = m.waitForAccountQuiescence('a1', 5000);
      let settled = false;
      void waiting.then(() => { settled = true; });
      // Still busy: the promise must remain pending across a poll.
      await vi.advanceTimersByTimeAsync(250);
      expect(settled).toBe(false);
      m.backfillRunning.delete('a1:INBOX');
      await vi.advanceTimersByTimeAsync(250);
      await expect(waiting).resolves.toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a bounded timeout instead of waiting forever', async () => {
    vi.useFakeTimers();
    try {
      const m = makeManager();
      m.syncingAccounts.add('a1');
      const waiting = m.waitForAccountQuiescence('a1', 1000);
      await vi.advanceTimersByTimeAsync(2000);
      await expect(waiting).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats an on-demand folder sync and an initial connect as busy', async () => {    vi.useFakeTimers();
    try {
      const m = makeManager();
      // On-demand sync alone keeps the wait pending.
      m.onDemandSyncing.add('a1:INBOX');
      let waiting = m.waitForAccountQuiescence('a1', 5000);
      let settled = false;
      void waiting.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(250);
      expect(settled).toBe(false);
      m.onDemandSyncing.clear();
      await vi.advanceTimersByTimeAsync(250);
      await expect(waiting).resolves.toBe(true);

      // Initial connect alone keeps the wait pending.
      m.connectingAccounts.add('a1');
      waiting = m.waitForAccountQuiescence('a1', 5000);
      settled = false;
      void waiting.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(250);
      expect(settled).toBe(false);
      m.connectingAccounts.delete('a1');
      await vi.advanceTimersByTimeAsync(250);
      await expect(waiting).resolves.toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a forced recovery backfill after the running one finishes', async () => {
    vi.useFakeTimers();
    try {
      const m = makeManager();
      const account = { id: 'a1', user_id: 'u1', email_address: 'x@example.com', imap_host: 'imap.example.com' };
      m.backfillRunning.add('a1:INBOX');
      const runs: string[] = [];
      m.backfillMessages = vi.fn(async (): Promise<'complete' | 'failed' | 'already_running'> => {
        runs.push('run');
        return runs.length === 1 ? 'already_running' : 'complete';
      });
      m._queueFolderBackfill(account, 'INBOX', { force: true });
      await vi.advanceTimersByTimeAsync(1);
      // The first attempt lost the race with the running backfill.
      expect(runs).toEqual(['run']);
      m.backfillRunning.delete('a1:INBOX');
      // After the running one ends, the recovery runs again instead of being
      // left to a reconnect.
      await vi.advanceTimersByTimeAsync(6000);
      expect(runs).toEqual(['run', 'run']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reschedules recovery when the running backfill outlasts the wait', async () => {
    vi.useFakeTimers();
    try {
      const m = makeManager();
      const account = { id: 'a1', user_id: 'u1', email_address: 'x@example.com', imap_host: 'imap.example.com' };
      m.backfillRunning.add('a1:INBOX');
      let token: string | null = 't1';
      const runs: string[] = [];
      m.backfillMessages = vi.fn(async (): Promise<'complete' | 'failed' | 'already_running'> => {
        runs.push('run');
        if (runs.length === 2) token = null;
        return runs.length === 1 ? 'already_running' : 'complete';
      });
      query.mockReset();
      query.mockImplementation(async sql => ({
        rows: String(sql).includes("details->>'token'") && token ? [{ token }] : [],
      }));
      m._queueFolderBackfill(account, 'INBOX', { force: true });
      await vi.advanceTimersByTimeAsync(1);
      expect(runs).toEqual(['run']);
      // The running backfill outlasts the 10-minute wait.
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 1000);
      expect(runs).toEqual(['run']);
      // The recovery is rescheduled, and runs once the folder is free.
      m.backfillRunning.delete('a1:INBOX');
      await vi.advanceTimersByTimeAsync(61_000);
      expect(runs).toEqual(['run', 'run']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a forced recovery that ends with a newer token, up to a bound', async () => {
    vi.useFakeTimers();
    try {
      const m = makeManager();
      const account = { id: 'a1', user_id: 'u1', email_address: 'x@example.com', imap_host: 'imap.example.com' };
      let token: string | null = 't1';
      const runs: string[] = [];
      m.backfillMessages = vi.fn(async (): Promise<'complete' | 'failed' | 'already_running'> => {
        runs.push('run');
        if (runs.length === 2) token = null;
        return runs.length === 1 ? 'failed' : 'complete';
      });
      query.mockReset();
      query.mockImplementation(async sql => ({
        rows: String(sql).includes("details->>'token'") && token ? [{ token }] : [],
      }));
      m._queueFolderBackfill(account, 'INBOX', { force: true });
      await vi.advanceTimersByTimeAsync(1);
      expect(runs).toEqual(['run']);
      // The run ended with a newer token pending: retry with backoff.
      await vi.advanceTimersByTimeAsync(61_000);
      expect(runs).toEqual(['run', 'run']);
      // No pending token after the second run: the chain stops.
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      expect(runs).toEqual(['run', 'run']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('names the folders with in-flight work for a timed-out drain', () => {
    const m = makeManager();
    m.onDemandSyncing.add('a1:INBOX');
    m.backfillRunning.add('a1:[Gmail]/All Mail');
    m.backfillRunning.add('a2:INBOX');
    expect(m.activeRecoveryFolders('a1').sort()).toEqual(['INBOX', '[Gmail]/All Mail'].sort());
  });

  it('keeps one pending retry per folder for overlapping recovery requests', async () => {
    vi.useFakeTimers();
    try {
      const m = makeManager();
      const account = { id: 'a1', user_id: 'u1', email_address: 'x@example.com', imap_host: 'imap.example.com' };
      const runs: string[] = [];
      m.backfillMessages = vi.fn(async (): Promise<'complete' | 'failed' | 'already_running'> => {
        runs.push('run');
        return 'failed';
      });
      query.mockReset();
      query.mockImplementation(async sql => ({
        rows: String(sql).includes("details->>'token'") ? [{ token: 't1' }] : [],
      }));
      m._queueFolderBackfill(account, 'INBOX', { force: true });
      await vi.advanceTimersByTimeAsync(1);
      expect(runs).toEqual(['run']);
      // A second request while the retry is pending must not arm a second timer.
      m._queueFolderBackfill(account, 'INBOX', { force: true });
      await vi.advanceTimersByTimeAsync(1);
      expect(runs).toEqual(['run', 'run']);
      await vi.advanceTimersByTimeAsync(61_000);
      expect(runs).toEqual(['run', 'run', 'run']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps retrying when the recheck read fails', async () => {
    vi.useFakeTimers();
    try {
      const m = makeManager();
      const account = { id: 'a1', user_id: 'u1', email_address: 'x@example.com', imap_host: 'imap.example.com' };
      const runs: string[] = [];
      m.backfillMessages = vi.fn(async (): Promise<'complete' | 'failed' | 'already_running'> => {
        runs.push('run');
        return 'failed';
      });
      query.mockReset();
      query.mockRejectedValue(new Error('database unavailable'));
      m._queueFolderBackfill(account, 'INBOX', { force: true });
      await vi.advanceTimersByTimeAsync(1);
      expect(runs).toEqual(['run']);
      // Unknown is not "clear": the bounded retry is scheduled.
      await vi.advanceTimersByTimeAsync(61_000);
      expect(runs).toEqual(['run', 'run']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the retry bound across overlapping wrappers until the token changes', () => {
    const m = makeManager();
    const account = { id: 'a1', user_id: 'u1', email_address: 'x@example.com', imap_host: 'imap.example.com' };
    try {
      m._folderRecoveryRetries.set('a1:INBOX', { token: 't1', attempt: 6 });
      m._scheduleFolderRecoveryRetry(account, 'INBOX', 't1');
      // Exhausted for this token: an overlapping wrapper cannot restart it.
      expect(m._folderRecoveryTimers.has('a1:INBOX')).toBe(false);
      // A failed read is unknown: it keeps the last token and its budget.
      m._scheduleFolderRecoveryRetry(account, 'INBOX', undefined);
      expect(m._folderRecoveryTimers.has('a1:INBOX')).toBe(false);
      m._scheduleFolderRecoveryRetry(account, 'INBOX', 't1');
      expect(m._folderRecoveryTimers.has('a1:INBOX')).toBe(false);
      // A new observation carries a new token and a fresh budget.
      m._scheduleFolderRecoveryRetry(account, 'INBOX', 't2');
      expect(m._folderRecoveryTimers.has('a1:INBOX')).toBe(true);
    } finally {
      const timer = m._folderRecoveryTimers.get('a1:INBOX');
      if (timer) clearTimeout(timer);
    }
  });

  it('does not clear a retry armed for a newer token by a delayed read', async () => {
    vi.useFakeTimers();
    const m = makeManager();
    try {
      const account = { id: 'a1', user_id: 'u1', email_address: 'x@example.com', imap_host: 'imap.example.com' };
      const backfill = vi.fn(async (): Promise<'complete' | 'failed' | 'already_running'> => 'failed');
      m.backfillMessages = backfill;
      let resolveRead!: (value: unknown) => void;
      const delayedRead = new Promise(resolve => { resolveRead = resolve; });
      let reads = 0;
      query.mockReset();
      query.mockImplementation(async sql => {
        if (!String(sql).includes("details->>'token'")) return { rows: [] };
        reads += 1;
        // The wrapper's post-run read is delayed; a newer wrapper's read answers at once.
        if (reads === 1) return delayedRead as never;
        return { rows: [{ token: 't2' }] };
      });
      m._queueFolderBackfill(account, 'INBOX', { force: true });
      await vi.advanceTimersByTimeAsync(1);
      expect(backfill).toHaveBeenCalledTimes(1);
      // A newer requirement arms its own retry while the old read is in flight.
      m._scheduleFolderRecoveryRetry(account, 'INBOX', 't2');
      expect(m._folderRecoveryTimers.has('a1:INBOX')).toBe(true);
      resolveRead({ rows: [] });
      await vi.advanceTimersByTimeAsync(1);
      // The older null result must not delete the newer retry state or timer.
      expect(m._folderRecoveryTimers.has('a1:INBOX')).toBe(true);
      expect(m._folderRecoveryRetries.get('a1:INBOX')).toEqual({ token: 't2', attempt: 1 });
      // The retained retry actually runs: after the first backoff delay the
      // wrapper calls backfill again instead of returning without work.
      await vi.advanceTimersByTimeAsync(61_000);
      expect(backfill).toHaveBeenCalledTimes(2);
    } finally {
      const timer = m._folderRecoveryTimers.get('a1:INBOX');
      if (timer) clearTimeout(timer);
      vi.useRealTimers();
    }
  });

  it('schedules pending removal-recovery folders for poll-only accounts', async () => {
    const m = makeManager();
    const account = { id: 'a1', user_id: 'u1', email_address: 'x@example.com', imap_host: 'imap.example.com' };
    query.mockResolvedValue({ rows: [
      { key: 'uid_epoch_recheck:Archive' },
      { key: 'uid_epoch_recheck:[Gmail]/All Mail' },
    ] });
    const queued = vi.spyOn(m, '_queueFolderBackfill').mockImplementation(() => {});
    await m._schedulePendingFolderRecovery(account);
    expect(queued.mock.calls).toEqual([
      [account, 'Archive', { once: true, force: true }],
      [account, '[Gmail]/All Mail', { once: true, force: true }],
    ]);
  });

  it('routes poll-only connects through pending folder recovery', () => {
    const m = makeManager();
    const account = { id: 'a1', user_id: 'u1', email_address: 'x@example.com', imap_host: 'imap.example.com' };
    m._pollOnlyTick = vi.fn(async () => {});
    m._schedulePendingFolderRecovery = vi.fn(async () => {});
    try {
      m._startPollOnly(account);
      expect(m._schedulePendingFolderRecovery).toHaveBeenCalledWith(account);
    } finally {
      const timer = m.syncIntervals.get(account.id);
      if (timer) clearTimeout(timer);
      void m.disconnectAccount(account.id);
    }
  });
});

describe('syncMessages — empty mailbox still stamps last_sync', () => {
  beforeEach(() => { query.mockReset(); query.mockResolvedValue({ rows: [] }); });

  const emptyMailboxAccount = {
    id: 'acct-empty', user_id: 'user-1', email_address: 'new@example.com', imap_host: 'imap.example.com',
  };

  it('stamps last_sync when the server reports an empty mailbox', async () => {
    const client = mockImapClient({
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      mailbox: { exists: 0 },
    });
    const result = await ImapManager.prototype.syncMessages.call({}, emptyMailboxAccount, client, 'INBOX', 50, false, true);
    expect(result).toEqual({ insertedCount: 0, broadcastedNewMessages: false });
    const stamps = query.mock.calls.filter(c => /UPDATE email_accounts SET last_sync/.test(c[0]));
    expect(stamps).toHaveLength(1);
    expect(stamps[0][1]).toEqual(['acct-empty']);
  });

  it('does not stamp when the mailbox object is missing', async () => {
    const client = mockImapClient({ getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }), mailbox: null });
    await ImapManager.prototype.syncMessages.call({}, emptyMailboxAccount, client, 'INBOX', 50, false, true);
    expect(query.mock.calls.filter(c => /UPDATE email_accounts SET last_sync/.test(c[0]))).toHaveLength(0);
  });
});

it('queues an IDLE arrival during a running sync instead of dropping it', () => {
  const client = fakeImapClient();
  const mgr = new ImapManager({ clients: new Set() });
  const account = { id: 'idle-busy', user_id: 'user-1' };
  mgr.syncingAccounts.add(account.id);
  mgr._syncTick = vi.fn();
  mgr._attachIdleListeners(mockImapClient(client), account);
  client.emit('exists', { count: 12, prevCount: 11 });
  expect(mgr._pendingInboxSync.has(account.id)).toBe(true);
  expect(mgr._syncTick).not.toHaveBeenCalled();
});

it('drains a queued arrival after the active sync releases its account lock', async () => {
  const mgr = new ImapManager({ clients: new Set() });
  const account = { id: 'idle-drain', user_id: 'user-1', imap_host: 'imap.example.test' };
  mgr.connections.set(account.id, mockImapClient({ logout: async () => {} }));
  mgr.lastFolderSyncAt.set(account.id, Date.now());
  mgr._clearAccountError = vi.fn().mockResolvedValue(undefined);
  mgr._syncFlagsForRange = vi.fn().mockResolvedValue(undefined);
  mgr.syncMessages = vi.fn().mockImplementationOnce(async () => {
    mgr._pendingInboxSync.add(account.id);
    return { insertedCount: 0 };
  }).mockResolvedValue({ insertedCount: 0 });
  await mgr._syncTick(account);
  await vi.waitFor(() => expect(mgr.syncMessages).toHaveBeenCalledTimes(2));
  expect(mgr._pendingInboxSync.has(account.id)).toBe(false);
  clearInterval(mgr._healthCheckTimer); clearInterval(mgr._snippetSchedulerTimer);
});

// ── evaluateFolderStatusChange — STATUS vs cache decision ────────────────────
describe('evaluateFolderStatusChange', () => {
  it('flags a changed UIDNEXT', () => {
    expect(evaluateFolderStatusChange({
      cachedUidNext: 100, cachedTotal: 10, cachedUnseen: 2,
      serverUidNext: 101, serverMessages: 10, serverUnseen: 2,
    })).toEqual({ uidNextChanged: true, totalChanged: false, unseenChanged: false });
  });

  it('flags a changed message count', () => {
    expect(evaluateFolderStatusChange({
      cachedUidNext: 100, cachedTotal: 10, cachedUnseen: 2,
      serverUidNext: 100, serverMessages: 11, serverUnseen: 2,
    })).toEqual({ uidNextChanged: false, totalChanged: true, unseenChanged: false });
  });

  it('flags a changed unseen count', () => {
    expect(evaluateFolderStatusChange({
      cachedUidNext: 100, cachedTotal: 10, cachedUnseen: 2,
      serverUidNext: 100, serverMessages: 10, serverUnseen: 3,
    })).toEqual({ uidNextChanged: false, totalChanged: false, unseenChanged: true });
  });

  it('reports nothing when server values match the cache', () => {
    expect(evaluateFolderStatusChange({
      cachedUidNext: 100, cachedTotal: 10, cachedUnseen: 2,
      serverUidNext: 100, serverMessages: 10, serverUnseen: 2,
    })).toEqual({ uidNextChanged: false, totalChanged: false, unseenChanged: false });
  });

  it('treats null server fields as unknown (no false change)', () => {
    expect(evaluateFolderStatusChange({
      cachedUidNext: 100, cachedTotal: 10, cachedUnseen: 2,
      serverUidNext: null, serverMessages: null, serverUnseen: null,
    })).toEqual({ uidNextChanged: false, totalChanged: false, unseenChanged: false });
  });
});

// ── decideReconcileSearch — the reconcile gate (never UIDNEXT) ──────────────
describe('decideReconcileSearch', () => {
  const now = 1_000_000;
  const baseline = { uidValidity: 7, messages: 10, highestModseq: '100', fullSweepAt: now - 60_000 };
  const current = { uidValidity: 7, messages: 10, highestModseq: '100', now };

  it('searches the first time a folder is seen', () => {
    expect(decideReconcileSearch({ ...current, baseline: undefined })).toBe('search');
  });

  it('skips when CONDSTORE HIGHESTMODSEQ is unchanged', () => {
    expect(decideReconcileSearch({ ...current, baseline })).toBe('skip');
  });

  it('searches when HIGHESTMODSEQ moved (arrival, flag change or expunge)', () => {
    expect(decideReconcileSearch({ ...current, highestModseq: '101', baseline })).toBe('search');
  });

  it('searches when UIDVALIDITY changed even if the message count matches', () => {
    expect(decideReconcileSearch({ ...current, uidValidity: 8, highestModseq: null, baseline: { ...baseline, highestModseq: null } })).toBe('search');
  });

  it('falls back to MESSAGES when the server has no CONDSTORE', () => {
    const noModseq = { ...baseline, highestModseq: null };
    expect(decideReconcileSearch({ ...current, highestModseq: null, baseline: noModseq })).toBe('skip');
    expect(decideReconcileSearch({ ...current, messages: 9, highestModseq: null, baseline: noModseq })).toBe('search');
  });

  it('always runs the deliberate full sweep, even when nothing looks changed', () => {
    expect(decideReconcileSearch({ ...current, baseline: { ...baseline, fullSweepAt: now - 1001 }, fullSweepMs: 1000 })).toBe('search');
  });
});

// ── reconcileDeletes gating: one SEARCH ALL only when metadata moved ────────
describe('_collectReconcileServerUids', () => {
  const reconcileAccount = { id: 'acct-rec', user_id: 'user-1', email_address: 'a@example.com', imap_host: 'imap.example.com' };
  const newMgr = () => {
    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._healthCheckTimer); clearInterval(mgr._snippetSchedulerTimer);
    return mgr;
  };

  it('skips an unchanged folder and searches again when the mailbox metadata moves', async () => {
    const mgr = newMgr();
    const search = vi.fn(async () => [1, 2, 3]);
    const client = mockImapClient({
      getMailboxLock: vi.fn(async () => ({ release: vi.fn() })),
      search,
      mailbox: { exists: 3, uidValidity: 11, highestModseq: 50n },
    });

    expect((await mgr._collectReconcileServerUids(reconcileAccount, client, ['INBOX'], 1000)).get('INBOX')).toEqual(new Set([1, 2, 3]));
    expect(search).toHaveBeenCalledTimes(1);

    // Same UIDVALIDITY/MESSAGES/HIGHESTMODSEQ → no SEARCH ALL, even though
    // UIDNEXT could have moved for other reasons.
    expect((await mgr._collectReconcileServerUids(reconcileAccount, client, ['INBOX'], 2000)).size).toBe(0);
    expect(search).toHaveBeenCalledTimes(1);

    // An expunge/arrival moves HIGHESTMODSEQ → search again.
    client.mailbox!.highestModseq = 51n;
    await mgr._collectReconcileServerUids(reconcileAccount, client, ['INBOX'], 3000);
    expect(search).toHaveBeenCalledTimes(2);
  });

  it('searches on the daily sweep even when metadata is unchanged', async () => {
    const mgr = newMgr();
    const search = vi.fn(async () => [1]);
    const client = mockImapClient({
      getMailboxLock: vi.fn(async () => ({ release: vi.fn() })),
      search,
      mailbox: { exists: 1, uidValidity: 11, highestModseq: 50n },
    });
    await mgr._collectReconcileServerUids(reconcileAccount, client, ['INBOX'], 1000);
    await mgr._collectReconcileServerUids(reconcileAccount, client, ['INBOX'], 2000);
    expect(search).toHaveBeenCalledTimes(1);
    await mgr._collectReconcileServerUids(reconcileAccount, client, ['INBOX'], 2000 + 24 * 60 * 60 * 1000);
    expect(search).toHaveBeenCalledTimes(2);
  });

  it('falls back to MESSAGES when the mailbox reports NOMODSEQ', async () => {
    const mgr = newMgr();
    const search = vi.fn(async () => [1, 2]);
    const client = mockImapClient({
      getMailboxLock: vi.fn(async () => ({ release: vi.fn() })),
      search,
      mailbox: { exists: 2, uidValidity: 11, highestModseq: 50n, noModseq: true },
    });
    await mgr._collectReconcileServerUids(reconcileAccount, client, ['INBOX'], 1000);
    client.mailbox!.exists = 2;
    client.mailbox!.highestModseq = 99n; // ignored without CONDSTORE
    await mgr._collectReconcileServerUids(reconcileAccount, client, ['INBOX'], 2000);
    expect(search).toHaveBeenCalledTimes(1);
    client.mailbox!.exists = 3;
    await mgr._collectReconcileServerUids(reconcileAccount, client, ['INBOX'], 3000);
    expect(search).toHaveBeenCalledTimes(2);
  });

  it('records no baseline when SEARCH ALL fails, so the folder is retried', async () => {
    const mgr = newMgr();
    const search = vi.fn()
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockResolvedValueOnce([1]);
    const client = mockImapClient({
      getMailboxLock: vi.fn(async () => ({ release: vi.fn() })),
      search,
      mailbox: { exists: 1, uidValidity: 11, highestModseq: 50n },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await mgr._collectReconcileServerUids(reconcileAccount, client, ['INBOX'], 1000)).size).toBe(0);
    expect((await mgr._collectReconcileServerUids(reconcileAccount, client, ['INBOX'], 2000)).get('INBOX')).toEqual(new Set([1]));
    expect(search).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});

// ── _drainPendingFolderSyncs — capped drain per tick ────────────────────────
describe('_drainPendingFolderSyncs', () => {
  it('starts at most the per-tick cap and leaves the rest queued', async () => {
    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._healthCheckTimer); clearInterval(mgr._snippetSchedulerTimer);
    const started: string[] = [];
    mgr.syncFolderOnDemand = vi.fn(async (_account, folder) => { started.push(folder); return true; });
    for (const folder of ['A', 'B', 'C', 'D', 'E']) mgr._pendingFolderSyncs.add(`acct-1:${folder}`);
    mgr._pendingFolderSyncs.add('other-account:Z');

    expect(mgr._drainPendingFolderSyncs({ id: 'acct-1', user_id: 'user-1' })).toBe(3);
    // Two of this account's folders remain, plus the other account's key.
    expect([...mgr._pendingFolderSyncs].sort()).toEqual(['acct-1:D', 'acct-1:E', 'other-account:Z']);
    await new Promise(resolve => setImmediate(resolve));
    expect(started).toEqual(['A', 'B', 'C']);
  });
});

// ── planUidEpochRecoveryFolders — recover without populating empty views ────
describe('planUidEpochRecoveryFolders', () => {
  const gmail = { skipFolderPatterns: ['all mail', '[gmail]/starred', '[gmail]/important'], skipFolderNames: ['[gmail]'] };

  it('keeps every maintained folder, empty or not', () => {
    expect(planUidEpochRecoveryFolders([
      { path: 'INBOX', has_mail: false },
      { path: 'Projects', has_mail: false },
      { path: 'Archive', has_mail: true },
    ], gmail)).toEqual(['INBOX', 'Projects', 'Archive']);
  });

  it('does not populate an empty duplicate view but recovers a populated one', () => {
    expect(planUidEpochRecoveryFolders([
      { path: '[Gmail]/All Mail', has_mail: false },
      { path: '[Gmail]/Important', has_mail: true },
    ], gmail)).toEqual(['[Gmail]/Important']);
  });

  it('never marks a non-selectable namespace container', () => {
    expect(planUidEpochRecoveryFolders([{ path: '[Gmail]', has_mail: false }], gmail)).toEqual([]);
  });

  it('recovers an actively syncing duplicate view even while it is still empty', () => {
    expect(planUidEpochRecoveryFolders(
      [{ path: '[Gmail]/All Mail', has_mail: false }],
      gmail,
      ['[Gmail]/All Mail'],
    )).toEqual(['[Gmail]/All Mail']);
  });
});

// ── planRelocateRepairFolders — one corpus, Spam/Trash always separate ──────
describe('planRelocateRepairFolders', () => {
  it('repairs every selectable folder when there is no All Mail', () => {
    expect(planRelocateRepairFolders([
      { path: 'INBOX' }, { path: 'Archive' }, { path: 'NoSelect', no_select: true },
    ], new Set())).toEqual(['INBOX', 'Archive']);
  });

  it('prefers one All Mail pass plus Spam/Trash when All Mail is stored', () => {
    expect(planRelocateRepairFolders([
      { path: '[Gmail]/All Mail', special_use: '\\All' },
      { path: '[Gmail]/Spam', special_use: '\\Junk' },
      { path: '[Gmail]/Trash', special_use: '\\Trash' },
      { path: 'INBOX', special_use: '\\Inbox' },
    ], new Set(['[Gmail]/All Mail', 'INBOX']))).toEqual(['[Gmail]/All Mail', '[Gmail]/Spam', '[Gmail]/Trash']);
  });

  it('never repairs an unpopulated All Mail; covers stored folders and Spam/Trash', () => {
    expect(planRelocateRepairFolders([
      { path: '[Gmail]/All Mail', special_use: '\\All' },
      { path: '[Gmail]/Starred', special_use: '\\Flagged' },
      { path: '[Gmail]/Important', special_use: '\\Important' },
      { path: '[Gmail]/Spam', special_use: '\\Junk' },
      { path: '[Gmail]/Trash', special_use: '\\Trash' },
      { path: 'INBOX', special_use: '\\Inbox' },
      { path: 'Projects' },
    ], new Set(['INBOX', 'Projects']))).toEqual(['[Gmail]/Spam', '[Gmail]/Trash', 'INBOX', 'Projects']);
  });
});

// ── backfill completion markers ─────────────────────────────────────────────
describe('backfill completion markers', () => {
  it('is per folder and per UIDVALIDITY epoch', () => {
    const keys = new Set([backfillCompleteKey('INBOX', 7)]);
    expect(isBackfillMarkedComplete(keys, 'INBOX', 7)).toBe(true);
    expect(isBackfillMarkedComplete(keys, 'INBOX', 8)).toBe(false);
    expect(isBackfillMarkedComplete(keys, 'Archive', 7)).toBe(false);
    expect(isBackfillMarkedComplete(keys, 'INBOX', null)).toBe(false);
  });

  it('skips a folder already completed in the same epoch without opening a connection', async () => {
    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._healthCheckTimer); clearInterval(mgr._snippetSchedulerTimer);
    query.mockReset();
    query.mockImplementation(async (sql, params) => {
      if (String(sql).includes('SELECT uid_validity, total_count, uid_next FROM folders')) return { rows: [{ uid_validity: 7, total_count: 10 }] };
      if (String(sql).includes('FROM account_maintenance_state')) return { rows: String(params?.[1] ?? '').startsWith('uid_epoch_recheck:') ? [] : [{ exists: 1 }] };
      return { rows: [] };
    });
    const backfillAccount = { id: 'acct-bf', user_id: 'user-1', email_address: 'a@example.com', imap_host: 'imap.example.com' };

    await expect(mgr.backfillMessages(backfillAccount)).resolves.toBe('complete');
    // A completed marker means no backfill connection was even attempted.
    expect(query.mock.calls.some(([sql]) => String(sql).includes('SELECT * FROM email_accounts WHERE id = $1'))).toBe(false);
  });

  it('does not record completion while a stale-epoch UID diff is still required', async () => {
    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._healthCheckTimer); clearInterval(mgr._snippetSchedulerTimer);
    query.mockReset();
    let recheckReads = 0;
    query.mockImplementation(async (sql) => {
      const text = String(sql);
      if (text.includes('SELECT uid_validity, total_count, uid_next FROM folders')) return { rows: [{ uid_validity: 7, total_count: 10 }] };
      if (text.includes("details->>'token'")) {
        // The run starts before the stale observation; it lands while the run
        // is on the count shortcut, so the completion check must still see it.
        return { rows: recheckReads++ === 0 ? [] : [{ token: 't1' }] };
      }
      if (text.includes('FROM account_maintenance_state')) return { rows: [] };
      if (text.includes('SELECT COUNT(*) AS n')) return { rows: [{ n: 10 }] };
      if (text.includes('conversation_ingest_failures')) return { rows: [] };
      return { rows: [] };
    });
    const backfillAccount = { id: 'acct-bf', user_id: 'user-1', email_address: 'a@example.com', imap_host: 'imap.example.com' };

    await expect(mgr.backfillMessages(backfillAccount)).resolves.toBe('failed');
    expect(recheckReads).toBeGreaterThan(1);
    expect(query.mock.calls.some(([sql, params]) =>
      String(sql).includes('INSERT INTO account_maintenance_state')
      && JSON.stringify(params ?? []).includes(backfillCompleteKey('INBOX', 7)))).toBe(false);
  });

  it('records completion only when every row was projected into a conversation', async () => {
    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._healthCheckTimer); clearInterval(mgr._snippetSchedulerTimer);
    query.mockReset();
    query.mockImplementation(async sql => {
      const text = String(sql);
      if (text.includes('SELECT uid_validity, total_count, uid_next FROM folders')) return { rows: [{ uid_validity: 7, total_count: 10 }] };
      if (text.includes('FROM account_maintenance_state')) return { rows: [] };
      if (text.includes('SELECT COUNT(*) AS n, COALESCE(MAX(uid), 0) AS max_uid FROM messages')) return { rows: [{ n: 10 }] };
      if (text.includes('conversation_ingest_failures')) return { rows: [] };
      return { rows: [] };
    });
    const backfillAccount = { id: 'acct-bf', user_id: 'user-1', email_address: 'a@example.com', imap_host: 'imap.example.com' };

    await expect(mgr.backfillMessages(backfillAccount)).resolves.toBe('complete');
    expect(query.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO account_maintenance_state'))).toBe(true);
  });

  it('does not record completion while a folder still has unresolved conversation projections', async () => {
    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._healthCheckTimer); clearInterval(mgr._snippetSchedulerTimer);
    query.mockReset();
    query.mockImplementation(async sql => {
      const text = String(sql);
      if (text.includes('SELECT uid_validity, total_count, uid_next FROM folders')) return { rows: [{ uid_validity: 7, total_count: 10 }] };
      if (text.includes('FROM account_maintenance_state')) return { rows: [] };
      if (text.includes('SELECT COUNT(*) AS n, COALESCE(MAX(uid), 0) AS max_uid FROM messages')) return { rows: [{ n: 10 }] };
      if (text.includes('conversation_ingest_failures')) return { rows: [{ exists: 1 }] };
      return { rows: [] };
    });
    const backfillAccount = { id: 'acct-bf', user_id: 'user-1', email_address: 'a@example.com', imap_host: 'imap.example.com' };

    await expect(mgr.backfillMessages(backfillAccount)).resolves.toBe('failed');
    expect(query.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO account_maintenance_state'))).toBe(false);
  });
});

// ── syncFolderOnDemand — coalescing + STATUS gate ────────────────────────────
describe('syncFolderOnDemand', () => {
  const onDemandAccount = { id: 'acct-ondemand', user_id: 'user-1', email_address: 'a@example.com', imap_host: 'imap.example.com' };

  it('skips the sync when STATUS shows the folder is unchanged', async () => {
    query.mockReset();
    query.mockImplementation((sql) => {
      if (sql.includes('SELECT uid_next, total_count, unread_count')) return Promise.resolve({ rows: [{ uid_next: 100, total_count: 10, unread_count: 2 }] });
      return Promise.resolve({ rows: [] });
    });
    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._healthCheckTimer); clearInterval(mgr._snippetSchedulerTimer);
    mgr._fetchFolderStatus = vi.fn().mockResolvedValue({ uidNext: 100, messages: 10, unseen: 2 });

    const ran = await mgr.syncFolderOnDemand(onDemandAccount, 'Archive');

    expect(ran).toBe(false);
    expect(mgr._fetchFolderStatus).toHaveBeenCalledWith(onDemandAccount, 'Archive');
  });

  it('runs the sync when STATUS detects new mail', async () => {
    query.mockReset();
    query.mockImplementation((sql) => {
      if (sql.includes('SELECT uid_next, total_count, unread_count')) return Promise.resolve({ rows: [{ uid_next: 100, total_count: 10, unread_count: 2 }] });
      return Promise.resolve({ rows: [] });
    });
    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._healthCheckTimer); clearInterval(mgr._snippetSchedulerTimer);
    mgr._fetchFolderStatus = vi.fn().mockResolvedValue({ uidNext: 101, messages: 11, unseen: 3 });
    mgr.syncMessages = vi.fn().mockResolvedValue({ insertedCount: 1, broadcastedNewMessages: true });

    const ran = await mgr.syncFolderOnDemand(onDemandAccount, 'Archive');

    expect(ran).toBe(true);
    expect(mgr.syncMessages).toHaveBeenCalled();
  });

  it('coalesces concurrent demand calls into one sync', async () => {
    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._healthCheckTimer); clearInterval(mgr._snippetSchedulerTimer);
    let syncsStarted = 0;
    mgr._runOnDemandFolderSync = async function (this: ImapManager, account: EmailAccountRow, folder: string, key: string) {
      syncsStarted++;
      this.onDemandSyncing.add(key);
      await new Promise(r => setTimeout(r, 10));
      this.onDemandSyncing.delete(key);
      return true;
    };

    const [a, b] = await Promise.all([
      mgr.syncFolderOnDemand(onDemandAccount, 'Archive'),
      mgr.syncFolderOnDemand(onDemandAccount, 'Archive'),
    ]);

    expect(a).toBe(true);
    expect(b).toBe(true);
    expect(syncsStarted).toBe(1);
  });
});

// ── _refreshFolderStatuses — must not self-cancel the sync ──────────────────
describe('_refreshFolderStatuses', () => {
  const statusAccount = { id: 'acct-status', user_id: 'user-1', email_address: 'a@example.com', imap_host: 'imap.example.com' };

  it('does NOT write uid_next to DB when a change is detected (would self-cancel the sync)', async () => {
    query.mockReset();
    query.mockImplementation((sql) => {
      if (sql.includes('FROM folders WHERE account_id') && sql.includes('uid_next')) return Promise.resolve({ rows: [{ path: 'Archive', uid_next: 100 }] });
      return Promise.resolve({ rows: [] });
    });
    const client = mockImapClient({ status: vi.fn().mockResolvedValue({ uidNext: 101, messages: 11, unseen: 3 }) });
    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._healthCheckTimer); clearInterval(mgr._snippetSchedulerTimer);

    await ImapManager.prototype._refreshFolderStatuses.call(mgr, statusAccount, client, new Set(['Archive']));

    // Must queue the sync...
    expect(mgr._pendingFolderSyncs.has('acct-status:Archive')).toBe(true);
    // ...and must NOT have written uid_next to DB. Only total/unread may be updated.
    const uidNextWrites = query.mock.calls.filter(([sql]) => sql.includes('uid_next = $1'));
    expect(uidNextWrites).toHaveLength(0);
    // total/unread update is allowed (it doesn't gate the sync decision).
    const countUpdates = query.mock.calls.filter(([sql]) => sql.includes('total_count = COALESCE'));
    expect(countUpdates).toHaveLength(1);
  });

  it('advances uid_next only after the queued sync actually ingests the new mail', async () => {
    // End-to-end gate: cached uid_next=100 → STATUS reports 101 → the folder is
    // queued and the watermark is NOT advanced → the real syncMessages() run
    // inserts the new message → only then does uid_next become 101. If the
    // watermark were written at detection time, _folderNeedsSync() would later
    // compare 101 against 101 and skip the very fetch that was queued.
    const e2eAccount = {
      id: 'acct-status-e2e', user_id: 'user-1', email_address: 'me@example.com',
      imap_host: 'imap.example.com', gtd_enabled: false, categorization_enabled: false,
    };
    query.mockReset();
    parseMessage.mockReset();
    invalidateGtdConfigCache(e2eAccount.id);
    const folderUpserts: unknown[][] = [];
    query.mockImplementation((sql: string, params?: unknown[]) => {
      if (sql.includes('FROM folders WHERE account_id') && sql.includes('uid_next')) {
        return Promise.resolve({ rows: [{ path: 'INBOX', uid_next: 100 }] });
      }
      if (sql.includes('SELECT uid_validity, highest_modseq FROM folders')) {
        return Promise.resolve({ rows: [{ uid_validity: 100, highest_modseq: '500' }] });
      }
      if (sql.includes('COUNT(*) FILTER (WHERE is_read = false)')) return Promise.resolve({ rows: [{ n: 0 }] });
      if (sql.includes('COALESCE(MAX(uid), 0)')) return Promise.resolve({ rows: [{ max_uid: 100 }] });
      if (sql.includes('INSERT INTO folders')) {
        folderUpserts.push(params ?? []);
        return Promise.resolve({ rows: [] });
      }
      if (sql.includes('INSERT INTO messages')) return Promise.resolve({ rows: [{ id: 'msg-101', is_new: true }] });
      if (sql.includes('SELECT gtd_enabled, gtd_folders FROM email_accounts')) {
        return Promise.resolve({ rows: [{ gtd_enabled: false, gtd_folders: {} }] });
      }
      if (sql.includes("preferences->>'categorizationEnabled'")) return Promise.resolve({ rows: [{ val: false }] });
      return Promise.resolve({ rows: [] });
    });
    parseMessage.mockResolvedValue({
      deliveryAddresses: [],
      attributes: { emailId: null, threadId: null },
      senderName: 'External',
      senderEmail: 'them@example.com',
      uid: 101,
      messageId: null,
      subject: 'New mail',
      fromName: 'External',
      fromEmail: 'them@example.com',
      to: [], cc: [], replyTo: [],
      inReplyTo: null,
      references: null,
      date: new Date('2026-07-17T10:00:00Z'),
      snippet: 'hi',
      isRead: true,
      isStarred: false,
      hasAttachments: false,
      flags: ['\\Seen'],
      isBulk: false,
      parsedHeaders: {},
    });
    const client = mockImapClient({
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      mailbox: { exists: 11, uidNext: 101, uidValidity: 100, highestModseq: 500n },
      status: vi.fn().mockResolvedValue({ uidNext: 101, messages: 11, unseen: 3 }),
      fetch: vi.fn(async function* (range: string) { if (range === '101:101') yield { uid: 101 }; }),
    });
    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._healthCheckTimer); clearInterval(mgr._snippetSchedulerTimer);

    await ImapManager.prototype._refreshFolderStatuses.call(mgr, e2eAccount, client, new Set(['INBOX']));
    expect(mgr._pendingFolderSyncs.has('acct-status-e2e:INBOX')).toBe(true);
    // Detection alone must not move the watermark nor ingest anything — in
    // either write shape (folders upsert or a bare uid_next UPDATE).
    expect(folderUpserts).toHaveLength(0);
    expect(query.mock.calls.some(([sql]) => /uid_next\s*=/.test(String(sql)))).toBe(false);
    expect(query.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO messages'))).toBe(false);

    await ImapManager.prototype.syncMessages.call({}, e2eAccount, client, 'INBOX', 50, false, true);

    // The sync ingested the message and only then advanced uid_next to 101.
    expect(query.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO messages'))).toBe(true);
    expect(folderUpserts).toHaveLength(1);
    expect(Number(folderUpserts[0][5])).toBe(101);
  });

  it('writes nothing and queues nothing when STATUS matches the cache', async () => {
    query.mockReset();
    query.mockImplementation((sql) => {
      if (String(sql).includes('FROM folders WHERE account_id') && String(sql).includes('uid_next')) {
        return Promise.resolve({ rows: [{ path: 'Archive', uid_next: 100, total_count: 11, unread_count: 3 }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const client = mockImapClient({ status: vi.fn().mockResolvedValue({ uidNext: 100, messages: 11, unseen: 3 }) });
    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._healthCheckTimer); clearInterval(mgr._snippetSchedulerTimer);

    await ImapManager.prototype._refreshFolderStatuses.call(mgr, statusAccount, client, new Set(['Archive']));

    expect(mgr._pendingFolderSyncs.has('acct-status:Archive')).toBe(false);
    expect(query.mock.calls.some(([sql]) => String(sql).includes('total_count = COALESCE'))).toBe(false);
  });

  it('issues STATUS with bounded concurrency instead of one round trip at a time', async () => {
    const rows = Array.from({ length: 8 }, (_, index) => ({ path: `F${index}`, uid_next: 10, total_count: 0, unread_count: 0 }));
    query.mockReset();
    query.mockImplementation((sql) => {
      if (String(sql).includes('FROM folders WHERE account_id') && String(sql).includes('uid_next')) return Promise.resolve({ rows });
      return Promise.resolve({ rows: [] });
    });
    let inFlight = 0;
    let maxInFlight = 0;
    const status = vi.fn(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(resolve => setTimeout(resolve, 5));
      inFlight--;
      return { uidNext: 10, messages: 0, unseen: 0 };
    });
    const client = mockImapClient({ status });
    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._healthCheckTimer); clearInterval(mgr._snippetSchedulerTimer);

    await ImapManager.prototype._refreshFolderStatuses.call(mgr, statusAccount, client, new Set(rows.map(row => row.path)));

    expect(status).toHaveBeenCalledTimes(8);
    expect(maxInFlight).toBeGreaterThan(1); // pipelined, not strictly sequential
    expect(maxInFlight).toBeLessThanOrEqual(4); // but bounded
  });
});

// ── runPostRelocateRepair — SEARCH-ALL UID diff + durable marker ────────────
describe('runPostRelocateRepair', () => {
  const repairAccount = { id: 'acct-repair', user_id: 'user-1', email_address: 'a@example.com', imap_host: 'imap.example.com' };

  function repairMgr(
    serverUids: number[],
    localUids: number[],
    recovered: string[],
    opts: { failFolders?: string[]; remaining?: number[] | ((folder: string) => number[]) } = {},
  ) {
    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._healthCheckTimer); clearInterval(mgr._snippetSchedulerTimer);
    (mgr as unknown as { repairFolderMissingUids: (account: unknown, folder: string) => Promise<{ recovered: number; remaining: number[] }> }).repairFolderMissingUids =
      async (_account: unknown, folder: string) => {
        if (opts.failFolders?.includes(folder)) throw new Error('mailbox gone');
        const have = new Set(localUids);
        const missing = serverUids.filter(uid => !have.has(uid));
        for (const uid of missing) recovered.push(`${folder}:${uid}`);
        const remaining = typeof opts.remaining === 'function' ? opts.remaining(folder) : opts.remaining ?? [];
        return { recovered: missing.length, remaining };
      };
    mgr.broadcast = vi.fn();
    return mgr;
  }

  function markerMock(folderRows: Array<{ path: string; no_select: boolean; special_use?: string | null }>, populatedFolders: string[] = []) {
    query.mockImplementation((sql) => {
      if (typeof sql === 'string' && sql.includes('FROM account_maintenance_state')) {
        return Promise.resolve({ rows: [] }); // marker absent → repair runs
      }
      if (typeof sql === 'string' && sql.includes('SELECT path, no_select, special_use FROM folders')) {
        return Promise.resolve({ rows: folderRows });
      }
      if (typeof sql === 'string' && sql.includes('SELECT DISTINCT folder FROM messages')) {
        return Promise.resolve({ rows: populatedFolders.map(folder => ({ folder })) });
      }
      return Promise.resolve({ rows: [] });
    });
  }

  it('recovers a missing UID the bounded sync window would never revisit', async () => {
    query.mockReset();
    markerMock([{ path: 'Archive', no_select: false }]);
    const recovered: string[] = [];
    const mgr = repairMgr([1, 2, 3, 4, 5, 500, 501], [1, 2, 4, 5, 500, 501], recovered);

    const result = await ImapManager.prototype.runPostRelocateRepair.call(mgr, repairAccount);

    expect(recovered).toEqual(['Archive:3']);
    expect(result).toEqual({ foldersRefreshed: 1, uidsRecovered: 1 });
    const markerWrites = query.mock.calls.filter(([sql]) =>
      String(sql).includes('INSERT INTO account_maintenance_state'));
    expect(markerWrites.length).toBeGreaterThanOrEqual(1);
  });

  it('skips entirely when the durable marker is already present', async () => {
    query.mockReset();
    query.mockImplementation((sql) => {
      if (typeof sql === 'string' && sql.includes('FROM account_maintenance_state')) {
        return Promise.resolve({ rows: [{ completed_at: new Date().toISOString() }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const recovered: string[] = [];
    const mgr = repairMgr([1, 2, 3], [1], recovered);

    const result = await ImapManager.prototype.runPostRelocateRepair.call(mgr, repairAccount);

    expect(recovered).toEqual([]);
    expect(result).toEqual({ foldersRefreshed: 0, uidsRecovered: 0 });
  });

  it('runs again when a previous attempt left the marker unset', async () => {
    query.mockReset();
    query.mockImplementation((sql) => {
      // A failed run writes no completed_at: NULL row (or no row) → retry.
      if (typeof sql === 'string' && sql.includes('FROM account_maintenance_state')) {
        return Promise.resolve({ rows: [{ completed_at: null }] });
      }
      if (typeof sql === 'string' && sql.includes('SELECT path, no_select, special_use FROM folders')) {
        return Promise.resolve({ rows: [{ path: 'INBOX', no_select: false }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const recovered: string[] = [];
    const mgr = repairMgr([1, 2], [1], recovered);

    const result = await ImapManager.prototype.runPostRelocateRepair.call(mgr, repairAccount);

    expect(recovered).toEqual(['INBOX:2']);
    expect(result).toEqual({ foldersRefreshed: 1, uidsRecovered: 1 });
  });

  it('withholds the marker when a folder still has missing UIDs after repair', async () => {
    query.mockReset();
    markerMock([{ path: 'INBOX', no_select: false }]);
    const recovered: string[] = [];
    // ingest "succeeded" but UID 3 still missing (e.g. parse error) → no marker.
    const mgr = repairMgr([1, 2, 3], [1, 2], recovered, { remaining: [3] });

    const result = await ImapManager.prototype.runPostRelocateRepair.call(mgr, repairAccount);

    expect(recovered).toEqual(['INBOX:3']);
    expect(result.foldersRefreshed).toBe(0);
    const markerWrites = query.mock.calls.filter(([sql]) =>
      String(sql).includes('INSERT INTO account_maintenance_state'));
    expect(markerWrites).toHaveLength(0);
  });

  it('tolerates a failing folder and still reports the rest', async () => {
    query.mockReset();
    markerMock([
      { path: 'INBOX', no_select: false },
      { path: 'Broken', no_select: false },
    ]);
    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._healthCheckTimer); clearInterval(mgr._snippetSchedulerTimer);
    (mgr as unknown as { repairFolderMissingUids: (account: unknown, folder: string) => Promise<{ recovered: number; remaining: number[] }> }).repairFolderMissingUids =
      async (_account: unknown, folder: string) => {
        if (folder === 'Broken') throw new Error('mailbox gone');
        return { recovered: 0, remaining: [] };
      };
    mgr.broadcast = vi.fn();

    const result = await ImapManager.prototype.runPostRelocateRepair.call(mgr, repairAccount);

    // Broken failed → marker must NOT be written (repair retries next tick).
    expect(result.foldersRefreshed).toBe(1);
    expect(result.uidsRecovered).toBe(0);
    const markerWrites = query.mock.calls.filter(([sql]) =>
      String(sql).includes('INSERT INTO account_maintenance_state'));
    expect(markerWrites).toHaveLength(0);
  });

  it('does not mark an empty folder list as repaired', async () => {
    query.mockReset();
    markerMock([]);
    const recovered: string[] = [];
    const mgr = repairMgr([1, 2, 3], [1], recovered);

    const result = await ImapManager.prototype.runPostRelocateRepair.call(mgr, repairAccount);

    expect(recovered).toEqual([]);
    expect(result).toEqual({ foldersRefreshed: 0, uidsRecovered: 0 });
    const markerWrites = query.mock.calls.filter(([sql]) =>
      String(sql).includes('INSERT INTO account_maintenance_state'));
    expect(markerWrites).toHaveLength(0);
  });

  it('covers Spam and Trash separately from All Mail, and never ingests an unpopulated All Mail', async () => {
    query.mockReset();
    markerMock([
      { path: '[Gmail]/All Mail', no_select: false, special_use: '\\All' },
      { path: '[Gmail]/Spam', no_select: false, special_use: '\\Junk' },
      { path: '[Gmail]/Trash', no_select: false, special_use: '\\Trash' },
      { path: 'INBOX', no_select: false, special_use: '\\Inbox' },
      { path: 'Projects', no_select: false, special_use: null },
    ], ['INBOX', 'Projects']);
    const visited: string[] = [];
    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._healthCheckTimer); clearInterval(mgr._snippetSchedulerTimer);
    (mgr as unknown as { repairFolderMissingUids: (account: unknown, folder: string) => Promise<{ recovered: number; remaining: number[] }> }).repairFolderMissingUids =
      async (_account: unknown, folder: string) => { visited.push(folder); return { recovered: 0, remaining: [] }; };
    mgr.broadcast = vi.fn();

    await ImapManager.prototype.runPostRelocateRepair.call(mgr, repairAccount);

    // All Mail holds no local rows → not repaired (it would duplicate the mailbox);
    // Spam/Trash are excluded from All Mail so they are always covered; common
    // folders with local rows are repaired directly.
    expect(visited).toEqual(expect.arrayContaining(['[Gmail]/Spam', '[Gmail]/Trash', 'INBOX', 'Projects']));
    expect(visited).not.toContain('[Gmail]/All Mail');
  });

  it('prefers one All Mail pass over the common folders when All Mail is already stored', async () => {
    query.mockReset();
    markerMock([
      { path: '[Gmail]/All Mail', no_select: false, special_use: '\\All' },
      { path: '[Gmail]/Spam', no_select: false, special_use: '\\Junk' },
      { path: '[Gmail]/Trash', no_select: false, special_use: '\\Trash' },
      { path: 'INBOX', no_select: false, special_use: '\\Inbox' },
    ], ['[Gmail]/All Mail', 'INBOX']);
    const visited: string[] = [];
    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._healthCheckTimer); clearInterval(mgr._snippetSchedulerTimer);
    (mgr as unknown as { repairFolderMissingUids: (account: unknown, folder: string) => Promise<{ recovered: number; remaining: number[] }> }).repairFolderMissingUids =
      async (_account: unknown, folder: string) => { visited.push(folder); return { recovered: 0, remaining: [] }; };
    mgr.broadcast = vi.fn();

    await ImapManager.prototype.runPostRelocateRepair.call(mgr, repairAccount);

    expect(visited).toEqual(['[Gmail]/All Mail', '[Gmail]/Spam', '[Gmail]/Trash']);
  });
});

// ── moveSpamCopy — exactly one IMAP MOVE per physical copy ──────────────────
// Regression for the double-MOVE: the old body fired moveMessage once inside
// an eagerly-started promise AND a second time for the first caller.

describe('moveSpamCopy', () => {
  const spamAccount = { id: 'acct-spam', user_id: 'user-1', email_address: 'a@example.com', imap_host: 'imap.example.com' };

  function spamMgr(moveImpl: (account: unknown, uid: unknown, from: string, to: string) => Promise<number | null>) {
    const mgr = new ImapManager({ clients: new Set() });
    clearInterval(mgr._healthCheckTimer); clearInterval(mgr._snippetSchedulerTimer);
    (mgr as unknown as { moveMessage: typeof moveImpl }).moveMessage = moveImpl;
    return mgr;
  }

  beforeEach(() => query.mockReset());

  function mockAccountRow() {
    query.mockImplementation((sql: unknown) => {
      if (typeof sql === 'string' && sql.includes('SELECT * FROM email_accounts WHERE id = $1')) {
        return Promise.resolve({ rows: [spamAccount] });
      }
      return Promise.resolve({ rows: [] });
    });
  }

  it('issues exactly one moveMessage for a single caller', async () => {
    mockAccountRow();
    const moveMessage = vi.fn().mockResolvedValue(777);
    const mgr = spamMgr(moveMessage);

    const newUid = await mgr.moveSpamCopy('acct-spam', 123, 'INBOX', 'Spam');

    expect(newUid).toBe(777);
    expect(moveMessage).toHaveBeenCalledTimes(1);
    expect(moveMessage).toHaveBeenCalledWith(spamAccount, 123, 'INBOX', 'Spam');
  });

  it('coalesces two concurrent callers into one MOVE with the same newUid', async () => {
    mockAccountRow();
    let resolveMove!: (uid: number) => void;
    const gate = new Promise<number>(resolve => { resolveMove = resolve; });
    const moveMessage = vi.fn().mockReturnValue(gate);
    const mgr = spamMgr(moveMessage);

    const first = mgr.moveSpamCopy('acct-spam', 123, 'INBOX', 'Spam');
    // Let the first caller register its inflight (it awaits the account query first).
    await vi.waitFor(() => expect(moveMessage).toHaveBeenCalledTimes(1));
    const second = mgr.moveSpamCopy('acct-spam', 123, 'INBOX', 'Spam');
    // Attach handlers before resolving — second shares the first's inflight.
    const both = Promise.all([first, second]);
    resolveMove(4242);
    const [uidA, uidB] = await both;

    expect(uidA).toBe(4242);
    expect(uidB).toBe(4242);
    expect(moveMessage).toHaveBeenCalledTimes(1);
  });

  it('does not issue a second MOVE on reject and clears the inflight', async () => {
    mockAccountRow();
    const moveMessage = vi.fn()
      .mockRejectedValueOnce(new Error('IMAP down'))
      .mockResolvedValue(999);
    const mgr = spamMgr(moveMessage);

    await expect(mgr.moveSpamCopy('acct-spam', 123, 'INBOX', 'Spam')).rejects.toThrow('IMAP down');
    expect(moveMessage).toHaveBeenCalledTimes(1);

    // Rejected inflight is cleared: a later caller retries (no unhandled rejection leaks).
    const newUid = await mgr.moveSpamCopy('acct-spam', 123, 'INBOX', 'Spam');
    expect(newUid).toBe(999);
    expect(moveMessage).toHaveBeenCalledTimes(2);
  });
});

// The IMAP loops were written against the legacy `protocol` column, and the in-place Microsoft cutover
// writes `protocol = 'microsoft_graph'` so they skip a native account. That makes the transport a
// property of a different column than the one these queries filter on, so the authoritative
// `mail_transport` is checked too: a native account must stay invisible to IMAP even if `protocol` is
// ever reset by the reconnect route, a repair or an operator.
describe('the IMAP account discovery is guarded on the authoritative transport', () => {
  it('filters a native account out of the startup connect, whatever protocol says', async () => {
    const { query } = await import('./db.js');
    vi.mocked(query).mockReset().mockResolvedValue({ rows: [] });

    const { ImapManager } = await import('./imapManager.js');
    await new ImapManager({} as never).connectAllForUser('user-1');

    const accountQuery = vi.mocked(query).mock.calls.map(call => String(call[0])).find(sql => sql.includes('FROM email_accounts'));
    expect(accountQuery).toBeDefined();
    expect(accountQuery).toContain('protocol');
    expect(accountQuery).toContain("mail_transport IS NULL OR mail_transport = 'imap_smtp'");
  });
});

// The shared visible-body warmer chooses the correct transport and never opens
// an IMAP connection for a native provider account.
describe('folder body prefetch and the account transport', () => {
  it.each(['microsoft_graph', 'gmail_api'])('delegates %s to the native reader', async transport => {
    const selected = { id: 'acct-1', user_id: 'user-1', mail_transport: transport };
    vi.mocked(query).mockReset().mockResolvedValueOnce({ rows: [selected] });
    vi.mocked(prefetchVisibleBodies).mockReset().mockResolvedValue(undefined);
    const mgr = new ImapManager({} as never);
    const imapRead = vi.spyOn(mgr, 'fetchMessageBody');
    await mgr.prefetchFolderBodies('acct-1', ['11111111-1111-1111-1111-111111111111']);
    expect(query).toHaveBeenCalledTimes(1);
    expect(prefetchVisibleBodies).toHaveBeenCalledWith(selected, ['11111111-1111-1111-1111-111111111111'], expect.any(Function), expect.objectContaining({ isSyncRunning: expect.any(Function) }));
    const reader = vi.mocked(prefetchVisibleBodies).mock.calls[0][2];
    const message = { id:'m', uid:1, folder:'INBOX', provider_message_id:'remote', row_version:1 };
    await reader(message);
    expect(readNativePrefetchBody).toHaveBeenCalledWith(selected, message);
    expect(imapRead).not.toHaveBeenCalled();
    imapRead.mockRestore();
  });

  it('delegates IMAP reads through the same bounded policy', async () => {
    const selected = { id:'acct-1', user_id:'user-1', mail_transport:'imap_smtp' };
    query.mockReset().mockResolvedValueOnce({ rows:[selected] });
    vi.mocked(prefetchVisibleBodies).mockReset().mockResolvedValue(undefined);
    const mgr = new ImapManager({} as never);
    const read = vi.spyOn(mgr,'fetchMessageBody').mockResolvedValue({ html:null,text:'body',attachments:[] });
    await mgr.prefetchFolderBodies('acct-1',['11111111-1111-1111-1111-111111111111']);
    expect(prefetchVisibleBodies).toHaveBeenCalledOnce();
    await vi.mocked(prefetchVisibleBodies).mock.calls[0][2]({ id:'m',uid:42,folder:'INBOX',provider_message_id:null,row_version:1 });
    expect(read).toHaveBeenCalledWith(selected,42,'INBOX');
    read.mockRestore();
  });
});

// The GTD transition path reaches `removeMessageCopy` to drop a label copy. On a
// native account there is no IMAP session to delete it with, so the provider is asked
// instead — the same path that would otherwise build label copies and then fail to
// remove them.
vi.mock('./providers/microsoft/graphMailMove.js', () => ({ deleteGraphMessagePermanently: vi.fn(async () => ({ deleted: true })) }));
vi.mock('./providers/microsoft/graphMailSync.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./providers/microsoft/graphMailSync.js')>();
  return {
    ...actual,
    graphFolderIdForPath: vi.fn(async () => 'graph-todo'),
    syncGraphMailFoldersForAccount: vi.fn(async () => []),
  };
});
vi.mock('./providers/microsoft/graphMailMutations.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./providers/microsoft/graphMailMutations.js')>();
  return { ...actual, graphCreateMailFolder: vi.fn(async () => ({ id: 'graph-todo' })) };
});
vi.mock('./providers/google/gmailMailSync.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./providers/google/gmailMailSync.js')>();
  return {
    ...actual,
    gmailLabelIdForPath: vi.fn(async () => 'gmail-todo'),
    syncGmailMailLabelsForAccount: vi.fn(async () => []),
  };
});
vi.mock('./providers/google/gmailMailMutations.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./providers/google/gmailMailMutations.js')>();
  return { ...actual, gmailCreateLabel: vi.fn(async () => ({ id: 'gmail-todo' })) };
});

describe('removing a message copy on a native account', () => {
  it('asks the provider rather than IMAP', async () => {
    const { query } = await import('./db.js');
    vi.mocked(query).mockReset()
      .mockResolvedValueOnce({ rows: [{ id: 'acct-1', user_id: 'user-1', mail_transport: 'microsoft_graph', provider_connection_id: 'connection-1' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'msg-1', provider_message_id: 'AAMkAD-1' }] })
      .mockResolvedValueOnce({ rows: [{ removed: true }] })
      // The helper's fire-and-forget count adjustment queries again; anything past the
      // three arranged answers resolves empty rather than undefined.
      .mockResolvedValue({ rows: [], rowCount: 0 });

    const { ImapManager } = await import('./imapManager.js');
    const manager = new ImapManager({} as never);
    const permanentDelete = vi.spyOn(manager, 'permanentDeleteMessage').mockResolvedValue(undefined);

    await manager.removeMessageCopy('acct-1', 42, 'GTD/Todo');
    // The IMAP delete is never attempted for an account that has no IMAP session.
    expect(permanentDelete).not.toHaveBeenCalled();
    // The provider removal is asked for the copy's own identity.
    const { deleteGraphMessagePermanently } = await import('./providers/microsoft/graphMailMove.js');
    expect(vi.mocked(deleteGraphMessagePermanently)).toHaveBeenCalledWith(expect.objectContaining({
      accountId: 'acct-1', resourceId: 'msg-1', providerMessageId: 'AAMkAD-1',
    }));
  });
});

// GTD's setup step and the labels capability both ensure a folder, and the branch for a
// native account lives in `ensureFolder` so neither of them needs its own copy of the rule.
describe('ensuring a folder on a native account', () => {
  it('creates and discovers it at the provider instead of opening an IMAP session', async () => {
    const { query } = await import('./db.js');
    vi.mocked(query).mockReset();
    // Not discovered before the create, discovered after it — which is what makes the
    // difference between "already there" and "created now".
    const { graphFolderIdForPath } = await import('./providers/microsoft/graphMailSync.js');
    vi.mocked(graphFolderIdForPath).mockReset().mockResolvedValueOnce(null as never).mockResolvedValue('graph-todo' as never);
    const { ImapManager } = await import('./imapManager.js');
    const manager = new ImapManager({} as never);

    const result = await manager.ensureFolder(
      { id: 'acct-1', user_id: 'user-1', mail_transport: 'microsoft_graph', provider_connection_id: 'connection-1' } as never,
      'GTD/Todo',
    );

    const { graphCreateMailFolder } = await import('./providers/microsoft/graphMailMutations.js');
    const { syncGraphMailFoldersForAccount } = await import('./providers/microsoft/graphMailSync.js');
    expect(vi.mocked(graphCreateMailFolder)).toHaveBeenCalledWith(expect.objectContaining({ connectionId: 'connection-1' }), 'GTD/Todo');
    // Discovery is what produces the local row and collection, so it must run.
    expect(vi.mocked(syncGraphMailFoldersForAccount)).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'acct-1' }));
    expect(result).toEqual({ path: 'GTD/Todo', created: true });
  });

  it('creates and discovers a Gmail label instead of calling Graph', async () => {
    const { gmailLabelIdForPath } = await import('./providers/google/gmailMailSync.js');
    vi.mocked(gmailLabelIdForPath).mockReset().mockResolvedValueOnce(null as never).mockResolvedValue('gmail-todo' as never);
    const { graphCreateMailFolder } = await import('./providers/microsoft/graphMailMutations.js');
    vi.mocked(graphCreateMailFolder).mockClear();
    const { ImapManager } = await import('./imapManager.js');
    const manager = new ImapManager({} as never);

    const result = await manager.ensureFolder(
      { id: 'acct-1', user_id: 'user-1', mail_transport: 'gmail_api', provider_connection_id: 'connection-1' } as never,
      'GTD/Todo',
    );

    const { gmailCreateLabel } = await import('./providers/google/gmailMailMutations.js');
    const { syncGmailMailLabelsForAccount } = await import('./providers/google/gmailMailSync.js');
    expect(vi.mocked(gmailCreateLabel)).toHaveBeenCalledWith(expect.objectContaining({ connectionId: 'connection-1' }), 'GTD/Todo');
    // Discovery is what produces the local row and collection, so it must run.
    expect(vi.mocked(syncGmailMailLabelsForAccount)).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'acct-1' }));
    expect(vi.mocked(graphCreateMailFolder)).not.toHaveBeenCalled();
    expect(result).toEqual({ path: 'GTD/Todo', created: true });
  });
});


describe('durable IMAP flag observation and writes', () => {
  let sequence = 0;
  beforeEach(() => {
    query.mockReset();
    query.mockResolvedValue({ rows: [], rowCount: 0 });
    vi.mocked(deferMailFlagReadback).mockReset();
    vi.mocked(deferMailFlagReadback).mockResolvedValue(undefined);
    vi.mocked(enqueueMailFlagIntent).mockClear();
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true, allowNonstandardPorts: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
  });

  function transport(options: { epoch?: bigint; failWrite?: boolean; flags?: Set<string>; absent?: boolean; omitFlags?: boolean } = {}) {
    const release = vi.fn();
    const client = mockImapClient(Object.assign(new EventEmitter(), {
      authenticated: true,
      connect: vi.fn(async () => {}),
      logout: vi.fn(async () => {}),
      close: vi.fn(),
      mailbox: { exists: 6000, uidValidity: options.epoch ?? 7n, path: 'INBOX' },
      getMailboxLock: vi.fn(async () => ({ release })),
      fetch: vi.fn(() => (async function* () {
        if (!options.absent) yield { uid: 1, flags: options.omitFlags ? undefined : options.flags ?? new Set(['\\Seen']) };
      })()),
      messageFlagsAdd: vi.fn(async () => {
        if (options.failWrite) throw new Error('Socket closed after STORE');
        return true;
      }),
      messageFlagsRemove: vi.fn(async () => true),
    }));
    ImapFlow.mockImplementation(function () { return client; });
    const account = { ...baseAccount, id: `flag-transport-${++sequence}` };
    return { client, account, release };
  }

  it('does not write a reused UID after UIDVALIDITY changed', async () => {
    const { client, account, release } = transport({ epoch: 8n });
    await expect(ImapManager.prototype.setFlag(account, 1, 'INBOX', '\\Seen', true, 7))
      .rejects.toMatchObject({ code: 'MAIL_IDENTITY_CHANGED' });
    expect(client.messageFlagsAdd).not.toHaveBeenCalled();
    expect(client.fetch).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  it('refuses a persisted intent without a known UIDVALIDITY', async () => {
    const { client, account } = transport();
    await expect(ImapManager.prototype.setFlag(account, 1, 'INBOX', '\\Seen', true, null))
      .rejects.toMatchObject({ code: 'MAIL_IDENTITY_CHANGED' });
    expect(client.messageFlagsAdd).not.toHaveBeenCalled();
  });

  it('keeps a transient mailbox-lock failure retryable before STORE', async () => {
    const { client, account } = transport();
    client.getMailboxLock.mockRejectedValue(new Error('Synthetic connection reset before SELECT completed'));
    await expect(ImapManager.prototype.setFlag(account, 1, 'INBOX', '\\Seen', true, 7))
      .rejects.toMatchObject({ code: 'MAIL_FLAG_NOT_DISPATCHED', cause: expect.any(Error) });
    expect(client.messageFlagsAdd).not.toHaveBeenCalled();
  });

  it('does not blindly retry a STORE whose response was lost', async () => {
    const { client, account } = transport({ failWrite: true });
    await expect(ImapManager.prototype.setFlag(account, 1, 'INBOX', '\\Seen', true, 7))
      .rejects.toThrow('Socket closed after STORE');
    expect(client.messageFlagsAdd).toHaveBeenCalledTimes(1);
  });

  it('closes a timed-out lock and never dispatches when that old lock later resolves', async () => {
    vi.useFakeTimers();
    try {
      const { client, account, release } = transport();
      let finishLock: () => void = () => {};
      const gate = new Promise<void>(resolve => { finishLock = resolve; });
      client.getMailboxLock.mockImplementation(async () => { await gate; return { release }; });
      const operation = ImapManager.prototype.setFlag(account, 1, 'INBOX', '\\Seen', true, 7);
      const rejected = expect(operation).rejects.toMatchObject({ code: 'MAIL_FLAG_NOT_DISPATCHED' });
      await vi.advanceTimersByTimeAsync(45_001);
      await rejected;
      expect(client.close).toHaveBeenCalledTimes(1);
      finishLock();
      await vi.advanceTimersByTimeAsync(0);
      expect(client.messageFlagsAdd).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('writes both ordinary read and star flags with UID addressing', async () => {
    const { client, account } = transport();
    await ImapManager.prototype.setFlag(account, 1, 'INBOX', '\\Seen', true, 7);
    await ImapManager.prototype.setFlag(account, 1, 'INBOX', '\\Flagged', false, 7);
    expect(client.messageFlagsAdd).toHaveBeenCalledWith('1', ['\\Seen'], { uid: true });
    expect(client.messageFlagsRemove).toHaveBeenCalledWith('1', ['\\Flagged'], { uid: true });
  });

  it('reads an old exact UID outside the recent 200/5000 windows', async () => {
    const { client, account } = transport({ flags: new Set(['\\Flagged']) });
    await expect(ImapManager.prototype.readMessageFlags(account, 1, 'INBOX', '7'))
      .resolves.toEqual({ isRead: false, isStarred: true });
    expect(client.fetch).toHaveBeenCalledWith('1', { uid: true, flags: true }, { uid: true });
  });

  it('distinguishes a missing UID from observed unread/unstarred flags', async () => {
    const { account } = transport({ absent: true });
    await expect(ImapManager.prototype.readMessageFlags(account, 1, 'INBOX', 7)).resolves.toBeNull();
  });

  it('does not interpret an incomplete FETCH response as unread and unstarred', async () => {
    const { account } = transport({ omitFlags: true });
    await expect(ImapManager.prototype.readMessageFlags(account, 1, 'INBOX', 7))
      .rejects.toThrow('IMAP flag readback omitted flags');
  });

  it('does not read another UID epoch while reconciling an unknown result', async () => {
    const { client, account } = transport({ epoch: 9n });
    await expect(ImapManager.prototype.readMessageFlags(account, 1, 'INBOX', 7))
      .rejects.toMatchObject({ code: 'MAIL_IDENTITY_CHANGED' });
    expect(client.fetch).not.toHaveBeenCalled();
  });

  it('persists protected observations before applying the delta', async () => {
    const operations: string[] = [];
    query.mockImplementation(async sql => {
      if (sql.includes('FOR UPDATE')) {
        operations.push('lock');
        return { rows: [{ id: 'message-1', protected: true }], rowCount: 1 };
      }
      operations.push('update');
      return { rows: [], rowCount: 0 };
    });
    vi.mocked(deferMailFlagReadback).mockImplementation(async id => {
      expect(id).toBe('message-1');
      operations.push('defer');
    });
    await ImapManager.prototype._applyFlagUpdates(baseAccount, 'INBOX', [{ uid: 1, isRead: false, isStarred: false }]);
    expect(operations).toEqual(['lock', 'defer', 'update']);
  });

  it('does not consume a protected observation when durable storage fails', async () => {
    query.mockResolvedValue({ rows: [{ id: 'message-1', protected: true }], rowCount: 1 });
    vi.mocked(deferMailFlagReadback).mockRejectedValue(new Error('Synthetic database unavailable'));
    await expect(ImapManager.prototype._applyFlagUpdates(baseAccount, 'INBOX', [{ uid: 1, isRead: false }]))
      .rejects.toThrow('Could not persist IMAP flag observation');
    expect(query.mock.calls.some(([sql]) => sql.includes('UPDATE messages SET'))).toBe(false);
  });

  it('does not misclassify a row data failure as a lost flag observation', async () => {
    const rowError = Object.assign(new Error('Synthetic invalid character'), { code: '22021' });
    query.mockImplementation(async sql => {
      if (sql.includes('UPDATE messages SET')) throw rowError;
      return { rows: [{ id: 'message-1', protected: true }], rowCount: 1 };
    });
    await expect(ImapManager.prototype._applyFlagUpdates(baseAccount, 'INBOX', [{ uid: 1, isRead: false }]))
      .rejects.toBe(rowError);
    vi.mocked(deferMailFlagReadback).mockRejectedValue(rowError);
    await expect(ImapManager.prototype._applyFlagUpdates(baseAccount, 'INBOX', [{ uid: 1, isRead: false }]))
      .rejects.toThrow('Could not persist IMAP flag observation');
  });

  it('awaits durable persistence for a legacy flag enqueue', async () => {
    query.mockResolvedValue({ rows: [{ user_id: 'owner-1' }] });
    await ImapManager.prototype._enqueueFlagPush('account-1', 'message-1', '\\Seen', true);
    expect(enqueueMailFlagIntent).toHaveBeenCalledWith({ userId: 'owner-1', accountId: 'account-1', messageId: 'message-1', flag: '\\Seen', value: true });
    vi.mocked(enqueueMailFlagIntent).mockRejectedValueOnce(new Error('Database unavailable'));
    await expect(ImapManager.prototype._enqueueFlagPush('account-1', 'message-1', '\\Seen', true))
      .rejects.toThrow('Database unavailable');
  });

  it('does not let a legacy acknowledgement erase a later durable generation', () => {
    ImapManager.prototype._resolveFlagPush('account-1', 'message-1', '\\Seen');
    expect(query).not.toHaveBeenCalled();
  });
});


describe('manual IMAP reindex outcomes', () => {
  let manager: ImapManager;
  beforeEach(() => {
    vi.resetAllMocks();
    manager = new ImapManager({ clients: new Set() });
    clearInterval(manager._healthCheckTimer); clearInterval(manager._snippetSchedulerTimer);
    vi.spyOn(manager, 'broadcast').mockImplementation(() => {});
    vi.spyOn(manager, 'refreshBulkFlags').mockResolvedValue(undefined);
    vi.spyOn(manager, 'startSnippetIndexer').mockResolvedValue(undefined);
    query.mockResolvedValue({ rows: [] });
  });
  afterEach(() => { vi.restoreAllMocks(); });
  it('reports an already active full backfill without claiming completion', async () => {
    manager.backfillAllRunning.add(baseAccount.id);
    const backfill = vi.spyOn(manager, 'backfillMessages');
    await expect(manager.backfillAllFolders(baseAccount)).resolves.toEqual({ ran: false, failedFolders: 0, skippedFolders: 0 });
    expect(backfill).not.toHaveBeenCalled();
  });
  it('reports a folder failure even when backfillMessages catches the error', async () => {
    query.mockRejectedValue(new Error('folder lookup failed'));
    await expect(manager.backfillMessages(baseAccount)).resolves.toBe('failed');
    expect(manager.backfillRunning.size).toBe(0);
  });
  it('distinguishes verified cached coverage from an active folder backfill', async () => {
    query.mockResolvedValueOnce({ rows: [{ uid_validity: 1, total_count: 5 }] })
      .mockResolvedValueOnce({ rows: [] }) // no stale-epoch recheck required
      .mockResolvedValueOnce({ rows: [] }) // no completion marker yet
      .mockResolvedValueOnce({ rows: [{ n: 5 }] }); // cached-message count
    await expect(manager.backfillMessages(baseAccount)).resolves.toBe('complete');
    expect(query.mock.calls.some(([sql]) => String(sql).includes('SELECT COUNT(*) AS n'))).toBe(true);
    manager.backfillRunning.add(`${baseAccount.id}:INBOX`);
    await expect(manager.backfillMessages(baseAccount)).resolves.toBe('already_running');
  });
  it('continues across failed and busy folders and counts both without false success', async () => {
    query.mockResolvedValueOnce({ rows: [{ path: 'Archive' }, { path: 'Sent' }] });
    vi.spyOn(manager, 'backfillMessages').mockResolvedValueOnce('failed').mockResolvedValueOnce('already_running').mockResolvedValueOnce('complete');
    await expect(manager.backfillAllFolders(baseAccount)).resolves.toEqual({ ran: true, failedFolders: 1, skippedFolders: 1 });
    expect(manager.backfillMessages).toHaveBeenCalledTimes(3);
    expect(manager.backfillAllRunning.size).toBe(0);
  });
  it('does not report success after a per-message parser failure was logged and skipped', async () => {
    const acct = { ...baseAccount, enabled: true };
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true, allowNonstandardPorts: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    decrypt.mockReturnValue('test-password');
    query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM email_accounts')) return { rows: [acct] };
      if (sql.includes('COUNT(*) as count')) return { rows: [{ count: '0', max_uid: 0 }] };
      return { rows: [] };
    });
    const client = mockImapClient(Object.assign(new EventEmitter(), {
      connect: vi.fn(async () => {}), logout: vi.fn(async () => {}), close: vi.fn(),
      getMailboxLock: vi.fn(async () => ({ release: vi.fn() })),
      mailbox: { path: 'INBOX', exists: 1, uidValidity: 1 },
      search: vi.fn(async () => [1]), capabilities: new Set<string>(),
      fetch: async function* () { yield { uid: 1 }; },
    }));
    ImapFlow.mockImplementation(function () { return client; });
    parseMessage.mockRejectedValue(new Error('invalid message'));
    await expect(manager.backfillMessages(acct)).resolves.toBe('failed');
    expect(parseMessage).toHaveBeenCalledOnce();
    expect(manager.backfillRunning.size).toBe(0);
  });
  it('returns success only after each applicable folder completes', async () => {
    query.mockResolvedValueOnce({ rows: [{ path: 'Archive' }] });
    vi.spyOn(manager, 'backfillMessages').mockResolvedValue('complete');
    await expect(manager.backfillAllFolders(baseAccount)).resolves.toEqual({ ran: true, failedFolders: 0, skippedFolders: 0 });
    expect(manager.backfillMessages).toHaveBeenNthCalledWith(1, baseAccount, 'INBOX');
    expect(manager.backfillMessages).toHaveBeenNthCalledWith(2, baseAccount, 'Archive');
  });

  it('visits a normally skipped folder when it has a recovery recheck', async () => {
    const gmail = { ...baseAccount, imap_host: 'imap.gmail.com' };
    query.mockResolvedValueOnce({ rows: [{ path: '[Gmail]/All Mail' }, { path: 'Projects' }] });
    query.mockResolvedValueOnce({ rows: [{ key: uidEpochRecheckKey('[Gmail]/All Mail') }] });
    vi.spyOn(manager, 'backfillMessages').mockResolvedValue('complete');
    await expect(manager.backfillAllFolders(gmail)).resolves.toEqual({ ran: true, failedFolders: 0, skippedFolders: 0 });
    expect(manager.backfillMessages).toHaveBeenCalledWith(gmail, 'INBOX');
    // All Mail is skipped by the Gmail profile, but its history was purged and
    // needs recovery; Projects has no recheck and is visited normally.
    expect(manager.backfillMessages).toHaveBeenCalledWith(gmail, '[Gmail]/All Mail');
    expect(manager.backfillMessages).toHaveBeenCalledWith(gmail, 'Projects');
  });
});


describe('IMAP synchronization persistence outcomes', () => {
  let manager: ImapManager;
  const acct = { ...baseAccount, enabled: true };
  beforeEach(() => {
    vi.resetAllMocks();
    manager = new ImapManager({ clients: new Set() });
    clearInterval(manager._healthCheckTimer);
    clearInterval(manager._snippetSchedulerTimer);
    vi.spyOn(manager, 'broadcast').mockImplementation(() => {});
    query.mockResolvedValue({ rows: [] });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('propagates a failed folder timestamp write', async () => {
    const failure = new Error('folder timestamp unavailable');
    query.mockImplementation(async sql => {
      if (sql.includes('SET last_folder_sync')) throw failure;
      return { rows: [] };
    });
    const client = mockImapClient({ list: vi.fn(async () => []) });
    await expect(manager.syncFolders(acct, client)).rejects.toBe(failure);
    expect(query).toHaveBeenCalledWith(
      'UPDATE email_accounts SET last_folder_sync = NOW() WHERE id = $1 AND user_id = $2',
      [acct.id, acct.user_id],
    );
  });

  it.each([false, true])('manual folder sync broadcasts success only after persisted metadata (failure=%s)', async fail => {
    query.mockImplementation(async sql => {
      if (sql.includes('SELECT * FROM email_accounts')) return { rows: [acct] };
      if (sql.includes('SET last_folder_sync') && fail) throw new Error('folder timestamp unavailable');
      return { rows: [] };
    });
    const client = mockImapClient({ list: vi.fn(async () => []) });
    manager.connections.set(acct.id, client);
    await manager.syncFoldersNow(acct.user_id);
    expect(client.list).toHaveBeenCalledOnce();
    if (fail) {
      expect(manager.broadcast).not.toHaveBeenCalled();
      expect(manager.lastFolderSyncAt.has(acct.id)).toBe(false);
    } else {
      expect(manager.broadcast).toHaveBeenCalledExactlyOnceWith({ type: 'folders_synced', accountId: acct.id }, acct.user_id);
      expect(manager.lastFolderSyncAt.get(acct.id)).toEqual(expect.any(Number));
    }
  });

  for (const path of ['empty', 'cached', 'fetched'] as const) {
    it.each([false, true])(`backfill ${path} reports count persistence outcome and releases resources (failure=%s)`, async fail => {
      getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true, allowNonstandardPorts: true });
      resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
      decrypt.mockReturnValue('test-password');
      const countWrites: string[] = [];
      query.mockImplementation(async sql => {
        if (sql.includes('FROM email_accounts')) return { rows: [acct] };
        if (sql.includes('COUNT(*) as count')) return { rows: [{ count: '0', max_uid: 0 }] };
        if (sql.startsWith('SELECT uid FROM messages')) return { rows: path === 'cached' ? [{ uid: 1 }] : [] };
        if (/UPDATE folders\s+SET total_count/.test(sql)) {
          countWrites.push(sql);
          if (fail) throw new Error('folder counts unavailable');
        }
        return { rows: [] };
      });
      const release = vi.fn();
      const client = mockImapClient(Object.assign(new EventEmitter(), {
        connect: vi.fn(async () => {}), logout: vi.fn(async () => {}), close: vi.fn(),
        getMailboxLock: vi.fn(async () => ({ release })),
        mailbox: { path: 'INBOX', exists: path === 'empty' ? 0 : 1, uidValidity: 1 },
        search: vi.fn().mockResolvedValueOnce([1]).mockResolvedValue([]), capabilities: new Set<string>(),
        // The searched UID may be expunged before FETCH. The normal completion
        // path must still persist the reconciled counts before claiming success.
        fetch: vi.fn(async function* () { yield* []; }),
      }));
      ImapFlow.mockImplementation(function () { return client; });
      await expect(manager.backfillMessages(acct)).resolves.toBe(fail ? 'failed' : 'complete');
      expect(countWrites).toHaveLength(1);
      expect(manager.backfillRunning.size).toBe(0);
      expect(release).toHaveBeenCalledTimes(path === 'fetched' ? 2 : 1);
      expect(client.logout).toHaveBeenCalledOnce();
      expect(client.fetch).toHaveBeenCalledTimes(path === 'fetched' ? 1 : 0);
      if (fail) {
        expect(manager.broadcast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'backfill_complete' }), acct.user_id);
      }
    });
  }

  const recheckHarness = async (tokenStart: string, advanceWhileWalking: boolean) => {
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true, allowNonstandardPorts: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    decrypt.mockReturnValue('test-password');
    let recheckToken: string | null = tokenStart;
    const clears: unknown[][] = [];
    query.mockImplementation(async (sql, params) => {
      if (sql.includes('FROM email_accounts')) return { rows: [acct] };
      if (sql.startsWith('SELECT') && sql.includes("details->>'token'")) return { rows: recheckToken ? [{ token: recheckToken }] : [] };
      if (sql.includes('COUNT(*) as count')) return { rows: [{ count: '0', max_uid: 0 }] };
      if (sql.startsWith('SELECT uid FROM messages')) {
        // A newer stale observation can land while an older run walks.
        if (advanceWhileWalking) recheckToken = 'token-2';
        return { rows: [] };
      }
      if (sql.includes('DELETE FROM account_maintenance_state') && sql.includes("details->>'token'")) {
        clears.push(params ?? []);
        if (params?.[2] === recheckToken) recheckToken = null;
        return { rows: [] };
      }
      return { rows: [] };
    });
    const client = mockImapClient(Object.assign(new EventEmitter(), {
      connect: vi.fn(async () => {}), logout: vi.fn(async () => {}), close: vi.fn(),
      getMailboxLock: vi.fn(async () => ({ release: vi.fn() })),
      mailbox: { path: 'INBOX', exists: 1, uidValidity: 1, uidNext: 2 },
      search: vi.fn().mockResolvedValueOnce([1]).mockResolvedValue([]), capabilities: new Set<string>(),
      fetch: vi.fn(async function* () { yield* []; }),
    }));
    ImapFlow.mockImplementation(function () { return client; });
    const result = await manager.backfillMessages(acct);
    return { result, clears, recheckToken };
  };

  it('clears only the recheck token it covered before recording completion', async () => {
    const { result, clears } = await recheckHarness('token-1', false);
    expect(result).toBe('complete');
    expect(clears).toEqual([[acct.id, uidEpochRecheckKey('INBOX'), 'token-1']]);
  });

  it('does not clear a newer recheck or record completion from an older UID snapshot', async () => {
    const { result, recheckToken } = await recheckHarness('token-1', true);
    expect(result).toBe('failed');
    expect(recheckToken).toBe('token-2');
    // The stated second outcome: no completion was recorded.
    expect(query.mock.calls.some(([sql, params]) =>
      String(sql).includes('INSERT INTO account_maintenance_state')
      && JSON.stringify(params ?? []).includes('backfill_complete'))).toBe(false);
  });

  it('re-checks UIDs omitted from a FETCH answer before completing', async () => {
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true, allowNonstandardPorts: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    decrypt.mockReturnValue('test-password');
    query.mockImplementation(async sql => {
      if (sql.includes('FROM email_accounts')) return { rows: [acct] };
      if (sql.includes('COUNT(*) as count')) return { rows: [{ count: '0', max_uid: 0 }] };
      if (sql.startsWith('SELECT uid FROM messages')) return { rows: [] };
      return { rows: [] };
    });
    parseMessage.mockResolvedValue({
      deliveryAddresses: [], attributes: { emailId: null, threadId: null },
      senderName: 'External', senderEmail: 'them@example.com',
      uid: 1, messageId: '<partial-1@example.test>', subject: 'Partial', fromName: 'External', fromEmail: 'them@example.com',
      to: [], cc: [], replyTo: [], inReplyTo: null, references: null, date: new Date('2026-01-01T00:00:00Z'),
      snippet: 'hi', isRead: true, isStarred: false, hasAttachments: false, flags: ['\\Seen'], isBulk: false, parsedHeaders: {},
    });
    const search = vi.fn()
      .mockResolvedValueOnce([1, 2]) // UID SEARCH ALL
      .mockResolvedValueOnce([2]);   // follow-up for the UID FETCH omitted
    const client = mockImapClient(Object.assign(new EventEmitter(), {
      connect: vi.fn(async () => {}), logout: vi.fn(async () => {}), close: vi.fn(),
      getMailboxLock: vi.fn(async () => ({ release: vi.fn() })),
      mailbox: { path: 'INBOX', exists: 2, uidValidity: 1, uidNext: 3 },
      search, capabilities: new Set<string>(),
      // UID 2 is missing from the answer even though it was requested.
      fetch: vi.fn(async function* () { yield { uid: 1 }; }),
    }));
    ImapFlow.mockImplementation(function () { return client; });

    await expect(manager.backfillMessages(acct)).resolves.toBe('failed');
    expect(search).toHaveBeenLastCalledWith({ uid: '2' }, { uid: true });
    expect(query.mock.calls.some(([sql, params]) =>
      String(sql).includes('INSERT INTO account_maintenance_state')
      && JSON.stringify(params ?? []).includes('backfill_complete'))).toBe(false);
  });

  it('re-checks a UID from a failed FETCH attempt when the retry omits it', async () => {
    vi.useFakeTimers();
    try {
      getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true, allowNonstandardPorts: true });
      resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
      decrypt.mockReturnValue('test-password');
      query.mockImplementation(async sql => {
        if (sql.includes('FROM email_accounts')) return { rows: [acct] };
        if (sql.includes('COUNT(*) as count')) return { rows: [{ count: '0', max_uid: 0 }] };
        if (sql.startsWith('SELECT uid FROM messages')) return { rows: [] };
        return { rows: [] };
      });
      parseMessage.mockResolvedValue({
        deliveryAddresses: [], attributes: { emailId: null, threadId: null },
        senderName: 'External', senderEmail: 'them@example.com',
        uid: 2, messageId: '<retry-2@example.test>', subject: 'Retry', fromName: 'External', fromEmail: 'them@example.com',
        to: [], cc: [], replyTo: [], inReplyTo: null, references: null, date: new Date('2026-01-01T00:00:00Z'),
        snippet: 'hi', isRead: true, isStarred: false, hasAttachments: false, flags: ['\\Seen'], isBulk: false, parsedHeaders: {},
      });
      let attempts = 0;
      const search = vi.fn()
        .mockResolvedValueOnce([1, 2]) // UID SEARCH ALL
        .mockResolvedValue([1]);       // follow-up: UID 1 still exists
      const client = mockImapClient(Object.assign(new EventEmitter(), {
        connect: vi.fn(async () => {}), logout: vi.fn(async () => {}), close: vi.fn(),
        getMailboxLock: vi.fn(async () => ({ release: vi.fn() })),
        mailbox: { path: 'INBOX', exists: 2, uidValidity: 1, uidNext: 3 },
        search, capabilities: new Set<string>(),
        fetch: vi.fn(async function* () {
          attempts++;
          if (attempts === 1) {
            // The first attempt returns UID 1 and then dies; the page is not persisted.
            yield { uid: 1 };
            throw new Error('connection reset');
          }
          yield { uid: 2 };
        }),
      }));
      ImapFlow.mockImplementation(function () { return client; });

      const running = manager.backfillMessages(acct);
      // The retry delay timer is created only after the failed attempt's
      // cleanup, so advance in steps until the run settles (virtual time).
      let settled = false;
      void running.finally(() => { settled = true; });
      for (let step = 0; step < 60 && !settled; step++) await vi.advanceTimersByTimeAsync(1000);
      await expect(running).resolves.toBe('failed');
      expect(attempts).toBeGreaterThanOrEqual(2);
      // UID 1 came from the failed attempt, not the successful retry: it must
      // still be re-checked and block completion while the server has it.
      expect(search).toHaveBeenLastCalledWith({ uid: '1' }, { uid: true });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('IMAP server-side search folder planning', () => {
  it('uses All Mail as the broad corpus and keeps Junk separate', () => {
    expect(ImapManager.planSearchFolders([
      { path: 'INBOX', special_use: '\\Inbox' },
      { path: '[Gmail]/Sent Mail', special_use: '\\Sent' },
      { path: '[Gmail]/All Mail', special_use: '\\All' },
      { path: '[Gmail]/Spam', special_use: '\\Junk' },
      { path: '[Gmail]/Trash', special_use: '\\Trash' },
      { path: 'Project', special_use: null },
    ])).toEqual([
      { path: '[Gmail]/All Mail', special_use: '\\All' },
      { path: '[Gmail]/Spam', special_use: '\\Junk' },
    ]);
  });

  it('prioritizes useful folders when the server has no All mailbox', () => {
    expect(ImapManager.planSearchFolders([
      { path: 'Zeta', special_use: null },
      { path: 'Archive', special_use: '\\Archive' },
      { path: 'Sent', special_use: '\\Sent' },
      { path: 'Trash', special_use: '\\Trash' },
      { path: 'INBOX', special_use: '\\Inbox' },
      { path: 'Alpha', special_use: null },
    ]).map(row => row.path)).toEqual(['INBOX', 'Sent', 'Archive', 'Alpha', 'Zeta', 'Trash']);
  });
});

describe('IMAP server-side search pagination', () => {
  let manager: ImapManager;
  beforeEach(() => {
    vi.resetAllMocks();
    manager = new ImapManager({ clients: new Set() });
    clearInterval(manager._healthCheckTimer);
    clearInterval(manager._snippetSchedulerTimer);
  });
  afterEach(() => { clearInterval(manager._healthCheckTimer); clearInterval(manager._snippetSchedulerTimer); });

  it('walks newest UID windows and stops once the page is filled', async () => {
    const acct = { ...baseAccount, id: 'acct-search-window-1', enabled: true };
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true, allowNonstandardPorts: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    decrypt.mockReturnValue('test-password');
    query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM email_accounts')) return { rows: [acct] };
      if (sql.includes('FROM folders')) return { rows: [{ path: 'INBOX', special_use: null }] };
      return { rows: [] };
    });
    const search = vi.fn(async (searchQuery: { uid?: string }) => {
      if (searchQuery.uid === '51:100') return [100, 60];
      if (searchQuery.uid === '1:50') return [42, 30, 10];
      return [];
    });
    const client = mockImapClient(Object.assign(new EventEmitter(), {
      connect: vi.fn(async () => {}), logout: vi.fn(async () => {}), close: vi.fn(),
      getMailboxLock: vi.fn(async () => ({ release: vi.fn() })),
      mailbox: { path: 'INBOX', exists: 100, uidValidity: 1, uidNext: 101 },
      search, capabilities: new Set<string>(),
      fetch: vi.fn(async function* () {}),
    }));
    ImapFlow.mockImplementation(function () { return client; });

    const result = await manager.searchAccountMessages({ userId: 'user-1', accountId: acct.id, query: 'invoice', folders: null, maxResults: 5 });

    expect(search.mock.calls.map(call => call[0].uid)).toEqual(['51:100', '1:50']);
    expect(client.fetch).toHaveBeenCalledWith('100,60,42,30,10', expect.anything(), { uid: true });
    expect(result.truncated).toBe(false);
  });

  it('does not search an older window once the newest one fills the page', async () => {
    const acct = { ...baseAccount, id: 'acct-search-window-2', enabled: true };
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true, allowNonstandardPorts: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    decrypt.mockReturnValue('test-password');
    query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM email_accounts')) return { rows: [acct] };
      if (sql.includes('FROM folders')) return { rows: [{ path: 'INBOX', special_use: null }] };
      return { rows: [] };
    });
    const search = vi.fn(async (_searchQuery: { uid?: string }) => [100, 99]);
    const client = mockImapClient(Object.assign(new EventEmitter(), {
      connect: vi.fn(async () => {}), logout: vi.fn(async () => {}), close: vi.fn(),
      getMailboxLock: vi.fn(async () => ({ release: vi.fn() })),
      mailbox: { path: 'INBOX', exists: 100, uidValidity: 1, uidNext: 101 },
      search, capabilities: new Set<string>(),
      fetch: vi.fn(async function* () {}),
    }));
    ImapFlow.mockImplementation(function () { return client; });

    const result = await manager.searchAccountMessages({ userId: 'user-1', accountId: acct.id, query: 'invoice', folders: null, maxResults: 2 });

    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls[0][0].uid).toBe('51:100');
    // Older windows were not checked, so coverage is explicitly not claimed complete.
    expect(result.truncated).toBe(true);
  });

  it('plans descending UID windows without materializing the mailbox', () => {
    expect([...ImapManager.searchUidWindows(120, 50)]).toEqual([
      { lower: 71, upper: 120 },
      { lower: 1, upper: 70 },
    ]);
    // The window doubles, so a rare query over a huge mailbox costs O(log n) searches.
    expect([...ImapManager.searchUidWindows(1000, 50, 500)].map(range => range.upper - range.lower + 1)).toEqual([50, 100, 200, 400, 250]);
    expect([...ImapManager.searchUidWindows(0, 50)]).toEqual([]);
  });
});

describe('WebSocket fan-out', () => {
  type SocketDouble = {
    readyState: number;
    userId?: string;
    bufferedAmount?: number;
    send: Mock<(data: string) => void>;
    close: Mock<(code?: number, reason?: string) => void>;
    terminate: Mock<() => void>;
  };
  const socket = (overrides: Partial<SocketDouble> = {}): SocketDouble => ({
    readyState: 1, userId: undefined, bufferedAmount: 0,
    send: vi.fn(), close: vi.fn(), terminate: vi.fn(), ...overrides,
  });

  it('sends only to the owner\'s tracked sockets', () => {
    const mine = socket(); const other = socket();
    const mgr = new ImapManager({ clients: new Set([mine, other]) });
    mgr.trackMailSocket(mine, 'u1');
    mgr.trackMailSocket(other, 'u2');
    mgr.broadcast({ type: 'new_messages', messages: [] }, 'u1');
    expect(mine.send).toHaveBeenCalledOnce();
    expect(other.send).not.toHaveBeenCalled();
  });

  it('keeps the owner filter for servers that never registered sockets', () => {
    const mine = socket({ userId: 'u1' }); const other = socket({ userId: 'u2' });
    const mgr = new ImapManager({ clients: new Set([mine, other]) });
    mgr.broadcast({ type: 'new_messages', messages: [] }, 'u1');
    expect(mine.send).toHaveBeenCalledOnce();
    expect(other.send).not.toHaveBeenCalled();
  });

  it('drops a slow socket instead of buffering it, and stops targeting it', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const slow = socket({ bufferedAmount: 2 * 1024 * 1024 });
    const fast = socket();
    const mgr = new ImapManager({ clients: new Set([slow, fast]) });
    mgr.trackMailSocket(slow, 'u1');
    mgr.trackMailSocket(fast, 'u1');
    mgr.broadcast({ type: 'new_messages', messages: [] }, 'u1');
    expect(slow.send).not.toHaveBeenCalled();
    expect(slow.terminate).toHaveBeenCalledOnce();
    expect(fast.send).toHaveBeenCalledOnce();
    mgr.broadcast({ type: 'new_messages', messages: [] }, 'u1');
    expect(fast.send).toHaveBeenCalledTimes(2);
    expect(slow.send).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Dropping a slow WebSocket client'));
  });

  it('coalesces repeated refresh hints per account and flushes each account once', () => {
    vi.useFakeTimers();
    try {
      const ws = socket();
      const mgr = new ImapManager({ clients: new Set([ws]) });
      mgr.trackMailSocket(ws, 'u1');
      mgr.broadcast({ type: 'sync_complete', accountId: 'a1' }, 'u1');
      mgr.broadcast({ type: 'sync_complete', accountId: 'a1' }, 'u1');
      mgr.broadcast({ type: 'sync_complete', accountId: 'a2' }, 'u1');
      expect(ws.send).not.toHaveBeenCalled();
      vi.advanceTimersByTime(100);
      expect(ws.send).toHaveBeenCalledTimes(2);
      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'sync_complete', accountId: 'a1' }));
      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'sync_complete', accountId: 'a2' }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('never coalesces an event that carries data', () => {
    const ws = socket();
    const mgr = new ImapManager({ clients: new Set([ws]) });
    mgr.trackMailSocket(ws, 'u1');
    mgr.broadcast({ type: 'new_messages', accountId: 'a1', messages: [{ id: '1' }] }, 'u1');
    mgr.broadcast({ type: 'new_messages', accountId: 'a1', messages: [{ id: '2' }] }, 'u1');
    expect(ws.send).toHaveBeenCalledTimes(2);
  });
});
