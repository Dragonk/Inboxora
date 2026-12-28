import { imapSearchQuery } from './mailSearchRemoteQuery.js';
import type { RemoteSearchInput, RemoteSearchResult } from './mailSearchRemote.js';
import { readImapAttachment, streamImapAttachment, AttachmentReadLimitError, AttachmentByteBudget, ATTACHMENT_READ_BYTES, ATTACHMENT_BATCH_BYTES } from './attachmentRead.js';
import { assertImapAccount, assertCurrentImapAccount, isImapAccount, isImapAccountChanged, readCurrentImapAccount, IMAP_TRANSPORT_GUARD } from './imapTransportGuard.js';
import { prefetchVisibleBodies, readNativePrefetchBody } from './mailBodyPrefetch.js';
import { ImapFlow } from 'imapflow';
import type { FolderMappings } from '../utils/mailUtils.js';
import type { MailboxObject } from 'imapflow';
import { query, withTransaction, type DbClient } from './db.js';
import type { PoolClient } from 'pg';
import { deferMailFlagReadback, enqueueMailFlagIntent } from './mailFlagState.js';
import { classifyImapFlagFailure } from './providers/imapFlagMutation.js';
import { parseMessage, snippetFromBody, detectBulkFromParsedHeaders, parseHeadersInput, headersToRawString, decodeMimeWords, enrichParsedMetadata } from './messageParser.js';
import { classifyMessage, loadSocialDomains, getGlobalCategorizationEnabled } from './categorizer.js';
import { pluginRegistry } from '../plugins/registry.js';
import { createPluginMailFacade } from '../plugins/mailEngineFacade.js';
import { refreshMicrosoftToken } from '../routes/oauth.js';
import { sanitizeEmail } from './emailSanitizer.js';
import { logger } from './logger.js';
import { recordBroadcast, recordWarning, recordSyncSignal } from './diagnosticsRing.js';
import { invalidateMailCounts } from './mailCountCache.js';
import { decrypt } from './encryption.js';
import { buildMailNotificationEvent } from './mailNotificationEvent.js';
import { dispatchMailNotification } from './pushDispatcher.js';
import { redactEmail } from '../utils/redact.js';
import { adjustFolderCounts, resolveSpamFolder } from '../utils/mailUtils.js';
import { RELOCATE_COPY_COLS } from '../utils/relocateColumns.js';
import { resolveForConnection, createPinnedLookup } from './hostValidation.js';
import { getConnectionPolicy } from './connectionPolicy.js';
import { applyInboxRules, applyBlockList } from './inboxRules.js';
import { learnLocalRecipient } from './contactRecipientLearning.js';
import { deleteGraphMessagePermanently } from './providers/microsoft/graphMailMove.js';
import { graphFolderIdForPath, syncGraphMailFoldersForAccount } from './providers/microsoft/graphMailSync.js';
import { graphCreateMailFolder } from './providers/microsoft/graphMailMutations.js';
import { gmailCreateLabel } from './providers/google/gmailMailMutations.js';
import { gmailLabelIdForPath, syncGmailMailLabelsForAccount, isGmailAccountSyncRunning } from './providers/google/gmailMailSync.js';
import { moveGraphMessageToFolder } from './providers/microsoft/graphMailMove.js';
import { graphFlagIntent, graphFlagMutationAdapter } from './providers/microsoft/graphMailMutations.js';
import { moveGmailMessageToLabel, gmailMessageMoveState } from './providers/google/gmailMailMove.js';
import { refreshGmailFolderCounts } from './providers/google/gmailMailSync.js';
import { pushGmailMessageFlag, recoverGmailMessageFlag, resumeGmailMessageFlag } from './providerMailFlagWrite.js';
import { runProviderMutation } from './providerMutationService.js';
import { googleConfigFromEnv, microsoftConfigFromEnv } from './providerAuthService.js';
import { persistConversationCopyForRow } from './conversationRowIngest.js';
import { hasUnresolvedConversationIngestFailures } from './conversationIngestFailures.js';
import { providerFetchQuery, providerCapabilitiesFromClient } from './providerThreadAdapter.js';
import { parseInboundCalendarInvitation } from './inboundCalendarInvitation.js';
import { persistInboundCalendarInvitation } from './inboundCalendarInvitationPersistence.js';
import { classifyAndTagMessage } from './spamPipeline.js';
import type { SpamClassifyInput } from './spamPipeline.js';
import { toAppError } from '../utils/errors.js';
import { mapConcurrent } from '../utils/mapConcurrent.js';


// Shorthand for log lines — keeps domain visible while masking the local part.
const logAccount = (account: Partial<EmailAccountRow> | null | undefined) => redactEmail(account?.email_address || '');

/** A raw message envelope as the ingest paths pass it (partial on Sent/retry paths). */
/** A node of the IMAP body structure tree (the fields the parser reads). */
interface BodyStructureNode {
  part?: string;
  type?: string;
  encoding?: string;
  parameters?: { charset?: string; name?: string };
  childNodes?: BodyStructureNode[];
  disposition?: string;
  dispositionParameters?: { filename?: string; size?: number };
  size?: number;
  id?: string;
}

type RawMessageInput = {
  envelope?: { messageId?: string | null } | null;
  messageId?: string | null;
  bodyStructure?: { part?: string; type?: string; encoding?: string; charset?: string; parameters?: { charset?: string }; childNodes?: BodyStructureNode[]; disposition?: string; dispositionParameters?: { filename?: string }; size?: number; id?: string } | null;
  bodyParts?: Map<string, Buffer>;
  inReplyTo?: unknown;
  references?: unknown;
  uid?: number | string;
  subject?: string | null;
  fromName?: string | null;
  fromEmail?: string | null;
};

/** A newly-arrived unread message queued for notification/rules after an INBOX sync. */
interface IngestUnreadMessage {
  id: string;
  uid: number;
  accountId: string;
  account_id?: string;
  folder: string;
  subject?: string;
  fromName?: string;
  fromEmail?: string;
  isRead?: boolean;
  is_read?: boolean;
  hasAttachments?: boolean;
  isBulk?: boolean;
  to?: Array<{ email?: string; name?: string }>;
  parsedHeaders?: unknown;
  _bodyText?: string;
  [key: string]: unknown;
}

// Resolves the IMAP host for an account, applying server-level connection policy.
// Returns { resolved, policy } so callers can pass policy to makeClientCfg.
const resolveAccountHost = async (account: EmailAccountRow) => {
  assertImapAccount(account);
  const policy = await getConnectionPolicy();
  const resolved = await resolveForConnection(account.imap_host, { allowPrivate: policy.allowPrivateHosts });
  return { resolved, policy };
};

// Race a promise against a timeout. On timeout the underlying promise keeps running (JS
// can't cancel it) but its result is ignored, so use this only for steps that hold no
// resource needing explicit teardown (token refresh, DNS resolution) — an abandoned
// pending promise is then harmless. Prevents a single hung network step from wedging a
// sequential loop whose re-entrancy guard would otherwise never reset.
function raceTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${label} timeout (${ms}ms)`)), ms)),
  ]);
}

/**
 * Log out of an IMAP session with a hard deadline.
 *
 * `logout()` sends LOGOUT and waits for the server; on a half-open socket that
 * wait can outlive any caller. The timeout destroys the socket instead (close
 * aborts in-flight commands), so account removal and reconnects cannot be held
 * by an unresponsive server. The abandoned logout promise is settled quietly.
 */
async function logoutWithDeadline(client: { logout(): Promise<void>; close(): unknown }, ms = 10000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`IMAP logout timeout (${ms}ms)`)), ms);
  });
  try {
    await Promise.race([client.logout().catch(() => {}), deadline]);
  } catch {
    try { client.close(); } catch { /* already closed */ }
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Bound one sync tick against a half-open connection. A plain Promise.race would
 * return control while the abandoned FETCH iterator is still consuming responses:
 * the mailbox lock is released under it, and a later command on the same
 * connection can be answered with the abandoned FETCH's data. On timeout this
 * destroys the connection (imapflow aborts in-flight commands on close) and waits
 * for the abandoned work to unwind before the caller continues. The drain is
 * itself bounded so a stuck promise cannot hold the tick forever; the closed
 * connection already makes response misattribution impossible.
 */
export async function runWithSyncDeadline<T>(
  work: Promise<T>,
  client: { close(): unknown },
  ms: number,
  drainMs = 5000,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(`Sync wall-clock timeout (${Math.round(ms / 1000)}s)`));
        }, ms);
      }),
    ]);
  } catch (error) {
    if (!timedOut) throw error;
    try { client.close(); } catch { /* already closed */ }
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      work.catch(() => {}),
      new Promise<void>(resolve => { drainTimer = setTimeout(resolve, drainMs); }),
    ]);
    if (drainTimer) clearTimeout(drainTimer);
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Max concurrent connection ESTABLISHMENTS per provider host (#384). Every IMAP connect (persistent,
// reconnect, pool, backfill, poll-only, snippet) goes through connectImapClient, which holds one of
// these slots only for the duration of the handshake and frees it the instant connect resolves. So
// this smooths the startup/backfill burst — persistent connects + pool pre-warms + backfills all
// firing at once — that otherwise stampedes a provider like Gmail into "Connection not available"
// refusals, WITHOUT capping how many connections stay open (a long-lived IDLE connection frees its
// slot as soon as it's established). Keyed by host, so one provider's burst never starves another.
const CONNECT_CONCURRENCY_PER_HOST = 3;
const hostConnectSem = createKeyedSemaphore(CONNECT_CONCURRENCY_PER_HOST);

// Connect a fresh ImapFlow client, with an IPv4 fallback for broken IPv6 (#382). autoSelectFamily
// (set in makeClientCfg) already races the TCP connect and recovers when a family's TCP handshake
// is dead or hangs — but it commits to whichever family wins the TCP race, so an IPv6 path that
// COMPLETES the TCP handshake and then STALLS the TLS handshake (broken PMTU / filtered ICMPv6)
// hangs to the timeout with no recovery. When the first attempt times out on a genuinely dual-stack
// host, retry once forcing IPv4-only, which sidesteps the stalled IPv6 handshake. Only a timeout
// triggers the retry — refusals / auth / cert errors are not a family problem, so they propagate
// unchanged. Returns a connected client the caller owns (it attaches its own 'close'/idle listeners).
async function connectImapClient(account: EmailAccountRow, resolved: ResolvedConnection, cfgOpts: MakeClientCfgOptions, timeoutMs: number, label: string): Promise<ImapFlow> {
  const host = (account.imap_host || '').toLowerCase();
  let sawRefusal = false; // a provider refusal ('Connection not available' etc.) fired mid-attempt
  const attempt = async (res: ResolvedConnection, tag: string): Promise<ImapClient> => {
    await hostConnectSem.acquire(host);
    let client: ImapFlow | undefined;
    try {
      await assertCurrentImapAccount(account);
      client = new ImapFlow(makeClientCfg(account, res, cfgOpts));
      // Attach before connect: handshake errors must not be unhandled events.
      client.on('error', (err) => {
        if (isConnectionRefusal(err?.message)) sawRefusal = true;
        recordWarning('imap_error', account.id);
        console.error(`IMAP error for ${logAccount(account)}:`, err.message);
      });
      await raceTimeout(client.connect(), timeoutMs, tag);
      await assertCurrentImapAccount(account);
      return client;
    } catch (err) {
      // Includes a transport cutover while connect() was pending. Never install
      // the retired socket into the persistent map or connection pool.
      try { client?.close(); } catch { /* already closed */ }
      throw err;
    } finally {
      hostConnectSem.release(host);
    }
  };
  try {
    return await attempt(resolved, label);
  } catch (err) {
    // Skip the IPv4 fallback when the provider REFUSED (a connection-limit / throttle, not an IPv6
    // stall): a second attempt just piles on pressure and doubles the delay — let the refusal
    // propagate so the caller's cooldown backs off (#384). Otherwise retry IPv4-only for a wedged
    // IPv6 TLS handshake (#382).
    const addresses = resolved.addresses ?? [];
    if (!shouldRetryIPv4(toAppError(err).message, addresses, sawRefusal)) throw err;
    const v4 = addresses.filter(a => !a.includes(':'));
    console.warn(`IMAP connect stalled for ${logAccount(account)} (${label}); retrying IPv4-only`);
    const v4Resolved = { ...resolved, addresses: v4, host: v4[0], lookup: createPinnedLookup(v4) };
    return await attempt(v4Resolved, `${label} IPv4-retry`);
  }
}

// Decide whether a failed connect should be retried IPv4-only: only when it was a TIMEOUT (a stall
// a family switch can bypass — not an auth / cert error, which IPv4 won't help) AND the host is
// genuinely dual-stack (both families resolved, so a wedged IPv6 handshake is the plausible cause
// and there is a v4 address to fall back to) AND the provider did not REFUSE during the attempt.
// A refusal ('Connection not available' / throttle) means the host is at its limit — a second
// attempt just piles on pressure and doubles the delay, so back off instead (#384). Pure. (#382)
export function shouldRetryIPv4(errMessage: unknown, addresses: string[] | null | undefined, sawRefusal = false): boolean {
  if (sawRefusal) return false;
  const addrs = addresses || [];
  const v4 = addrs.filter(a => !a.includes(':')); // IPv6 literals always contain a colon
  return /timeout/i.test(String(errMessage || '')) && v4.length > 0 && v4.length !== addrs.length;
}

// A per-key counting semaphore: at most `limit` holders per key run concurrently; the rest
// await FIFO until a holder releases. Used to cap concurrent IMAP backfills per provider
// host so a user with many accounts on one provider doesn't open a backfill connection for
// every account at once (which trips per-IP/per-account connection limits, bans, locks).
// Every acquire() MUST be paired with exactly one release(key) in a finally.
export function createKeyedSemaphore(limit: number) {
  const slots = new Map<string, { active: number; waiters: Array<() => void> }>(); // key -> slot state
  return {
    async acquire(key: string) {
      let s = slots.get(key);
      if (!s) { s = { active: 0, waiters: [] }; slots.set(key, s); }
      if (s.active < limit) { s.active++; return; }
      // At capacity — wait to be handed a slot by a future release (active is not
      // incremented here; release hands its own slot over without changing the count).
      await new Promise<void>(resolve => s.waiters.push(resolve));
    },
    release(key: string) {
      const s = slots.get(key);
      if (!s) return;
      const next = s.waiters.shift();
      if (next) {
        next(); // hand this slot directly to the next waiter — active count unchanged
      } else {
        s.active = Math.max(0, s.active - 1);
        if (s.active === 0) slots.delete(key); // no holders, no waiters — drop the entry
      }
    },
    activeCount(key: string) { return slots.get(key)?.active || 0; },
    waitingCount(key: string) { return slots.get(key)?.waiters.length || 0; },
  };
}

// Max concurrent BACKGROUND IMAP connections per provider host — shared by full backfills and
// the snippet indexer. Small so a many-account-on-one-provider user stays well under the
// provider's per-user/per-IP connection limit: background catch-up connections across every
// account on one host draw from this single per-host budget instead of each account opening its
// own and tripping the limit (Dovecot's mail_max_userip_connections defaults to 10). Live sync
// (IDLE + the periodic interval) is separate and always flows. Keyed by host, so other
// providers/accounts are unaffected. See _bgConnSem.
const BACKGROUND_CONN_MAX_PER_HOST = 2;

// Connection-refusal cooldown. When a provider refuses a NEW connection (per-IP/per-account
// limit, "try again later", temporary lock, throttling), back that account off with growing
// delay instead of retrying it every health-check tick — repeated refusals are exactly what
// escalate a provider to IP bans / account locks. Cleared the moment the account connects.
const CONNECT_COOLDOWN_BASE_MS = 30 * 1000;      // first refusal ≈ 30s
const CONNECT_COOLDOWN_MAX_MS = 15 * 60 * 1000;  // capped at 15 min

// True when an IMAP error looks like a connection-limit / throttle / temporary refusal —
// the class of failure that should back off rather than retry hard. Deliberately broad on
// the safe side: a false positive only means a ~30s backoff, never data loss.
//
// Includes connect-establishment timeouts ("… connect timeout (30000ms)"): a login that
// can't even open a socket in 30s is the silent shape a connection-limited provider takes
// (e.g. two PurelyMail accounts on one IP whose 10s fresh-login polls saturate its per-IP
// limit). Without this, those bare timeouts skip the backoff and the poll keeps hammering.
// A mid-operation "Socket timeout" is deliberately NOT matched — it isn't specific to a
// connection limit and can fire on ordinary slow responses, where a backoff would only
// delay recovery.
export function isConnectionRefusal(detail: unknown): boolean {
  return /connection not available|too many|maximum number|number of connections|rate.?limit|temporarily|try again|connection limit|over quota|throttl|connect timeout/i.test(String(detail || ''));
}

// Keep confirmed-empty and non-empty sync exits consistent. A missing mailbox is
// intentionally not stamped: it is an unknown state, not a successful sync.
async function stampLastSync(accountId: string) {
  await query('UPDATE email_accounts SET last_sync = NOW() WHERE id = $1', [accountId]);
}

// Exponential backoff for consecutive connection refusals: 30s, 60s, 120s, 240s, 480s, …
// capped at CONNECT_COOLDOWN_MAX_MS.
export function connectCooldownMs(failures: number): number {
  const n = Math.max(1, failures);
  return Math.min(CONNECT_COOLDOWN_BASE_MS * (2 ** Math.min(n - 1, 5)), CONNECT_COOLDOWN_MAX_MS);
}

// ── Per-host persistent-connection budget (#379 Phase 2) ─────────────────────────────────────
// Every enabled account otherwise holds one always-on IDLE connection, so N accounts on one
// provider host = N simultaneous connections — which blows a per-user/per-IP limit (Dovecot's
// mail_max_userip_connections defaults to 10) when many family/work accounts live on one server.
// When a finite cap is configured, the first `cap` accounts on a host (in a STABLE order) keep a
// persistent connection and the rest run "poll-only": no IDLE, just a periodic fresh
// open→sync→close, the way Apple Mail/Thunderbird demote secondary accounts. Default is unlimited
// (today's behavior, zero regression); a cap only takes effect when an operator sets one.

// Parse a cap from config: a positive integer caps; 0, negative, empty, or non-numeric = unlimited.
export function parsePersistentCap(raw: unknown): number {
  const n = Number.parseInt(String(raw ?? ''), 10);
  return Number.isInteger(n) && n > 0 ? n : Infinity;
}

// The tighter of the global env cap and any provider-profile cap; Infinity (unlimited) when neither
// is set. Pure given its inputs.
export function resolvePersistentCap(envCap: unknown, profileCap: unknown): number {
  const env = typeof envCap === 'number' && Number.isFinite(envCap) && envCap > 0 ? envCap : Infinity;
  const profile = typeof profileCap === 'number' && Number.isFinite(profileCap) && profileCap > 0 ? profileCap : Infinity;
  return Math.min(env, profile);
}

// Whether an account keeps a persistent connection, given the host's accounts in a STABLE order
// (created_at, then id) and the cap: the first `cap` hold IDLE, the rest go poll-only. An account
// absent from the list defaults to eligible (fail-safe to today's behavior). Pure.
export function persistentEligible(orderedHostAccountIds: string[], accountId: string, cap: number): boolean {
  if (!Number.isFinite(cap) || cap <= 0) return true;
  const rank = orderedHostAccountIds.indexOf(accountId);
  return rank === -1 ? true : rank < cap;
}

// Global env default, parsed once at load. A provider profile MAY override per host via
// `maxPersistentPerHost` (none do by default, so no provider is capped unless an operator opts in).
const PERSISTENT_CAP_ENV = parsePersistentCap(process.env.IMAP_MAX_PERSISTENT_PER_HOST);

// Decide a folder's sync fetch strategy from its CONDSTORE modseq state. Pure and total so
// it can be exhaustively unit-tested — it is the load-bearing correctness decision for delta
// sync. A nonempty server mailbox with no local UID is an incomplete cache whose modseq
// watermark must never be trusted: the delta path only applies flag updates and cannot insert
// missing rows. A delta may then advance the watermark without inserting them, and a later
// unchanged plan skips every fetch, leaving the message stranded. That state must take the
// metadata-capable full path. Returns one of:
//   'unchanged' — server HIGHESTMODSEQ equals our stored watermark: nothing changed, skip fetch.
//   'delta'     — modseq advanced with a populated local cache: apply changed flags since the
//                 watermark while the separate UID phase inserts new messages.
//   'full'      — no usable baseline (first sync, UIDVALIDITY reset, or a server without
//                 CONDSTORE), or an incomplete cache: run the metadata-capable sequence phase
//                 and re-seed.
// modseq values are 64-bit unsigned and only comparable within one UIDVALIDITY epoch — inputs
// may be BigInt, decimal string, or null; comparison is done in BigInt to avoid Number()
// precision loss above 2^53. NEVER compare these as JS Numbers.
export function planModseqSync({ storedModseq, serverModseq, uidValidityChanged, maxKnownUid = 0, serverExists = 0 }: { storedModseq?: string | number | bigint | null; serverModseq?: string | number | bigint | null; uidValidityChanged?: boolean; maxKnownUid?: number; serverExists?: number } = {}) {
  if (maxKnownUid === 0 && serverExists > 0) return 'full';
  if (uidValidityChanged) return 'full';    // epoch reset — the stored modseq is meaningless now
  if (serverModseq == null) return 'full';  // server didn't advertise CONDSTORE HIGHESTMODSEQ
  if (storedModseq == null) return 'full';  // no baseline yet — full sync seeds the watermark
  return BigInt(storedModseq) === BigInt(serverModseq) ? 'unchanged' : 'delta';
}

// Body parts that cover ~99% of real-world email structures (used for full body caching)
const BODY_PREFETCH_PARTS = ['1', '1.1', '1.2', '2', '2.1', '2.2', '1.1.1', '1.2.1'];

// Gmail-style notification previews: the live sync is metadata-only (no body parts),
// so freshly ingested rows carry no snippet yet. New mail is rare and the alert
// candidates are few, so this re-fetches just their snippet text parts - bounded and
// best-effort; on any failure the notification simply stays subject-only. The DB row
// is updated too, so the native push endpoints and the message list see the same
// preview without waiting for the background snippet indexer.
async function hydrateAlertSnippets(
  client: ImapClient,
  folder: string,
  account: EmailAccountRow,
  rows: IngestUnreadMessage[],
): Promise<void> {
  const targets = rows.filter(row => row && row.uid !== undefined && row.uid !== null);
  if (!targets.length) return;
  const uids = targets.map(row => String(row.uid));
  try {
    for await (const msg of client.fetch(uids.join(','), {
      uid: true, bodyStructure: true, bodyParts: BODY_PREFETCH_PARTS,
    }, { uid: true })) {
      try {
        const parsed = await parseMessage(msg);
        if (!parsed.snippet) continue;
        const row = targets.find(r => String(r.uid) === String(msg.uid));
        if (row) row.snippet = parsed.snippet;
        await query(
          `UPDATE messages SET snippet = $1
            WHERE account_id = $2 AND uid = $3 AND folder = $4
              AND (snippet IS NULL OR snippet = '')`,
          [sanitizeStr(parsed.snippet), account.id, msg.uid, folder]
        );
      } catch { /* skip this row's snippet on parse/update failure */ }
    }
  } catch { /* best-effort: the notification falls back to subject-only */ }
}

// The flag-change scan in syncMessages gets its OWN budget, shorter than the whole-sync
// wall-clock. When a provider throttles the connection (iCloud right after a startup backfill
// burst), the flag scan crawls. A deferred delta scan simply retries next tick because its
// watermark was withheld and still lags the server's. A deferred full scan retries because
// planModseqSync's empty-cache guard depends only on maxKnownUid, not the watermark — but any
// rows the deferred scan did manage to insert before timing out raise maxKnownUid above zero,
// so the next tick already falls through to delta plus the UID phase's own catch-up rather than
// repeating the full scan. Either way the scan defers instead of burning the full sync budget
// and forcing a reconnect (which piles another connection onto the throttled account and feeds
// the churn), without losing mail or flag changes. The sentinel is resolved (not thrown) by the
// race so it is never confused with a real fetch error.
const FLAG_SCAN_TIMEOUT_MS = 20000;
const FLAG_SCAN_TIMED_OUT = Symbol('flagScanTimedOut');

// Upper bound on how far back the delta flag scan looks. iCloud advertises CONDSTORE (so we take
// the delta path) but IGNORES the changedSince fetch modifier — it returns EVERY message in the
// requested range. Since the scan only pulls uid+flags (cheap), this window mainly caps that
// worst case so a huge mailbox doesn't fetch tens of thousands of records per tick. Recent
// messages are the ones whose flags change, and the reactive IDLE flag path (_syncFlagsForRange)
// already covers live read/star events, so the window is a generous backstop. A flag change on a
// message older than this window won't be caught by the periodic scan, but that gap already
// exists (the IDLE path only looks at the last 200) and matters only for cross-device changes to
// very old mail. Servers that honor changedSince (PurelyMail, Gmail) return only what changed
// regardless of the window.
const DELTA_SCAN_UID_WINDOW = 5000;

// How many UIDs the new-mail (UID-watermark) phase may fetch in one tick. The phase
// used to fetch `${maxKnownUid + 1}:*` unbounded, so a long absence or a huge UID gap
// turned one tick into an arbitrarily large FETCH. The rest is caught up on later
// ticks (the watermark advances with every persisted row) or by backfill.
const NEW_MAIL_FETCH_LIMIT = 100;

// How long (ms) user must be idle before background IMAP jobs (snippet indexer, folder
// body prefetch) resume after a live body fetch. Keeps click-time fetches snappy by
// deprioritising background traffic whenever the user is actively reading mail.
const QUIET_WINDOW_MS = 8000;

// Fallback cadence (ms) for a plugin-declared background sync tick that omits its own
// `sync.intervalMs`. Slower than the INBOX interval on purpose — a plugin's label folders
// (which is what these ticks refresh) change far less than INBOX. GTD declares 120000.
const DEFAULT_PLUGIN_SYNC_INTERVAL_MS = 120000;

// Default folder-structure sync cadence (LIST + folders-table upsert). Folders
// created/renamed in other clients otherwise only appear when a connection is
// re-established. User-configurable via the folderSyncInterval preference
// (seconds; 0 = never).
const DEFAULT_FOLDER_SYNC_INTERVAL_MS = 30 * 60 * 1000;

// Whether a periodic folder-structure sync is due. Time-based rather than
// tick-based because the sync-tick cadence is itself user-configurable.
// intervalMs 0 = never; a missing lastAt means the account has never synced
// its folder list on this timer, so it is due immediately.
export function folderSyncDue(intervalMs: number | null | undefined, lastAt: number | null | undefined, now = Date.now()): boolean {
  return typeof intervalMs === 'number' && intervalMs > 0 && now - (lastAt || 0) >= intervalMs;
}

// Circuit-breaker backoff for the snippet indexer. When a run indexes nothing because
// the provider keeps refusing the extra connection (e.g. iCloud's cap on simultaneous
// IMAP connections per account), skip that account for an exponentially growing window
// instead of letting the 10-minute scheduler reopen competing connections every tick —
// which starves live click-time body fetches. Base 10 min, doubling, capped at 2 h;
// any real indexing progress clears the backoff so a recovered account resumes promptly.
const SNIPPET_BACKOFF_BASE_MS = 10 * 60 * 1000;
const SNIPPET_BACKOFF_MAX_MS = 2 * 60 * 60 * 1000;

// A connected account that hasn't completed a successful sync tick in this long is
// likely on a stale/half-open connection — the socket is alive so it passes the
// presence-only health check and never gets reconnected. Well above the max 120s sync
// interval so it only fires on a genuine stall. Logged for diagnosis; auto-recovery is
// deliberately deferred until the mechanism is confirmed from these logs.
const STALE_SYNC_WARN_MS = 5 * 60 * 1000;

// How often to actively probe each connected account for a "deaf" sync connection —
// one that still passes commands but has stopped reflecting new mail (the ~60-min
// delay we observed). A fresh connection's UID SEARCH is authoritative; if the server
// holds any UID above our highest synced UID, the persistent connection missed new mail
// and is force-reconnected. Accounts are probed sequentially, so worst-case new-mail
// latency is ~this interval only when providers respond promptly; several simultaneously
// unreachable servers can serialize-delay later accounts within a cycle.
const STALENESS_CHECK_MS = 3 * 60 * 1000;

// A sync tick that has been running longer than this is "hung" (half-open connection) —
// a normal INBOX sync fetches 20 messages, envelope/flags only, and completes in a few
// seconds. The staleness check uses this to tell a HEALTHY in-flight sync (started
// recently, about to commit — leave it alone) from a HUNG one that has pinned the
// account's sync lock and must be torn down so a fresh reconnect can catch up. Generous
// enough (30s) that a merely-slow-but-progressing sync is not misread as hung, yet well
// below the 55s sync wall-clock so recovery beats the slow timeout-then-reconnect self-heal.
const SYNC_HUNG_MS = 30 * 1000;

// One-time post-relocate repair bookkeeping. Completion is durable per
// account in account_maintenance_state (migration 0096) — deliberately NOT a
// pseudo-folder row in `folders`: syncFolders() prunes any path the server
// does not advertise, and backfillAllFolders() would try to SELECT it on
// IMAP. The marker is written only after every folder verifies clean, so a
// failed run retries on the next tick instead of being skipped.
const REPAIR_MAINTENANCE_KEY = 'physical_copy_repair_v1';
const REPAIR_BATCH_SIZE = 50;

// Reconcile gating. A mailbox's UIDNEXT does NOT change when messages are
// expunged, so it can never decide whether a delete-reconcile pass is needed.
// UIDVALIDITY (epoch), MESSAGES (EXISTS) and, when the server supports
// CONDSTORE, HIGHESTMODSEQ do change on expunge. The metadata baseline is kept
// in memory (a fresh process simply reconciles once) and a deliberate full
// SEARCH ALL sweep still runs daily, so a server without CONDSTORE can never
// hide a delete+arrival that kept MESSAGES equal.
const RECONCILE_FULL_SWEEP_MS = 24 * 60 * 60 * 1000;

// After LIST, STATUS is issued for every cached folder. Run a few at a time
// instead of strictly sequentially, and drain at most this many queued folder
// syncs per tick so a large mailbox cannot starve the rest of the sync tick.
const FOLDER_STATUS_CONCURRENCY = 4;
const MAX_PENDING_FOLDER_SYNCS_PER_TICK = 3;

// Durable backfill-completion marker, per (account, folder, UIDVALIDITY), in
// account_maintenance_state. Written only after a backfill run proved the folder
// complete, so a reconnect does not re-walk a mailbox that has not changed epoch.
// UIDVALIDITY is part of the key: a server-side rebuild invalidates every UID and
// must force a fresh walk.
const BACKFILL_COMPLETE_KEY_PREFIX = 'backfill_complete:';

export function backfillCompleteKey(folder: string, uidValidity: number | string): string {
  return `${BACKFILL_COMPLETE_KEY_PREFIX}${String(uidValidity)}:${folder}`;
}

/** True when this folder's current UIDVALIDITY epoch was already backfilled to completion. */
export function isBackfillMarkedComplete(keys: ReadonlySet<string>, folder: string, uidValidity: number | string | null | undefined): boolean {
  if (uidValidity === null || uidValidity === undefined || uidValidity === '') return false;
  return keys.has(backfillCompleteKey(folder, uidValidity));
}

/**
 * Drop every completion marker of one folder, whatever epoch it names.
 *
 * A purge empties the folder locally even when the UIDVALIDITY is unchanged or
 * unknown, so a marker from the same epoch would make the recovery backfill skip
 * exactly the folder that needs re-walking. `folder` is escaped for LIKE: real
 * folder names may contain `%`, `_` or `\`.
 */
export async function clearBackfillMarkers(accountId: string, folder: string): Promise<void> {
  const escaped = String(folder).replace(/[\\%_]/g, character => `\\${character}`);
  await query(
    `DELETE FROM account_maintenance_state WHERE account_id = $1 AND key LIKE $2 ESCAPE '\\'`,
    [accountId, `${BACKFILL_COMPLETE_KEY_PREFIX}%:${escaped}`],
  );
}

// Durable "the local UID watermark looked stale" requirement. It must survive
// the ordinary reconcile deleting the stale rows (which would make the count
// shortcut valid again), a restart, and an already-running non-forced backfill:
// until a run has actually compared the server UID set, no completion marker
// may be recorded for the folder.
const UID_EPOCH_RECHECK_PREFIX = 'uid_epoch_recheck:';

export function uidEpochRecheckKey(folder: string): string {
  return `${UID_EPOCH_RECHECK_PREFIX}${folder}`;
}

/** The pending recheck's token, or null when no recheck is required. */
export async function readUidEpochRecheck(accountId: string, folder: string): Promise<string | null> {
  const result = await query<{ token: string | null }>(
    `SELECT details->>'token' AS token FROM account_maintenance_state WHERE account_id = $1 AND key = $2 LIMIT 1`,
    [accountId, uidEpochRecheckKey(folder)],
  );
  return result.rows[0]?.token ?? null;
}

/**
 * Record the requirement with a fresh token.
 *
 * Every observation replaces the token: a backfill that captured the previous
 * one did its UID search before this observation, so it must not be able to
 * clear the newer requirement with its older snapshot.
 */
export async function requireUidEpochRecheck(accountId: string, folder: string): Promise<void> {
  await query(
    `INSERT INTO account_maintenance_state (account_id, key, completed_at, details)
     VALUES ($1, $2, NOW(), jsonb_build_object('token', gen_random_uuid()))
     ON CONFLICT (account_id, key) DO UPDATE
       SET completed_at = NOW(), details = EXCLUDED.details`,
    [accountId, uidEpochRecheckKey(folder)],
  );
}

/**
 * Which folders need a recovery UID diff after a cancelled removal.
 *
 * Every folder the app maintains is included even when it is empty right now:
 * in-flight backfill work can populate it before the purge. A duplicate-view
 * folder the provider profile deliberately skips (Gmail All Mail/Starred/
 * Important) is included only when it already held mail - recovery must not
 * populate a view the app intentionally keeps empty.
 */
export function planUidEpochRecoveryFolders(
  rows: Array<{ path: string; has_mail: boolean }>,
  { skipFolderPatterns = [], skipFolderNames = [] }: { skipFolderPatterns?: string[]; skipFolderNames?: string[] } = {},
  extraFolders: Iterable<string> = [],
): string[] {
  const extra = new Set([...extraFolders].map(path => String(path).toLowerCase()));
  return rows
    .filter(row => {
      const lower = row.path.toLowerCase();
      const skipped = skipFolderPatterns.some(pattern => lower.includes(pattern)) || skipFolderNames.includes(lower);
      // An actively syncing folder is recovered even when it is still empty:
      // its writer was observed, not guessed.
      return !skipped || row.has_mail || extra.has(lower);
    })
    .map(row => row.path);
}

/**
 * Mark folders of an account for a forced UID diff.
 *
 * Called when account removal starts: a purge can commit and then be cancelled
 * (the account re-enabled), leaving historical rows absent while the folder's
 * completion marker still claims it is indexed. The markers make the next
 * backfill run a forced diff per folder, which restores what the purge removed.
 * See planUidEpochRecoveryFolders for the folder selection.
 */
export async function requireUidEpochRecheckForAllFolders(accountId: string, { extraFolders = [] }: { extraFolders?: Iterable<string> } = {}): Promise<void> {
  const account = (await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1', [accountId])).rows[0];
  if (!account) return;
  const profile = providerProfile(account);
  const rows = (await query<{ path: string; has_mail: boolean }>(
    `SELECT f.path,
            EXISTS (SELECT 1 FROM messages m WHERE m.account_id = f.account_id AND m.folder = f.path) AS has_mail
       FROM folders f
      WHERE f.account_id = $1 AND f.no_select IS NOT true`,
    [accountId],
  )).rows;
  const paths = planUidEpochRecoveryFolders(rows, profile, extraFolders);
  if (!paths.length) return;
  await query(
    `INSERT INTO account_maintenance_state (account_id, key, completed_at, details)
     SELECT $1, $2 || path, NOW(), jsonb_build_object('token', gen_random_uuid())
       FROM unnest($3::text[]) AS path
     ON CONFLICT (account_id, key) DO UPDATE
       SET completed_at = NOW(), details = EXCLUDED.details`,
    [accountId, UID_EPOCH_RECHECK_PREFIX, paths],
  );
}

/** Clear only the requirement this run actually covered. */
export async function clearUidEpochRecheck(accountId: string, folder: string, token: string | null): Promise<void> {
  if (token === null) return;
  await query(
    `DELETE FROM account_maintenance_state WHERE account_id = $1 AND key = $2 AND details->>'token' = $3`,
    [accountId, uidEpochRecheckKey(folder), token],
  );
}

export interface ReconcileBaseline {
  uidValidity: number | null;
  messages: number;
  highestModseq: string | null;
  fullSweepAt: number;
}

/**
 * Decide whether a folder needs the full UID SEARCH ALL pass. Pure so the gating
 * matrix is unit-testable without a live IMAP connection.
 *
 * CONDSTORE is preferred: HIGHESTMODSEQ changes on arrivals, flag changes and
 * expunges, so an unchanged value proves there is nothing to reconcile. Without
 * CONDSTORE, MESSAGES is the best available signal, and the scheduled full sweep
 * covers what it cannot see (a delete and an arrival between two checks keep the
 * count equal).
 */
export function decideReconcileSearch(input: {
  baseline: ReconcileBaseline | null | undefined;
  uidValidity: number | null;
  messages: number;
  highestModseq: string | null;
  now: number;
  fullSweepMs?: number;
}): 'search' | 'skip' {
  const baseline = input.baseline;
  if (!baseline) return 'search';
  if (input.now - baseline.fullSweepAt >= (input.fullSweepMs ?? RECONCILE_FULL_SWEEP_MS)) return 'search';
  // A new UIDVALIDITY epoch invalidates every cached UID.
  if (baseline.uidValidity !== input.uidValidity) return 'search';
  if (input.highestModseq !== null && baseline.highestModseq !== null) {
    return input.highestModseq === baseline.highestModseq ? 'skip' : 'search';
  }
  // No CONDSTORE on this connection/mailbox: fall back to the message count.
  return input.messages === baseline.messages ? 'skip' : 'search';
}

// Unicode bidi override/embedding characters that can visually reverse a filename,
// making "malware.exe" display as "malware.pdf" to the user.
// U+202A-U+202E: LRE, RLE, PDF, LRO, RLO
// U+2066-U+2069: LRI, RLI, FSI, PDI
// U+200F: RTL mark  U+061C: Arabic letter mark
const BIDI_OVERRIDE_RE = /[\u202A-\u202E\u2066-\u2069\u200F\u061C]/g;

// Extract html/text/attachments from an already-fetched msg (no extra IMAP round-trip)
function extractBodyFromMsg(msg: RawMessageInput) {
  if (!msg.bodyStructure) return { html: null, text: null, attachments: [] };
  const results: { textParts: BodyPartRef[]; attachments: AttachmentRef[]; calendarParts?: BodyPartRef[] } = { textParts: [], attachments: [] };
  walkStructure(msg.bodyStructure, results);
  if (shouldFallbackToTextPart(results)) {
    const rootType = (msg.bodyStructure.type || '').toLowerCase();
    results.textParts.push({
      part: msg.bodyStructure.part || '1',
      type: (rootType === 'text/html' || rootType === 'text/plain') ? rootType : 'text/plain',
      encoding: msg.bodyStructure.encoding || '',
    });
  }
  let html = null, text = null;
  for (const part of results.textParts) {
    const buf = msg.bodyParts?.get(part.part);
    if (!buf) continue;
    const decoded = decodeBody(buf, part.encoding, part.charset);
    if (part.type === 'text/html' && !html) html = decoded;
    else if (part.type === 'text/plain' && !text) text = decoded;
  }
  return { html, text, attachments: results.attachments };
}

export async function persistInboundCalendarInvitationFromMessage({ client, message, messageId }: { client: { fetch: (uid: string, query: { uid?: boolean; bodyParts?: string[] }, options: { uid?: boolean }) => AsyncIterable<{ bodyParts?: Map<string, Buffer>; uid?: number | string }> } | null | undefined; message: RawMessageInput; messageId: string }) {
  if (!client || !messageId || !message?.uid || !message.bodyStructure) return false;
  const results: { textParts: BodyPartRef[]; attachments: AttachmentRef[]; calendarParts: BodyPartRef[] } = { textParts: [], attachments: [], calendarParts: [] };
  walkStructure(message.bodyStructure, results);
  let invitation = null;
  for (const part of results.calendarParts) {
    let payload = message.bodyParts?.get(part.part);
    if (!payload) {
      try {
        for await (const fetched of client.fetch(String(message.uid), { uid: true, bodyParts: [part.part] }, { uid: true })) {
          payload = fetched.bodyParts?.get(part.part) || payload;
        }
      } catch {
        continue;
      }
    }
    const parsed = payload && parseInboundCalendarInvitation(decodeBody(payload, part.encoding, part.charset));
    if (!parsed) continue;
    if (invitation) return false;
    invitation = parsed;
  }
  if (!invitation) return false;
  await persistInboundCalendarInvitation({ query, messageId, invitation });
  return true;
}

// Decode a MIME body part from its raw Buffer.
//
// encoding: transfer encoding (quoted-printable, base64, 7bit, 8bit, binary)
// charset:  character set from Content-Type (utf-8, windows-1252, iso-8859-1, …)
//
// Key invariant: we work with Buffers of raw bytes until the very last step so
// that multi-byte sequences (e.g. =E2=80=94 → em-dash in UTF-8) are reassembled
// correctly before being interpreted as any character set.
function decodeQuotedPrintableToBuffer(input: string | Buffer): Buffer {
  const qpStr = Buffer.isBuffer(input) ? input.toString('ascii') : String(input || '');
  const cleaned = qpStr.replace(/=\r\n/g, '').replace(/=\n/g, '');
  const bytes = [];
  let i = 0;
  while (i < cleaned.length) {
    if (cleaned[i] === '=' && i + 2 < cleaned.length) {
      const hex = cleaned.slice(i + 1, i + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        bytes.push(parseInt(hex, 16));
        i += 3;
        continue;
      }
    }
    bytes.push(cleaned.charCodeAt(i) & 0xFF);
    i++;
  }
  return Buffer.from(bytes);
}

function decodeBytes(rawBytes: Buffer, charset: string | null | undefined): string {
  let cs = (charset || 'utf-8').toLowerCase().trim().replace(/^['"]|['"]$/g, '');
  if (!cs || cs === 'us-ascii' || cs === 'ascii') cs = 'utf-8'; // ASCII ⊂ UTF-8
  try {
    return new TextDecoder(cs, { fatal: false }).decode(rawBytes);
  } catch {
    return rawBytes.toString('utf8'); // unknown charset — best effort
  }
}

function decodeTransferPayload(payload: Buffer | string, encoding: string | null | undefined, charset: string | null | undefined): string {
  const enc = (encoding || '').toLowerCase();
  if (enc === 'base64') {
    const b64 = String(payload || '').replace(/\s/g, '');
    try { return decodeBytes(Buffer.from(b64, 'base64'), charset); } catch { /* fall through */ }
  }
  if (enc === 'quoted-printable') {
    return decodeBytes(decodeQuotedPrintableToBuffer(payload), charset);
  }
  return decodeBytes(Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload || ''), 'utf8'), charset);
}

function parseMimeHeaders(headerBlock: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of headerBlock.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const m = line.match(/^([^:]+):\s*([\s\S]*)$/);
    if (m) headers[m[1].toLowerCase()] = m[2].trim();
  }
  return headers;
}

// Some broken IMAP servers/messages return a whole multipart fragment when a text
// part is requested: the payload starts with a MIME boundary and embedded
// Content-Type/Content-Transfer-Encoding headers. If passed to the sanitizer as
// HTML, users see boundary lines and quoted-printable garbage (=D0=..., =3D).
function unwrapEmbeddedMimeText(decoded: string, depth = 0): string {
  if (depth >= 5) return decoded;
  const start = String(decoded || '').trimStart();
  if (!/^--[^\r\n]+\r?\nContent-/i.test(start)) return decoded;

  const firstLineEnd = start.search(/\r?\n/);
  if (firstLineEnd < 0) return decoded;
  const marker = start.slice(0, firstLineEnd).trim();
  const boundary = marker.replace(/^--/, '');
  if (!boundary) return decoded;

  const escapedBoundary = boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const partRe = new RegExp(`(?:^|\\r?\\n)--${escapedBoundary}(?:--)?\\r?\\n?`, 'g');
  const candidates = [];

  for (const part of start.split(partRe)) {
    const trimmed = part.replace(/^\r?\n/, '');
    const sep = trimmed.search(/\r?\n\r?\n/);
    if (sep < 0) continue;
    const headerBlock = trimmed.slice(0, sep);
    const payload = trimmed.slice(sep + (trimmed.slice(sep).startsWith('\r\n\r\n') ? 4 : 2));
    const headers = parseMimeHeaders(headerBlock);
    const ct = headers['content-type']?.match(/^([^;]+)([\s\S]*)$/);
    if (!ct) continue;
    const type = ct[1].toLowerCase().trim();
    if (type !== 'text/html' && type !== 'text/plain') continue;
    const charset = ct[2].match(/charset=(?:"([^"]+)"|([^;\s]+))/i)?.[1]
      || ct[2].match(/charset=(?:"([^"]+)"|([^;\s]+))/i)?.[2]
      || 'utf-8';
    candidates.push({
      type,
      text: decodeTransferPayload(payload, headers['content-transfer-encoding'] || '', charset),
    });
  }
  const best = candidates.find(p => p.type === 'text/html') || candidates.find(p => p.type === 'text/plain');
  return best ? unwrapEmbeddedMimeText(best.text, depth + 1) : decoded;
}

// Decode a MIME body part from its raw Buffer.
//
// encoding: transfer encoding (quoted-printable, base64, 7bit, 8bit, binary)
// charset:  character set from Content-Type (utf-8, windows-1252, iso-8859-1, …)
//
// Key invariant: we work with Buffers of raw bytes until the very last step so
// that multi-byte sequences (e.g. =E2=80=94 → em-dash in UTF-8) are reassembled
// correctly before being interpreted as any character set.
function decodeBody(buf: Buffer, encoding: string | null | undefined, charset: string | null | undefined): string {
  const enc = (encoding || '').toLowerCase();
  let rawBytes;
  if (enc === 'base64') {
    const b64 = (Buffer.isBuffer(buf) ? buf : Buffer.from(buf)).toString('ascii').replace(/\s/g, '');
    try { rawBytes = Buffer.from(b64, 'base64'); } catch { rawBytes = buf; }
  } else if (enc === 'quoted-printable') {
    rawBytes = decodeQuotedPrintableToBuffer(buf);
  } else {
    rawBytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  }

  return unwrapEmbeddedMimeText(decodeBytes(rawBytes, charset));
}

export function looksLikeTextPayload(buf: Buffer | string): boolean {
  if (!buf || buf.length === 0) return false;
  if (Buffer.isBuffer(buf)) {
    const isPng = buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]));
    const isJpeg = buf.length >= 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF;
    const isGif = buf.length >= 6 && (buf.subarray(0, 6).equals(Buffer.from('GIF87a')) || buf.subarray(0, 6).equals(Buffer.from('GIF89a')));
    const isWebp = buf.length >= 12 && buf.subarray(0, 4).equals(Buffer.from('RIFF')) && buf.subarray(8, 12).equals(Buffer.from('WEBP'));
    if (isPng || isJpeg || isGif || isWebp) return false;
    const bytes = buf.subarray(0, 512);
    const nonTextBytes = bytes.reduce((count, byte) => count + ((byte < 0x09 || (byte > 0x0D && byte < 0x20) || byte > 0x7E) ? 1 : 0), 0);
    if (nonTextBytes > bytes.length / 8) return false;
  }
  const sample = Buffer.isBuffer(buf) ? buf.subarray(0, 512).toString('ascii') : String(buf).slice(0, 512);
  const tags = 'a|article|aside|audio|b|blockquote|br|button|caption|code|dd|details|div|dl|dt|em|figure|footer|form|h[1-6]|header|hr|html|head|body|i|img|input|label|li|main|nav|ol|p|pre|section|small|span|strong|style|table|tbody|td|th|thead|tr|u|ul|video';
  return new RegExp(`(?:<!doctype|<!--|<\\/?(?:${tags})\\b|=3c\\/?(?:${tags})(?:=3e|=20|=09)|&lt;\\/?(?:${tags})(?:&gt;|\\s)|(?:^|[\\r\\n])Content-(?:Type|Transfer-Encoding):)`, 'i').test(sample);
}

// The transfer encoding an attachment part must be decoded with. The declared
// encoding wins; when the structure declares none (or the part is missing from
// it) the caller's fallback is kept — an absent value must never override it,
// because that silently skipped the base64 decoding.
export function attachmentTransferEncoding(results: { attachments?: AttachmentRef[] } | null | undefined, partNum: string, fallback = 'base64'): string {
  const match = (results?.attachments || []).find(attachment => String(attachment.part) === String(partNum));
  return match?.encoding || fallback;
}

export function walkStructure(node: BodyStructureNode, results: CollectedParts): void {
  if (!node) return;
  const type = (node.type || '').toLowerCase();
  if (node.childNodes && node.childNodes.length > 0) {
    for (const child of node.childNodes) walkStructure(child, results);
    return;
  }
  const disposition = (node.disposition || '').toLowerCase();
  const rawFilename = node.dispositionParameters?.filename || node.parameters?.name || null;
  const filename = rawFilename ? rawFilename.replace(BIDI_OVERRIDE_RE, '').trim() || 'attachment' : null;
  if (['text/calendar', 'application/ics', 'application/ical', 'application/calendar'].includes(type)) {
    results.calendarParts = results.calendarParts || [];
    results.calendarParts.push({
      part: node.part || '1', type,
      encoding: node.encoding || '',
      charset: node.parameters?.charset || 'utf-8',
    });
    // The calendar part is also listed as an attachment (so the paperclip and the
    // attachment list see it), and it must carry its transfer encoding: the
    // attachment fetcher decodes the raw part with it. Omitting it made a base64
    // .ics come back still encoded, which is why an invitation received by mail
    // could not be read or imported.
    results.attachments.push({
      part: node.part || '1', filename: filename || 'invitation.ics', type,
      encoding: node.encoding || '', size: node.size || 0,
    });
    return;
  }
  // A part explicitly marked Content-Disposition: attachment is an attachment
  // no matter its MIME type. Checking the text/* types first used to absorb
  // attached .html/.txt files into the message body: the paperclip showed
  // (detectAttachments keys on disposition) but the file never appeared in
  // the attachment list — and an attached HTML file could even replace the
  // real message body.
  if (disposition === 'attachment') {
    results.attachments.push({
      part: node.part || '1',
      filename: filename || 'attachment',
      type: node.type || 'application/octet-stream',
      encoding: node.encoding || 'base64',
      size: node.dispositionParameters?.size ? Number(node.dispositionParameters.size) : node.size || 0,
      disposition,
    });
  } else if (type === 'text/html') {
    results.textParts.push({
      part: node.part || '1', type,
      encoding: node.encoding || '',
      charset: node.parameters?.charset || 'utf-8',
    });
  } else if (type === 'application/xhtml+xml') {
    results.textParts.push({
      part: node.part || '1', type: 'text/html',
      encoding: node.encoding || '',
      charset: node.parameters?.charset || 'utf-8',
    });
  } else if (type === 'text/plain') {
    results.textParts.push({
      part: node.part || '1', type,
      encoding: node.encoding || '',
      charset: node.parameters?.charset || 'utf-8',
    });
  } else if (type.startsWith('image/') && node.id && disposition !== 'attachment') {
    // Inline image referenced via cid: in the HTML body
    results.inlineImages = results.inlineImages || [];
    results.inlineImages.push({
      part: node.part || '1',
      type: node.type || 'image/png',
      encoding: node.encoding || 'base64',
      // Content-ID header value is wrapped in angle brackets — strip them
      cid: (node.id || '').replace(/^<|>$/g, ''),
    });
  } else if (filename) {
    // Named non-text part without an explicit disposition — still an attachment.
    results.attachments.push({
      part: node.part || '1',
      filename,
      type: node.type || 'application/octet-stream',
      encoding: node.encoding || 'base64',
      size: node.dispositionParameters?.size ? Number(node.dispositionParameters.size) : node.size || 0,
      disposition,
    });
  }
}

export function shouldFallbackToTextPart(results: { textParts: BodyPartRef[]; calendarParts?: BodyPartRef[]; attachments?: AttachmentRef[] }): boolean {
  return results.textParts.length === 0 && !results.calendarParts?.length;
}

// Extract a human-readable message from an imapflow error.
// imapflow command failures have a structured .response object; fall back to .message.
function extractImapError(err: unknown): string {
  const failure = err as { response?: { attributes?: Array<{ type?: string; value?: unknown }>; command?: string }; message?: string; serverResponse?: string };
  if (failure.response && typeof failure.response === 'object') {
    const text = failure.response.attributes?.find(a => a.type === 'TEXT')?.value;
    if (text) return String(text);
    if (failure.response.command) return `${failure.response.command}: ${failure.message}`;
  }
  return failure.serverResponse || failure.message || String(err);
}

// Sanitize a date value — handles Go-style timestamps and other malformed dates
function safeDate(d: unknown): Date {
  if (!d) return new Date();
  const date = new Date(String(d));
  if (!isNaN(date.getTime())) return date;
  // Try stripping Go monotonic clock suffix (e.g. " m=+12345.678")
  const stripped = String(d).replace(/\s+m=[+-][\d.]+$/, '').trim();
  const date2 = new Date(stripped);
  if (!isNaN(date2.getTime())) return date2;
  return new Date();
}

// Per-provider capability flags and rate-limit tuning.
//
// fetchBody:           store body_html/body_text during backfill/sync.
//                      Disabled for providers that throttle BODY[] fetches at scale.
// usesIdle:            keep the persistent sync connection in IMAP IDLE for push events.
// maxSyncIntervalMs:   clamp the user's sync interval for providers whose IDLE is unreliable.
// pushesFlags:         server pushes flag changes via IDLE; false = poll every sync tick.
// flagPollEveryTicks:  for non-push flag providers, poll flags every N successful sync ticks.
// snippetIndex:        run the background snippet indexer after backfill.
//                      Disabled for providers that throttle body fetches too aggressively.
// skipFolderPatterns:  folder path substrings to skip during backfill (label-view dedup).
// skipFolderNames:     exact folder paths to skip (non-selectable namespace containers).
// batchSize/Delay/errorDelay/batchesPerConn: backfill rate-limit tuning.
// connectStaggerMs:     base gap between successive account connects at startup, to keep the
//                       initial burst under a provider's per-IP connection rate limit.
//                       Omitted → 200ms default. See connectStaggerFor(). (#218)
interface ProviderProfile {
  batchSize: number;
  batchDelay: number;
  errorDelay: number;
  batchesPerConn: number;
  fetchBody: boolean;
  pushesFlags: boolean;
  snippetIndex: boolean;
  speculativeFetch: boolean;
  skipFolderPatterns: string[];
  skipFolderNames: string[];
  autoBackfillExistingOnConnect?: boolean;
  connectStaggerMs?: number;
  flagPollEveryTicks?: number;
  freshInboxSync?: boolean;
  idleKeepaliveMs?: number;
  maxPersistentPerHost?: number;
  maxSyncIntervalMs?: number;
  preferFreshBodyFetch?: boolean;
  prefetchNewBodies?: boolean;
  prefetchNewBodiesLimit?: number;
  usesIdle?: boolean;
}

const PROVIDERS: Record<string, ProviderProfile> = {
  google: {
    // Large batches, short delay: Gmail only throttles BODY[] not envelope/flags/uid.
    // Backfills 30k+ messages in ~2 min instead of 12+ hours.
    batchSize: 500, batchDelay: 2000, errorDelay: 30000, batchesPerConn: 10,
    fetchBody: false,
    pushesFlags: false,
    snippetIndex: false,
    speculativeFetch: false,
    skipFolderPatterns: ['all mail', '[gmail]/starred', '[gmail]/important'],
    // [Gmail] is a namespace container — not a selectable mailbox. It must be
    // matched exactly so that real subfolders like [Gmail]/Drafts are not skipped.
    skipFolderNames: ['[gmail]'],
  },
  yahoo: {
    batchSize: 100, batchDelay: 2000, errorDelay: 30000, batchesPerConn: 10,
    fetchBody: false,
    pushesFlags: true,
    snippetIndex: true,
    speculativeFetch: false,
    skipFolderPatterns: [],
    skipFolderNames: [],
  },
  apple: {
    // iCloud is permissive — large batches, short delay.
    batchSize: 200, batchDelay: 1000, errorDelay: 10000, batchesPerConn: 20,
    fetchBody: false,
    pushesFlags: true,
    snippetIndex: true,
    speculativeFetch: true,
    skipFolderPatterns: [],
    skipFolderNames: [],
  },
  microsoft: {
    batchSize: 100, batchDelay: 1500, errorDelay: 15000, batchesPerConn: 15,
    fetchBody: false,
    pushesFlags: true,
    snippetIndex: true,
    speculativeFetch: true,
    skipFolderPatterns: [],
    skipFolderNames: [],
  },
  purelymail: {
    // PurelyMail (Dovecot-based) is connection-sensitive, but it runs IMAP IDLE reliably —
    // the same way Apple Mail and Thunderbird do on these accounts — provided the IDLE
    // connection is kept alive. The earlier "IDLE goes deaf / EXISTS never arrives" symptoms
    // were a too-infrequent re-IDLE (25 min) letting the socket half-open, not a server limit;
    // the previous workaround (usesIdle:false + a fresh login every 10s) is what saturated the
    // per-IP connection limit and produced the socket-timeout churn. So: one long-lived IDLE
    // connection for instant push, re-issued on a short idleKeepaliveMs so it never goes deaf,
    // plus a light periodic backstop poll on that same connection.
    //   snippetIndex:false      — disables BOTH the background snippet indexer AND the
    //                             on-view folder body prefetch (both gate on this flag), the
    //                             bulk of the BODY[] load on a 50k-message uncached mailbox.
    //   speculativeFetch:false  — PurelyMail returns malformed 0-byte literals for batched
    //                             multi-part BODY[] fetches; two-step (structure then parts)
    //                             is reliable.
    //   preferFreshBodyFetch    — user/new-mail body fetches use a brand-new login instead of
    //                             the shared pool, so they neither contend with flag writes on
    //                             the size-2 pool nor inherit a frozen pooled session view.
    //   usesIdle + idleKeepaliveMs — one IDLE connection pushes new mail; re-issued every 4 min
    //                             so the socket stays alive. maxSyncIntervalMs is now a backstop.
    batchSize: 100, batchDelay: 1500, errorDelay: 15000, batchesPerConn: 15,
    connectStaggerMs: 1200, // connection-sensitive — space initial connects wide (#218)
    fetchBody: false,
    usesIdle: true,
    idleKeepaliveMs: 4 * 60 * 1000, // re-issue IDLE every 4 min (Apple Mail-style) so the connection never goes deaf
    pushesFlags: false,             // IDLE 'flags' handles most changes; keep the periodic flag poll as a backstop
    snippetIndex: false,
    speculativeFetch: false,
    preferFreshBodyFetch: true,
    freshInboxSync: false,          // IDLE push + backstop poll on the persistent connection replaces fresh-login-per-tick
    autoBackfillExistingOnConnect: false,
    maxSyncIntervalMs: 120000,      // IDLE pushes new mail instantly; the periodic tick is now a light ~2-min backstop
    flagPollEveryTicks: 6,
    prefetchNewBodies: true,
    prefetchNewBodiesLimit: 1, // warm only the newest arrival; avoids BODY[] bursts while
                               // making notification-click opens use the DB cache.
    skipFolderPatterns: [],
    skipFolderNames: [],
  },
  generic: {
    batchSize: 100, batchDelay: 1500, errorDelay: 15000, batchesPerConn: 15,
    connectStaggerMs: 500, // unknown provider — moderate connect spacing (#218)
    fetchBody: false,
    pushesFlags: true,
    snippetIndex: true,
    speculativeFetch: true,
    skipFolderPatterns: [],
    skipFolderNames: [],
  },
};

// DB half of copyMessage: insert the destination sibling row for a message that was
// just COPY'd from `fromFolder` to `toFolder`. Content columns are copied verbatim
// from the source row (same set the move CTE re-inserts); only uid ($4, the UIDPLUS
// copyuid) and folder ($5) change. ON CONFLICT (account_id, uid, folder) DO NOTHING
// makes it idempotent against the destination folder's next sync, which would insert
// the same row. Destination counts are bumped only when a row is actually created
// (RETURNING is empty if a sync beat us to it), and unread only when the copy is
// unread. Extracted so the DB behavior is unit-testable without a live IMAP pool.
export async function insertCopiedSibling(accountId: string, uid: number | string, fromFolder: string, toFolder: string, newUid: number | string) {
  // Reuse the shared RELOCATE_COPY_COLS projection from mail.js so a sibling copy
  // (IMAP COPY, e.g. Gmail All-Mail) inherits every CE v2 identity/threading column.
  // A hand-maintained list here drifted before (delivery_addresses, sender_* were lost,
  // and CE columns were never added), silently severing the copy from its Conversation.
  const copyCols = RELOCATE_COPY_COLS.join(', ');
  const selectCols = RELOCATE_COPY_COLS.map(c => c).join(', ');
  const res = await query(`
    INSERT INTO messages (account_id, uid, folder, ${copyCols})
    SELECT account_id, $4, $5, ${selectCols}
    FROM messages
    WHERE account_id = $1 AND folder = $2 AND uid = $3
    ON CONFLICT (account_id, uid, folder) DO NOTHING
    RETURNING id, is_read
  `, [accountId, fromFolder, uid, newUid, toFolder]);
  const row = res.rows[0];
  if (row) {
    adjustFolderCounts(accountId, toFolder, 1, row.is_read ? 0 : 1);
  }
  return row ? row.id : null;
}

// DB half of removeMessageCopy: delete exactly one folder's copy of a message. Scoped
// to (account_id, uid, folder) — the messages unique key — so sibling rows in other
// folders are never touched. Decrements that folder's counts off the removed row's
// read state. Returns the number of rows removed (0 if it was already gone).
export async function deleteMessageCopyRow(accountId: string, uid: number | string, folder: string) {
  const res = await query(
    'DELETE FROM messages WHERE account_id = $1 AND uid = $2 AND folder = $3 RETURNING is_read',
    [accountId, uid, folder]
  );
  const row = res.rows[0];
  if (row) {
    adjustFolderCounts(accountId, folder, -1, row.is_read ? 0 : -1);
  }
  return row ? 1 : 0;
}

// Notify label-feed plugins that an ordinary mail mutation changed the messages table outside
// their own periodic tick, so a tick's change-fingerprint can't detect it. Fires the generic
// `sectionsChanged` hook; each active plugin decides whether the change is relevant to its
// labels and broadcasts its own scoped refresh event (GTD broadcasts gtd_sections_updated when
// GTD is enabled — see plugins/gtd/hooks.js). Two kinds of trigger drive it:
//   • an ORDINARY sync/reconcile that DELETED rows the server no longer has (orphan-removal,
//     UIDVALIDITY purge) — dropping a labeled thread's INBOX/label copy; and
//   • a BACKFILL that INSERTED historical rows into a label folder (account remap/toggle
//     reconnect, POST /reindex) — a tick's before==after fingerprint misses rows already written.
// Gated cheaply: when nothing changed we don't even dispatch the hook, so a non-label account
// adds no work on the hot path. No per-row relevance check here: the client debounces refreshes,
// so a harmless over-emit is preferred to a missed one that leaves durable stale section data.
// mgr is injected so plugin handlers stay unit-testable without a live socket server; the hook
// swallows per-plugin errors so an emit failure never disturbs the caller.
export async function emitSectionsChanged(mgr: unknown, account: EmailAccountRow, changedCount: number): Promise<void> {
  if (!(changedCount > 0)) return;
  await pluginRegistry.runHook('sectionsChanged', { mgr, account, changedCount });
}

export function providerProfile(account: Partial<EmailAccountRow>) {
  const host = (account.imap_host || '').toLowerCase();
  if (host.includes('.gmail.com') || host.includes('.googlemail.com')) return PROVIDERS.google;
  if (host.includes('.yahoo.com') || host.includes('.ymail.com')) return PROVIDERS.yahoo;
  if (host.includes('.icloud.com') || host.includes('.apple.com') || host.includes('.me.com')) return PROVIDERS.apple;
  if (host.includes('.outlook.com') || host.includes('office365.com') || host.includes('.hotmail.com') || host.includes('.live.com') || (account.oauth_provider === 'microsoft')) return PROVIDERS.microsoft;
  if (host.includes('purelymail.com')) return PROVIDERS.purelymail;
  return PROVIDERS.generic;
}

export function effectiveSyncIntervalMs(account: EmailAccountRow, requestedMs: number): number {
  const profile = providerProfile(account);
  if (profile.maxSyncIntervalMs) return Math.min(requestedMs, profile.maxSyncIntervalMs);
  return requestedMs;
}

// Delay before each successive account connect at startup, to keep the initial burst under a
// provider's per-IP connection rate limit. The base is per-provider (wide for connection-
// sensitive providers like PurelyMail, 200ms otherwise) and scales up with how many accounts
// are being connected — so a large fleet paces slower — capped at 2x so startup stays bounded.
// This is proactive pacing; the reactive connectCooldownMs backoff still handles a provider
// that refuses despite the spacing. (#218)
export function connectStaggerFor(profile: ReturnType<typeof providerProfile>, accountCount: number): number {
  const base = profile?.connectStaggerMs ?? 200;
  const factor = Math.min(1 + Math.max(accountCount, 0) / 25, 2);
  return Math.round(base * factor);
}

// Per-account connection pool for body fetches — avoids TLS handshake on every click
/** One account's pooled IMAP connections plus the queue waiting for a free slot. */
/** A caller queued for a free connection. */
interface ConnectionWaiter {
  resolve: (client: ImapClient) => void;
  reject: (reason?: unknown) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface ConnectionPool {
  clients: ImapClient[];
  inUse: Set<ImapClient>;
  waiters: ConnectionWaiter[];
  // Slots reserved by a caller that is resolving/connecting but has not yet
  // produced a client. They count against the pool limit.
  connecting: number;
}

const connectionPools = new Map<string, ConnectionPool>(); // accountId -> { clients, inUse, waiters }
const POOL_SIZE = 2;

// Strip null bytes that PostgreSQL's UTF-8 encoding rejects (some emails contain them)
function sanitizeStr(str: unknown): string {
  if (typeof str !== 'string') return String(str ?? '');
  return str.replace(/\0/g, '');
}

// Parse RFC 5322 References header into an ordered array of angle-bracketed Message-IDs.
function parseReferences(refHeader: unknown): string[] {
  const header = String(refHeader ?? '');
  if (!refHeader) return [];
  return header.match(/<[^>]+>/g) || [];
}

// Compute the legacy thread_id for IMAP list compatibility. Conversation v2 owns
// semantic grouping; never merge independent messages by normalized subject alone.
// Resolved for a whole FETCH page at once: one query for every message's candidate
// Message-IDs instead of one query per message.
export async function computeThreadIds(
  accountId: string,
  messages: Array<{ messageId: unknown; inReplyTo: unknown; references: unknown }>,
): Promise<Array<string | null>> {
  const normalized = messages.map(({ messageId, inReplyTo, references }) => {
    const normalizedMessageId = sanitizeStr(messageId).trim();
    if (!normalizedMessageId) return null;
    const refIds = parseReferences(references)
      .map(value => value.trim())
      .filter(Boolean);
    const normalizedReply =
      typeof inReplyTo === 'string'
        ? inReplyTo.trim()
        : String(inReplyTo ?? '').trim();
    const reply =
      normalizedReply && !refIds.includes(normalizedReply)
        ? [normalizedReply]
        : [];
    return { messageId: normalizedMessageId, candidates: [...refIds, ...reply] };
  });
  const wanted = new Set<string>();
  for (const entry of normalized) for (const candidate of entry?.candidates ?? []) wanted.add(candidate);
  const found = new Map<string, string>();
  if (wanted.size) {
    const rows = await query<{ message_id: string; thread_id: string }>(
      `SELECT message_id, thread_id FROM messages
         WHERE account_id = $1 AND message_id = ANY($2::text[]) AND thread_id IS NOT NULL`,
      [accountId, [...wanted]]
    );
    for (const row of rows.rows) found.set(row.message_id, row.thread_id);
  }
  return normalized.map(entry => {
    if (!entry) return null;
    if (!entry.candidates.length) return entry.messageId;
    for (const candidate of entry.candidates) {
      const threadId = found.get(candidate);
      if (threadId !== undefined) return threadId;
    }
    return entry.candidates[0];
  });
}

async function computeThreadId(accountId: string, messageId: string, inReplyTo: unknown, references: unknown) {
  return (await computeThreadIds(accountId, [{ messageId, inReplyTo, references }]))[0];
}

// Ensure OAuth token is fresh before connecting
async function ensureFreshToken(account: EmailAccountRow) {
  assertImapAccount(account);
  if (account.oauth_provider !== 'microsoft') return account;
  if (!account.oauth_token_expiry) return account;
  const expiry = new Date(account.oauth_token_expiry);
  const now = new Date();
  // Refresh if token expires within 5 minutes
  if (expiry.getTime() - now.getTime() < 5 * 60 * 1000) {
    console.log(`Refreshing Microsoft token for ${logAccount(account)}`);
    try {
      account = await refreshMicrosoftToken(account);
    } catch (caught) {
      const err = toAppError(caught);
      console.error(`Token refresh failed for ${logAccount(account)}:`, err.message);
    }
  }
  return account;
}

// resolved comes from resolveForConnection(), which limits sockets to the validated
// address set so DNS rebinding cannot change the target between validation and connect.
// policy: result of getConnectionPolicy() — gates TLS verification override.
interface ConnectionPolicyLike {
  allowInsecureTls?: boolean;
}

interface ResolvedConnection {
  host: string;
  servername?: string | null;
  lookup?: ReturnType<typeof createPinnedLookup>;
  addresses?: string[];
}

/** A body part the parser collects while walking the structure. */
/** The parts collected while walking one body structure. */
export interface CollectedParts { textParts: BodyPartRef[]; attachments: AttachmentRef[]; calendarParts?: BodyPartRef[]; inlineImages?: BodyPartRef[] }

export interface BodyPartRef { part: string; type: string; encoding: string; charset?: string; cid?: string | null }

/** An attachment entry the parser collects. */
export interface AttachmentRef { part: string; filename?: string; type?: string; encoding?: string; size?: number; disposition?: string; [key: string]: unknown }

export type EmailAccountRow = {
  user_id: string;
  name?: string;
  email?: string;
  sender_name?: string;
  default_alias_id?: string | null;
  default_cc?: string[];
  default_bcc?: string[];
  catch_all_domains?: string[];
  folder_mappings?: FolderMappings | null;
  categorization_enabled?: boolean;
  antispam_enabled?: boolean | null;
  trusted_authserv_id?: string | null;
  enabled?: boolean;
  signature?: string | null;
  smtp_host?: string | null;
  /**
   * The account's authoritative mail transport (migration 0101). Absent or NULL on
   * a pre-v4 row, which means IMAP/SMTP — the only thing it could have been.
   */
  mail_transport?: string | null;
  /** The provider connection a native account is bound to, if any. */
  provider_connection_id?: string | null;
  /** The provider's own mailbox id, when the transport is native. */
  provider_mailbox_id?: string | null;
  id: string;
  email_address?: string;
  imap_host?: string | null;
  protocol?: string | null;
  transport_generation?: string | number;
  imap_port?: number;
  imap_tls?: boolean;
  imap_skip_tls_verify?: boolean;
  auth_user?: string;
  auth_pass?: string;
  oauth_provider?: string | null;
  oauth_access_token?: string | null;
  oauth_token_expiry?: string | Date | null;
};

export interface ImapClientCfg {
  host: string;
  port: number;
  secure: boolean;
  auth: { user: string; pass?: string; accessToken?: string };
  logger: false;
  tls: Record<string, unknown>;
  commandTimeout: number;
  maxIdleTime?: number;
  disableAutoIdle?: boolean;
}

interface MakeClientCfgOptions {
  enableIdle?: boolean;
  policy?: ConnectionPolicyLike;
  idleKeepaliveMs?: number;
}

export function makeClientCfg(account: EmailAccountRow, resolved: ResolvedConnection, { enableIdle = false, policy = {}, idleKeepaliveMs }: MakeClientCfgOptions = {}): ImapClientCfg {
  if (!policy.allowInsecureTls && !account.imap_tls) {
    throw new Error('Plain-text IMAP is not allowed: admin must enable "Allow insecure TLS"');
  }
  const skipTls = policy.allowInsecureTls && !!account.imap_skip_tls_verify;
  const tlsOpts: Record<string, unknown> = { rejectUnauthorized: !skipTls };
  // Keep the original hostname for TLS authentication while Node connects only to the
  // prevalidated addresses and moves to the next candidate when one is unreachable.
  if (resolved.servername) tlsOpts.servername = resolved.servername;
  if (resolved.lookup && resolved.servername) {
    tlsOpts.lookup = resolved.lookup;
    tlsOpts.autoSelectFamily = true;
    tlsOpts.autoSelectFamilyAttemptTimeout = 1000;
  }
  // OAuth accounts do not have an IMAP password. Never pass their NULL database
  // value to decrypt(), which correctly rejects non-string encrypted credentials.
  const password = account.auth_pass ? decrypt(account.auth_pass) : null;
  const passwordAuth: ImapClientCfg['auth'] = { user: account.auth_user || account.email_address || '' };
  if (typeof password === 'string') passwordAuth.pass = password;
  const cfg: ImapClientCfg = {
    host: resolved.lookup && resolved.servername ? resolved.servername : resolved.host,
    port: account.imap_port ?? 993,
    secure: account.imap_tls ?? true,
    auth: passwordAuth,
    logger: false,
    tls: tlsOpts,
    // Prevent IMAP commands from hanging forever on half-open TCP connections.
    // Without this, a silently-dead connection causes every sync call to wait
    // indefinitely — the refresh button spins forever and auto-poll stops working.
    commandTimeout: 30000,
  };
  // Persistent sync connections enter IDLE explicitly after each completed sync. Disabling
  // ImapFlow auto-IDLE avoids its fixed 15-second inactivity gate, which otherwise prevents
  // IDLE from ever starting when the user chooses the supported 15-second sync interval.
  // Pool/backfill/snippet clients never idle. maxIdleTime keeps one explicit IDLE command fresh
  // on servers that drop long-running sessions.
  if (enableIdle) {
    cfg.disableAutoIdle = true;
    cfg.maxIdleTime = idleKeepaliveMs || 25 * 60 * 1000;
  }
  // OAuth2 XOAUTH2 for Gmail and Microsoft
  if ((account.oauth_provider === 'google' || account.oauth_provider === 'microsoft')
      && account.oauth_access_token) {
    const accessToken = decrypt(account.oauth_access_token);
    if (typeof accessToken === 'string') {
      cfg.auth = {
        user: account.auth_user || account.email_address || '',
        accessToken,
      };
    }
  }
  return cfg;
}

function drainWaiters(pool: ConnectionPool): void {
  while (pool.waiters.length > 0) {
    const free = pool.clients.find(c => !pool.inUse.has(c));
    if (!free) break;
    const entry = pool.waiters.shift();
    if (!entry) break;
    clearTimeout(entry.timer);
    pool.inUse.add(free);
    entry.resolve(free);
  }
}

async function acquirePooledClient(account: EmailAccountRow): Promise<ImapClient> {
  await assertCurrentImapAccount(account);
  const id = account.id;
  let pool = connectionPools.get(id);
  if (!pool) {
    pool = { clients: [], inUse: new Set(), waiters: [], connecting: 0 };
    connectionPools.set(id, pool);
  }

  // Find an idle client
  const idle = pool.clients.find(c => !pool.inUse.has(c));
  if (idle) {
    pool.inUse.add(idle);
    return idle;
  }

  // Reserve a slot synchronously, before any token/DNS/connect await. Otherwise a
  // burst of callers can all observe an empty pool and create unbounded sockets.
  if (pool.clients.length + pool.connecting < POOL_SIZE) {
    pool.connecting += 1;
    let reservationHeld = true;
    try {
      const freshAccount = await ensureFreshToken(account);
      const { resolved, policy } = await resolveAccountHost(freshAccount);
      // Connect with the shared IPv4-fallback helper (#382); it attaches the #360 handshake-error
      // listener and recovers from a stalled IPv6 handshake by retrying IPv4-only.
      const client = await connectImapClient(freshAccount, resolved, { policy }, 30000, 'IMAP pool connect');
      pool.connecting -= 1;
      reservationHeld = false;
      // A disconnect can evict the pool while this connection was being made.
      if (connectionPools.get(id) !== pool) {
        client.logout().catch(() => {});
        throw new Error('IMAP pool was evicted while connecting');
      }
    // Remove from pool immediately when the server closes the socket, then
    // wake any waiters so they can claim another idle connection if one exists.
    client.on('close', () => {
      const p = connectionPools.get(id);
      if (p) {
        p.clients = p.clients.filter(c => c !== client);
        p.inUse.delete(client);
        drainWaiters(p);
      }
    });
      pool.clients.push(client);
      pool.inUse.add(client);
      return client;
    } finally {
      if (reservationHeld) {
        pool.connecting = Math.max(0, pool.connecting - 1);
        drainWaiters(pool);
      }
    }
  }

  // Pool full — queue a waiter; on 10s timeout fall back to a temporary client
  return new Promise((resolve, reject) => {
    const entry: ConnectionWaiter = { resolve, reject };
    entry.timer = setTimeout(async () => {
      pool.waiters = pool.waiters.filter(w => w !== entry);
      try {
        const freshAccount = await ensureFreshToken(account);
        const { resolved, policy } = await resolveAccountHost(freshAccount);
        const tmp = await connectImapClient(freshAccount, resolved, { policy }, 30000, 'IMAP temp connect');
        resolve(tmp);
      } catch (err) {
        reject(err);
      }
    }, 10000);
    pool.waiters.push(entry);
  });
}

function releasePooledClient(account: EmailAccountRow, client: ImapClient): void {
  const pool = connectionPools.get(account.id);
  if (!pool) { client.logout().catch(() => {}); return; }
  pool.inUse.delete(client);
  // If this client isn't in our pool (was a temp or already evicted on error),
  // log it out. logout() is async — must use .catch() not try/catch.
  if (!pool.clients.includes(client)) {
    client.logout().catch(() => {});
  } else {
    drainWaiters(pool);
  }
}

function evictPool(accountId: string) {
  const pool = connectionPools.get(accountId);
  if (!pool) return;
  for (const c of pool.clients) { c.logout().catch(() => {}); }
  const evictErr = new Error('IMAP pool evicted');
  for (const entry of pool.waiters) { clearTimeout(entry.timer); entry.reject(evictErr); }
  connectionPools.delete(accountId);
}

async function withFreshClient<T>(account: EmailAccountRow, fn: (client: ImapClient) => Promise<T> | T): Promise<T> {
  const client = await acquirePooledClient(account);
  try {
    return await fn(client);
  } catch (err) {
    // On error, evict this client from pool so next call gets a fresh one.
    // Do not logout here — releasePooledClient in finally detects the client is
    // no longer in pool.clients and calls logout exactly once.
    // drainWaiters here so any queued caller gets an idle slot immediately rather
    // than waiting the full 10-second overflow timeout.
    const pool = connectionPools.get(account.id);
    if (pool) {
      pool.inUse.delete(client);
      pool.clients = pool.clients.filter(c => c !== client);
      drainWaiters(pool);
    }
    throw err;
  } finally {
    releasePooledClient(account, client);
  }
}

// A durable flag lease lasts 90 seconds. Bound acquisition, mailbox selection and
// the command together, and close the socket on expiry. Crucially a late pool or
// lock completion must check the deadline before dispatching a stale STORE.
async function withFlagClient<T>(account: EmailAccountRow,
  run: (client: ImapClient, beforeRequest: () => void) => Promise<T>): Promise<T> {
  let expired = false;
  let dispatched = false;
  const expiresAt = Date.now() + 45_000;
  let active: ImapClient | undefined;
  const timeoutError = Object.assign(new Error('IMAP flag operation exceeded its 45 second deadline'), {
    code: 'MAIL_FLAG_NOT_DISPATCHED',
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      expired = true;
      if (active) {
        try { active.close(); } catch (error) {
          console.warn('IMAP flag timeout socket close failed:', toAppError(error).message);
        }
      }
      reject(timeoutError);
    }, 45_000);
  });
  const operation = withFreshClient(account, async client => {
    if (expired || Date.now() >= expiresAt) {
      client.close();
      throw timeoutError;
    }
    active = client;
    try {
      return await run(client, () => {
        if (expired || Date.now() >= expiresAt) throw timeoutError;
        dispatched = true;
        timeoutError.code = 'MUTATION_OUTCOME_UNKNOWN';
      });
    } finally {
      active = undefined;
    }
  });
  try {
    return await Promise.race([operation, deadline]);
  } catch (error) {
    // Acquisition/SELECT failed before STORE. Retry transient failures only;
    // identity/auth refusals remain explicit, and post-STORE failures stay unknown.
    if (!dispatched && classifyImapFlagFailure(error).status === 'outcome_unknown') {
      throw Object.assign(new Error('IMAP flag request was not dispatched', { cause: error }), { code: 'MAIL_FLAG_NOT_DISPATCHED' });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// Like withFreshClient, but bypasses the pool entirely: it opens a BRAND-NEW IMAP login,
// runs fn(client), and tears it down. Used as the body-fetch retry path. When a pooled
// connection returns nothing for a recently-arrived UID (the PurelyMail "frozen view"
// symptom, where every existing session — persistent or pooled — shares a stale mailbox
// snapshot), only a fresh login reliably sees the message. A pool retry could instead
// grab a second frozen connection and return a blank body, so the retry must be genuinely
// fresh. Not pooled itself — a body fetch is user-initiated and infrequent, so the
// one-off login cost is acceptable for guaranteed correctness.
async function withFreshLogin<T>(account: EmailAccountRow, fn: (client: ImapClient) => Promise<T>): Promise<T> {
  const fresh = await ensureFreshToken(account);
  const { resolved, policy } = await resolveAccountHost(fresh);
  const client = await connectImapClient(fresh, resolved, { policy }, 30000, 'IMAP fresh-login connect');
  try {
    return await fn(client);
  } finally {
    // close() (not logout()): destroys the socket and aborts a still-pending connect()
    // left running by the race timeout, so a slow login can't leak a session.
    try { client.close(); } catch { /* already closed */ }
  }
}

// Create a mailbox idempotently and report its REAL server path. The name is handed to
// imapflow as an array (split on the '/' the GTD config uses for nesting) so imapflow
// joins the segments with the account's hierarchy delimiter: ['Work', 'Todo'] becomes
// 'INBOX.Work.Todo' on a '.'-delimited Dovecot/Courier server and 'Work/Todo' on a flat
// one (Gmail, modern Fastmail) — no delimiter guessing or hand-joining a hardcoded '/'
// here. The personal-namespace prefix is applied unconditionally by imapflow's
// normalizePath either way (array or bare string); the array form's only job is
// delimiter-correct joining for multi-segment/custom names. imapflow's CREATE treats
// ALREADYEXISTS (RFC 5530) as { created:false } with
// the normalized path rather than throwing, so an already-present folder (including one
// that differs only by case on a case-insensitive server) is reported as "not created
// now" with its real path; a server that instead rejects a duplicate with a plain NO
// ("mailbox already exists") is caught by the responseText/serverResponseCode check below
// and likewise reported as already-there. Any other failure propagates. Returns
// { path, created }. Extracted (like
// insertCopiedSibling) so the namespace / already-exists matrix is unit-testable with a
// mock client and no live pool.
// resolvePath (default off) makes the already-exists branches resolve the server's real
// casing via a LIST. Only the /folders/ensure route sets it — it PERSISTS the returned path,
// so wrong casing there is durable; classify/snooze discard the path and skip the extra LIST.
/**
 * UID search. imapflow returns `false` — not an empty array — when the server's SEARCH response
 * carries no matches (see its `(await this.run('SEARCH', ...)) || false`), so reading .length,
 * .filter or .map straight off the result throws. Normalise in one place.
 */
/** The currently open mailbox, or undefined when none is selected (imapflow uses `false`). */
/** Close a pooled or temporary connection, ignoring an already-dead socket. */
async function closeImapClient(client: ImapClient | null | undefined): Promise<void> {
  if (!client) return;
  try { await client.logout(); } catch { /* already disconnected */ }
}

function openMailbox(client: ImapClient): MailboxObject | undefined {
  return client.mailbox || undefined;
}


async function searchUids(client: ImapClient, query: Parameters<ImapClient['search']>[0]): Promise<number[]> {
  const result = await client.search(query, { uid: true });
  return Array.isArray(result) ? result : [];
}

/**
 * SEARCH whose answer must be an array.
 *
 * ImapFlow answers `false` when the command failed, and a failed search is not
 * an empty mailbox. Treating it as `[]` would let a backfill conclude that a
 * UID no longer exists and record completion over a real gap. A successful
 * empty search is `[]` and remains valid.
 */
async function strictSearchUids(client: ImapClient, query: Parameters<ImapClient['search']>[0]): Promise<number[]> {
  const result = await client.search(query, { uid: true });
  if (!Array.isArray(result)) throw new Error('IMAP UID SEARCH did not return a result');
  return result;
}


export async function ensureMailbox(client: ImapClient, path: string, { resolvePath = false }: { resolvePath?: boolean } = {}): Promise<{ path: string; created: boolean }> {
  const requested = String(path);
  // A flat-namespace server (personal-namespace delimiter null/empty) cannot represent a
  // nested path: imapflow joins the segments with delimiter||'' and would silently turn
  // "Projects/Todo" into "ProjectsTodo". Fail loudly so the ensure route reports it per
  // folder. Only guard when the namespace is known to be flat; an unfetched namespace
  // (undefined — e.g. a bare test client) is left to imapflow.
  if (requested.includes('/') && client.namespace && !client.namespace.delimiter) {
    throw new Error('server does not support folder hierarchy');
  }
  try {
    const res = await client.mailboxCreate(requested.split('/'));
    if (res?.created === true) return { path: res.path || requested, created: true };
    // Already exists (imapflow caught ALREADYEXISTS): res.path is the requested casing.
    const known = res?.path || requested;
    return { path: resolvePath ? await resolveServerFolderCasing(client, known) : known, created: false };
  } catch (caught) {
    const err = toAppError(caught);
    // imapflow throws with err.message fixed to the generic 'Command failed' (see
    // lib/imap-flow.js's NO/BAD tagged-response handling); the server's actual text lands
    // in err.responseText and, when the server sends an RFC 5530 response code, the parsed
    // code lands in err.serverResponseCode (set by lib/tools.js's enhanceCommandError). Check
    // those first; fall back to err.message for non-imapflow error shapes (e.g. in tests).
    const code = (err.serverResponseCode || '').toLowerCase();
    const text = (err.responseText || err.message || '').toLowerCase();
    const alreadyExists = code === 'alreadyexists' || text.includes('alreadyexists') || text.includes('already exists');
    if (!alreadyExists) {
      throw err;
    }
    // A plain-NO already-exists carries no server path, so the casing lookup can only match
    // from the bare requested name — enough for a flat case-insensitive server, but a prefixed
    // server's real path (INBOX.Todo) won't match and falls back to the input.
    return { path: resolvePath ? await resolveServerFolderCasing(client, requested) : requested, created: false };
  }
}

// Resolve the server's REAL casing for a mailbox that already exists, by case-insensitive
// lookup against the folder LIST. On a case-insensitive server "TODO" can already exist when
// "Todo" was requested; imapflow's already-exists result echoes the REQUESTED casing, which,
// if persisted (planGtdFolderPersist), never case-matches the synced rows' folder value and
// silently zeroes the state. Best-effort: any list failure (or a client without list) falls
// back to the caller's known path — never throws.
async function resolveServerFolderCasing<T extends string | null | undefined>(client: ImapClient, knownPath: T): Promise<T | string> {
  if (knownPath == null) return knownPath;
  if (typeof client.list !== 'function') return knownPath;
  try {
    const wanted = knownPath.toLowerCase();
    const boxes = await client.list();
    const match = (Array.isArray(boxes) ? boxes : []).find(b => (b?.path || '').toLowerCase() === wanted);
    return match?.path || knownPath;
  } catch {
    return knownPath;
  }
}

// Decide the outcome of a bulk move whose UIDPLUS map was unavailable, from what a follow-up
// UID SEARCH found. `remainingUids` are the requested UIDs still present in the source after the
// move; `destArrived` is the count of new UIDs that landed in the destination (null when that
// check could not run). Returns which UIDs to treat as succeeded/failed, the inferred number of
// stale UIDs, and whether the destination UIDs can be mapped 1:1 by sorted order.
//
// The #407 case: some servers (e.g. Dovecot/PurelyMail) return NO uidMap when the batch contains
// a stale UID, so afterwards every requested UID is absent from the source — the moved ones
// because they moved, the stale one because it was never there — and source-absence alone cannot
// tell them apart. When fewer messages arrived in the destination than left the source, a stale
// UID is in the batch, so the WHOLE batch is reported failed (nothing is deleted or misfiled
// locally; the next sync reconciles) rather than guessing which UID was stale and losing the rest.
export function classifyMoveBySearch(uids: Array<string | number>, remainingUids: Array<string | number>, destArrived: number | null | undefined) {
  const remaining = new Set(remainingUids.map(Number));
  const gone = uids.filter(u => !remaining.has(Number(u)));
  const stillPresent = uids.filter(u => remaining.has(Number(u)));
  if (!gone.length) {
    return { succeeded: [], failed: uids.slice(), staleCount: 0, mappable: false };
  }
  if (destArrived == null) {
    return { succeeded: gone, failed: stillPresent, staleCount: null, mappable: false };
  }
  if (destArrived < gone.length) {
    return { succeeded: [], failed: uids.slice(), staleCount: gone.length - destArrived, mappable: false };
  }
  return { succeeded: gone, failed: stillPresent, staleCount: 0, mappable: destArrived === gone.length };
}

/** Namespace metadata a client may carry (imapflow 1.7.8 does not model it). */
interface ImapClientNamespace { prefix?: string; delimiter?: string | null }

/**
 * What the manager needs from an IMAP client: imapflow's ImapFlow plus the optional namespace
 * metadata the code reads. Declared here instead of using ImapFlow directly so the manager works
 * against one reviewed shape (and so test doubles can adapt through mockImapClient).
 */
export type ImapClient = ImapFlow & { namespace?: ImapClientNamespace };

/** One connected websocket, as far as the fan-out needs to know it. */
type MailSocket = {
  send(data: string): void;
  readyState?: number;
  userId?: string;
  /** Bytes queued by send() but not yet written to the network (ws exposes this). */
  bufferedAmount?: number;
  terminate?: () => void;
  close?: (code?: number, reason?: string) => void;
};

/** The websocket fan-out the manager broadcasts through. */
type MailSocketServer = { clients: Set<MailSocket> };

/**
 * A socket that cannot drain MAX_WS_BUFFERED_BYTES is not written to: one slow
 * tab must not grow the process's send buffer without bound. 1 MiB is far above
 * any single mail event and far below a meaningful memory risk.
 */
const MAX_WS_BUFFERED_BYTES = 1024 * 1024;

/**
 * Events that are only a "refetch this" hint: the newest trigger for the same
 * account supersedes an older one, because the client reads current state.
 * Events carrying data a client could lose (new_messages ids, message_flags
 * changes, error details) are never coalesced.
 */
const COALESCED_BROADCAST_TYPES = new Set([
  'sync_complete', 'folders_synced', 'flags_synced', 'folder_unchanged',
  'folder_updated', 'gtd_sections_updated', 'snooze_wakeup',
]);
const BROADCAST_COALESCE_MS = 100;

/**
 * Broadcast types after which a cached unread/category count may be wrong.
 * Kept next to the fan-out so a new mail event that changes messages has one
 * obvious place to be added; over-invalidating is harmless, under-invalidating
 * only lasts for the cache TTL.
 */
const MAIL_COUNT_MUTATION_EVENTS = new Set([
  'new_messages', 'sync_complete', 'folder_updated', 'folder_emptied', 'folders_synced',
  'flags_synced', 'message_flags', 'snooze_wakeup', 'backfill_complete', 'backfill_all_complete',
]);

function assertFlagUidValidity(client: ImapClient, expected: number | string | null, folder: string): void {
  const actual = openMailbox(client)?.uidValidity;
  if (expected == null || !/^[1-9][0-9]*$/.test(String(expected)) || actual == null || String(actual) !== String(expected)) {
    throw Object.assign(new Error(`Mail flag refused: UIDVALIDITY changed or unavailable for ${folder}`), { code: 'MAIL_IDENTITY_CHANGED' });
  }
}

function imapFlagProtectedSql(flag: 'Seen' | 'Flagged'): string {
  const marker = flag === 'Seen' ? 'read_changed_at' : 'star_changed_at';
  return `((messages.${marker} IS NOT NULL AND NOW() - messages.${marker} < interval '30 seconds')
    OR EXISTS (SELECT 1 FROM mail_flag_intents intent
      WHERE intent.message_id = messages.id AND intent.flag = chr(92) || '${flag}'
        AND intent.status IN ('pending', 'writing', 'readback')))`;
}

class MailFlagObservationError extends Error {}

function isRowDataError(error: unknown): boolean {
  return /^(22|23)/.test(toAppError(error).code ?? '');
}

// Lock before inspecting guards, so a concurrent user intent cannot create a
// protected observation after we decided no readback was needed. Persist the
// obligation in the same transaction as ingest, before its cursor can advance.
// One statement for every UID of the batch, ordered by row id so concurrent
// batches take the same locks in the same order.
async function observeImapFlags(client: PoolClient, accountId: string, folder: string, uids: unknown[]): Promise<void> {
  const observed = await client.query<{ id: string; protected: boolean }>(`
    SELECT id, (${imapFlagProtectedSql('Seen')} OR ${imapFlagProtectedSql('Flagged')}) AS protected
    FROM messages WHERE account_id = $1 AND folder = $2 AND uid = ANY($3::bigint[])
    ORDER BY id FOR UPDATE`, [accountId, folder, uids]);
  for (const row of observed.rows) {
    if (row.protected) await deferMailFlagReadback(row.id, client);
  }
}

async function withImapFlagObservation<T>(accountId: string, folder: string, uids: unknown[],
  apply: (client: PoolClient) => Promise<T>): Promise<T> {
  let rowDataFailure: unknown;
  try {
    return await withTransaction(async client => {
      await observeImapFlags(client, accountId, folder, uids);
      try {
        return await apply(client);
      } catch (error) {
        // A malformed single row rolls back its observation as well. Preserve
        // the existing per-message isolation for data/constraint failures, but
        // never downgrade lock, readback, connection or commit failures.
        if (isRowDataError(error)) rowDataFailure = error;
        throw error;
      }
    });
  } catch (cause) {
    if (cause === rowDataFailure) throw cause;
    throw new MailFlagObservationError('Could not persist IMAP flag observation', { cause });
  }
}

// ── batched ingest ───────────────────────────────────────────────────────────
// One FETCH page is persisted in ONE transaction instead of one transaction per
// message. Every message still runs under its own SAVEPOINT, so a malformed row
// is rolled back alone rather than discarding the rest of the page. Conversation
// projection is deliberately NOT part of this transaction: persistConversationCopyForRow
// opens its own serializable transaction and must run after the page commits.

/** One parsed message with its per-message metadata resolved once. */
export interface PreparedIngestMessage {
  msg: RawMessageInput;
  parsed: IngestedParsedMessage;
  opts: { sanitizeHtml: string | null; textBody: string | null; attachments: unknown[] };
  msgId: string;
  inReplyTo: string;
  references: string;
  threadId: string | null;
  category: string | null;
  /** Notification shape for an unread message (id filled in once the row is persisted). */
  unread?: IngestUnreadMessage | null;
}

/** The outcome of one prepared message inside a page: a row, or an isolated failure. */
export interface IngestOutcome {
  prepared: PreparedIngestMessage;
  row?: { id: string; is_new?: boolean };
  error?: unknown;
}

const MESSAGES_UPSERT_COLUMNS = 29;

// Shared physical-copy upsert. EXCLUDED.flags is the incoming flag set (for one
// row it is exactly $17, and it stays per-row when many rows share a statement);
// the protected-flag CASEs keep a locally pending read/star from being clobbered
// by a stale server observation. The ON CONFLICT target is the physical triple.
const MESSAGES_INSERT_SQL = `INSERT INTO messages (
      account_id, uid, folder, message_id, subject,
      from_name, from_email, to_addresses, cc_addresses,
      reply_to, in_reply_to,
      date, snippet, is_read, is_starred, has_attachments, flags,
      body_html, body_text, attachments,
      thread_references, thread_id, is_bulk, category,
      list_unsubscribe, list_unsubscribe_post, delivery_addresses,
      sender_name, sender_email
    )`;

const MESSAGES_UPSERT_CONFLICT_SQL = `ON CONFLICT (account_id, uid, folder) DO UPDATE
    SET message_id = COALESCE(NULLIF(EXCLUDED.message_id, ''), messages.message_id),
        subject = CASE
          WHEN EXCLUDED.subject IS NOT NULL
               AND EXCLUDED.subject != ''
               AND EXCLUDED.subject != '(no subject)'
          THEN EXCLUDED.subject
          ELSE messages.subject
        END,
        from_name = COALESCE(NULLIF(EXCLUDED.from_name, ''), messages.from_name),
        from_email = COALESCE(NULLIF(EXCLUDED.from_email, ''), messages.from_email),
        to_addresses = CASE
          WHEN EXCLUDED.to_addresses::text IS NOT NULL AND EXCLUDED.to_addresses::text <> '[]'
          THEN EXCLUDED.to_addresses
          ELSE messages.to_addresses
        END,
        cc_addresses = CASE
          WHEN EXCLUDED.cc_addresses::text IS NOT NULL AND EXCLUDED.cc_addresses::text <> '[]'
          THEN EXCLUDED.cc_addresses
          ELSE messages.cc_addresses
        END,
        reply_to = COALESCE(NULLIF(messages.reply_to::text, '[]'), EXCLUDED.reply_to::text)::jsonb,
        in_reply_to = COALESCE(messages.in_reply_to, EXCLUDED.in_reply_to),
        snippet = CASE WHEN EXCLUDED.snippet != '' THEN EXCLUDED.snippet
                       ELSE messages.snippet END,
        is_read = CASE
          WHEN ${imapFlagProtectedSql('Seen')}
          THEN messages.is_read
          ELSE EXCLUDED.is_read
        END,
        is_starred = CASE
          WHEN ${imapFlagProtectedSql('Flagged')}
          THEN messages.is_starred
          ELSE EXCLUDED.is_starred
        END,
        flags = EXCLUDED.flags,
        body_html = COALESCE(messages.body_html, EXCLUDED.body_html),
        body_text = COALESCE(messages.body_text, EXCLUDED.body_text),
        attachments = COALESCE(messages.attachments::text, EXCLUDED.attachments::text)::jsonb,
        thread_references = COALESCE(messages.thread_references, EXCLUDED.thread_references),
        -- #378: heal a row that was self-rooted (thread_id = its own Message-ID, e.g. a
        -- sent copy orphaned by an older upsert) by adopting the real conversation root
        -- the sync just computed. Genuine thread roots keep their value (EXCLUDED equals it).
        thread_id = CASE
          WHEN messages.thread_id = messages.message_id
               AND EXCLUDED.thread_id IS NOT NULL
               AND EXCLUDED.thread_id <> messages.message_id
          THEN EXCLUDED.thread_id
          ELSE COALESCE(messages.thread_id, EXCLUDED.thread_id)
        END,
        is_bulk = COALESCE(messages.is_bulk, EXCLUDED.is_bulk),
        category = COALESCE(messages.category, EXCLUDED.category),
        list_unsubscribe = COALESCE(messages.list_unsubscribe, EXCLUDED.list_unsubscribe),
        list_unsubscribe_post = COALESCE(messages.list_unsubscribe_post, EXCLUDED.list_unsubscribe_post),
        delivery_addresses = COALESCE(messages.delivery_addresses, EXCLUDED.delivery_addresses),
        sender_name = COALESCE(EXCLUDED.sender_name, messages.sender_name),
        sender_email = COALESCE(EXCLUDED.sender_email, messages.sender_email)`;

function messagesUpsertSql(rowCount: number): string {
  const rows: string[] = [];
  for (let row = 0; row < rowCount; row++) {
    const placeholders: string[] = [];
    for (let column = 0; column < MESSAGES_UPSERT_COLUMNS; column++) {
      placeholders.push(`$${row * MESSAGES_UPSERT_COLUMNS + column + 1}`);
    }
    rows.push(`(${placeholders.join(',')})`);
  }
  return `${MESSAGES_INSERT_SQL} VALUES ${rows.join(',')} ${MESSAGES_UPSERT_CONFLICT_SQL}
    RETURNING id, uid, (xmax = 0) as is_new`;
}

function messagesUpsertParams(account: EmailAccountRow, folder: string, entry: PreparedIngestMessage): unknown[] {
  const { parsed, opts } = entry;
  return [
    account.id, parsed.uid, folder,
    entry.msgId, sanitizeStr(parsed.subject),
    sanitizeStr(parsed.fromName), sanitizeStr(parsed.fromEmail),
    JSON.stringify(parsed.to), JSON.stringify(parsed.cc),
    JSON.stringify(parsed.replyTo || []), entry.inReplyTo,
    safeDate(parsed.date), sanitizeStr(parsed.snippet),
    parsed.isRead, parsed.isStarred,
    parsed.hasAttachments, JSON.stringify(parsed.flags),
    sanitizeStr(opts.sanitizeHtml ?? ''), sanitizeStr(opts.textBody ?? ''), JSON.stringify(opts.attachments || []),
    entry.references, entry.threadId, parsed.isBulk ?? null, entry.category,
    sanitizeStr(decodeMimeWords(parsed.parsedHeaders?.['list-unsubscribe'] ?? '') ?? ''),
    sanitizeStr(decodeMimeWords(parsed.parsedHeaders?.['list-unsubscribe-post'] ?? '') ?? ''),
    JSON.stringify(parsed.deliveryAddresses || []),
    sanitizeStr(parsed.senderName), sanitizeStr(parsed.senderEmail),
  ];
}

// Propagate a resolved thread_id to earlier messages that used this message as a
// provisional thread root (out-of-order delivery / sync). Runs inside the caller's
// transaction; callers isolate a failure so it never discards a persisted row.
async function propagateThreadId(client: DbClient, accountId: string, entry: PreparedIngestMessage): Promise<void> {
  if (!entry.threadId || entry.threadId === entry.msgId) return;
  await client.query(
    `UPDATE messages SET thread_id = $1
     WHERE account_id = $2 AND thread_id = $3 AND message_id != $3`,
    [entry.threadId, accountId, entry.msgId]
  );
}

// Resolve the category inputs once for a page: the user preference and social
// domain set are cached per user, but reading them per message still repeated the
// same lookups. A lookup failure must not lose mail, so it only disables
// categorization for this page (logged, as the old per-message catch did).
async function categorizationContext(account: EmailAccountRow): Promise<Set<string> | null> {
  try {
    if (!(account.categorization_enabled || await getGlobalCategorizationEnabled(account.user_id))) return null;
    return await loadSocialDomains(account.user_id);
  } catch (caught) {
    console.warn(`Categorization unavailable for ${logAccount(account)}:`, toAppError(caught).message);
    return null;
  }
}

/**
 * Parse one FETCH page and resolve its thread ids and categories.
 * `withBody` mirrors the caller's prefetch decision; per-message parse failures
 * are logged and counted, never allowed to fail the rest of the page.
 */
async function prepareIngestPage(
  account: EmailAccountRow,
  folder: string,
  messages: RawMessageInput[],
  { withBody, errorLabel = 'Message sync parse error' }: { withBody: boolean; errorLabel?: string },
): Promise<{ prepared: PreparedIngestMessage[]; failed: number }> {
  // No explicit annotation: keeping parseMessage's richer inferred type lets the
  // caller build the unread notification shape without casts.
  const entries: Array<{ msg: RawMessageInput; parsed: ReturnType<typeof parseMessage> extends Promise<infer P> ? P : never; opts: PreparedIngestMessage['opts'] }> = [];
  let failed = 0;
  for (const msg of messages) {
    try {
      const parsed = await parseMessage(msg);
      const folderMappings = account.folder_mappings;
      let sentFolderPath: string | undefined;
      if (folderMappings && folderMappings.sent !== null) sentFolderPath = folderMappings.sent;
      enrichParsedMetadata(parsed, {
        accountEmail: account.email_address,
        accountName: account.name,
        senderName: account.sender_name,
        folderPath: folder,
        sentFolderPath,
      });
      if (!parsed.uid) {
        failed++;
        console.warn(`Message sync skipped: IMAP FETCH returned no UID for ${account.email_address}/${folder}`);
        continue;
      }
      let sanitizeHtml: string | null = null; let textBody: string | null = null; let attachments: unknown[] = [];
      if (withBody) {
        const body = extractBodyFromMsg(msg);
        sanitizeHtml = body.html ? sanitizeEmail(body.html) : null;
        textBody = body.text;
        attachments = body.attachments;
      }
      entries.push({ msg, parsed, opts: { sanitizeHtml, textBody, attachments } });
    } catch (caught) {
      failed++;
      console.error(`${errorLabel}:`, toAppError(caught).message);
    }
  }
  const threadIds = await computeThreadIds(account.id, entries.map(({ parsed }) => ({
    messageId: parsed.messageId, inReplyTo: parsed.inReplyTo, references: parsed.references,
  })));
  const socialDomains = await categorizationContext(account);
  return {
    failed,
    prepared: entries.map((entry, index) => {
      let category: string | null = null;
      if (socialDomains) {
        try {
          category = classifyMessage(entry.parsed.parsedHeaders, entry.parsed.fromEmail, socialDomains);
          if (category === 'primary') category = null;
        } catch { /* non-fatal — leave category NULL */ }
      }
      return {
        ...entry,
        msgId: sanitizeStr(entry.parsed.messageId).trim(),
        inReplyTo: sanitizeStr(entry.parsed.inReplyTo),
        references: sanitizeStr(entry.parsed.references),
        threadId: threadIds[index],
        category,
        unread: entry.parsed.isRead ? null : {
          ...entry.parsed,
          id: '',
          uid: Number(entry.parsed.uid),
          accountId: account.id,
          folder,
        },
      };
    }),
  };
}

/**
 * Persist one prepared page in one transaction (SAVEPOINT per message) and return
 * each message's row or isolated failure. Throws MailFlagObservationError for
 * lock/readback/connection/commit failures, exactly like withImapFlagObservation.
 */
export async function ingestPreparedMessages(account: EmailAccountRow, folder: string, prepared: PreparedIngestMessage[]): Promise<IngestOutcome[]> {
  if (!prepared.length) return [];
  const outcomes = new Map<number, IngestOutcome>();
  try {
    await withTransaction(async client => {
      await observeImapFlags(client, account.id, folder, prepared.map(entry => entry.parsed.uid));
      let pending = prepared.map((_, index) => index);
      const uids = prepared.map(entry => String(entry.parsed.uid));
      // Fast path: one multi-row upsert for the page. A row-level failure falls
      // back to the SAVEPOINT loop so it is isolated instead of discarding the page.
      if (prepared.length > 1 && new Set(uids).size === uids.length
        && prepared.length * MESSAGES_UPSERT_COLUMNS <= 30000) {
        await client.query('SAVEPOINT imap_ingest_bulk');
        try {
          const params: unknown[] = [];
          for (const entry of prepared) params.push(...messagesUpsertParams(account, folder, entry));
          const result = await client.query<{ id: string; uid: string; is_new?: boolean }>(
            messagesUpsertSql(prepared.length), params);
          await client.query('RELEASE SAVEPOINT imap_ingest_bulk');
          const byUid = new Map(result.rows.map(row => [String(row.uid), row]));
          pending = pending.filter(index => {
            const row = byUid.get(uids[index]);
            if (!row) return true;
            outcomes.set(index, { prepared: prepared[index], row });
            return false;
          });
        } catch (error) {
          await client.query('ROLLBACK TO SAVEPOINT imap_ingest_bulk');
          const code = toAppError(error).code ?? '';
          // 21000 (e.g. a duplicate UID inside one statement) only exists because
          // the page was one statement; retry row by row like any malformed row.
          if (!isRowDataError(error) && code !== '21000') throw error;
        }
      }
      for (const index of pending) {
        const entry = prepared[index];
        const savepoint = `imap_ingest_${index}`;
        await client.query(`SAVEPOINT ${savepoint}`);
        try {
          const result = await client.query<{ id: string; is_new?: boolean }>(
            messagesUpsertSql(1), messagesUpsertParams(account, folder, entry));
          outcomes.set(index, { prepared: entry, row: result.rows[0] });
          await client.query(`RELEASE SAVEPOINT ${savepoint}`);
        } catch (error) {
          await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          if (!isRowDataError(error)) throw error;
          outcomes.set(index, { prepared: entry, error });
        }
      }
      // Legacy thread_id propagation after the upserts, each isolated so a bad
      // row cannot roll back the rest of the page.
      for (const [index, outcome] of outcomes) {
        if (!outcome.row) continue;
        const entry = prepared[index];
        // Nothing to propagate (no resolved parent thread, or it is this message).
        if (!entry.threadId || entry.threadId === entry.msgId) continue;
        const savepoint = `imap_thread_${index}`;
        await client.query(`SAVEPOINT ${savepoint}`);
        try {
          await propagateThreadId(client, account.id, entry);
          await client.query(`RELEASE SAVEPOINT ${savepoint}`);
        } catch (error) {
          await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          if (!isRowDataError(error)) throw error;
          console.warn(`Thread propagation skipped for ${logAccount(account)}/${folder} uid ${String(entry.parsed.uid)}:`, toAppError(error).message);
        }
      }
    });
  } catch (error) {
    throw error instanceof MailFlagObservationError
      ? error
      : new MailFlagObservationError('Could not persist IMAP flag observation', { cause: error });
  }
  return prepared.map((entry, index) => outcomes.get(index) ?? { prepared: entry });
}

export class ImapManager {
  // Runtime state initialised by the constructor. Declared with `declare` so
  // these are purely type-level (no emitted field initialisers), keeping the
  // class body's own assignments authoritative.
  declare wss: MailSocketServer;
  declare connections: Map<string, ImapClient>;
  declare syncIntervals: Map<string, ReturnType<typeof setInterval>>;
  declare pluginSyncIntervals: Map<string, ReturnType<typeof setInterval>>;
  declare backfillRunning: Set<string>;
  declare backfillAllRunning: Set<string>;
  declare _bgConnSem: ReturnType<typeof createKeyedSemaphore>;
  declare _connectCooldown: Map<string, { until: number; failures: number }>;
  declare _syncErrorState: Map<string, unknown>;
  declare _pendingFlagSync: Set<string>;
  declare _pendingInboxSync: Set<string>;
  declare _pendingMoveUids: Map<string, number>;
  declare _queuedFolderBackfills: Set<string>;
  declare _folderRecoveryRetries: Map<string, { token: string | null; attempt: number }>;
  declare _folderRecoveryTimers: Map<string, ReturnType<typeof setTimeout>>;
  declare _folderRecoveryGeneration: Map<string, number>;  declare _pollOnlyAccounts: Set<string>;
  declare _stalenessCheckRunning: boolean;
  declare _stalenessCheckTimer: ReturnType<typeof setInterval> | undefined;
  declare _snoozeWakeupRunning: boolean;
  declare _snoozeWatcherTimer: ReturnType<typeof setInterval> | undefined;
  declare _healthCheckTimer: ReturnType<typeof setInterval> | undefined;
  declare _snippetSchedulerTimer: ReturnType<typeof setInterval> | undefined;
  declare _flagDebounceTimers: Map<string, ReturnType<typeof setTimeout>>;
  declare _expungeDebounceTimers: Map<string, ReturnType<typeof setTimeout>>;
  declare connectingAccounts: Set<string>;
  declare syncingAccounts: Set<string>;
  declare onDemandSyncing: Set<string>;
  declare snippetIndexerRunning: Set<string>;
  declare snippetBackoff: Map<string, { failures: number; until: number }>;
  declare lastSyncOkAt: Map<string, number>;
  declare idleAttemptedAt: Map<string, number>;
  declare idleEnteredAt: Map<string, number>;
  declare idleHealthWarned: Set<string>;
  declare idleInflights: Map<string, Promise<void>>;
  declare lastFolderSyncAt: Map<string, number>;
  declare folderSyncInflights: Map<string, Promise<boolean>>;
  declare spamMoveInflights: Map<string, Promise<number | null>>;
  declare _pendingFolderSyncs: Set<string>;
  // `${accountId}:${folder}` -> last mailbox metadata a reconcile SEARCH ALL
  // observed. In-memory only: a restart just reconciles every folder once.
  declare _reconcileState: Map<string, ReconcileBaseline>;
  // Repair runs currently in flight per account — NOT "already attempted".
  // Whether the repair is done forever is decided by the durable marker in
  // account_maintenance_state; this set only prevents overlapping runs.
  declare _postRelocateRepairAccounts: Set<string>;
  declare lastUserActivity: Map<string, number>;
  declare syncStartedAt: Map<string, number>;
  declare syncTickCount: Map<string, number>;
  declare syncThrottleSkips: Map<string, number>;
  declare userSyncIntervalMs: Map<string, number>;
  declare userFolderSyncIntervalMs: Map<string, number>;
  // Per-user socket index for the broadcast fan-out, and the coalesced hint
  // events waiting for their short flush timer.
  declare _wsByUser: Map<string, Set<MailSocket>>;
  declare _pendingBroadcasts: Map<string, { userId: string; message: string; timer: ReturnType<typeof setTimeout> }>;
  declare pluginFacade: ReturnType<typeof createPluginMailFacade>;
  constructor(wss: MailSocketServer) {
    this.wss = wss;
    this.connections = new Map();   // accountId -> ImapFlow (persistent sync connection)
    this.syncIntervals = new Map();
    this.pluginSyncIntervals = new Map(); // `${accountId}::${pluginId}` -> timer for a plugin's periodic sync tick
    this.backfillRunning = new Set(); // `${accountId}:${folder}` — prevent duplicate folder backfills
    this.backfillAllRunning = new Set(); // accountId — prevent concurrent full backfill sequences
    this._bgConnSem = createKeyedSemaphore(BACKGROUND_CONN_MAX_PER_HOST); // cap concurrent background IMAP conns (backfill + snippet indexer) per provider host
    this._connectCooldown = new Map(); // accountId -> { until: ms, failures: number } after connection refusals
    // accountId -> the value last persisted to email_accounts.sync_error: a string (error is
    // showing), null (known clear), or absent (unknown — e.g. just after a restart, where the
    // DB may still hold a stale error, so the next call writes through unconditionally).
    // Lets the success paths skip a redundant UPDATE on every sync tick.
    this._syncErrorState = new Map();
    this.onDemandSyncing = new Set(); // `${accountId}:${folder}` — prevent duplicate on-demand syncs
    // Bounded engine facade handed to plugin hooks instead of `this` — plugins get only the reviewed
    // sync/label primitives (see mailEngineFacade), never the raw engine, its connections, or locks.
    this.pluginFacade = createPluginMailFacade(this);
    this._pendingInboxSync = new Set();
    this.syncingAccounts = new Set(); // prevent overlapping interval syncs
    this.syncStartedAt = new Map();   // accountId -> ms when the current sync tick began (hung-sync detection)
    this.syncThrottleSkips = new Map(); // accountId -> remaining ticks to skip when throttled
    this.connectingAccounts = new Set(); // prevent concurrent connectAccount calls for same account
    this.userSyncIntervalMs = new Map(); // userId -> interval ms (user-configurable)
    this.userFolderSyncIntervalMs = new Map(); // userId -> folder-structure sync ms (0 = never)
    this._wsByUser = new Map(); // userId -> connected sockets (fan-out iterates only the owner's)
    this._pendingBroadcasts = new Map(); // `${userId}:${accountId}:${type}:${folder}` -> coalesced hint
    this.lastFolderSyncAt = new Map(); // accountId -> last folder-structure sync timestamp
    this._pollOnlyAccounts = new Set(); // accountId — demoted to poll-only (no persistent IDLE) by the per-host connection budget (#379)
    this.snippetIndexerRunning = new Set(); // accountId — prevent duplicate snippet-index runs
    this.snippetBackoff = new Map();        // imap_host -> { failures, until } circuit breaker (host-level: a per-host connection limit hits every account on that host, so back them all off together)
    this.lastUserActivity = new Map();      // accountId -> ms timestamp of last live body fetch
    this.syncTickCount = new Map(); // accountId -> successful sync ticks (for reconcile scheduling)
    this.lastSyncOkAt = new Map(); // accountId -> ms timestamp of last successful sync tick (staleness detection)
    this.idleAttemptedAt = new Map(); // accountId -> ms timestamp of last explicit idle() call attempt
    this.idleEnteredAt = new Map(); // accountId -> ms timestamp when client.idling last became true
    this.idleHealthWarned = new Set(); // account IDs already reported as IDLE-capable but never entered IDLE
    this.idleInflights = new Map(); // accountId -> in-flight idle() promise (single-flight guard)
    this.folderSyncInflights = new Map(); // `${accountId}:${folder}` -> running sync promise (coalesces concurrent demand)
    this.spamMoveInflights = new Map(); // `spam-move:${accountId}:${folder}:${uid}` -> running auto-move (exactly one IMAP MOVE per copy)
    this._pendingFolderSyncs = new Set(); // `${accountId}:${folder}` folders detected as changed, awaiting a sync tick
    this._reconcileState = new Map(); // `${accountId}:${folder}` -> last reconciled mailbox metadata (see decideReconcileSearch)
    this._postRelocateRepairAccounts = new Set(); // accountIds with a repair run currently in flight (marker in DB decides "done")
    this._queuedFolderBackfills = new Set(); // `${accountId}:${folder}` with an in-flight once-only recovery backfill
    this._folderRecoveryRetries = new Map(); // `${accountId}:${folder}` -> { token, bounded retry attempt }
    this._folderRecoveryTimers = new Map(); // `${accountId}:${folder}` -> the one pending retry timer
    this._folderRecoveryGeneration = new Map(); // `${accountId}:${folder}` -> advances when a newer requirement or retry appears
    this._flagDebounceTimers   = new Map(); // accountId -> debounce timer for flag-change syncs
    this._expungeDebounceTimers = new Map(); // accountId -> debounce timer for expunge reconciles
    this._pendingFlagSync = new Set(); // accountId — flag sync was skipped because a full sync was running; drain after sync
    // Tracks UIDs that are actively being moved by inboxRules so reconcileDeletes
    // does not delete the DB row if an EXPUNGE arrives before the DB update completes,
    // or if the server is non-UIDPLUS and the DB temporarily holds a stale UID.
    // Keys are "${accountId}:${folder}:${uid}" strings.
    this._pendingMoveUids = new Map(); // "acct:folder:uid" -> active guard count (ref-counted)
    this._stalenessCheckRunning = false; // re-entrancy guard for the staleness-probe cycle

    // Health check: every 90 seconds, find any enabled IMAP accounts that have no
    // active connection and no in-progress connect attempt, and reconnect them.
    // This recovers accounts that fail the startup connection silently (e.g. a slow
    // IMAP server that times out on the first attempt) without waiting for a manual sync.
    this._healthCheckTimer = setInterval(async () => {
      try {
        const result = await query<{ id: string; email_address?: string }>(
          `SELECT id, email_address FROM email_accounts WHERE enabled = true AND protocol = 'imap' AND ${IMAP_TRANSPORT_GUARD}`
        );
        for (const row of result.rows) {
          // A poll-only account (per-host budget) holds no persistent connection by design; while
          // its poll timer is live it is healthy, so don't treat it as "not connected" and try to
          // reconnect it into an always-on connection. If its timer somehow died it falls through
          // and reconnects — which re-establishes poll-only via connectAccount.
          const pollOnlyHealthy = this._pollOnlyAccounts.has(row.id) && this.syncIntervals.has(row.id);
          if (!this.connections.has(row.id) && !this.connectingAccounts.has(row.id) && !pollOnlyHealthy) {
            // Respect the connection-refusal cooldown — connectAccount would bail anyway, so
            // skip early to avoid a needless credential fetch and a misleading log line.
            const cd = this._connectCooldown.get(row.id);
            if (cd && Date.now() < cd.until) continue;
            // Only fetch full credentials when a reconnect is actually needed
            const full = await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1', [row.id]);
            const account = full.rows[0];
            if (!account || !account.enabled || !isImapAccount(account)) continue;
            console.log(`Health check: reconnecting ${logAccount(account)} (not connected)`);
            this.connectAccount(account).catch(err =>
              console.error(`Health check reconnect failed for ${logAccount(account)}:`, err.message)
            );
          } else if (this.connections.has(row.id)) {
            const client = this.connections.get(row.id);
            const idleExpected = !!client && providerProfile(row).usesIdle !== false;
            // Base the health signal on idleEnteredAt (server confirmed idling), not
            // idleAttemptedAt — an attempt that threw would otherwise look healthy.
            if (idleExpected && !this.idleEnteredAt.has(row.id) && !this.idleHealthWarned.has(row.id)) {
              this.idleHealthWarned.add(row.id);
              recordSyncSignal('idle_never_entered', { accountId: row.id });
              console.warn(`Health check: ${logAccount(row)} supports persistent sync but has never entered explicit IDLE`);
            }
            // Observability: a connected account whose sync ticks have silently stalled
            // (stale/half-open connection) passes the presence check above and is never
            // reconnected. Warn so the condition is diagnosable from logs. Auto-recovery
            // is intentionally NOT done here yet — confirm the mechanism first.
            const last = this.lastSyncOkAt.get(row.id);
            if (last && Date.now() - last > STALE_SYNC_WARN_MS) {
              const mins = Math.round((Date.now() - last) / 60000);
              console.warn(`Health check: ${logAccount(row)} connected but no successful sync in ${mins}m — possible stale connection`);
            }
          }
        }
      } catch (caught) {
        const err = toAppError(caught);
        console.error('Health check error:', err.message);
      }
    }, 90000); // 90 seconds — fast enough to catch startup failures, slow enough not to spam

    // Snippet-backfill scheduler: periodically resume snippet indexing for connected
    // accounts that still have a backlog, so a large account (>10k missing snippets)
    // keeps draining without waiting for a reconnect/restart. startSnippetIndexer caps
    // each run and self-guards against concurrent runs, so this is a safe nudge.
    this._snippetSchedulerTimer = setInterval(async () => {
      try {
        for (const accountId of this.connections.keys()) {
          if (this.snippetIndexerRunning.has(accountId)) continue;
          const backlog = await query(
            "SELECT 1 FROM messages WHERE account_id = $1 AND (snippet IS NULL OR snippet = '') AND snippet_attempted_at IS NULL LIMIT 1",
            [accountId]
          );
          if (!backlog.rows.length) continue;
          const acct = await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1', [accountId]);
          if (!acct.rows.length) continue;
          // Host-level circuit breaker: skip if this account's provider host is backing off
          // (another account on it was just refused). startSnippetIndexer re-checks; this only
          // avoids the run setup. Keyed by imap_host, so it needs the fetched account row.
          const bo = this.snippetBackoff.get((acct.rows[0].imap_host || '').toLowerCase());
          if (bo && Date.now() < bo.until) continue;
          this.startSnippetIndexer(acct.rows[0]).catch(err =>
            console.warn(`Scheduled snippet indexer failed for account ${accountId}:`, err.message)
          );
        }
      } catch (caught) {
        const err = toAppError(caught);
        console.error('Snippet scheduler error:', err.message);
      }
    }, 10 * 60 * 1000); // every 10 minutes

    // Active staleness check. A long-lived IDLE connection can go "deaf": commands keep
    // succeeding but the server stops reflecting new mail on it, so sync ticks complete
    // without seeing arrivals (observed as ~8–60 min delays on an otherwise-healthy
    // account). IDLE re-entry does NOT clear it — and, critically, neither does a reused
    // POOL connection: with some servers (e.g. PurelyMail) every existing session shares
    // the same frozen mailbox view, so only a BRAND-NEW LOGIN reliably sees the missed
    // mail. So each cycle we open a genuinely fresh ImapFlow connection per account (the
    // key fix over the earlier pooled probe, which shared the frozen view and could not
    // see the missed mail), ask the server via UID SEARCH whether it holds any UID ABOVE
    // our highest synced UID, and if so evict the persistent connection (which also
    // unhangs a stuck sync on it) plus the body-fetch pool, then reconnect. The probe is
    // an independent login, so it runs even while a sync is in flight — including a HUNG
    // half-open sync, which is the very case that needs recovery. To avoid churning a
    // genuinely HEALTHY in-flight sync (one about to commit the mail it is fetching), the
    // eviction defers only when a sync started within the last SYNC_HUNG_MS. It is a
    // UID-watermark test (not a message-count comparison) so old never-synced messages
    // (a backfill gap) don't cause endless reconnect-churn.
    this._stalenessCheckTimer = setInterval(async () => {
      // Re-entrancy guard: the per-account probes below do blocking network I/O
      // sequentially, so a slow cycle (many accounts, or one on a degraded provider)
      // can outlast STALENESS_CHECK_MS. Without this, setInterval would launch a second
      // concurrent cycle, multiplying simultaneous fresh logins per account and pushing
      // connection-limited providers (e.g. iCloud) over their session limit.
      if (this._stalenessCheckRunning) return;
      this._stalenessCheckRunning = true;
      try {
        for (const accountId of [...this.connections.keys()]) {
          // Skip ONLY when a reconnect is already in flight — that path owns recovery.
          // We deliberately do NOT skip accounts that are mid-sync: the probe below is a
          // genuinely independent fresh login, so it runs safely alongside a sync — and a
          // HUNG sync (half-open connection, pinning the sync lock for the full 55s) is
          // exactly when the persistent connection is deaf and we most need to act. The
          // earlier "skip busy accounts" guard disabled recovery during precisely that
          // window, leaving only the slow timeout-then-reconnect self-heal.
          if (this.connectingAccounts.has(accountId)) continue;

          // Capture the exact connection object we are judging. If it is replaced (a
          // reconnect completes) between here and the eviction decision below, we must
          // NOT evict its healthy successor.
          const observed = this.connections.get(accountId);
          if (!observed) continue;

          try {
            const acct = await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1', [accountId]);
            const account = acct.rows[0];
            if (!account || !account.enabled || !isImapAccount(account)) { await this.disconnectAccount(accountId); continue; }
            // Our highest synced INBOX UID — the watermark for "have we seen the newest mail".
            const { rows: [w] } = await query(
              "SELECT MAX(uid)::bigint AS maxuid FROM messages WHERE account_id = $1 AND folder = 'INBOX'",
              [accountId]
            );
            const maxUid = w.maxuid ? Number(w.maxuid) : 0;
            if (!maxUid) continue; // nothing synced yet — backfill owns initial population

            let missed = 0;
            let probe = null;
            try {
              // Genuinely fresh login — NOT withFreshClient/pool, which can share the
              // frozen mailbox view. Token refresh and host/DNS resolution are bounded
              // (raceTimeout) so a hang in either can't wedge the sequential loop and, via
              // the re-entrancy guard, silently freeze the check for ALL accounts. The
              // probe socket is created only AFTER those succeed, so the finally below
              // always has a real client to close (no post-timeout connection can escape).
              const fresh = await raceTimeout(ensureFreshToken(account), 15000, 'Staleness token refresh');
              const { resolved, policy } = await raceTimeout(resolveAccountHost(fresh), 15000, 'Staleness host resolve');
              probe = await connectImapClient(fresh, resolved, { policy }, 20000, 'Staleness connect');
              missed = await Promise.race([
                (async () => {
                  const lock = await probe.getMailboxLock('INBOX');
                  try {
                    // Filter guards the IMAP `n:*` quirk: when n exceeds the highest UID
                    // the server returns that highest UID, which is NOT above maxUid. Cap to
                    // the newest 200 — enough to prove a miss without a huge FETCH on a deep gap.
                    const above = await probe.search({ uid: `${maxUid + 1}:*` }, { uid: true });
                    const candidates = (above || []).filter(u => u > maxUid).slice(-200);
                    if (candidates.length === 0) return 0;
                    // A raw UID above the watermark is NOT proof of missed mail. Two benign
                    // cases (both documented on these accounts) would otherwise force endless
                    // reconnects of a HEALTHY connection:
                    //  - phantom UIDs the server lists but FETCH never returns (seen on iCloud):
                    //    can never be stored, so the watermark can never reach them → infinite loop.
                    // Confirm genuine misses: FETCH the candidates' envelopes; drop any that
                    // will not FETCH (phantom) and any whose Message-ID is already present in
                    // this physical INBOX cache. A matching copy in Sent or Archive is not proof
                    // that this INBOX copy exists: every (account, folder, UID) is distinct.
                    const fetched = [];
                    for await (const m of probe.fetch(candidates.join(','), { uid: true, envelope: true }, { uid: true })) {
                      const raw = m.envelope?.messageId;
                      fetched.push(raw ? raw.replace(/[<>]/g, '').trim() : null);
                    }
                    if (fetched.length === 0) return 0; // every candidate was a phantom
                    const withMid = fetched.filter(Boolean);
                    let have = new Set();
                    if (withMid.length) {
                      // message_id is stored inconsistently (some rows keep the angle
                      // brackets, some don't) — query both forms and normalise on compare.
                      const forms = [];
                      for (const id of withMid) forms.push(id, `<${id}>`);
                      const { rows } = await query<{ message_id: string }>(
                        'SELECT message_id FROM messages WHERE account_id = $1 AND folder = $2 AND message_id = ANY($3::text[])',
                        [accountId, 'INBOX', forms]
                      );
                      have = new Set(rows.map(r => r.message_id.replace(/[<>]/g, '').trim()));
                    }
                    // Fetchable + (no Message-ID, or one we don't already store) = genuinely missed.
                    return fetched.filter(mid => !(mid && have.has(mid))).length;
                  } finally { lock.release(); }
                })(),
                new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Staleness probe timeout (25s)')), 25000)),
              ]);
            } finally {
              // close() (not logout()) — destroys the socket AND aborts a still-pending
              // connect() left running by the race timeout, so a slow login can't leak an
              // authenticated session that lingers on a connection-limited server.
              if (probe) { try { probe.close(); } catch { /* already closed */ } }
            }

            if (missed === 0) continue;

            // The server holds mail above our watermark. Decide whether it's safe to tear
            // down the persistent connection:
            //  - a reconnect started, or the connection was swapped out from under us while
            //    we probed → defer; the successor owns recovery.
            if (this.connectingAccounts.has(accountId)) continue;
            if (this.connections.get(accountId) !== observed) continue;
            //  - a sync that started only moments ago may be a HEALTHY tick fetching exactly
            //    this mail and about to commit — don't churn it. A sync running longer than
            //    SYNC_HUNG_MS has hung on a half-open connection (normal syncs finish in
            //    seconds), which is exactly what must be evicted.
            const wasSyncing = this.syncingAccounts.has(accountId);
            if (wasSyncing) {
              // Fail closed: only evict a syncing account when we can PROVE the sync is hung
              // (a recorded start time older than SYNC_HUNG_MS). If the start time is missing
              // (e.g. a code path that took the sync lock without recording one) or recent,
              // treat it as a healthy in-flight tick and defer.
              const startedAt = this.syncStartedAt.get(accountId);
              if (!startedAt || Date.now() - startedAt < SYNC_HUNG_MS) continue;
            }

            console.warn(`Staleness check: ${logAccount(account)} server has ${missed} INBOX message(s) above synced UID ${maxUid} — persistent connection ${wasSyncing ? 'hung mid-sync' : 'missed mail'}, forcing reconnect`);
            recordSyncSignal('staleness_missed_mail', { accountId, magnitude: missed });
            this.connections.delete(accountId);
            // close() (not logout()): logout() sends a LOGOUT command that itself hangs on a
            // half-open socket, so it would NOT promptly unhang a stuck sync. close() destroys
            // the socket immediately, forcing the hung sync command to reject at once so its
            // _syncTick reaches finally and releases the sync lock before the reconnect below.
            try { observed.close(); } catch { /* already closed */ }
            // The body-fetch pool shares the same frozen/half-open fate as the deaf
            // persistent connection (same account, same server session state), so drop it
            // too. Otherwise the next body fetch hangs on a stale pooled connection until
            // its 30s command timeout before retrying — the "preview hangs then eventually
            // loads" symptom after a late-notification reconnect.
            evictPool(accountId);

            // Reconnect + catch up. If a sync was hung, the close() above makes it error and
            // release the sync lock in ~a second; _syncTick would no-op while that lock is
            // still held, so give it a brief beat first. If nothing was syncing, reconnect now.
            const reconnect = () => this._syncTick(account).catch(err =>
              console.error(`Staleness reconnect sync failed for ${logAccount(account)}:`, extractImapError(err)));
            if (wasSyncing) setTimeout(reconnect, 3000);
            else reconnect();
          } catch (caught) {
            const err = toAppError(caught);
            recordWarning('staleness_error', accountId);
            console.warn(`Staleness check error for ${accountId}:`, err.message);
          }
        }
      } finally {
        this._stalenessCheckRunning = false;
      }
    }, STALENESS_CHECK_MS);
  }

  // Legacy rule callers persist work through the same queue as user actions.
  async _enqueueFlagPush(accountId: string, messageId: string, flag: string, value: boolean): Promise<void> {
    if (flag !== '\\Seen' && flag !== '\\Flagged') throw new Error('Unsupported mail flag');
    const { rows: [account] } = await query<{ user_id: string }>(
      'SELECT user_id FROM email_accounts WHERE id = $1', [accountId],
    );
    if (!account) throw new Error('Mail account no longer exists');
    const intent = await enqueueMailFlagIntent({ userId: account.user_id, accountId, messageId, flag, value });
    if (!intent) throw new Error('Mail message no longer exists');
  }

  // Legacy acknowledgements carry no generation/lease, so cannot clear durable work.
  _resolveFlagPush(_accountId: string, _messageId: string, _flag: string): void {}

  // Start IDLE immediately once the persistent INBOX client is quiescent. ImapFlow's
  // auto-IDLE deliberately waits 15 seconds; an explicit start prevents a 15-second sync
  // cadence from continuously resetting that timer. A normal IMAP command breaks IDLE and
  // the completed sync re-enters it below, while ImapFlow itself restarts maxIdleTime sessions.
  //
  // Single-flight: concurrent callers share one in-flight promise so we never issue two
  // idle() calls for the same account. idleAttemptedAt records the attempt; idleEnteredAt
  // is set once we observe client.idling (bounded post-start check below) or on the first
  // unsolicited server event — whichever comes first. Waiting only for EXISTS would
  // false-positive on quiet-but-healthy connections (no new mail ⇒ no event).
  _enterExplicitIdle(client: ImapClient, account: EmailAccountRow): void {
    if (providerProfile(account).usesIdle === false) return;
    if (this.connections.get(account.id) !== client) return;
    const idle = client.idle;
    if (typeof idle !== 'function') {
      recordWarning('imap_idle_unavailable', account.id);
      console.warn(`Explicit IMAP IDLE unavailable for ${logAccount(account)}`);
      return;
    }
    const existing = this.idleInflights.get(account.id);
    if (existing) return;
    this.idleAttemptedAt.set(account.id, Date.now());
    this.idleHealthWarned.delete(account.id);
    const promise: Promise<void> = Promise.resolve()
      .then(() => idle.call(client))
      .then(() => undefined)
      .catch((caught: unknown) => {
        if (this.connections.get(account.id) !== client) return;
        const err = toAppError(caught);
        recordWarning('imap_idle_error', account.id);
        console.warn(`Explicit IMAP IDLE failed for ${logAccount(account)}: ${err.message}`);
      })
      .finally(() => {
        if (this.idleInflights.get(account.id) === promise) this.idleInflights.delete(account.id);
      });
    this.idleInflights.set(account.id, promise);
    // Bounded confirmation: ImapFlow flips client.idling synchronously when the
    // IDLE session starts; a short post-start poll records idleEnteredAt even
    // when no EXISTS/flags/expunge event ever arrives. Retries a few times to
    // tolerate an IDLE command still in flight; gives up silently (the health
    // check then reports never-entered, which is the honest signal).
    void (async () => {
      for (let attempt = 0; attempt < 10; attempt++) {
        await new Promise(r => setTimeout(r, 100));
        if (this.connections.get(account.id) !== client) return;
        if (client.idling) {
          this.idleEnteredAt.set(account.id, Date.now());
          this.idleHealthWarned.delete(account.id);
          return;
        }
        if (!this.idleInflights.has(account.id)) return;
      }
    })();
  }

  // Attach the three IDLE event listeners shared by both the initial connect path
  // and the in-_syncTick reconnect path. Centralised here so a fix in one place
  // automatically covers both code paths.
  _attachIdleListeners(client: ImapClient, account: EmailAccountRow): void {
    const markIdleEntered = () => {
      if (this.connections.get(account.id) === client && client.idling) {
        this.idleEnteredAt.set(account.id, Date.now());
        this.idleHealthWarned.delete(account.id);
      }
    };
    client.on('exists', ({ count, prevCount }: { count?: number; prevCount?: number } = {}) => {
      // First proof the server acknowledged IDLE — record it for health checks.
      markIdleEntered();
      if ((count ?? 0) <= (prevCount ?? 0)) return;
      // Push an optimistic delta to the frontend immediately so the unread badge
      // updates without waiting for the full IMAP fetch + DB insert cycle.
      // Guard on typeof prevCount: during initial mailbox select ImapFlow may
      // emit exists with prevCount=undefined, which would produce a wrong delta.
      if (typeof count === 'number' && typeof prevCount === 'number') {
        this.broadcast(
          { type: 'exists_hint', accountId: account.id, delta: count - prevCount },
          account.user_id
        );
      }
      if (this.syncingAccounts.has(account.id)) { this._pendingInboxSync.add(account.id); return; }
      console.log(`IMAP IDLE: new mail for ${logAccount(account)} (${prevCount} → ${count})`);
      this._syncTick(account).catch(err =>
        console.warn(`IDLE-triggered sync error for ${logAccount(account)}:`, err.message)
      );
    });
    // Flag changes (e.g. read/unread from another client) arrive as unsolicited
    // FETCH responses during IDLE. Debounce to coalesce rapid bulk changes
    // (e.g. "mark all read") into a single lightweight flags-only fetch.
    client.on('flags', () => {
      const existing = this._flagDebounceTimers.get(account.id);
      if (existing) clearTimeout(existing);
      this._flagDebounceTimers.set(account.id, setTimeout(() => {
        this._flagDebounceTimers.delete(account.id);
        console.log(`IMAP IDLE: flag change for ${logAccount(account)}, syncing flags`);
        this._syncFlagsForRange(account).catch(err =>
          console.warn(`Flag-triggered sync error for ${logAccount(account)}:`, err.message)
        );
      }, 500));
    });
    // Expunge events fire when a message is permanently deleted or moved on
    // another client. Debounce bulk operations (e.g. emptying trash sends many
    // EXPUNGE responses in rapid succession) then reconcile to remove the
    // deleted messages from the local DB.
    client.on('expunge', () => {
      const existing = this._expungeDebounceTimers.get(account.id);
      if (existing) clearTimeout(existing);
      this._expungeDebounceTimers.set(account.id, setTimeout(() => {
        this._expungeDebounceTimers.delete(account.id);
        console.log(`IMAP IDLE: expunge for ${logAccount(account)}, reconciling`);
        this.reconcileDeletes(account).catch(err =>
          console.warn(`Expunge-triggered reconcile error for ${logAccount(account)}:`, err.message)
        );
      }, 1500));
    });
  }

  async connectAccount(account: EmailAccountRow) {
    if (!isImapAccount(account) || account.enabled === false) return false;
    // Back off if this account is in a connection-refusal cooldown. Retrying a provider that
    // is rejecting connections (per-IP/per-account limit, temporary lock) every health-check
    // tick is exactly what escalates to IP bans / account locks. The cooldown is cleared the
    // moment a connect succeeds (below), so a transient refusal recovers on its own.
    const cd = this._connectCooldown.get(account.id);
    if (cd && Date.now() < cd.until) {
      logger.debug(`connectAccount: ${logAccount(account)} cooling down ${Math.round((cd.until - Date.now()) / 1000)}s after ${cd.failures} refusal(s)`);
      return false;
    }

    // Guard against concurrent connect calls for the same account.
    // This happens when startup and a WebSocket connection both call connectAllForUser
    // before the first connectAccount completes — without this, both would connect the
    // same account in parallel, leaving one interval/client permanently orphaned.
    if (this.connectingAccounts.has(account.id)) {
      console.log(`Already connecting ${logAccount(account)}, skipping duplicate`);
      return false;
    }
    this.connectingAccounts.add(account.id);
    console.log(`Connecting ${logAccount(account)} (${account.imap_host}:${account.imap_port})…`);

    let client: ImapFlow | undefined;
    try {
      // Always clean up any existing connection and interval first.
      // Previously this only ran when a connection existed, which left orphaned
      // intervals running whenever the connection died between reconnect attempts.
      const current = await readCurrentImapAccount(account);
      if (!current) return false;
      account = current;
      await this.disconnectAccount(account.id);

      // Per-host persistent-connection budget (#379 Phase 2). When an operator has set a finite cap
      // for this (connection-limited) host and this account is beyond it, run poll-only instead of
      // holding an always-on IDLE connection: no entry in this.connections, just a periodic fresh
      // open→sync→close. Default cap is unlimited, so this whole branch is skipped and behavior is
      // unchanged for everyone who hasn't opted in. A lookup error fails safe to the persistent path.
      const persistentCap = this._effectivePersistentCap(account);
      if (Number.isFinite(persistentCap)) {
        const eligible = await this._isPersistentEligible(account, persistentCap).catch(() => true);
        if (!eligible) {
          this._startPollOnly(account);
          return true;
        }
      }

      // Refresh OAuth token if needed before connecting
      account = await ensureFreshToken(account);
      const { resolved, policy } = await resolveAccountHost(account);
      // Connect via the shared helper: it attaches the #360 handshake-error listener, races the
      // connect against a 30s timeout (client.connect() has none — a slow/unresponsive server like
      // purelymail on a cold start would otherwise hang forever, wedging retries while
      // connectingAccounts holds the lock), and recovers from a stalled IPv6 handshake by retrying
      // IPv4-only (#382).
      client = await connectImapClient(account, resolved,
        { enableIdle: providerProfile(account).usesIdle !== false, policy, idleKeepaliveMs: providerProfile(account).idleKeepaliveMs },
        30000, 'IMAP connect');

      // Remove from active connections the moment the server closes the socket.
      // Without this, a cleanly-closed connection lingers in this.connections and
      // every subsequent sync call either hangs (half-open TCP) or throws immediately.
      client.on('close', () => {
        if (this.connections.get(account.id) === client) {
          this.connections.delete(account.id);
          this.idleAttemptedAt.delete(account.id);
          this.idleEnteredAt.delete(account.id);
          this.idleInflights.delete(account.id);
          this.idleHealthWarned.delete(account.id);
          console.log(`IMAP connection closed for ${logAccount(account)}`);
        }
      });
      this._attachIdleListeners(client, account);
      this.connections.set(account.id, client);
      await this._clearAccountError(account);

      // Decide whether to auto-backfill BEFORE the initial sync below runs. For providers
      // with autoBackfillExistingOnConnect:false (e.g. PurelyMail) the gate skips backfill
      // when the account already has cached mail — but the initial INBOX sync inserts ~20
      // recent rows, so evaluating this AFTER the sync made a genuinely fresh account
      // (0 messages, e.g. right after delete + re-add) look non-empty and never backfill
      // until a manual /reindex (#354). Capturing it here preserves the "don't re-backfill
      // an established account on reconnect" intent while fixing the fresh-account case.
      const shouldBackfill = await this._shouldAutoBackfillOnConnect(account);

      // Initial sync is non-fatal — throttling or temporary IMAP errors here should
      // not prevent the account from being marked connected. The 60-second interval
      // will retry the sync on the next tick.
      try {
        await raceTimeout(this.syncFolders(account, client), 20000, 'Initial folder sync');
        this.lastFolderSyncAt.set(account.id, Date.now());
        // noBodyParts=true: consistent with the periodic sync — envelope/flags/uid only.
        // Fetching body parts on initial connect stalls on slow servers (purelymail et al).
        if (providerProfile(account).freshInboxSync) {
          await this._syncInboxWithFreshLogin(account);
        } else {
          await raceTimeout(
            this.syncMessages(account, client, 'INBOX', 20, false, true),
            40000,
            'Initial message sync',
          );
        }
      } catch (syncErr) {
        console.warn(`Initial sync skipped for ${logAccount(account)}: ${extractImapError(syncErr)}`);
      }
      this._enterExplicitIdle(client, account);

      // Pre-warm one pool connection immediately so the first email click doesn't
      // incur a cold TLS handshake. Fire-and-forget — errors are non-fatal. Skip it for
      // providers whose body fetches bypass the pool anyway (preferFreshBodyFetch, e.g.
      // PurelyMail): there it only opens an unused connection on a connection-sensitive
      // server during the startup backfill window, which is exactly the pressure we're
      // trying to reduce.
      if (!providerProfile(account).preferFreshBodyFetch) {
        setImmediate(() => {
          acquirePooledClient(account)
            .then(c => releasePooledClient(account, c))
            .catch(err => console.warn(`Pool pre-warm failed for ${logAccount(account)}:`, err.message));
        });
      }

      // Backfill uses its OWN connection so it doesn't block the sync connection.
      // backfillAllFolders runs INBOX first, then all other known folders sequentially.
      if (shouldBackfill) {
        this.backfillAllFolders(account).catch(err =>
          console.error(`Backfill error for ${logAccount(account)}:`, err.message)
        );
      } else {
        logger.debug(`Backfill deferred on connect for ${logAccount(account)} — account already has cached mail`);
      }

      await assertCurrentImapAccount(account);
      const intervalMs = this.userSyncIntervalMs.get(account.user_id) || 60000;
      this._startSyncInterval(account, intervalMs);
      // Arm any plugin-declared background sync ticks whose isActive gate accepts this account
      // (e.g. GTD's label-folder tick when gtd_enabled). A plugin with no active tick for this
      // account starts no timer at all, so ticks stay inert when nobody uses the feature.
      // (Enabling such a feature on a live account takes effect on its next reconnect.)
      this._startPluginSyncTimers(account).catch(err => console.warn(`Plugin sync timer arm failed for ${logAccount(account)}:`, err.message));

      this._connectCooldown.delete(account.id); // healthy again — clear any refusal cooldown
      console.log(`Connected account: ${logAccount(account)}`);
      this.broadcast({ type: 'account_connected', accountId: account.id }, account.user_id);
      return true;
    } catch (err) {
      if (isImapAccountChanged(err)) {
        if (client) { try { client.close(); } catch { /* closed during cutover */ } }
        if (this.connections.get(account.id) === client) this.connections.delete(account.id);
        return false;
      }
      const detail = extractImapError(err);
      console.error(`Failed to connect ${logAccount(account)}:`, detail);
      // On a connection-refusal/throttle, back this account off with growing delay so we
      // stop hammering a provider that's at its limit. Other errors don't set a cooldown —
      // the health check retries them normally.
      if (isConnectionRefusal(detail)) this._noteConnectionRefusal(account);
      await this._recordAccountError(account, detail);
      return false;
    } finally {
      // Always release the in-progress lock so future attempts (e.g. manual reconnect) can proceed
      this.connectingAccounts.delete(account.id);
    }
  }

  /**
   * Wait until no sync or backfill is running for this account, bounded.
   *
   * Account removal fences the account (`enabled=false`) and disconnects it,
   * but a backfill that already passed its check can still commit one fetched
   * batch. The caller purges afterwards; waiting here keeps that purge from
   * racing a writer it just fenced. A timeout is not fatal (the purge loop is
   * idempotent and the final cascade handles leftovers) but it is reported.
   */
  async waitForAccountQuiescence(accountId: string, timeoutMs = 30000): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    const isBusy = () => this.syncingAccounts.has(accountId)
      || [...this.onDemandSyncing].some(key => key.startsWith(`${accountId}:`))
      || this.connectingAccounts.has(accountId)
      || this.backfillAllRunning.has(accountId)
      || [...this.backfillRunning].some(key => key.startsWith(`${accountId}:`));
    while (isBusy()) {
      if (Date.now() >= deadline) return false;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    return true;
  }

  /**
   * Folders with work in flight for this account, used when a removal drain
   * times out: they are the folders an in-flight write can still touch, so
   * their recovery markers must not depend on the current row counts.
   */
  activeRecoveryFolders(accountId: string): string[] {
    const paths = new Set<string>();
    for (const key of [...this.onDemandSyncing, ...this.backfillRunning]) {
      if (key.startsWith(`${accountId}:`)) paths.add(key.slice(accountId.length + 1));
    }
    return [...paths];
  }

  async disconnectAccount(accountId: string) {
    this._pendingInboxSync.delete(accountId);
    const timer = this.syncIntervals.get(accountId);
    // clearTimeout works for both setTimeout and setInterval Timeout objects in Node.js
    if (timer) { clearTimeout(timer); this.syncIntervals.delete(accountId); }
    this._pollOnlyAccounts.delete(accountId); // poll-only timer lives in syncIntervals (cleared above)
    this._stopPluginSyncTimers(accountId);
    const client = this.connections.get(accountId);
    if (client) {
      // Bounded: an unresponsive server must not hold the caller (account
      // removal, reconnects) in LOGOUT forever; the timeout closes the socket.
      await logoutWithDeadline(client);
      this.connections.delete(accountId);
    }
    this.syncThrottleSkips.delete(accountId);
    this.syncTickCount.delete(accountId);
    this.lastSyncOkAt.delete(accountId);
    this.idleAttemptedAt.delete(accountId);
    this.idleEnteredAt.delete(accountId);
    this.idleInflights.delete(accountId);
    this.idleHealthWarned.delete(accountId);
    // Drop the cached sync_error state (NOT the refusal cooldown, which deliberately survives a
    // disconnect) so a re-added account writes through instead of trusting a stale cache entry.
    this._syncErrorState.delete(accountId);
    this._pendingFlagSync.delete(accountId);
    const flagTimer = this._flagDebounceTimers.get(accountId);
    if (flagTimer) { clearTimeout(flagTimer); this._flagDebounceTimers.delete(accountId); }
    const expungeTimer = this._expungeDebounceTimers.get(accountId);
    if (expungeTimer) { clearTimeout(expungeTimer); this._expungeDebounceTimers.delete(accountId); }
    for (const key of this._reconcileState.keys()) {
      if (key.startsWith(`${accountId}:`)) this._reconcileState.delete(key);
    }
    evictPool(accountId);
  }

  // Effective per-host persistent-connection cap for an account: the tighter of the env default and
  // any provider-profile cap. Infinity = unlimited (default), which short-circuits the whole
  // poll-only path in connectAccount so behavior is unchanged.
  _effectivePersistentCap(account: EmailAccountRow) {
    return resolvePersistentCap(PERSISTENT_CAP_ENV, providerProfile(account).maxPersistentPerHost);
  }

  // Whether this account is within its host's persistent-connection budget. Queries the enabled
  // IMAP accounts sharing the host in a STABLE order (created_at, then id) so the same accounts
  // keep the persistent slots across restarts and reconnects rather than flip-flopping by connect
  // order. Only called when a finite cap is configured.
  async _isPersistentEligible(account: EmailAccountRow, cap: number) {
    if (!Number.isFinite(cap)) return true;
    const host = (account.imap_host || '').toLowerCase();
    if (!host) return true;
    const rows = await query<{ id: string }>(
      `SELECT id FROM email_accounts WHERE enabled = true AND protocol = 'imap' AND lower(imap_host) = $1 AND ${IMAP_TRANSPORT_GUARD} ORDER BY created_at ASC NULLS FIRST, id ASC`,
      [host]
    );
    return persistentEligible(rows.rows.map(r => r.id), account.id, cap);
  }

  // Run an account in poll-only mode: no persistent IDLE connection, just a periodic fresh
  // open→sync→close on the sync interval. New-mail latency becomes the sync interval (like a
  // secondary account in a desktop client), but the account stops consuming an always-on slot on a
  // connection-limited host. The timer lives in syncIntervals so disconnectAccount tears it down.
  _startPollOnly(account: EmailAccountRow) {
    this._pollOnlyAccounts.add(account.id);
    console.log(`Poll-only mode for ${logAccount(account)} — ${account.imap_host} at persistent-connection budget; polling INBOX on the interval instead of holding IDLE`);
    this._clearAccountError(account).catch(() => {});
    this.broadcast({ type: 'account_connected', accountId: account.id }, account.user_id);
    // Poll-only syncs INBOX only, so a removal-recovery token for any other
    // folder would otherwise have no automatic walker. Schedule the pending
    // folders through the same bounded background budget as a reindex.
    void this._schedulePendingFolderRecovery(account);
    // Initial poll now, then on the interval. Stagger the first tick so many demoted accounts on one
    // host don't all open at the same instant (mirrors _startSyncInterval's jitter).
    this._pollOnlyTick(account).catch(err => console.warn(`Poll-only initial sync failed for ${logAccount(account)}: ${err.message}`));
    const ms = effectiveSyncIntervalMs(account, this.userSyncIntervalMs.get(account.user_id) || 60000);
    const jitter = Math.floor(Math.random() * Math.min(ms, 30000));
    const t = setTimeout(() => {
      if (!this._pollOnlyAccounts.has(account.id)) return; // disconnected/promoted during the jitter window
      const interval = setInterval(() => {
        this._pollOnlyTick(account).catch(err => console.warn(`Poll-only sync failed for ${logAccount(account)}: ${err.message}`));
      }, ms);
      this.syncIntervals.set(account.id, interval);
    }, jitter);
    this.syncIntervals.set(account.id, t);
  }

  // Start a forced background backfill for every folder with a pending
  // removal-recovery token. Used when an account connects in poll-only mode:
  // the periodic poll only syncs INBOX, so other folders need an owner to
  // consume their recovery requirement. `_queueFolderBackfill` acquires the
  // per-host background budget and retries with a bounded, token-aware backoff.
  async _schedulePendingFolderRecovery(account: EmailAccountRow): Promise<void> {
    try {
      const rows = await query<{ key: string }>(
        'SELECT key FROM account_maintenance_state WHERE account_id = $1 AND key LIKE $2',
        [account.id, `${UID_EPOCH_RECHECK_PREFIX}%`],
      );
      for (const row of rows.rows) {
        const folder = row.key.slice(UID_EPOCH_RECHECK_PREFIX.length);
        this._bumpFolderRecoveryGeneration(`${account.id}:${folder}`);
        this._queueFolderBackfill(account, folder, { once: true, force: true });
      }
    } catch (caught) {
      console.warn(`Could not schedule pending folder recovery for ${logAccount(account)}:`, toAppError(caught).message);
    }
  }

  // One poll-only sync cycle: a single short-lived connection (drawn from the per-host background
  // budget so it can never exceed the cap) that refreshes folders occasionally and syncs INBOX,
  // then logs out. Honors the refusal cooldown and arms it on a refusal, exactly like the
  // persistent sync path. Cross-device flag changes to OLD mail are not polled here (v1); INBOX
  // new-mail and its flags are, which is what a demoted secondary account needs.
  async _pollOnlyTick(account: EmailAccountRow) {
    if (this.syncingAccounts.has(account.id)) return;
    const cd = this._connectCooldown.get(account.id);
    if (cd && Date.now() < cd.until) return;
    this.syncingAccounts.add(account.id);
    const host = (account.imap_host || '').toLowerCase();
    let client = null;
    let slotHeld = false;
    try {
      const current = await readCurrentImapAccount(account);
      if (!current) { await this.disconnectAccount(account.id); return; }
      account = current;
      await this._bgConnSem.acquire(host);
      slotHeld = true;
      const fresh = await raceTimeout(ensureFreshToken(account), 15000, 'Poll-only token refresh');
      const { resolved, policy } = await raceTimeout(resolveAccountHost(fresh), 15000, 'Poll-only host resolve');
      client = await connectImapClient(fresh, resolved, { enableIdle: false, policy }, 30000, 'Poll-only connect');

      const folderMs = this.userFolderSyncIntervalMs.has(account.user_id)
        ? this.userFolderSyncIntervalMs.get(account.user_id)
        : DEFAULT_FOLDER_SYNC_INTERVAL_MS;
      if (folderSyncDue(folderMs, this.lastFolderSyncAt.get(account.id))) {
        this.lastFolderSyncAt.set(account.id, Date.now());
        await raceTimeout(this.syncFolders(fresh, client), 20000, 'Poll-only folder sync')
          .then(() => this.broadcast({ type: 'folders_synced', accountId: account.id }, account.user_id))
          .catch(err => console.warn(`Poll-only folder sync failed for ${logAccount(account)}: ${err.message}`));
      }

      const syncResult = await raceTimeout(
        this.syncMessages(fresh, client, 'INBOX', 20, false, true),
        40000,
        'Poll-only INBOX sync',
      );
      this.lastSyncOkAt.set(account.id, Date.now());
      this._connectCooldown.delete(account.id);
      await this._clearAccountError(account);
      if ((syncResult?.insertedCount || 0) > 0 && !syncResult?.broadcastedNewMessages) {
        this.broadcast({ type: 'sync_complete', accountId: account.id }, account.user_id);
      }
    } catch (err) {
      if (isImapAccountChanged(err)) return;
      const detail = extractImapError(err);
      const refused = isConnectionRefusal(detail);
      if (refused) this._noteConnectionRefusal(account);
      console.warn(`Poll-only sync error for ${logAccount(account)}: ${detail}`);
      // Surface only what we actually backed off on. Gated (unlike the connect paths, which
      // record any failure) because this catch also fires on ordinary slow ticks, and one
      // timed-out poll must not paint a working account red in the sidebar.
      if (refused) await this._recordAccountError(account, detail);
    } finally {
      if (client) { try { await client.logout(); } catch { /* already closed */ } }
      if (slotHeld) this._bgConnSem.release(host);
      this.syncingAccounts.delete(account.id);
    }
  }

  async disconnectUser(userId: string) {
    try {
      const result = await query<{ id: string }>(
        `SELECT id FROM email_accounts WHERE user_id = $1 AND protocol = 'imap' AND ${IMAP_TRANSPORT_GUARD}`,
        [userId]
      );
      await Promise.all(result.rows.map(a => this.disconnectAccount(a.id)));
    } catch (caught) {
      const err = toAppError(caught);
      console.error(`disconnectUser error for user ${userId}:`, err.message);
    }
  }

  // Arm/extend an account's connection-refusal backoff. Shared by connectAccount, the
  // interval reconnect, AND the fresh-login sync path so all three back off identically
  // instead of hammering a provider that's at its connection limit. Returns the delay in ms.
  _noteConnectionRefusal(account: EmailAccountRow) {
    const failures = (this._connectCooldown.get(account.id)?.failures || 0) + 1;
    const ms = connectCooldownMs(failures);
    this._connectCooldown.set(account.id, { until: Date.now() + ms, failures });
    console.warn(`Connection refused for ${logAccount(account)} — backing off ${Math.round(ms / 1000)}s (refusal #${failures})`);
    return ms;
  }

  // Persist an account failure so the UI can show it, and push it to the client live. Every path
  // that gives up on an account routes through here — connect, reconnect, the persistent sync
  // tick, and the poll-only tick — so a failure is visible whichever one hit it. Previously only
  // connectAccount recorded, so which of two accounts on the same dead host showed an error came
  // down to whether it happened to fail during a cold connect or a reconnect.
  //
  // De-duplicated against the last persisted value: a host that stays down re-enters this on
  // every retry for as long as the outage lasts, and rewriting the same string each time is pure
  // write amplification. Never throws — every caller is already inside an error path.
  async _recordAccountError(account: EmailAccountRow, detail: unknown) {
    if (this._syncErrorState.get(account.id) === detail) return;
    try {
      const result = await query(`UPDATE email_accounts SET sync_error = $1
        WHERE id = $2 AND user_id = $3 AND enabled = true AND protocol = 'imap'
          AND ${IMAP_TRANSPORT_GUARD} AND transport_generation = $4::bigint
        RETURNING id`, [detail, account.id, account.user_id, String(account.transport_generation ?? 1)]);
      if (!result.rows.length) return;
      this._syncErrorState.set(account.id, detail);
      this.broadcast({ type: 'account_error', accountId: account.id, error: detail }, account.user_id);
    } catch (caught) {
      const err = toAppError(caught);
      // Leave _syncErrorState untouched so the next failure retries the write.
      console.warn(`Could not record sync_error for ${logAccount(account)}: ${err.message}`);
    }
  }

  // Clear a recorded failure on the success side of every path that can record one. Skipped when
  // the account is already known-clear, so the sync tick doesn't issue a redundant UPDATE per
  // account per tick (every 10s on freshInboxSync providers). Only broadcasts on a real
  // error -> clear transition; the frontend maps 'account_connected' to clearing sync_error.
  async _clearAccountError(account: EmailAccountRow) {
    const prev = this._syncErrorState.get(account.id);
    if (prev === null) return;
    try {
      const result = await query(`UPDATE email_accounts SET sync_error = NULL
        WHERE id = $1 AND user_id = $2 AND enabled = true AND protocol = 'imap'
          AND ${IMAP_TRANSPORT_GUARD} AND transport_generation = $3::bigint
        RETURNING id`, [account.id, account.user_id, String(account.transport_generation ?? 1)]);
      if (!result.rows.length) return;
      this._syncErrorState.set(account.id, null);
      if (typeof prev === 'string') {
        this.broadcast({ type: 'account_connected', accountId: account.id }, account.user_id);
      }
    } catch (caught) {
      const err = toAppError(caught);
      console.warn(`Could not clear sync_error for ${logAccount(account)}: ${err.message}`);
    }
  }

  async _syncInboxWithFreshLogin(account: EmailAccountRow) {
    let client = null;
    try {
      const fresh = await raceTimeout(ensureFreshToken(account), 15000, 'Fresh sync token refresh');
      const { resolved, policy } = await raceTimeout(resolveAccountHost(fresh), 15000, 'Fresh sync host resolve');
      client = await connectImapClient(fresh, resolved, { policy }, 30000, 'Fresh sync connect');
      // syncMessages' own CONDSTORE modseq check is the "did anything change?" gate: it returns
      // cheaply when HIGHESTMODSEQ is unchanged, and runs the delta fetch on ANY change. We used
      // to pre-gate on a UID-watermark search here, but that only detected NEW mail — a flag
      // change (read/star on another device) has no new UID, so it was skipped entirely and the
      // desktop stayed stale until a manual refresh. modseq bumps on flag changes too, so
      // deferring the decision to syncMessages catches them.
      return await raceTimeout(
        this.syncMessages(account, client, 'INBOX', 20, false, true),
        55000,
        'Fresh sync wall-clock',
      );
    } finally {
      if (client) { try { client.close(); } catch { /* already closed */ } }
    }
  }

  async _shouldAutoBackfillOnConnect(account: EmailAccountRow) {
    const profile = providerProfile(account);
    if (profile.autoBackfillExistingOnConnect === false) {
      const existing = await query('SELECT 1 FROM messages WHERE account_id = $1 LIMIT 1', [account.id]);
      if (existing.rows.length > 0) {
        // A pending stale-watermark recheck is a recovery requirement, not
        // routine backfill: it must run even here, and across a restart.
        const recheck = await query(
          'SELECT 1 FROM account_maintenance_state WHERE account_id = $1 AND key LIKE $2 LIMIT 1',
          [account.id, `${UID_EPOCH_RECHECK_PREFIX}%`],
        );
        if (!recheck.rows.length) return false;
      }
      return true;
    }
    // Durable per-(folder, UIDVALIDITY) completion: when every folder the
    // backfill would actually walk is already marked complete for the epoch it
    // was last seen at, a reconnect has no historical gap. UIDVALIDITY is part
    // of the marker key, so a server-side mailbox rebuild re-enables the walk.
    try {
      const folderRows = await query<{ path: string; uid_validity: number | string | null }>(
        'SELECT path, uid_validity FROM folders WHERE account_id = $1 AND no_select IS NOT true',
        [account.id]
      );
      const relevant = folderRows.rows.filter(row => {
        if (row.path === 'INBOX') return true; // INBOX is always backfilled first
        const lower = row.path.toLowerCase();
        return !profile.skipFolderPatterns.some(pattern => lower.includes(pattern))
          && !profile.skipFolderNames.includes(lower);
      });
      if (!relevant.length) return true; // nothing known yet (fresh account)
      const markers = await query<{ key: string }>(
        `SELECT key FROM account_maintenance_state
          WHERE account_id = $1 AND completed_at IS NOT NULL AND (key LIKE $2 OR key LIKE $3)`,
        [account.id, `${BACKFILL_COMPLETE_KEY_PREFIX}%`, `${UID_EPOCH_RECHECK_PREFIX}%`]
      );
      const keys = new Set(markers.rows.map(row => row.key));
      // A pending stale-watermark recheck outranks a completion marker. Every
      // token belongs to a selectable folder, and backfillAllFolders visits
      // such a folder even when its duplicate-view pattern would normally be
      // skipped.
      if ([...keys].some(key => key.startsWith(UID_EPOCH_RECHECK_PREFIX))) return true;
      if (relevant.every(row => isBackfillMarkedComplete(keys, row.path, row.uid_validity))) {
        logger.debug(`Backfill skipped on connect for ${logAccount(account)} — every folder is complete for its UIDVALIDITY`);
        return false;
      }
    } catch (caught) {
      // A marker read failure must never suppress the backfill.
      logger.debug(`Backfill marker check failed for ${logAccount(account)}: ${toAppError(caught).message}`);
    }
    return true;
  }

  // Start at most `limit` queued folder syncs for one account, leaving the rest for
  // the next tick. Returns how many were started (testable without a full sync tick).
  _drainPendingFolderSyncs(account: EmailAccountRow, limit = MAX_PENDING_FOLDER_SYNCS_PER_TICK): number {
    let started = 0;
    for (const pendingKey of [...this._pendingFolderSyncs]) {
      if (started >= limit) break;
      if (!pendingKey.startsWith(`${account.id}:`)) continue;
      const pendingFolder = pendingKey.slice(account.id.length + 1);
      this._pendingFolderSyncs.delete(pendingKey);
      setImmediate(() => {
        this.syncFolderOnDemand(account, pendingFolder).catch(() => {});
      });
      started++;
    }
    return started;
  }

  // Queue one folder's recovery backfill behind the per-host background budget.
  // Used after a purge (UIDVALIDITY change) or a suspected stale UID epoch:
  // syncMessages only re-scans the newest page, so restoring the historical rows
  // is backfill's job. `once` coalesces the per-tick attempts of a condition the
  // database state keeps true until the ordinary reconcile removes the rows.
  // Fire-and-forget; the acquire stays at the call site so backfillAllFolders,
  // which already holds the slot, can never self-deadlock at the limit.
  _queueFolderBackfill(account: EmailAccountRow, folder: string, { once = false, force = false }: { once?: boolean; force?: boolean } = {}): void {
    const key = `${account.id}:${folder}`;
    if (once && this._queuedFolderBackfills.has(key)) return;
    if (once) this._queuedFolderBackfills.add(key);
    const host = (account.imap_host || '').toLowerCase();
    const runOnce = async () => {
      await this._bgConnSem.acquire(host);
      try {
        return await this.backfillMessages(account, folder, { force });
      } finally {
        this._bgConnSem.release(host);
      }
    };
    setImmediate(async () => {
      try {
        let result = await runOnce();
        // A forced recovery can lose the race with a backfill that is already
        // running (and that captured an older recheck token). That run will
        // refuse completion, so wait for it and run once more instead of
        // leaving recovery to the next reconnect.
        if (force && result === 'already_running') {
          const deadline = Date.now() + 10 * 60 * 1000;
          while (this.backfillRunning.has(key) && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 5000));
          }
          if (!this.backfillRunning.has(key)) result = await runOnce();
        }
        if (force) {
          // Any remaining token means this run did not cover the latest
          // requirement (a newer observation, or a still-running backfill).
          // A failed read is unknown, not "no token": retrying is bounded, so
          // treat it like a pending one. Retry with backoff, deduplicated per
          // folder, instead of waiting for a reconnect.
          //
          // The read can be delayed behind a newer token and retry; remember
          // the recovery generation so an older `null` answer cannot clear the
          // newer wrapper's retry.
          const recoveryGeneration = this._folderRecoveryGeneration.get(key) ?? 0;
          let pending: string | null | undefined;
          try {
            pending = await readUidEpochRecheck(account.id, folder);
          } catch (caught) {
            pending = undefined;
            console.warn(`Could not read the recovery recheck for ${logAccount(account)}/${folder}:`, toAppError(caught).message);
          }
          if (pending === null) {
            if ((this._folderRecoveryGeneration.get(key) ?? 0) === recoveryGeneration) {
              this._folderRecoveryRetries.delete(key);
              const retryTimer = this._folderRecoveryTimers.get(key);
              if (retryTimer) { clearTimeout(retryTimer); this._folderRecoveryTimers.delete(key); }
            }
          } else {
            this._scheduleFolderRecoveryRetry(account, folder, pending);
          }
        }
        return result;
      } catch (caught) {
        console.error(`Post-purge backfill error for ${logAccount(account)}/${folder}:`, toAppError(caught).message);
      } finally {
        if (once) this._queuedFolderBackfills.delete(key);
      }
    });
  }

  /**
   * Bounded, deduplicated retry for a forced folder recovery that did not clear
   * the latest recheck token. The attempt counter is per folder and resets on a
   * run without a pending token; the delay doubles up to 30 minutes.
   */
  /** Advance the per-folder recovery generation so older read results become stale. */
  _bumpFolderRecoveryGeneration(key: string): void {
    this._folderRecoveryGeneration.set(key, (this._folderRecoveryGeneration.get(key) ?? 0) + 1);
  }

  /**
   * Bounded, deduplicated retry for a forced folder recovery that did not clear
   * the latest recheck token. The attempt counter is tied to the token and the
   * delay doubles up to 30 minutes.
   */
  _scheduleFolderRecoveryRetry(account: EmailAccountRow, folder: string, token: string | null | undefined): void {
    const key = `${account.id}:${folder}`;
    // A newer requirement or retry decision invalidates an older wrapper's
    // pending read result.
    this._bumpFolderRecoveryGeneration(key);
    // One pending retry per folder: a later queue request must not shorten or
    // extend the bound through a second timer.
    if (this._folderRecoveryTimers.has(key)) return;
    const previous = this._folderRecoveryRetries.get(key);
    // `undefined` means the read failed: keep the last known token and budget
    // instead of resetting them. A new recheck token is a new requirement and
    // gets a fresh budget; the same token keeps the existing one, so an
    // overlapping wrapper cannot restart the chain after exhaustion.
    const effectiveToken = token === undefined ? (previous?.token ?? null) : token;
    const attempt = (previous && previous.token === effectiveToken ? previous.attempt : 0) + 1;
    if (attempt > 6) {
      this._folderRecoveryRetries.set(key, { token: effectiveToken, attempt });
      console.warn(`Folder recovery retries exhausted for ${logAccount(account)}/${folder}`);
      return;
    }
    this._folderRecoveryRetries.set(key, { token: effectiveToken, attempt });
    const delay = Math.min(60_000 * 2 ** (attempt - 1), 30 * 60_000);
    const timer = setTimeout(() => {
      this._folderRecoveryTimers.delete(key);
      // Resolved since this timer was armed: it is stale.
      if (!this._folderRecoveryRetries.has(key)) return;
      this._queueFolderBackfill(account, folder, { force: true });
    }, delay);
    timer.unref?.();
    this._folderRecoveryTimers.set(key, timer);
  }

  // Extracted sync tick — runs on every interval tick for an account.
  async _syncTick(account: EmailAccountRow) {
    const skips = this.syncThrottleSkips.get(account.id) || 0;
    if (skips > 0) {
      this.syncThrottleSkips.set(account.id, skips - 1);
      return;
    }
    if (this.syncingAccounts.has(account.id)) return;
    this.syncingAccounts.add(account.id);
    this.syncStartedAt.set(account.id, Date.now());
    let activeClient: ImapClient | undefined;
    let usedFreshSyncClient = false;
    let syncResult: Awaited<ReturnType<ImapManager['_syncInboxWithFreshLogin']>> | undefined;
    try {
      const current = await readCurrentImapAccount(account);
      if (!current) { await this.disconnectAccount(account.id); return; }
      account = current;
      activeClient = this.connections.get(account.id);
      // syncAccount tracks the freshest account data available — updated to freshAccount
      // on reconnect so that IDLE listeners, provider detection, and flag syncs all use
      // current credentials and config rather than the stale closure-captured object.
      let syncAccount = account;
      if (!activeClient) {
        // Respect the connection-refusal cooldown — the 60s sync interval must NOT hammer a
        // provider that's rejecting connections just because the socket dropped. connectAccount
        // and the health check honor the same cooldown; this closes the interval bypass.
        const cd = this._connectCooldown.get(account.id);
        if (cd && Date.now() < cd.until) return;
        // Participate in the same lock as connectAccount()/health-check so a
        // concurrent reconnect can't create a second client that overwrites and
        // orphans this one (which would leak the IMAP connection + IDLE listeners).
        if (this.connectingAccounts.has(account.id)) return; // another path is reconnecting; skip this tick
        this.connectingAccounts.add(account.id);
        console.log(`Reconnecting ${logAccount(account)}...`);
        // Kept outside the race so a timeout can force-close a half-open client.
        let pendingClient = null;
        try {
          // The setup steps (DB query, token refresh, host resolution) are otherwise
          // un-timeout-guarded; a hang in any would never reach the finally, leaving
          // connectingAccounts set — which silently freezes future sync ticks (the skip guard
          // above) and the health check (it skips accounts mid-connect) for this account. Bound
          // them together, then connect via the shared helper which owns the connect timeout and
          // the IPv4 fallback (#382) — a single all-encompassing race would otherwise cut the
          // fallback attempt short.
          const setup = await raceTimeout((async () => {
            const accountResult = await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1', [account.id]);
            // Bail if the account was deleted OR disabled since this reconnect was queued.
            // The staleness check schedules a reconnect via setTimeout that disconnectAccount
            // cannot cancel, so a user disabling a stuck account must not be silently revived.
            if (!accountResult.rows.length || !accountResult.rows[0].enabled || !isImapAccount(accountResult.rows[0])) return null;
            const freshAccount = await ensureFreshToken(accountResult.rows[0]);
            const { resolved, policy } = await resolveAccountHost(freshAccount);
            return { freshAccount, resolved, policy };
          })(), 20000, 'Reconnect setup');
          if (!setup) return; // account deleted/disabled mid-reconnect
          pendingClient = await connectImapClient(setup.freshAccount, setup.resolved,
            { enableIdle: providerProfile(setup.freshAccount).usesIdle !== false, policy: setup.policy, idleKeepaliveMs: providerProfile(setup.freshAccount).idleKeepaliveMs },
            30000, 'Reconnect');
          const reconnected = { client: pendingClient, account: setup.freshAccount };
          activeClient = reconnected.client;
          syncAccount = reconnected.account;
          activeClient.on('close', () => {
            if (this.connections.get(account.id) === activeClient) {
              this.connections.delete(account.id);
              this.idleAttemptedAt.delete(account.id);
              this.idleEnteredAt.delete(account.id);
              this.idleInflights.delete(account.id);
              this.idleHealthWarned.delete(account.id);
            }
          });
          // NB: the 'error' listener is attached before connect() inside the IIFE above
          // (#360) — activeClient is that same pendingClient, so it's already covered here.
          this._attachIdleListeners(activeClient, syncAccount);
          this.connections.set(account.id, activeClient);
          // Mirror connectAccount's success cleanup: clear the refusal backoff so the next
          // failure starts fresh, and clear the stale sync_error the UI is still showing.
          this._connectCooldown.delete(account.id);
          await this._clearAccountError(account);
          console.log(`Reconnected ${logAccount(syncAccount)}`);
        } catch (reconnErr) {
          if (isImapAccountChanged(reconnErr)) return;
          const detail = extractImapError(reconnErr);
          // Back off on a connection-refusal so the interval stops hammering — mirrors connectAccount.
          if (isConnectionRefusal(detail)) this._noteConnectionRefusal(account);
          console.error(`Reconnect failed for ${logAccount(account)}:`, detail);
          // A failed reconnect is the same class of failure as a failed first connect, so record
          // it exactly as connectAccount does. This was the gap: an account whose host died
          // mid-session only ever failed here, so it kept looking healthy in the sidebar while
          // silently serving stale mail.
          await this._recordAccountError(account, detail);
          // Force-close a client left mid-connect when the timeout fired so it doesn't
          // linger as an orphaned socket.
          if (pendingClient) pendingClient.logout().catch(() => {});
          return;
        } finally {
          this.connectingAccounts.delete(account.id);
        }
      }
      // Honor the connection-refusal cooldown on the sync path itself, not just on reconnect.
      // freshInboxSync providers (PurelyMail) keep the persistent connection open and sync via
      // a brand-new login every tick, so a refused fresh login never passes through the
      // reconnect gate above — without this check the 10s poll would keep hammering a provider
      // that's rejecting logins. Cleared on any healthy sync (below) and on a good reconnect.
      const syncCd = this._connectCooldown.get(account.id);
      if (syncCd && Date.now() < syncCd.until) return;
      // noBodyParts=true: envelope/flags/uid only — avoids slow servers timing out on body fetches.
      // PurelyMail's long-lived sessions can go "deaf" while a brand-new login sees current
      // mail; use a fresh login for the periodic backstop so missed IDLE events are caught on
      // the user's sync interval instead of waiting for the 3-minute staleness probe.
      if (providerProfile(syncAccount).freshInboxSync) {
        usedFreshSyncClient = true;
        syncResult = await this._syncInboxWithFreshLogin(syncAccount);
      } else {
        // Wall-clock timeout guards against half-open TCP sockets that never trigger commandTimeout.
        // The deadline closes the connection and waits for the sync to unwind before the mailbox
        // lock can be handed to another command (see runWithSyncDeadline).
        syncResult = await runWithSyncDeadline(
          this.syncMessages(syncAccount, activeClient, 'INBOX', 20, false, true),
          activeClient,
          55000,
        );
      }
      // Mark a successful sync tick — the health check uses this to spot a connected
      // account whose syncs have silently stalled (stale/half-open connection).
      this.lastSyncOkAt.set(account.id, Date.now());
      // Healthy again — clear any refusal backoff so the failure count resets and a later
      // refusal starts from the base delay rather than a still-escalated one. No-op when unset.
      this._connectCooldown.delete(account.id);
      await this._clearAccountError(account);
      if ((syncResult?.insertedCount || 0) > 0 && !syncResult?.broadcastedNewMessages) {
        this.broadcast({ type: 'sync_complete', accountId: account.id }, account.user_id);
      }

      const ticks = (this.syncTickCount.get(account.id) || 0) + 1;
      this.syncTickCount.set(account.id, ticks);

      // Periodic folder-structure refresh (LIST + upsert). Without this, folders
      // created/renamed in other clients only appear on reconnect.
      const folderMs = this.userFolderSyncIntervalMs.has(syncAccount.user_id)
        ? this.userFolderSyncIntervalMs.get(syncAccount.user_id)
        : DEFAULT_FOLDER_SYNC_INTERVAL_MS;
      if (folderSyncDue(folderMs, this.lastFolderSyncAt.get(account.id))) {
        this.lastFolderSyncAt.set(account.id, Date.now());
        try {
          // Timeboxed like the initial connect sync — a hung LIST on a flaky
          // connection must not stall the sync tick. Isolated so a timeout logs
          // and the rest of the tick (flag poll, reconcile) still runs.
          await raceTimeout(this.syncFolders(syncAccount, activeClient), 20000, 'Periodic folder sync');
          this.broadcast({ type: 'folders_synced', accountId: account.id }, syncAccount.user_id);
        } catch (caught) {
          const err = toAppError(caught);
          console.warn(`Periodic folder sync failed for ${logAccount(syncAccount)}:`, err.message);
        }
        // Server-side spam filtering deposits mail straight into Junk (bypassing INBOX), so the
        // INBOX-only live sync never pulls it. Poll the spam folder on this same slow cadence, in
        // the background on its own pooled connection (per-host-capped via _bgConnSem) so it
        // neither blocks the tick nor disturbs the INBOX IDLE connection. Fire-and-forget;
        // _syncSpamFolder handles its own errors.
        setImmediate(() => this._syncSpamFolder(syncAccount).catch(() => {}));
        // Drain folders whose STATUS UIDNEXT advanced while only IDLE-monitored INBOX was watched.
        // Each queued folder gets a fresh-client metadata sync so counts and new mail catch up.
        // Capped per tick: a mailbox with many changed folders would otherwise start an
        // unbounded burst of background connections; the rest stay queued for later ticks.
        this._drainPendingFolderSyncs(syncAccount);
      }

      // Some providers (e.g. Google) don't push flag changes via IDLE — poll on the
      // provider's configured cadence. Others (Dovecot, iCloud) push via `flags`,
      // but if a flag event fired while this sync was running it was deferred into
      // _pendingFlagSync rather than dropped — drain it now.
      const hasPending = this._pendingFlagSync.has(account.id);
      const syncProfile = providerProfile(syncAccount);
      const flagPollEvery = Math.max(1, Number(syncProfile.flagPollEveryTicks) || 1);
      if ((!syncProfile.pushesFlags && ticks % flagPollEvery === 0) || hasPending) {
        this._pendingFlagSync.delete(account.id);
        setImmediate(() => {
          this._syncFlagsForRange(syncAccount).catch(err =>
            console.warn(`Post-sync flags error for ${logAccount(syncAccount)}:`, err.message)
          );
        });
      }

      // Reconcile remote deletes every 10 successful ticks (~10 min at 60 s interval).
      // Uses a pooled connection so it never blocks the sync client.
      if (ticks % 10 === 0) {
        setImmediate(() => {
          this.reconcileDeletes(syncAccount).catch(err =>
            console.error(`Reconcile error for ${logAccount(syncAccount)}:`, err.message)
          );
        });
      }

      // One-time repair for databases that ran the old Message-ID relocation:
      // rows the old code moved/collapsed across folders are restored by a
      // SEARCH-ALL/UID-diff pass over every selectable folder. Per-account
      // (multi-account setups repair every mailbox). The durable marker in
      // account_maintenance_state decides "done forever"; this set guards
      // only against overlapping runs in THIS process, so a failed run
      // retries on the next tick instead of waiting for a restart.
      // Fire-and-forget, never blocks the tick.
      if (!this._postRelocateRepairAccounts.has(syncAccount.id)) {
        this._postRelocateRepairAccounts.add(syncAccount.id);
        const repairAccount = syncAccount;
        setImmediate(() => {
          this.runPostRelocateRepair(repairAccount)
            .catch(err =>
              console.warn(`Post-relocate repair failed for ${logAccount(repairAccount)}:`, toAppError(err).message)
            )
            .finally(() => {
              this._postRelocateRepairAccounts.delete(repairAccount.id);
            });
        });
      }
    } catch (caught) {
      if (isImapAccountChanged(caught)) return;
      const err = toAppError(caught);
      const detail = extractImapError(err);
      console.error(`Sync error for ${logAccount(account)}:`, detail);
      if (detail.includes('THROTTLED') || detail.includes('throttl')) {
        this.syncThrottleSkips.set(account.id, 4);
      }
      // A refusal on the sync path (notably the fresh-login poll, which never reaches the
      // reconnect gate) must arm the same backoff the connect paths use — otherwise the poll
      // keeps hammering a provider that's refusing logins. Honored by the check above next tick.
      if (isConnectionRefusal(detail)) {
        this._noteConnectionRefusal(account);
        // Surface what we backed off on, for the same reason as the poll-only tick: gated on the
        // refusal so a one-off 'Sync wall-clock timeout' doesn't flag an otherwise healthy account.
        await this._recordAccountError(account, detail);
      }
      // Identity-guard: the staleness check may have deleted this connection out from
      // under a hung sync, and a fresh reconnect (health check / another tick) may already
      // occupy the map slot. Only tear down the client THIS tick owned — never a healthy
      // successor connection.
      const dead = this.connections.get(account.id);
      if (!usedFreshSyncClient && dead && dead === activeClient) {
        this.connections.delete(account.id);
        dead.logout().catch(() => {});
      }
    } finally {
      this.syncingAccounts.delete(account.id);
      this.syncStartedAt.delete(account.id);
      if (!usedFreshSyncClient && activeClient && this.connections.get(account.id) === activeClient) {
        this._enterExplicitIdle(activeClient, account);
      }
      if (this._pendingInboxSync.delete(account.id) && this.connections.has(account.id)) {
        setImmediate(() => {
          if (this.connections.has(account.id)) this._syncTick(account).catch(err => console.warn('Queued inbox sync failed:', err.message));
        });
      }
    }
  }

  // Bulk-apply is_read/is_starred from a fetched {uid, isRead, isStarred}[] onto existing rows
  // in `folder`. Preserves the 30-second optimistic-change guard so a just-made local read/star
  // isn't clobbered by a stale server value, and only touches rows whose flags actually differ.
  // Returns the number of rows changed. Shared by _syncFlagsForRange and the delta flag scan so
  // the flag-conflict logic lives in exactly one place.
  async _applyFlagUpdates(account: EmailAccountRow, folder: string, flagsToUpdate: Array<{ uid: string | number; isRead?: boolean; isStarred?: boolean; [key: string]: unknown }>) {
    if (!flagsToUpdate.length) return 0;
    const uids    = flagsToUpdate.map(f => f.uid);
    const reads   = flagsToUpdate.map(f => f.isRead);
    const starred = flagsToUpdate.map(f => f.isStarred);
    const result = await withImapFlagObservation(account.id, folder, uids, async client => {
      const applied = await client.query(`
      UPDATE messages SET
        is_read = CASE
          WHEN ${imapFlagProtectedSql('Seen')}
          THEN messages.is_read
          ELSE updates.is_read
        END,
        is_starred = CASE
          WHEN ${imapFlagProtectedSql('Flagged')}
          THEN messages.is_starred
          ELSE updates.is_starred
        END
      FROM (
        SELECT unnest($1::bigint[])  AS uid,
               unnest($2::boolean[]) AS is_read,
               unnest($3::boolean[]) AS is_starred
      ) AS updates
      WHERE messages.account_id = $4
        AND messages.folder = $5
        AND messages.uid = updates.uid
        AND (
          NOT (${imapFlagProtectedSql('Flagged')}) AND messages.is_starred != updates.is_starred
          OR NOT (${imapFlagProtectedSql('Seen')}) AND messages.is_read != updates.is_read
        )`,
      [uids, reads, starred, account.id, folder]
      );
      if (applied.rowCount) {
        await client.query(`UPDATE folders SET unread_count = (
          SELECT COUNT(*) FROM messages WHERE account_id = $1 AND folder = $2
            AND is_read = false AND is_deleted = false), updated_at = NOW()
          WHERE account_id = $1 AND path = $2`, [account.id, folder]);
      }
      return applied;
    });
    return result.rowCount ?? 0;
  }

  // Lightweight flag-only sync: fetch uid+flags for the last 200 messages in INBOX
  // and bulk-update is_read / is_starred in the DB.
  //
  // Uses a POOL connection (not the sync connection) so it never contends with
  // the persistent sync client or disrupts its IDLE cycle.
  //
  // Called in two paths:
  //   1. IMAP IDLE `flags` event — debounced 500 ms (covers Dovecot, iCloud, PurelyMail)
  //   2. After every _syncTick for Gmail — Gmail does not push flag changes via IDLE
  async _syncFlagsForRange(account: EmailAccountRow) {
    // If a full sync is running, queue this for after the sync completes rather than
    // dropping it. Phase 2 only covers the last 20 messages; IDLE flag events for
    // messages 21-200 would be silently lost without this.
    if (this.syncingAccounts.has(account.id)) {
      this._pendingFlagSync.add(account.id);
      return;
    }

    try {
      await withFreshClient(account, async (client) => {
        const lock = await client.getMailboxLock('INBOX');
        try {
          const mailbox = client.mailbox;
          if (!mailbox || !mailbox.exists) return;

          const seqCount = 200;
          const fetchRange = mailbox.exists > seqCount
            ? `${mailbox.exists - seqCount + 1}:${mailbox.exists}`
            : '1:*';

          const flagsToUpdate: Array<{ uid: number; isRead: boolean; isStarred: boolean }> = [];
          for await (const msg of client.fetch(fetchRange, { uid: true, flags: true })) {
            flagsToUpdate.push({
              uid: msg.uid,
              isRead: msg.flags?.has('\\Seen') ?? false,
              isStarred: msg.flags?.has('\\Flagged') ?? false,
            });
          }

          if (flagsToUpdate.length === 0) return;

          const changed = await this._applyFlagUpdates(account, 'INBOX', flagsToUpdate);
          if (changed > 0) {
            console.log(`Flag sync: ${changed} flag change(s) for ${logAccount(account)}, broadcasting`);
            this.broadcast({ type: 'flags_synced', accountId: account.id }, account.user_id);
            // A read/star flip on an INBOX row changes GTD-relevant state (section thread-unread
            // counts, the Inbox pill badge, two-way GTD entry star). This reactive/poll flag path is a
            // mutation the periodic GTD tick — which syncs only the label folders, never INBOX —
            // won't otherwise surface, so refresh GTD section data like the other mutation paths. Gated:
            // inert for non-GTD accounts (cached config). See emitSectionsChanged.
            await emitSectionsChanged(this.pluginFacade, account, changed);
          }
        } finally {
          lock.release();
        }
      });
    } catch (caught) {
      const err = toAppError(caught);
      console.warn(`Flag range sync error for ${logAccount(account)}:`, err.message);
    }
  }

  _startSyncInterval(account: EmailAccountRow, ms: number) {
    ms = effectiveSyncIntervalMs(account, ms);
    // Stagger the first tick by a random offset within [0, min(ms, 30s)] so that
    // many accounts starting simultaneously (e.g. after a container restart) don't
    // all hit their mail servers at the same instant.
    const jitter = Math.floor(Math.random() * Math.min(ms, 30000));
    const t = setTimeout(() => {
      if (!this.syncIntervals.has(account.id)) return; // disconnected during jitter window
      this._syncTick(account);
      const interval = setInterval(() => this._syncTick(account), ms);
      this.syncIntervals.set(account.id, interval);
    }, jitter);
    this.syncIntervals.set(account.id, t);
  }

  // Arm every plugin-declared background sync tick that is active for this account. A plugin
  // declares one via a `sync: { intervalMs?, isActive?(ctx), tick(ctx) }` descriptor on its
  // manifest; `ctx` is { mgr: this.pluginFacade, account }. Each armed tick mirrors _startSyncInterval
  // (jittered first fire, then a steady interval) and is keyed `${accountId}::${pluginId}` so
  // several plugins — and several accounts — coexist and tear down independently. A plugin whose
  // isActive rejects this account (e.g. GTD when gtd_enabled is false) arms nothing, so ticks
  // stay fully inert when unused. tick(ctx) owns its own error handling; we still guard the
  // dispatch so a throwing/rejecting tick can never crash the timer.
  async _startPluginSyncTimers(account: EmailAccountRow) {
    for (const plugin of pluginRegistry.list()) {
      const sync = plugin.sync;
      if (!sync || typeof sync.tick !== 'function') continue;
      const tick = sync.tick;
      // isActive may be async (GTD's per-account enable now lives in the plugin config store, not
      // on the account row), so await it — a false gate arms nothing, keeping ticks inert when unused.
      try { if (sync.isActive && !(await sync.isActive({ account }))) continue; } catch { continue; }
      const key = `${account.id}::${plugin.id}`;
      const intervalMs = sync.intervalMs || DEFAULT_PLUGIN_SYNC_INTERVAL_MS;
      const fire = () => {
        try { Promise.resolve(tick({ mgr: this.pluginFacade, account })).catch(err => console.warn(`Plugin ${plugin.id} sync tick error for ${logAccount(account)}:`, toAppError(err).message)); }
        catch (err) { console.warn(`Plugin ${plugin.id} sync tick error for ${logAccount(account)}:`, toAppError(err).message); }
      };
      const jitter = Math.floor(Math.random() * Math.min(intervalMs, 30000));
      const t = setTimeout(() => {
        if (!this.pluginSyncIntervals.has(key)) return; // disconnected during jitter window
        fire();
        const interval = setInterval(fire, intervalMs);
        this.pluginSyncIntervals.set(key, interval);
      }, jitter);
      this.pluginSyncIntervals.set(key, t);
    }
  }

  // Tear down every plugin sync timer armed for this account (all `${accountId}::*` keys).
  _stopPluginSyncTimers(accountId: string) {
    const prefix = `${accountId}::`;
    for (const [key, timer] of this.pluginSyncIntervals) {
      if (key.startsWith(prefix)) { clearTimeout(timer); this.pluginSyncIntervals.delete(key); }
    }
  }

  // Cheap change fingerprint for one folder's rows — a generic sync-capability primitive plugin
  // ticks use to decide whether a folder actually changed. Advances when a row is inserted,
  // removed, moved in/out, or flipped read/unread. SUM(uid) catches same-count membership churn
  // (one in, one out) that COUNT alone would miss.
  async folderFingerprint(accountId: string, folder: string) {
    const { rows } = await query(
      `SELECT COUNT(*)::int AS n,
              COUNT(*) FILTER (WHERE NOT is_read)::int AS unread,
              COALESCE(SUM(uid), 0)::text AS uidsum,
              COALESCE(MAX(uid), 0)::text AS maxuid
       FROM messages
       WHERE account_id = $1 AND folder = $2 AND is_deleted = false`,
      [accountId, folder]
    );
    const r = rows[0] || {};
    return `${r.n}:${r.unread}:${r.uidsum}:${r.maxuid}`;
  }

  // Sync one folder on a pooled connection — a generic sync-capability primitive plugin ticks
  // use to refresh a label folder without disturbing the persistent IDLE sync client. Testable:
  // a plugin tick can mock this away instead of exercising a live IMAP pool.
  async syncFolderViaPool(account: EmailAccountRow, folder: string) {
    return withFreshClient(account, (client) =>
      this.syncMessages(account, client, folder, 100, false, true));
  }

  // Compare a folder's server STATUS against the local cache. A folder needs a refresh when its
  // server UIDNEXT, message count, or unseen count no longer matches what we have cached.
  evaluateFolderStatusChange({
    cachedUidNext, cachedTotal, cachedUnseen, serverUidNext, serverMessages, serverUnseen,
  }: {
    cachedUidNext: number | null; cachedTotal: number | null; cachedUnseen: number | null;
    serverUidNext: number | null; serverMessages: number | null; serverUnseen: number | null;
  }): { uidNextChanged: boolean; totalChanged: boolean; unseenChanged: boolean } {
    return evaluateFolderStatusChange({
      cachedUidNext, cachedTotal, cachedUnseen, serverUidNext, serverMessages, serverUnseen,
    });
  }

  // Coalesced per-folder refresh: concurrent callers for the same (account, folder) share one
  // promise. A lightweight STATUS check gates the expensive sync — a folder whose server
  // UIDNEXT, message count, and unseen count all match the cache is skipped, so reopening an
  // already-current folder does not open an IMAP connection. Returns true when a sync ran.
  async syncFolderOnDemand(account: EmailAccountRow, folder: string): Promise<boolean> {
    // Defence in depth: the routes dispatch native accounts to their provider first, and this refuses
    // rather than opening an IMAP session for one — the fallback a cutover exists to prevent.
    if (account.mail_transport === 'microsoft_graph' || account.mail_transport === 'gmail_api') {
      throw new Error(`This account reads mail through ${account.mail_transport}; its provider sync refreshes folders`);
    }
    const key = `${account.id}:${folder}`;
    const existing = this.folderSyncInflights.get(key);
    if (existing) return existing.then(() => true);
    const promise = this._runOnDemandFolderSync(account, folder, key);
    this.folderSyncInflights.set(key, promise);
    try { return await promise; } finally { this.folderSyncInflights.delete(key); }
  }

  async _runOnDemandFolderSync(account: EmailAccountRow, folder: string, key: string): Promise<boolean> {
    if (this.onDemandSyncing.has(key)) return false;
    this.onDemandSyncing.add(key);
    let synced = false;
    try {
      const needsSync = await this._folderNeedsSync(account, folder).catch(() => true);
      if (!needsSync) {
        this.broadcast({ type: 'folder_unchanged', accountId: account.id, folder }, account.user_id);
        return false;
      }
      await withFreshClient(account, async (client) => {
        await this.syncMessages(account, client, folder, 100, false, true);
      });
      synced = true;
      this.broadcast({ type: 'sync_complete', accountId: account.id }, account.user_id);
      return true;
    } catch (caught) {
      const err = toAppError(caught);
      console.error(`On-demand sync error ${logAccount(account)}/${folder}:`, err.message);
      this.broadcast({ type: 'folder_sync_failed', accountId: account.id, folder, error: err.message }, account.user_id);
      return synced;
    } finally {
      this.onDemandSyncing.delete(key);
    }
  }

  // Decide whether a folder's cache is stale by comparing server STATUS against stored counts.
  // Falls back to "needs sync" when STATUS is unsupported or fails — a false positive only
  // triggers one no-op sync, a false negative would leave stale mail undetected until reconnect.
  async _folderNeedsSync(account: EmailAccountRow, folder: string): Promise<boolean> {
    const cached = await query<{ uid_next: number | null; total_count: number | null; unread_count: number | null }>(
      'SELECT uid_next, total_count, unread_count FROM folders WHERE account_id = $1 AND path = $2',
      [account.id, folder]
    );
    const row = cached.rows[0];
    if (!row) return true;
    const cachedUidNext = row.uid_next != null ? Number(row.uid_next) : null;
    const cachedTotal = row.total_count != null ? Number(row.total_count) : null;
    const cachedUnseen = row.unread_count != null ? Number(row.unread_count) : null;
    if (cachedUidNext == null && cachedTotal == null) return true;

    const status = await this._fetchFolderStatus(account, folder);
    if (!status) return true;

    const { uidNextChanged, totalChanged, unseenChanged } = this.evaluateFolderStatusChange({
      cachedUidNext, cachedTotal, cachedUnseen,
      serverUidNext: status.uidNext ?? null, serverMessages: status.messages ?? null, serverUnseen: status.unseen ?? null,
    });
    return uidNextChanged || totalChanged || unseenChanged;
  }

  // Fetch STATUS for a folder on a fresh connection. Returns null when the server does not
  // support STATUS or the command fails — callers treat null as "assume stale, sync to be safe".
  async _fetchFolderStatus(account: EmailAccountRow, folder: string): Promise<{ uidNext?: number; messages?: number; unseen?: number } | null> {
    return withFreshClient(account, async (client) => {
      const status = await client.status(folder, { uidNext: true, messages: true, unseen: true });
      return {
        uidNext: status.uidNext != null ? Number(status.uidNext) : undefined,
        messages: status.messages != null ? Number(status.messages) : undefined,
        unseen: status.unseen != null ? Number(status.unseen) : undefined,
      };
    }).catch((caught: unknown) => {
      const err = toAppError(caught);
      console.warn(`STATUS ${folder} failed for ${logAccount(account)}: ${err.message} — assuming folder needs sync`);
      return null;
    });
  }

  // Called when a user changes their sync interval preference — replaces running
  // intervals for all their active accounts without disconnecting.
  async updateSyncIntervalForUser(userId: string, newMs: number) {
    this.userSyncIntervalMs.set(userId, newMs);
    const result = await query<EmailAccountRow>(
      `SELECT * FROM email_accounts WHERE user_id = $1 AND enabled = true AND protocol = 'imap' AND ${IMAP_TRANSPORT_GUARD}`,
      [userId]
    );
    for (const acc of result.rows) {
      if (this.syncIntervals.has(acc.id)) {
        clearTimeout(this.syncIntervals.get(acc.id));
        this.syncIntervals.delete(acc.id);
        this._startSyncInterval(acc, newMs);
      }
    }
  }

  // Called when a user changes their folder-structure sync preference. Purely a
  // map update — the folder sync piggybacks on _syncTick behind a time gate, so
  // there are no timers to re-arm. 0 disables the periodic folder sync.
  updateFolderSyncIntervalForUser(userId: string, newMs: number) {
    this.userFolderSyncIntervalMs.set(userId, newMs);
  }

  async syncFolders(account: EmailAccountRow, client: ImapClient) {
    try {
      const mailboxes = await client.list();
      const listedPaths = new Set<string>();
      for (const mb of mailboxes) {
        listedPaths.add(mb.path);
        // \Noselect (e.g. Gmail's "[Gmail]" parent) and \NonExistent mailboxes cannot be
        // SELECTed. Persist that so role resolvers never route to them and the folder-mapping
        // UI can hide them — see migration 0047 and mailUtils.mappedFolderUsable.
        const noSelect = !!(mb.flags && (mb.flags.has('\\Noselect') || mb.flags.has('\\NonExistent')));
        await query(`
          INSERT INTO folders (account_id, path, name, delimiter, special_use, no_select)
          VALUES ($1, $2, $3, $4, $5, $6)
          ON CONFLICT (account_id, path) DO UPDATE
          SET name = $3, special_use = $5, no_select = $6, updated_at = NOW()
        `, [account.id, mb.path, mb.name, mb.delimiter, mb.specialUse || null, noSelect]);
      }
      // Many IMAP servers omit INBOX from LIST responses (it is implicit per RFC 3501).
      // Without a row in folders, subfolders like INBOX/Work have no parent in the map
      // and fall to the sidebar root instead of nesting correctly.
      if (!listedPaths.has('INBOX')) {
        listedPaths.add('INBOX');
        const delimiter = mailboxes[0]?.delimiter || '/';
        await query(`
          INSERT INTO folders (account_id, path, name, delimiter, special_use)
          VALUES ($1, 'INBOX', 'INBOX', $2, NULL)
          ON CONFLICT (account_id, path) DO NOTHING
        `, [account.id, delimiter]);
      }
      // Refresh the server STATUS watermark (UIDNEXT) for folders we already cache. A change
      // in UIDNEXT since our last visit means new mail arrived and the folder should be
      // queued for a metadata sync even though INBOX is the only IDLE-monitored mailbox.
      if (typeof this._refreshFolderStatuses === 'function') {
        await this._refreshFolderStatuses(account, client, listedPaths);
      }
      // Prune rows for folders that no longer exist on the server (renamed or
      // deleted by another client, or left behind by a pre-fix subtree rename).
      // Without this, ghost folders duplicate the sidebar tree and every sync
      // tick keeps trying — and failing — to open their stale paths.
      // Guarded on a non-empty LIST so a pathological empty response can't
      // wipe the account's folder tree.
      if (mailboxes.length > 0) {
        const pruned = await query(
          `DELETE FROM folders
           WHERE account_id = $1 AND path != 'INBOX' AND NOT (path = ANY($2))
           RETURNING path`,
          [account.id, mailboxes.map(mb => mb.path)]
        );
        // Drop the cached messages too, on the same evidence that removed the folder.
        // This comment used to claim orphaned rows "stop syncing once their folder row is
        // gone"; they do not. reconcileDeletes derives its folder list from message rows, so
        // stranded rows kept it opening a mailbox the server had deleted, and because that
        // open always failed it could never learn the messages were gone and clean them up.
        // The rows kept the error alive and the error protected the rows.
        if (pruned.rows.length) {
          const paths = pruned.rows.map(r => r.path);
          const dropped = await query(
            'DELETE FROM messages WHERE account_id = $1 AND folder = ANY($2)',
            [account.id, paths]
          );
          console.log(`Folder sync for ${logAccount(account)}: dropped ${paths.length} folder(s) no longer on the server (${paths.join(', ')}) and ${dropped.rowCount} cached message(s)`);
        }
      }
      await query('UPDATE email_accounts SET last_folder_sync = NOW() WHERE id = $1 AND user_id = $2', [account.id, account.user_id]);
    } catch (caught) {
      const err = toAppError(caught);
      console.error(`Folder sync error for ${logAccount(account)}:`, err.message);
      // Callers publish completion only after folder metadata and its timestamp
      // are durable; their existing error boundaries keep background sync alive.
      throw caught;
    }
  }

  // After LIST, refresh the server STATUS watermark for folders we already cache. Stores the
  // UIDNEXT so on-demand opens can detect new mail without a SELECT, and queues folders whose
  // UIDNEXT advanced for a metadata sync. Bounded and non-fatal: a STATUS failure for one
  // folder does not block the others.
  //
  // IMPORTANT: `uid_next` in the DB is the watermark of the LAST COMPLETED SYNC, not the last
  // observed STATUS. We deliberately do NOT write `uid_next` here — doing so would let a later
  // _folderNeedsSync() compare the server against the just-updated DB, see them match, and skip
  // the very fetch this change is asking for. `uid_next` is updated only after syncMessages()
  // succeeds (via mailbox.uidNext), so the next round compares against a post-sync baseline.
  async _refreshFolderStatuses(account: EmailAccountRow, client: ImapClient, listedPaths: Set<string>): Promise<void> {
    if (typeof client.status !== 'function') return;
    let cached: { rows: Array<{ path: string; uid_next: number | null; total_count: number | null; unread_count: number | null }> };
    try {
      cached = await query<{ path: string; uid_next: number | null; total_count: number | null; unread_count: number | null }>(
        'SELECT path, uid_next, total_count, unread_count FROM folders WHERE account_id = $1 AND uid_next IS NOT NULL',
        [account.id]
      );
    } catch { return; }
    const rows = cached.rows.filter(row => listedPaths.has(row.path));
    // Issue the STATUS commands a few at a time instead of one round trip after
    // another for every cached folder. ImapFlow serializes commands on one
    // connection, so this bounds the queue depth rather than the wire order.
    await mapConcurrent(rows, FOLDER_STATUS_CONCURRENCY, async (row) => {
      try {
        const status = await client.status(row.path, { uidNext: true, messages: true, unseen: true });
        const serverUidNext = status.uidNext != null ? Number(status.uidNext) : null;
        const serverMessages = status.messages != null ? Number(status.messages) : null;
        const serverUnseen = status.unseen != null ? Number(status.unseen) : null;
        const prevUidNext = row.uid_next != null ? Number(row.uid_next) : null;
        // Unchanged STATUS: nothing to persist and nothing to queue.
        if (serverUidNext == null || prevUidNext == null || serverUidNext === prevUidNext) return;
        // Do NOT write uid_next here — that would self-cancel the sync below.
        // total/unread can be updated from STATUS since they don't gate the sync decision,
        // but only when they actually differ from what is cached.
        const prevMessages = row.total_count != null ? Number(row.total_count) : null;
        const prevUnseen = row.unread_count != null ? Number(row.unread_count) : null;
        if ((serverMessages != null && serverMessages !== prevMessages) || (serverUnseen != null && serverUnseen !== prevUnseen)) {
          await query(
            'UPDATE folders SET total_count = COALESCE($1, total_count), unread_count = COALESCE($2, unread_count), updated_at = NOW() WHERE account_id = $3 AND path = $4',
            [serverMessages, serverUnseen, account.id, row.path]
          );
        }
        this._pendingFolderSyncs.add(`${account.id}:${row.path}`);
      } catch (caught) {
        const err = toAppError(caught);
        console.warn(`STATUS ${row.path} failed for ${logAccount(account)}: ${err.message}`);
      }
    });
  }

  // Synchronization is metadata-first. Body warming belongs to the bounded
  // visible-folder path shared with Gmail/Graph, not to historical backfill.
  // The explicit prefetchBody argument remains for callers that actually need
  // body data during ingestion; ordinary sync call sites keep it false.
  async syncMessages(account: EmailAccountRow, client: ImapClient, folder = 'INBOX', limit = 50, prefetchBody = false, noBodyParts = false) {
    const provider = providerProfile(account);

    try {
      const lock = await client.getMailboxLock(folder);
      try {
        const mailbox = client.mailbox;
        if (!mailbox || mailbox.exists === 0) {
          if (mailbox) await stampLastSync(account.id);
          return { insertedCount: 0, broadcastedNewMessages: false };
        }

        // UIDVALIDITY check — detects server-side mailbox rebuilds (migration, restore).
        // If UIDVALIDITY changed, all stored UIDs for this folder are invalid; purge them
        // and let backfill re-populate from the new UID epoch.
        const currentValidity = mailbox.uidValidity ? Number(mailbox.uidValidity) : null;
        // CONDSTORE HIGHESTMODSEQ read at SELECT time (M). ImapFlow auto-enables CONDSTORE on
        // connect, so this is populated on any server that supports it and null otherwise —
        // in which case delta sync transparently falls back to the full UID/sequence phases.
        // Kept as a BigInt (or null); never coerced to a JS Number (modseq can exceed 2^53).
        const serverModseq = mailbox.highestModseq ?? null;
        let storedModseq: string | number | bigint | null = null;        // decimal string from the DB, or null (no baseline yet)
        let uidValidityChanged = false; // true resets the modseq baseline (epoch changed)
        if (currentValidity) {
          const foldRow = await query<{ uid_validity?: unknown; highest_modseq?: string | number | bigint | null }>(
            'SELECT uid_validity, highest_modseq FROM folders WHERE account_id = $1 AND path = $2',
            [account.id, folder]
          );
          const storedValidity = foldRow.rows[0]?.uid_validity ? Number(foldRow.rows[0].uid_validity) : null;
          storedModseq = foldRow.rows[0]?.highest_modseq ?? null;
          if (storedValidity !== null && storedValidity !== currentValidity) {
            uidValidityChanged = true;
            recordSyncSignal('uidvalidity_change', { accountId: account.id });
            console.warn(`UIDVALIDITY changed for ${logAccount(account)}/${folder}: ${storedValidity} → ${currentValidity}. Purging stale messages and re-backfilling.`);
            const purged = await query('DELETE FROM messages WHERE account_id = $1 AND folder = $2', [account.id, folder]);
            // The stored modseq belongs to the OLD UIDVALIDITY epoch and is no longer
            // comparable — clear it so the next sync re-seeds cleanly from the new epoch.
            await query('UPDATE folders SET highest_modseq = NULL WHERE account_id = $1 AND path = $2', [account.id, folder]);
            storedModseq = null;
            // A UIDVALIDITY purge drops every row for this folder — including any GTD thread's copy
            // here — so refresh GTD section data like the other sync-delete paths. Backfill re-populates
            // below; the emit just avoids a stale gap. See emitSectionsChanged.
            await emitSectionsChanged(this.pluginFacade, account, purged.rowCount ?? 0);
            // A purge empties the folder even if the epoch key is unchanged or was
            // unknown, so any completion marker for it no longer describes reality.
            await clearBackfillMarkers(account.id, folder);
            // Route through the per-host backfill cap: a provider-side mailbox rebuild
            // can reset UIDVALIDITY across many accounts/folders at once.
            this._queueFolderBackfill(account, folder);
          }
        }

        // mailbox.unseen from IMAP SELECT is the sequence number of the first unseen
        // message, NOT the count of unread messages.  Compute the real count from the
        // messages table instead — accurate post-backfill and never inflated.
        const { rows: [ucRow] } = await query<{ n: string | number | null }>(
          `SELECT COUNT(*) FILTER (WHERE is_read = false) AS n FROM messages WHERE account_id = $1 AND folder = $2`,
          [account.id, folder]
        );
        const dbUnreadCount = Number(ucRow.n || 0);
        const mailboxUidNext = mailbox.uidNext != null ? Number(mailbox.uidNext) : null;
        await query(`
          INSERT INTO folders (account_id, path, name, total_count, unread_count, uid_validity, uid_next)
          VALUES ($1, $2, $2, $3, $4, $5, $6)
          ON CONFLICT (account_id, path) DO UPDATE
          SET total_count = $3, unread_count = $4, uid_validity = COALESCE($5, folders.uid_validity), uid_next = COALESCE($6, folders.uid_next), updated_at = NOW()
        `, [account.id, folder, mailbox.exists, dbUnreadCount, currentValidity, mailboxUidNext]);

        // Omit body parts for providers that throttle BODY[] fetches, and when
        // noBodyParts is set. Envelope/flags/uid/bodyStructure always fetched.
        let fetchQuery = providerFetchQuery(account, {
          uid: true, flags: true, envelope: true,
          bodyStructure: true,
          size: true,
          internalDate: true,
          headers: true,
        }, providerCapabilitiesFromClient(client));
        if (prefetchBody && provider.fetchBody && !noBodyParts) {
          fetchQuery.bodyParts = BODY_PREFETCH_PARTS;
        }

        // Highest UID we already have in DB for this account/folder — used as the
        // watermark for Phase 1 new-message detection.
        const { rows: [{ max_uid }] } = await query(
          'SELECT COALESCE(MAX(uid), 0) as max_uid FROM messages WHERE account_id = $1 AND folder = $2',
          [account.id, folder]
        );
        const maxKnownUid = Number(max_uid);
        // A local UID at or above the mailbox's UIDNEXT cannot belong to the
        // current UIDVALIDITY epoch (RFC 9051), but that is only an observation:
        // a concurrent arrival from another connection can legitimately explain
        // it, and deleting the folder would also delete that arrival and its
        // pending flag intents. Never purge on it. Treat the cache as
        // untrustworthy for the watermark instead: force the full recent scan
        // (which catches new arrivals by sequence, not by the stale watermark)
        // and hand the historical gap to one background backfill. Rows the
        // server no longer has are removed by the ordinary reconcile.
        if (mailboxUidNext != null && maxKnownUid >= mailboxUidNext) {
          console.warn(`Local UID watermark ${maxKnownUid} is at or above server UIDNEXT ${mailboxUidNext} for ${logAccount(account)}/${folder} — possible stale UIDVALIDITY epoch. Keeping rows, forcing a full recent scan and scheduling backfill.`);
          recordSyncSignal('uid_watermark_above_uidnext', { accountId: account.id });
          uidValidityChanged = true;
          // Durable: the queued backfill may find an already-running one, or
          // reconcile may remove the stale rows before it runs. Until a run has
          // compared the server UID set, completion stays blocked.
          await requireUidEpochRecheck(account.id, folder);
          this._bumpFolderRecoveryGeneration(`${account.id}:${folder}`);
          this._queueFolderBackfill(account, folder, { once: true, force: true });
        }

        const manager = this;
        let newMessages: IngestUnreadMessage[] = [];
        let insertedCount = 0;
        let broadcastedNewMessages = false;

        // Inbox-ingest facts core hands to plugins after this batch (via the `inboxIngest` hook):
        //   • newInboxIds — the id of every row this sync newly inserts into INBOX, read or unread.
        //     Kept separate from `newMessages` (which is unread-only for notifications) because an
        //     inbound reply already \Seen on another device must still let a plugin re-evaluate its
        //     thread (e.g. clear a GTD Watch/Delegated label).
        //   • ingestDeletedIds — only the ids the block-list / inbox rules genuinely DELETED
        //     (expunged / dropped) from INBOX, so a plugin can exclude them; a rule-MOVED reply is
        //     intentionally kept — its thread still needs re-evaluating even though it was filed
        //     elsewhere.
        // `wantsInboxIngest` gates all of this on there being an active inbox-ingest plugin for
        // THIS account (GTD's handler is active only when gtd_enabled), so a mailbox with no such
        // plugin collects nothing and issues no extra queries — identical to the pre-plugin gate.
        const wantsInboxIngest = folder === 'INBOX' && await pluginRegistry.hasActiveAsync('inboxIngest', { account });
        const newInboxIds: string[] = [];
        const ingestDeletedIds = new Set();

        // A fetched (account, folder, UID) is always a physical copy. Message-ID is logical
        // identity only and is resolved by Conversation Engine persistence after this insert.

        // Ingest one FETCH page: parse/prepare every message first (thread ids and
        // categories are resolved once for the page), persist the page in ONE
        // transaction, then run the per-message follow-ups. Conversation projection
        // stays outside the page transaction because persistConversationCopyForRow
        // opens its own serializable transaction.
        const ingestPage = async (page: RawMessageInput[]): Promise<void> => {
          if (!page.length) return;
          const { prepared } = await prepareIngestPage(account, folder, page, {
            withBody: Boolean(prefetchBody && provider.fetchBody),
          });
          if (!prepared.length) return;
          const outcomes = await ingestPreparedMessages(account, folder, prepared);
          for (const outcome of outcomes) {
            const row = outcome.row;
            if (!row) {
              if (outcome.error) console.error('Message sync parse error:', toAppError(outcome.error).message);
              continue;
            }
            const parsed = outcome.prepared.parsed;
            // Own transaction, deliberately after the page committed.
            await persistConversationCopyForRow(row.id, account, outcome.prepared.msg);
            await persistInboundCalendarInvitationFromMessage({ client, message: outcome.prepared.msg, messageId: row.id })
              .catch(error => console.warn('Inbound calendar invitation persistence failed: ' + error.message));
            if (row.is_new) {
              insertedCount++;
              // Inbox-ingest candidate: any newly-inserted INBOX row, read OR unread (read state
              // is not a gate here — the plugin decides). The unread-only push below still drives
              // notifications. Gated on wantsInboxIngest so a mailbox with no ingest plugin builds
              // nothing extra.
              if (wantsInboxIngest) {
                newInboxIds.push(row.id);
              }
              if (outcome.prepared.unread) {
                newMessages.push({ ...outcome.prepared.unread, id: row.id });
              }
              // Antispam auto-classification (hybrid rules + per-user Naive Bayes).
              // Fire-and-forget: never blocks the sync loop; failures only log.
              // Backfill defers the auto-move (deferAutoMove) so a reindex of a
              // whole mailbox cannot fan out dozens of concurrent IMAP moves.
              // Bare-`{}` unit-test contexts do not carry the manager method.
              if (typeof manager.classifySpamForIngest === 'function') {
                void manager.classifySpamForIngest(row.id, {
                  deferAutoMove: false,
                  headers: parsed.parsedHeaders ?? null,
                });
              }
            }
          }
        };

        // Fetch strategy. The UID-watermark phase below catches new mail only when the local
        // cache already has a UID; maxKnownUid=0 skips it entirely. In a nonempty server mailbox,
        // planModseqSync therefore treats that empty cache as incomplete and forces the bounded
        // metadata-capable full scan through fetchQuery/processMsg, regardless of the modseq.
        const plan = planModseqSync({
          storedModseq,
          serverModseq,
          uidValidityChanged,
          maxKnownUid,
          serverExists: mailbox.exists,
        });

        // ── New-mail phase — UID-watermark safety net for a populated local cache. Fetches only
        // UIDs above the highest we already have, bounded to NEW_MAIL_FETCH_LIMIT UIDs per tick so
        // a long absence or a huge UID gap cannot turn one tick into an unbounded FETCH. The rest
        // is caught up on later ticks as the watermark advances, or by backfill. When no local UID
        // exists, the full plan above owns metadata ingestion instead.
        if (maxKnownUid > 0) {
          const pageStart = maxKnownUid + 1;
          // `*` is the highest UID, not a count, and UID holes are normal: derive the page
          // end from UIDNEXT when the server reported it. A stale mailbox view only
          // under-estimates it, and the next tick (or an IDLE-triggered sync) retries.
          const highestUid = mailboxUidNext != null ? mailboxUidNext - 1 : null;
          const pageEnd = Math.max(pageStart, highestUid == null
            ? pageStart + NEW_MAIL_FETCH_LIMIT - 1
            : Math.min(highestUid, pageStart + NEW_MAIL_FETCH_LIMIT - 1));
          try {
            const page: RawMessageInput[] = [];
            for await (const msg of client.fetch(`${pageStart}:${pageEnd}`, fetchQuery, { uid: true })) page.push(msg);
            if (!page.length && highestUid != null && highestUid > pageEnd) {
              // The whole page sat inside a UID hole (a long run of deleted mail). Fetch the
              // newest page instead so a hole can never stall new-mail sync forever.
              const newestStart = Math.max(pageStart, highestUid - NEW_MAIL_FETCH_LIMIT + 1);
              for await (const msg of client.fetch(`${newestStart}:${highestUid}`, fetchQuery, { uid: true })) page.push(msg);
            }
            await ingestPage(page);
          } catch (err) {
            if (!extractImapError(err).toLowerCase().includes('invalid messageset')) throw err;
            // UID range became stale due to concurrent expunge between SELECT and FETCH.
            // Non-fatal — next sync will catch up.
            console.warn(`New-mail sync skipped for ${logAccount(account)}/${folder}: stale UID range after concurrent expunge`);
          }
        }

        await flushNewMessages();
        async function flushNewMessages() {
        if (newMessages.length > 0) {
          // mutedIds: messages that had a mark_read rule applied and stayed in INBOX.
          // Push and client-side sound/toast are skipped for these so mark_read rules
          // don't still alert the user about mail they chose to auto-silence.
          let mutedIds = new Set();
          if (folder === 'INBOX') {
            // Snapshot the unread candidates before the block-list / rules run, so the ingest
            // re-eval below can exclude any they move out of INBOX. Only needed with an ingest plugin.
            const unreadBeforeRules = wantsInboxIngest ? newMessages.map(m => m.id) : null;
            const rulesAccount = account.id && account.user_id
              ? { ...account, id: account.id, user_id: account.user_id }
              : null;
            try {
              newMessages = rulesAccount ? await applyBlockList(newMessages, rulesAccount, manager) : newMessages;
            } catch (caught) {
              const err = toAppError(caught);
              console.error('blockList error:', err.message);
            }
            try {
              const rulesResult = rulesAccount ? await applyInboxRules(newMessages, rulesAccount, manager) : null;
              if (rulesResult) {
                newMessages = rulesResult.remaining;
                mutedIds = rulesResult.mutedIds;
              }
            } catch (caught) {
              const err = toAppError(caught);
              console.error('inboxRules error:', err.message);
            }
            // Any unread candidate no longer in `newMessages` was moved out of / deleted from
            // INBOX by the block-list or a rule. Only genuinely-DELETED ones are excluded from
            // the ingest re-eval: a rule that merely MOVED an inbound reply (its row still lives,
            // in another folder) must still let the plugin re-evaluate the thread so a self-reply's
            // Watch/Delegated label clears. Distinguish the two by a single is_deleted probe over
            // the removed ids — a moved row survives (is_deleted = false), a deleted one does not.
            if (unreadBeforeRules) {
              const survivingIds = new Set(newMessages.map(m => m.id));
              const removedIds = unreadBeforeRules.filter(id => !survivingIds.has(id));
              if (removedIds.length) {
                const alive = await query<{ id: string }>(
                  'SELECT id FROM messages WHERE id = ANY($1::uuid[]) AND is_deleted = false',
                  [removedIds]
                );
                const aliveIds = new Set(alive.rows.map(r => r.id));
                for (const id of removedIds) {
                  if (!aliveIds.has(id)) ingestDeletedIds.add(id);
                }
              }
            }
          }
          // alertMessages: remaining messages not silenced by a mark_read rule.
          const alertMessages = newMessages.filter(m => !mutedIds.has(m.id));
          const alertCount = alertMessages.length;
          if (folder === 'INBOX' && alertCount > 0) {
            // Gmail-style preview: the sync is metadata-only, so fresh rows have no
            // snippet yet; hydrate the few alert candidates before broadcasting.
            await hydrateAlertSnippets(client, folder, account, alertMessages);
          }
          if (newMessages.length > 0) manager.broadcast({
            type: 'new_messages', accountId: account.id,
            folder, messages: newMessages.slice(-5), count: newMessages.length,
            alertMessages: alertMessages.slice(-5), alertCount,
          }, account.user_id);
          if (newMessages.length > 0) broadcastedNewMessages = true;
          // Canonical new-mail notification event — INBOX only, alert-eligible messages
          // only. Non-inbox folder syncs (Archive, Spam, on-demand) can surface old or
          // filtered messages; notifying for them or for mark_read-silenced messages
          // would be misleading. ONE event fans out to every channel (browser Web Push,
          // native Android push); no channel detects new mail on its own.
          // Fire-and-forget: push errors are non-fatal.
          if (folder === 'INBOX' && alertMessages.length > 0) {
            const latest = alertMessages[alertMessages.length - 1];
            const dispatch = (unreadCount?: number) => dispatchMailNotification(buildMailNotificationEvent({
              userId: account.user_id,
              message: latest,
              alertCount,
              ...(unreadCount != null ? { unreadCount } : {}),
            })).catch(err => console.warn('Push notification error:', err.message));
            // Try to include the total unread count for the home screen badge.
            // If the query fails for any reason, dispatch without it so
            // notifications are never silently dropped.
            query<{ total: number }>(
              `SELECT COUNT(*)::int AS total FROM messages m
               JOIN email_accounts a ON a.id = m.account_id
               WHERE a.user_id = $1 AND a.enabled = true AND m.folder = 'INBOX' AND m.is_read = false AND m.is_deleted = false`,
              [account.user_id]
            ).then(r => dispatch(r.rows[0]?.total ?? 0))
              .catch(() => dispatch());
          }
          // Visible-folder warming is shared by all transports.

          // Auto-learn senders from new inbound mail (fire-and-forget).
          // Only runs for INBOX; skips bulk and robot senders.
          if (folder === 'INBOX') {
            const inboundSenders = newMessages.filter(m =>
              m.fromEmail &&
              (m.isBulk !== true) &&
              !/^(noreply|no-reply|donotreply|mailer-daemon|notifications?|bounce[^@]*)@/i.test(m.fromEmail)
            );
            if (inboundSenders.length) {
              setImmediate(() => {
                manager.upsertAutoContacts(account.user_id, inboundSenders)
                  .catch(err => console.warn(`Auto-contact error for ${logAccount(account)}:`, err.message));
              });
            }
          }
        }

          newMessages = [];
        }

        // ── Flag/metadata-change scan — the expensive part, gated by modseq. Covers changes to
        // EXISTING messages (read/star on another device), which the UID phase above cannot see.
        // Bounded by FLAG_SCAN_TIMEOUT_MS: if a throttled connection makes it crawl, we DEFER it
        // (flagScanComplete=false) and skip advancing the watermark, so it retries next tick with
        // nothing lost — rather than burning the whole-sync budget and forcing a reconnect.
        let flagScanComplete = true;
        if (plan === 'delta' && storedModseq != null) {
          const baseModseq = storedModseq;
          // Flag-only scan. The only thing that changes on an EXISTING message is its flags
          // (read/star) — new mail is the UID phase's job — so fetch just uid+flags over a recent
          // UID window and bulk-apply. Deliberately lightweight: iCloud advertises CONDSTORE (so
          // we land here) but IGNORES changedSince and returns the WHOLE window; with uid+flags
          // that is a cheap fetch + one bulk UPDATE (~a second) instead of thousands of full-
          // envelope fetches and upserts. changedSince still trims the set on servers that honor
          // it (PurelyMail, Gmail). A tiny mailbox clamps to 1:* anyway.
          const deltaLow = Math.max(1, maxKnownUid - DELTA_SCAN_UID_WINDOW + 1);
          const deltaStartedAt = Date.now();
          const flagsToUpdate: Array<{ uid: number; isRead: boolean; isStarred: boolean }> = [];
          try {
            const scan = (async () => {
              for await (const msg of client.fetch(`${deltaLow}:*`, { uid: true, flags: true }, { uid: true, changedSince: BigInt(baseModseq) })) {
                flagsToUpdate.push({ uid: msg.uid, isRead: msg.flags?.has('\\Seen') ?? false, isStarred: msg.flags?.has('\\Flagged') ?? false });
              }
            })();
            // If the timeout wins the race, the fetch keeps running until ImapFlow's commandTimeout
            // aborts it — swallow that late rejection so it isn't an unhandled rejection.
            scan.catch(() => {});
            const outcome = await Promise.race([
              scan,
              new Promise(res => setTimeout(() => res(FLAG_SCAN_TIMED_OUT), FLAG_SCAN_TIMEOUT_MS)),
            ]);
            if (outcome === FLAG_SCAN_TIMED_OUT) {
              flagScanComplete = false;
              console.warn(`Delta flag scan deferred for ${logAccount(account)}/${folder}: over ${FLAG_SCAN_TIMEOUT_MS}ms (provider throttling) — retrying next tick`);
            }
          } catch (err) {
            if (!extractImapError(err).toLowerCase().includes('invalid messageset')) throw err;
            // Range became stale mid-scan — defer the watermark so the next sync retries.
            flagScanComplete = false;
            console.warn(`Delta flag scan skipped for ${logAccount(account)}/${folder}: stale range after concurrent expunge`);
          }
          // Apply ONLY on a complete scan: a deferred scan's list is still being mutated by the
          // abandoned background fetch (reading it would race) and its watermark isn't advanced,
          // so the next tick redoes it. A flag change has no new_messages event of its own, so a
          // flags_synced nudge lets a read-elsewhere reflect live instead of staying stale.
          if (flagScanComplete) {
            const changed = await this._applyFlagUpdates(account, folder, flagsToUpdate);
            logger.debug(`Delta flag scan OK for ${logAccount(account)}/${folder}: ${flagsToUpdate.length} fetched, ${changed} changed in ${Date.now() - deltaStartedAt}ms (uid>=${deltaLow}), modseq ${storedModseq}->${serverModseq}`);
            if (changed > 0) {
              this.broadcast({ type: 'flags_synced', accountId: account.id }, account.user_id);
              // Externally-changed flags on a GTD-designated folder's rows now flow through this new
              // delta path (per-folder flag deltas). A read/star flip on a label-folder OR INBOX copy
              // is GTD-relevant, so refresh GTD section data like the other mutation paths rather than waiting
              // for the next tick. Gated: inert for non-GTD accounts. See emitSectionsChanged.
              await emitSectionsChanged(this.pluginFacade, account, changed);
            }
          }
        } else if (plan === 'full') {
          // A missing/invalid modseq baseline or an incomplete local cache requires a recent
          // sequence scan with full metadata. Re-read exists from the live connection — ImapFlow
          // may have decremented it if an EXPUNGE arrived during the UID phase, making a range
          // captured at SELECT time stale. The watermark is seeded below so subsequent syncs can
          // go delta once the local cache has a UID. Bounded to the most recent `limit` messages —
          // older un-cached messages in a large folder are backfill's job, not this scan's; backfill
          // runs on connect/reconnect/reindex and its dbCount-vs-serverTotal check re-detects the gap.
          const liveExists = openMailbox(client)?.exists ?? 0;
          const phase2Range = liveExists > limit
            ? `${liveExists - limit + 1}:${liveExists}` : '1:*';
          try {
            const scan = (async () => {
              const page: RawMessageInput[] = [];
              for await (const msg of client.fetch(phase2Range, fetchQuery)) page.push(msg);
              await ingestPage(page);
            })();
            scan.catch(() => {}); // see the delta branch — swallow a post-timeout late rejection
            const outcome = await Promise.race([
              scan,
              new Promise(res => setTimeout(() => res(FLAG_SCAN_TIMED_OUT), FLAG_SCAN_TIMEOUT_MS)),
            ]);
            if (outcome === FLAG_SCAN_TIMED_OUT) {
              flagScanComplete = false;
              console.warn(`Sequence flag scan deferred for ${logAccount(account)}/${folder}: over ${FLAG_SCAN_TIMEOUT_MS}ms (provider throttling) — retrying next tick`);
            }
          } catch (err) {
            if (!extractImapError(err).toLowerCase().includes('invalid messageset')) throw err;
            // Sequence range became stale mid-scan — defer the watermark; next sync retries.
            flagScanComplete = false;
            console.warn(`Message sync sequence scan skipped for ${logAccount(account)}/${folder}: stale sequence range after concurrent expunge`);
          }
        }
        // plan === 'unchanged': modseq confirms no flag/new changes so the flag scan is skipped;
        // the UID new-mail phase above still ran as the safety net.

        // Advance the CONDSTORE watermark ONLY after a COMPLETE flag scan (not deferred by the
        // timeout, not aborted mid-range), storing the value read at SELECT time (M). Mail arriving
        // mid-scan has modseq > M and is re-caught next tick — over-fetching is harmless, but
        // advancing past an incomplete scan would drop those flag changes. Skipped when nothing
        // changed (already equal) and on a UIDVALIDITY reset (reseed from the new epoch instead).
        if (serverModseq != null && !uidValidityChanged && plan !== 'unchanged' && flagScanComplete) {
          await query(
            'UPDATE folders SET highest_modseq = $1 WHERE account_id = $2 AND path = $3',
            [serverModseq.toString(), account.id, folder]
          );
        }

        await flushNewMessages();

        // Inbox-ingest: hand the newly-arrived INBOX rows to any active ingest plugin so it can
        // re-evaluate the affected threads, independent of the unread notification path above —
        // an inbound reply that arrived already \Seen (read on another device) never enters
        // `newMessages`, so the plugin sees it via the read-inclusive candidate set. Runs even
        // when `newMessages` is empty (all arrivals were already read). `ingestDeletedIds` lets
        // the plugin drop rows the block-list / rules deleted. The hook swallows per-plugin
        // errors, so a plugin can never break the sync batch. Only fires when there is something
        // to hand off and an ingest plugin is active (wantsInboxIngest).
        if (wantsInboxIngest && newInboxIds.length > 0) {
          await pluginRegistry.runHook('inboxIngest', {
            mgr: this.pluginFacade, account, newInboxIds, deletedIds: ingestDeletedIds,
          });
        }
        // Reconcile the cached unread badge from actual rows now that this pass's inserts, flag
        // updates, and any INBOX rule/block-list moves have all landed. The provisional
        // unread_count written before the fetch (the folders upsert above) predates them, so
        // without this an on-demand folder (e.g. Junk/Spam, which has no follow-up tick) keeps
        // showing the pre-sync count until it is opened again. Mirrors the recompute that backfill
        // and reconcileDeletes already run; total_count keeps the server EXISTS value set above.
        await query(
          `UPDATE folders
           SET unread_count = (SELECT COUNT(*) FILTER (WHERE m.is_read = false)
                               FROM messages m WHERE m.account_id = $1 AND m.folder = $2)
           WHERE account_id = $1 AND path = $2`,
          [account.id, folder]
        );
        await stampLastSync(account.id);
        return { insertedCount, broadcastedNewMessages };
      } finally {
        lock.release();
      }
    } catch (err) {
      console.error(`Message sync error for ${logAccount(account)}/${folder}:`, extractImapError(err));
      throw err;
    }
  }

  // Backfill uses its own dedicated connection — never touches the sync connection or pool.
  //
  // Design:
  //   1. SEARCH ALL → get every UID on the server in one command (stable; UIDs don't change
  //      when messages are deleted, unlike sequence numbers which shift).
  //   2. SELECT uid FROM messages → get UIDs we already have in DB.
  //   3. Diff → fetch only truly missing UIDs, newest-first so recent mail is available
  //      quickly even on a fresh account with tens of thousands of messages.
  //   4. For non-Gmail providers also store body_html/body_text during backfill so
  //      clicking an old email never needs a live IMAP round-trip.
  async backfillMessages(account: EmailAccountRow, folder = 'INBOX', { force = false }: { force?: boolean } = {}): Promise<'complete' | 'failed' | 'already_running'> {
    const manager = this;
    const backfillKey = `${account.id}:${folder}`;
    if (this.backfillRunning.has(backfillKey)) return 'already_running';
    this.backfillRunning.add(backfillKey);

    // Spread into a local copy so per-run mutations (e.g. batchSize reduction on rate-limit)
    // don't permanently modify the shared PROVIDERS singleton for other accounts.
    const cfg = { ...providerProfile(account) };

    // Dedicated connection managed here — completely independent of the shared pool
    // so backfilling never blocks the user from opening emails.
    let bfClient: ImapClient | null = null;
    // Read through a closure so control-flow analysis keeps the nullable type: openBfClient
    // (re)assigns the slot, and a plain outer read would be narrowed to the literal initializer.
    const getBfClient = (): ImapClient | null => bfClient;
    let batchesOnConn = 0;

    const openBfClient = async () => {
      // Always clean up any existing client before creating a new one
      await closeImapClient(bfClient); bfClient = null;
      const row = (await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1', [account.id])).rows[0];
      // Re-check enabled here: a backfill can sit queued behind the per-host semaphore, and
      // the user may disable the account while it waits. disconnectAccount doesn't cancel a
      // queued backfill, so without this a disabled account would still get a fresh connection.
      if (!row || !row.enabled) throw new Error('Account deleted or disabled');
      const fresh = await ensureFreshToken(row);
      const { resolved, policy } = await resolveAccountHost(fresh);
      // if this throws, bfClient stays null (helper closes its own failed socket, #382 IPv4 fallback)
      const newClient = await connectImapClient(fresh, resolved, { policy }, 30000, 'Backfill connect');
      bfClient = newClient;
      batchesOnConn = 0;
    };

    try {
      // DB-only pre-check: if this folder has a stored uid_validity (meaning a
      // previous backfill connected and verified it) and the DB message count is
      // at least as large as the cached folder total, skip opening a connection.
      // syncMessages handles new arrivals via IDLE and the periodic sync interval;
      // backfill is only needed for historical gaps and first-time population.
      // A false skip is self-correcting: the next reconnect or explicit sync will
      // re-evaluate, and syncMessages independently checks UIDVALIDITY changes.
      const folderMeta = await query<{ uid_validity?: number | string | null; total_count?: number | string | null; uid_next?: number | string | null }>(
        'SELECT uid_validity, total_count, uid_next FROM folders WHERE account_id = $1 AND path = $2',
        [account.id, folder]
      );
      const meta = folderMeta.rows[0];
      // A durable recheck requirement (the local UID watermark looked stale at
      // some point) makes this run behave like a forced one, even when the queued
      // forced call was discarded as already_running or reconcile has already
      // removed the rows that triggered it.
      let forceBackfill = force;
      // The token captured here is the requirement this run covers. A newer
      // requirement written after this point has a different token (the insert
      // keeps the first one, but a cleared one is re-created) and is not cleared
      // by this run's UID diff.
      const recheckToken = await readUidEpochRecheck(account.id, folder);
      if (recheckToken) forceBackfill = true;
      // The UIDVALIDITY this run is proving. Every successful completion below
      // records a durable marker for exactly this epoch, so a reconnect in the
      // same epoch never re-walks the folder (and a server rebuild, which changes
      // UIDVALIDITY, does).
      let observedValidity: number | null = meta?.uid_validity ? Number(meta.uid_validity) : null;
      const markComplete = async () => {
        if (!observedValidity) return; // no epoch: a marker would be unverifiable
        await query(
          `INSERT INTO account_maintenance_state (account_id, key, completed_at)
           VALUES ($1, $2, NOW())
           ON CONFLICT (account_id, key) DO UPDATE SET completed_at = NOW()`,
          [account.id, backfillCompleteKey(folder, observedValidity)]
        );
      };
      // A completion marker claims the folder is durably indexed, but a message
      // row and its conversation projection are separate transactions: rows can
      // exist while their projection failed and was recorded in
      // conversation_ingest_failures. Never claim completion over those; the
      // retry worker resolves them and a later backfill re-checks.
      const completeIfProjected = async (): Promise<'complete' | 'failed'> => {
        if (await readUidEpochRecheck(account.id, folder) !== null) {
          console.warn(`Backfill for ${logAccount(account)}/${folder} still needs a UID diff after a stale-watermark observation; completion not recorded`);
          return 'failed';
        }
        if (await hasUnresolvedConversationIngestFailures(account.id, folder)) {
          console.warn(`Backfill for ${logAccount(account)}/${folder} has unresolved conversation projections; completion not recorded`);
          return 'failed';
        }
        await markComplete();
        return 'complete';
      };
      if (observedValidity && !forceBackfill) {
        const marker = await query(
          'SELECT 1 FROM account_maintenance_state WHERE account_id = $1 AND key = $2 AND completed_at IS NOT NULL',
          [account.id, backfillCompleteKey(folder, observedValidity)]
        );
        if (marker.rows.length) {
          // A marker is only evidence while the folder still matches it: a stale
          // UID epoch (local max UID ≥ cached UIDNEXT) or an unresolved
          // projection failure means it must not short-circuit the walk.
          const localMax = await query(
            'SELECT COALESCE(MAX(uid), 0) AS max_uid FROM messages WHERE account_id = $1 AND folder = $2',
            [account.id, folder],
          );
          const cachedUidNext = meta?.uid_next != null ? Number(meta.uid_next) : null;
          const staleEpoch = cachedUidNext != null && Number(localMax.rows[0].max_uid) >= cachedUidNext;
          if (!staleEpoch && !(await hasUnresolvedConversationIngestFailures(account.id, folder))) {
            logger.debug(`Backfill skipped for ${logAccount(account)}/${folder} — completed for UIDVALIDITY ${observedValidity}`);
            return 'complete';
          }
          console.warn(`Backfill marker for ${logAccount(account)}/${folder} is stale: ${staleEpoch ? 'local UID epoch no longer matches the server' : 'unresolved conversation projections remain'}`);
        }
      }
      if (!forceBackfill && meta?.uid_validity && Number(meta.total_count) > 0) {
        const countRow = await query(
          'SELECT COUNT(*) AS n, COALESCE(MAX(uid), 0) AS max_uid FROM messages WHERE account_id = $1 AND folder = $2 AND is_deleted = false',
          [account.id, folder]
        );
        // The cached UIDNEXT is a server invariant: a stored UID at or above it
        // proves the local rows belong to an older UIDVALIDITY epoch. Never let
        // the count shortcut hide that; proceed to the connection, which purges
        // the stale epoch before diffing.
        const cachedUidNext = meta.uid_next != null ? Number(meta.uid_next) : null;
        const staleEpoch = cachedUidNext != null && Number(countRow.rows[0].max_uid) >= cachedUidNext;
        if (!staleEpoch && Number(countRow.rows[0].n) >= Number(meta.total_count)) {
          logger.debug(`Backfill skipped for ${logAccount(account)}/${folder} — DB pre-check: ${countRow.rows[0].n} msgs ≥ cached total ${meta.total_count}`);
          return await completeIfProjected();
        }
      }

      console.log(`Starting backfill for ${logAccount(account)}/${folder} (batch=${cfg.batchSize}, delay=${cfg.batchDelay}ms, fetchBody=${cfg.fetchBody})`);
      await openBfClient();

      // Step 1 — ask the server for every UID in the mailbox.
      // UID SEARCH ALL is a single lightweight command that returns a flat list of
      // integers — no message data transferred, even for 50 000-message mailboxes.
      let serverUids;
      let observedUidNext: number | null = null;
      {
        const bf = getBfClient();
        if (!bf) throw new Error('IMAP backfill client is not connected');
        const lock = await bf.getMailboxLock(folder);
        try {
          const totalExists = openMailbox(bf)?.exists || 0;
          observedUidNext = openMailbox(bf)?.uidNext != null ? Number(openMailbox(bf)?.uidNext) : null;
          if (totalExists === 0) {
            logger.debug(`Backfill ${logAccount(account)}: mailbox empty`);
            observedValidity = openMailbox(bf)?.uidValidity ? Number(openMailbox(bf)?.uidValidity) : observedValidity;
            await query(
              'UPDATE folders SET total_count = 0, unread_count = 0 WHERE account_id = $1 AND path = $2',
              [account.id, folder]
            );
            // The server UID set is empty, so the UID comparison is trivially complete.
            await clearUidEpochRecheck(account.id, folder, recheckToken);
            return await completeIfProjected();
          }
          serverUids = await strictSearchUids(bf, { all: true });

          // UIDVALIDITY check — if this backfill connection sees a different epoch than
          // what is stored, purge stale rows so the diff below re-fetches everything.
          const box = openMailbox(bf);
          const currentValidity = box?.uidValidity ? Number(box.uidValidity) : null;
          if (currentValidity) observedValidity = currentValidity;
          if (currentValidity) {
            const foldRow = await query(
              'SELECT uid_validity FROM folders WHERE account_id = $1 AND path = $2',
              [account.id, folder]
            );
            const storedValidity = foldRow.rows[0]?.uid_validity ? Number(foldRow.rows[0].uid_validity) : null;
            if (storedValidity !== null && storedValidity !== currentValidity) {
              console.warn(`Backfill: UIDVALIDITY changed for ${logAccount(account)}/${folder}: ${storedValidity} → ${currentValidity}. Purging stale messages.`);
              const purged = await query('DELETE FROM messages WHERE account_id = $1 AND folder = $2', [account.id, folder]);
              // Same GTD section-data staleness gap as the syncMessages purge path.
              await emitSectionsChanged(this.pluginFacade, account, purged.rowCount ?? 0);
            }
            // Always keep stored validity current
            await query(
              'UPDATE folders SET uid_validity = $1 WHERE account_id = $2 AND path = $3',
              [currentValidity, account.id, folder]
            );
          }
        } finally {
          lock.release();
        }
      }

      const serverTotal = serverUids.length;

      // Early-exit check using max UID rather than row count.
      // Row-count comparison is unreliable: mailflow retains deleted messages in the DB
      // so dbCount can exceed serverTotal even when new messages have arrived with
      // higher UIDs.  Comparing the highest UID we have against the server's highest
      // UID is correct because IMAP UIDs are monotonically increasing — if our max
      // matches the server's max, there is nothing new to fetch.
      const dbSummaryResult = await query<{ count: string; max_uid: number | string }>(
        'SELECT COUNT(*) as count, COALESCE(MAX(uid), 0) as max_uid FROM messages WHERE account_id = $1 AND folder = $2 AND is_deleted = false',
        [account.id, folder]
      );
      const dbCount = parseInt(dbSummaryResult.rows[0].count);
      const maxDbUid = Number(dbSummaryResult.rows[0].max_uid);
      // serverUids from UID SEARCH ALL are in ascending order per IMAP RFC 3501
      const maxServerUid = serverUids.length > 0 ? serverUids[serverUids.length - 1] : 0;
      // IMAP guarantees every UID is below UIDNEXT. A stored UID at or above it
      // *may* belong to a previous UIDVALIDITY epoch (the stored validity may
      // have been unknown when it changed), but a concurrent arrival can also
      // take that UID after our UIDNEXT observation, and a folder-wide purge
      // would delete that arrival and its pending flag intents. So the
      // observation never authorizes deletion: it only suppresses the count
      // shortcut below so the precise UID diff runs and fetches every missing
      // server UID. Rows the server no longer has are removed by reconcile.
      const possibleStaleEpoch = observedUidNext != null && maxDbUid >= observedUidNext;

      // Both conditions must hold: we have the newest message (max UID matches) AND
      // we have at least as many messages as the server.  Checking only max UID is
      // insufficient — syncMessages always fetches the most-recent N messages, so
      // maxDbUid == maxServerUid even when thousands of older messages are missing.
      if (!forceBackfill && !possibleStaleEpoch && maxServerUid > 0 && maxDbUid >= maxServerUid && dbCount >= serverTotal) {
        console.log(`Backfill already complete for ${logAccount(account)}: maxDbUid=${maxDbUid}, maxServerUid=${maxServerUid}, dbCount=${dbCount}`);
        return await completeIfProjected();
      }

      // Step 2 — load UIDs we already have so we can diff precisely.
      // Even for 47 000 messages this query is fast (uid is indexed) and the
      // resulting Set uses ~4 MB of memory at most.
      // IMPORTANT: node-postgres returns BIGINT columns as strings, but ImapFlow
      // returns UIDs as JavaScript numbers. Convert to Number so the Set.has()
      // comparison works correctly. IMAP UIDs are 32-bit unsigned integers so
      // they are always within JavaScript's safe integer range (< 2^53).
      const existingRows = await query(
        'SELECT uid FROM messages WHERE account_id = $1 AND folder = $2',
        [account.id, folder]
      );
      const existingUids = new Set(existingRows.rows.map(r => Number(r.uid)));

      // Step 3 — compute missing UIDs, newest-first so recent mail is accessible fast.
      const missingUids = serverUids
        .filter((uid: number) => !existingUids.has(uid))
        .sort((a: number, b: number) => b - a);

      if (missingUids.length === 0) {
        console.log(`Backfill ${logAccount(account)}: no missing UIDs (${dbCount} in DB vs ${serverTotal} on server — within tolerance)`);
        // Still reconcile folder counts — they may be stale if a previous backfill was interrupted.
        await query(
          `UPDATE folders
           SET total_count  = (SELECT COUNT(*)                                FROM messages m WHERE m.account_id = $1 AND m.folder = $2),
               unread_count = (SELECT COUNT(*) FILTER (WHERE is_read = false)  FROM messages m WHERE m.account_id = $1 AND m.folder = $2)
           WHERE account_id = $1 AND path = $2`,
          [account.id, folder]
        );
        // The server UID set was compared with the stored UIDs and every one is present.
        await clearUidEpochRecheck(account.id, folder, recheckToken);
        return await completeIfProjected();
      }

      console.log(`Backfill ${logAccount(account)}: ${missingUids.length} missing of ${serverTotal} (${dbCount} already in DB)`);
      this.broadcast({
        type: 'backfill_progress', accountId: account.id,
        synced: dbCount, total: serverTotal,
      }, account.user_id);

      // Step 4 — fetch missing metadata, newest-first. Do not prefetch full
      // historical bodies; foreground reads/visible warming populate the cache.
      const bodyParts: string[] = []; // history is metadata-only; bodies are read/warmed on demand
      let consecutiveErrors = 0;
      let i = 0;
      // Count rows this backfill actually wrote so GTD section data can be
      // refreshed once at completion when the account is gtd_enabled — the tick's fingerprint
      // can't see rows backfill already wrote (before==after). See emitSectionsChanged.
      let backfilledRows = 0;
      let hadMessageErrors = false;
      // Requested UIDs that FETCH omitted but a follow-up search still lists.
      const unfetchedStillPresent = new Set<number>();

      while (i < missingUids.length) {
        // Stop immediately if the account was deleted or fenced for removal while
        // backfilling (a removal purges the mailbox in the background).
        const accountCheck = await query('SELECT id FROM email_accounts WHERE id = $1 AND enabled = true', [account.id]);
        if (!accountCheck.rows.length) {
          console.log(`Backfill stopping — account ${logAccount(account)} was deleted or disabled`);
          return 'failed';
        }

        // Periodically reconnect to keep connections fresh and pick up refreshed OAuth tokens
        if (batchesOnConn >= cfg.batchesPerConn) {
          try { await openBfClient(); }
          catch (reconnErr) {
            console.error(`Backfill reconnect failed for ${logAccount(account)}:`, toAppError(reconnErr).message);
            await new Promise(r => setTimeout(r, cfg.errorDelay));
            continue; // retry same batch after delay
          }
        }

        const batch = missingUids.slice(i, i + cfg.batchSize);
        // Comma-separated UID list — e.g. "1234,5678,9012"
        const uidSet = batch.join(',');

        try {
          const bf = getBfClient();
          if (!bf) throw new Error('IMAP backfill client is not connected');
          const lock = await bf.getMailboxLock(folder);
          try {
            // Third arg { uid: true } issues UID FETCH instead of sequence FETCH.
            // bodyParts omitted for Gmail (empty array) — metadata only, no throttling.
            const bfQuery = providerFetchQuery(account, {
              uid: true, flags: true, envelope: true,
              bodyStructure: true, size: true,
              internalDate: true,
              headers: true,
            }, providerCapabilitiesFromClient(bf));
            if (bodyParts.length > 0) bfQuery.bodyParts = bodyParts;

            // One page per FETCH batch: parse/prepare every message, persist the page in
            // one transaction (SAVEPOINT per message), then run the per-message follow-ups
            // after it commits. Conversation projection opens its own transaction.
            const fetched: RawMessageInput[] = [];
            // Per attempt: a failed FETCH is retried as the same batch, and a
            // later attempt's answer says nothing about the UIDs the failed one
            // returned.
            const attemptFetchedUids = new Set<number>();
            for await (const msg of bf.fetch(uidSet, bfQuery, { uid: true })) {
              fetched.push(msg);
              if (msg.uid != null) attemptFetchedUids.add(Number(msg.uid));
            }
            // A requested UID that FETCH never returned is not proof of an
            // expunge. Ask the server once, under this same lock, for exactly
            // those UIDs: only the ones it no longer lists are gone; a
            // still-present UID defers completion instead of clearing the
            // recheck over a gap.
            const unfetched = batch.filter(uid => !attemptFetchedUids.has(Number(uid)));
            if (unfetched.length) {
              try {
                const still = await strictSearchUids(bf, { uid: unfetched.join(',') });
                for (const uid of still) unfetchedStillPresent.add(Number(uid));
              } catch (caught) {
                // Cannot prove they are gone: be conservative.
                for (const uid of unfetched) unfetchedStillPresent.add(Number(uid));
                console.warn(`Backfill ${logAccount(account)}/${folder}: could not re-check ${unfetched.length} unfetched UID(s): ${toAppError(caught).message}`);
              }
            }
            const { prepared, failed } = await prepareIngestPage(account, folder, fetched, {
              withBody: bodyParts.length > 0,
              errorLabel: 'Backfill parse error',
            });
            if (failed > 0) hadMessageErrors = true;
            const outcomes = await ingestPreparedMessages(account, folder, prepared);
            for (const outcome of outcomes) {
              const row = outcome.row;
              if (!row) {
                hadMessageErrors = true;
                if (outcome.error) console.error('Backfill parse error:', toAppError(outcome.error).message);
                continue;
              }
              backfilledRows++;
              const projected = await persistConversationCopyForRow(row.id, account, outcome.prepared.msg);
              if (!projected) hadMessageErrors = true;
              await persistInboundCalendarInvitationFromMessage({ client: bfClient, message: outcome.prepared.msg, messageId: row.id })
                .catch(error => console.warn('Inbound calendar invitation persistence failed: ' + error.message));
              // Tag only: backfill classifies a whole mailbox at once, so the
              // auto-move is deferred (no per-message IMAP storm); a deliberate
              // catch-up pass or live ingest performs the actual move.
              void manager.classifySpamForIngest(row.id, {
                deferAutoMove: true,
                headers: outcome.prepared.parsed.parsedHeaders ?? null,
              });
            }
          } finally {
            lock.release();
          }

          i += batch.length;
          batchesOnConn++;
          consecutiveErrors = 0;

          // Log progress every 10 batches to avoid log spam
          if (batchesOnConn % 10 === 1 || i >= missingUids.length) {
            console.log(`Backfill ${logAccount(account)}: ${i}/${missingUids.length} missing fetched`);
            this.broadcast({
              type: 'backfill_progress', accountId: account.id,
              synced: dbCount + i, total: serverTotal,
            }, account.user_id);
          }

          await new Promise(r => setTimeout(r, cfg.batchDelay));

        } catch (caught) {
          const err = toAppError(caught);
          consecutiveErrors++;
          const detail = extractImapError(err);
          // Discard the broken connection — openBfClient will reconnect next iteration
          await closeImapClient(bfClient); bfClient = null;
          batchesOnConn = cfg.batchesPerConn; // force reconnect

          if (consecutiveErrors >= 3) {
            // Persistent failures — halve the batch size to reduce load on the server
            // rather than skipping messages entirely (which would leave permanent gaps).
            const oldSize = cfg.batchSize;
            cfg.batchSize = Math.max(10, Math.floor(cfg.batchSize / 2));
            console.warn(`Backfill reducing batch size for ${logAccount(account)}: ${oldSize} → ${cfg.batchSize} after 3 failures (${detail})`);
            consecutiveErrors = 0;
            await new Promise(r => setTimeout(r, cfg.batchDelay));
          } else {
            const wait = cfg.errorDelay * Math.min(consecutiveErrors, 6);
            console.error(`Backfill batch error for ${logAccount(account)}: ${detail} — retry ${consecutiveErrors}/3 after ${wait}ms`);
            await new Promise(r => setTimeout(r, wait));
            // Do NOT advance i — retry the same batch
          }
        }
      }

      // A requested UID that FETCH never returned is not proof of an expunge.
      // The per-batch follow-up above recorded only the ones the server still
      // lists; those defer completion (the next run fetches them again) instead
      // of clearing the recheck over a gap.
      if (unfetchedStillPresent.size > 0) {
        hadMessageErrors = true;
        console.warn(`Backfill ${logAccount(account)}/${folder}: ${unfetchedStillPresent.size} searched UID(s) were not returned by FETCH and still exist; completion deferred`);
      }

      console.log(`Backfill complete for ${logAccount(account)}/${folder}`);
      // Backfill inserts rows directly without going through adjustFolderCounts,
      // so folder counters would stay at 0 without this reconciliation step.
      await query(
        `UPDATE folders
         SET total_count  = (SELECT COUNT(*)                                FROM messages m WHERE m.account_id = $1 AND m.folder = $2),
             unread_count = (SELECT COUNT(*) FILTER (WHERE is_read = false)  FROM messages m WHERE m.account_id = $1 AND m.folder = $2)
         WHERE account_id = $1 AND path = $2`,
        [account.id, folder]
      );
      this.broadcast({ type: 'backfill_complete', accountId: account.id }, account.user_id);
      // Backfill wrote rows the GTD tick's fingerprint can't detect (before==after); if this
      // folder is a designated GTD folder and any row changed, nudge GTD section clients. One emit per
      // affected folder (backfillAllFolders loops here); the client debounces. Gated cheaply
      // on gtd_enabled + changedCount>0 only.
      await emitSectionsChanged(this.pluginFacade, account, backfilledRows);
      if (hadMessageErrors) return 'failed';
      // Every missing server UID was fetched and persisted in this walk.
      await clearUidEpochRecheck(account.id, folder, recheckToken);
      return await completeIfProjected();
    } catch (caught) {
      const err = toAppError(caught);
      console.error(`Backfill failed for ${logAccount(account)}/${folder}:`, err.message);
      return 'failed';
    } finally {
      await closeImapClient(bfClient);
      this.backfillRunning.delete(backfillKey);
    }
  }

  // Insert auto-discovered contacts for inbound senders that don't already have a contact record.
  // Existing contacts (manual or sent-to) are never modified; is_auto=true entries are never
  // downgraded by this path.
  async upsertAutoContacts(userId: string, messages: RawMessageInput[]) {
    try {
      const abResult = await query<{ id: string }>(
        `INSERT INTO address_books (user_id, name) VALUES ($1, 'Personal')
         ON CONFLICT (user_id, name) DO UPDATE SET updated_at = NOW()
         RETURNING id`,
        [userId]
      );
      const addressBookId = abResult.rows[0].id;

      const upsertResults = await Promise.allSettled(
        messages
          .filter((msg): msg is RawMessageInput & { fromEmail: string } => !!msg.fromEmail)
          .map(async msg => {
            const primaryEmail = msg.fromEmail.toLowerCase();
            const displayName = (msg.fromName || '').trim() || primaryEmail;
            return withTransaction(client => learnLocalRecipient(client, {
              userId,
              addressBookId,
              email: primaryEmail,
              displayName,
              source: 'inbound',
            }));
          }),
      );
      const inserted = upsertResults.filter(result => result.status === 'fulfilled' && result.value?.created).length;

      // Bump sync_token only when new contacts were actually added so CardDAV
      // clients that use getctag/sync-token pick up newly discovered senders.
      if (inserted > 0) {
        await query(
          'UPDATE address_books SET sync_token = gen_random_uuid()::text, updated_at = NOW() WHERE id = $1',
          [addressBookId]
        );
      }
    } catch (caught) {
      const err = toAppError(caught);
      console.warn(`upsertAutoContacts error for user ${userId}:`, err.message);
    }
  }

  // Fetch headers-only from IMAP for messages that have is_bulk IS NULL and update them.
  // Called at the end of backfillAllFolders so a manual reindex evaluates existing mail.
  async refreshBulkFlags(account: EmailAccountRow) {
    const nullResult = await query(
      `SELECT id, uid, folder FROM messages
       WHERE account_id = $1 AND is_bulk IS NULL AND is_deleted = false
       ORDER BY folder, uid DESC
       LIMIT 5000`,
      [account.id]
    );
    if (nullResult.rows.length === 0) return;

    const byFolder = new Map();
    for (const { id, uid, folder } of nullResult.rows) {
      if (!byFolder.has(folder)) byFolder.set(folder, []);
      byFolder.get(folder).push({ id, uid: Number(uid) });
    }

    console.log(`Bulk flag refresh: ${nullResult.rows.length} unevaluated messages for ${logAccount(account)}`);

    for (const [folder, msgs] of byFolder) {
      let client = null;
      try {
        const row = (await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1', [account.id])).rows[0];
        if (!row) return;
        const fresh = await ensureFreshToken(row);
        const { resolved, policy } = await resolveAccountHost(fresh);
        client = await connectImapClient(fresh, resolved, { policy }, 30000, 'Flag-sync connect');

        const uidToId = new Map(msgs.map((m: { uid?: number | string; id?: string }) => [m.uid, m.id]));
        const updates = [];

        const lock = await client.getMailboxLock(folder);
        try {
          const uidSet = msgs.map((m: { uid?: number | string }) => m.uid).join(',');
          for await (const msg of client.fetch(uidSet, {
            uid: true,
            headers: ['list-unsubscribe', 'list-id', 'list-post', 'precedence'],
          }, { uid: true })) {
            const dbId = uidToId.get(msg.uid);
            if (dbId == null) continue;
            const h = parseHeadersInput(msg.headers);
            updates.push({ id: dbId, isBulk: detectBulkFromParsedHeaders(h) });
          }
        } finally {
          lock.release();
        }

        if (updates.length > 0) {
          await query(
            `UPDATE messages SET is_bulk = v.is_bulk
             FROM (SELECT unnest($1::uuid[]) AS id, unnest($2::boolean[]) AS is_bulk) AS v
             WHERE messages.id = v.id`,
            [updates.map(u => u.id), updates.map(u => u.isBulk)]
          );
        }
        console.log(`Bulk flag refresh: ${updates.length}/${msgs.length} updated in ${folder} for ${logAccount(account)}`);
      } catch (caught) {
        const err = toAppError(caught);
        console.warn(`Bulk flag refresh error for ${logAccount(account)}/${folder}: ${err.message}`);
      } finally {
        if (client) { try { await client.logout(); } catch { /* ignore */ } }
      }
    }
  }

  // Runs backfillMessages for every folder: INBOX first, then all others sequentially.
  // Skips provider-specific duplicate-view folders (e.g. Gmail's All Mail, Starred, Important)
  // to avoid storing tens of thousands of duplicate message rows.
  async backfillAllFolders(account: EmailAccountRow): Promise<{ ran: boolean; failedFolders: number; skippedFolders: number }> {
    if (this.backfillAllRunning.has(account.id)) return { ran: false, failedFolders: 0, skippedFolders: 0 };
    this.backfillAllRunning.add(account.id);
    const host = (account.imap_host || '').toLowerCase();
    // Broadcast start BEFORE waiting on the per-host semaphore so a queued reindex shows as
    // "in progress" in the admin UI instead of looking idle while it waits for a slot. The
    // matching backfill_all_complete always fires from the finally, so the pair stays balanced.
    this.broadcast({ type: 'backfill_all_start', accountId: account.id }, account.user_id);
    let slotHeld = false;
    try {
      // Draw from the per-host background-connection budget (shared with the snippet indexer):
      // a user with many accounts on one provider would otherwise open a background connection
      // for every account at once, tripping connection limits. This only queues the background
      // catch-up — live sync (IDLE + the periodic interval) is unaffected and keeps flowing.
      await this._bgConnSem.acquire(host);
      slotHeld = true;
      const { skipFolderPatterns, skipFolderNames } = providerProfile(account);

      const outcome = { ran: true, failedFolders: 0, skippedFolders: 0 };
      const backfill = async (folder: string) => {
        try {
          const result = await this.backfillMessages(account, folder);
          if (result === 'failed') outcome.failedFolders++;
          else if (result === 'already_running') outcome.skippedFolders++;
        } catch (caught) {
          outcome.failedFolders++;
          console.warn(`Backfill failed for ${logAccount(account)}/${folder}:`, toAppError(caught).message);
        }
      };
      // INBOX first — highest priority, existing behaviour
      await backfill('INBOX');

      // Then all other known folders (discovered at connect time by syncFolders)
      const folderResult = await query<{ path: string }>(
        "SELECT path FROM folders WHERE account_id = $1 AND path != 'INBOX' ORDER BY path",
        [account.id]
      );
      // A pending stale-watermark recheck marks a folder whose history a purge
      // removed. Recovery visits it even when its duplicate-view pattern (Gmail
      // All Mail/Starred/Important) is normally skipped - otherwise the token
      // would never resolve and the history would stay missing.
      const recheckRows = await query<{ key: string }>(
        'SELECT key FROM account_maintenance_state WHERE account_id = $1 AND key LIKE $2',
        [account.id, `${UID_EPOCH_RECHECK_PREFIX}%`],
      );
      const recheckFolders = new Set(recheckRows.rows.map(row => row.key.slice(UID_EPOCH_RECHECK_PREFIX.length)));

      for (const { path } of folderResult.rows) {
        const recovery = recheckFolders.has(path);
        const pathLower = path.toLowerCase();
        if (!recovery && skipFolderPatterns.some(pat => pathLower.includes(pat))) continue;
        if (!recovery && skipFolderNames.includes(pathLower)) continue;
        await backfill(path);
      }
      return outcome;
    } finally {
      if (slotHeld) this._bgConnSem.release(host); // free the per-host slot for the next background job
      this.backfillAllRunning.delete(account.id);
      this.broadcast({ type: 'backfill_all_complete', accountId: account.id }, account.user_id);
      // Both run as background jobs after the complete signal — neither should block the UI.
      this.refreshBulkFlags(account).catch(err =>
        console.warn(`Bulk flag refresh failed for ${logAccount(account)}:`, err.message)
      );
      this.startSnippetIndexer(account).catch(err =>
        console.error(`Snippet indexer failed for ${logAccount(account)}:`, err.message)
      );
    }
  }

  // Called by the body-fetch route whenever a user opens a message that required a live
  // IMAP fetch. The timestamp is used by background jobs to back off during active sessions.
  noteUserActivity(accountId: string) {
    this.lastUserActivity.set(accountId, Date.now());
  }

  // Background job that fetches text snippets for messages that were backfilled without
  // body parts (the common case — backfill runs metadata-only for speed). Runs per-account
  // after backfill completes, and also at connect time for existing accounts.
  // Skipped for providers that throttle body fetches too aggressively to run at scale.
  // Processes most-recent messages first so the most useful results are indexed quickly.
  async startSnippetIndexer(account: EmailAccountRow) {
    const cfg = providerProfile(account);
    if (!cfg.snippetIndex || process.env.IMAP_HISTORICAL_SNIPPETS !== 'true') return;

    if (this.snippetIndexerRunning.has(account.id)) return;
    // Honor the HOST-level circuit breaker for every caller (scheduler, post-connect, post-sync):
    // a connection-limit refusal is a property of the provider host shared by every account on
    // it, so once one account is refused none should retry until the backoff clears.
    const host = (account.imap_host || '').toLowerCase();
    const backoff = this.snippetBackoff.get(host);
    if (backoff && Date.now() < backoff.until) return;
    this.snippetIndexerRunning.add(account.id);

    // Rate limit: conservative batches so this doesn't affect normal usage.
    // Cap per run so a large account doesn't occupy an IMAP connection indefinitely;
    // the indexer resumes from where it left off on the next server startup.
    const batchSize = 50;
    const batchDelay = Math.max(cfg.batchDelay, 2000); // at least 2s between batches
    const MAX_BATCHES_PER_RUN = 200; // 10,000 messages max per session

    let siClient: ImapClient | null = null;
    // Same closure-read rationale as getBfClient above: openClient (re)assigns the slot.
    const getSiClient = (): ImapClient | null => siClient;
    // Hoisted so the finally can distinguish a productive run from one that failed
    // without indexing anything (the case that should trip the circuit breaker).
    let batchCount = 0;
    let failed = false;
    let refused = false; // provider refused a connection (at its per-host limit) — back off hard
    let slotHeld = false; // holding a per-host background-connection slot
    try {
      // Check if there's anything to index before opening a connection
      const countResult = await query<{ count: string }>(
        "SELECT count(*) FROM messages WHERE account_id = $1 AND (snippet IS NULL OR snippet = '') AND snippet_attempted_at IS NULL",
        [account.id]
      );
      const totalMissing = parseInt(countResult.rows[0].count);
      if (totalMissing === 0) return;

      logger.debug(`Snippet indexer: ${logAccount(account)} has ${totalMissing} messages without snippets`);

      // Draw from the per-host background-connection budget (shared with backfill) so every
      // account on one provider host shares a bounded number of background connections instead
      // of each opening its own and tripping the provider's per-IP limit. Acquired only once
      // there is work to do; released in the finally.
      await this._bgConnSem.acquire(host);
      slotHeld = true;

      const openClient = async () => {
        if (siClient) { try { await siClient.logout(); } catch { /* already disconnected */ } siClient = null; }
        const row = (await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1', [account.id])).rows[0];
        if (!row) throw new Error('Account deleted');
        const fresh = await ensureFreshToken(row);
        const { resolved, policy } = await resolveAccountHost(fresh);
        siClient = await connectImapClient(fresh, resolved, { policy }, 30000, 'Snippet indexer connect');
      };

      await openClient();

      // Get distinct folders that have unindexed messages
      const foldersResult = await query<{ folder: string; cnt: string }>(
        `SELECT folder, count(*) as cnt FROM messages
         WHERE account_id = $1 AND (snippet IS NULL OR snippet = '') AND snippet_attempted_at IS NULL
         GROUP BY folder ORDER BY cnt DESC`,
        [account.id]
      );

      let consecutiveErrors = 0;
      for (const { folder } of foldersResult.rows) {
        let done = false;
        while (!done) {
          // Stop if account was deleted
          const alive = await query('SELECT id FROM email_accounts WHERE id = $1', [account.id]);
          if (!alive.rows.length) return;

          // Reconnect periodically to keep the connection fresh
          if (batchCount > 0 && batchCount % 20 === 0) {
            await openClient().catch(err => {
              console.error(`Snippet indexer reconnect failed: ${err.message}`);
            });
          }

          if (batchCount >= MAX_BATCHES_PER_RUN) {
            const remaining = await query<{ count: string }>(
              "SELECT count(*) FROM messages WHERE account_id = $1 AND (snippet IS NULL OR snippet = '') AND snippet_attempted_at IS NULL",
              [account.id]
            );
            console.log(`Snippet indexer paused for ${logAccount(account)} after ${batchCount} batches — ${remaining.rows[0].count} remaining, will resume on next startup`);
            return;
          }

          const batchResult = await query<{ uid: number | string; folder: string; count?: number | null }>(
            `SELECT uid FROM messages
             WHERE account_id = $1 AND folder = $2 AND (snippet IS NULL OR snippet = '') AND snippet_attempted_at IS NULL
             ORDER BY date DESC LIMIT $3`,
            [account.id, folder, batchSize]
          );
          if (!batchResult.rows.length) { done = true; break; }

          const uids = batchResult.rows.map(r => r.uid);
          try {
            const sClient = getSiClient();
            if (!sClient) throw new Error('Snippet indexer client is not connected');
            const lock = await sClient.getMailboxLock(folder);
            try {
              for await (const msg of sClient.fetch(uids.join(','), {
                uid: true, envelope: true, bodyStructure: true,
                bodyParts: BODY_PREFETCH_PARTS,
              }, { uid: true })) {
                try {
                  const parsed = await parseMessage(msg);
                  if (parsed.snippet) {
                    await query(
                      `UPDATE messages SET snippet = $1
                       WHERE account_id = $2 AND uid = $3 AND folder = $4
                         AND (snippet IS NULL OR snippet = '')`,
                      [sanitizeStr(parsed.snippet), account.id, msg.uid, folder]
                    );
                  }
                } catch { /* skip snippet on parse/update failure */ }
              }
            } finally {
              lock.release();
            }
            // Mark every message in this batch that still has no snippet as attempted, so a
            // fetched-but-empty (or server-missing) message is never re-selected — this is what
            // guarantees the backlog drains by one batch per iteration instead of looping on the
            // same un-snippetable rows forever (#379).
            await query(
              `UPDATE messages SET snippet_attempted_at = NOW()
               WHERE account_id = $1 AND folder = $2 AND uid = ANY($3::bigint[])
                 AND (snippet IS NULL OR snippet = '') AND snippet_attempted_at IS NULL`,
              [account.id, folder, uids]
            );
            batchCount++;
            consecutiveErrors = 0;
          } catch (caught) {
            const err = toAppError(caught);
            consecutiveErrors++;
            console.error(`Snippet indexer batch error ${logAccount(account)}/${folder}:`, err.message);
            // Connection refusal = the provider is at its per-host/per-IP connection limit
            // (iCloud especially, or many accounts on one server, right after a startup backfill
            // burst). Reopening a fresh connection to retry would only pile on more pressure and
            // can starve the live sync/IDLE connection — the exact failure that lets new mail slip
            // through. Stop this run and back the whole host off hard instead; the 10-minute
            // scheduler resumes the backlog once the provider is calm.
            if (isConnectionRefusal(err.message)) {
              failed = true;
              refused = true;
              console.log(`Snippet indexer backing off ${logAccount(account)} — provider refusing connections (at limit)`);
              return;
            }
            await new Promise(r => setTimeout(r, cfg.errorDelay));
            if (consecutiveErrors >= 3) {
              failed = true;
              console.log(`Snippet indexer aborting for ${logAccount(account)} after ${consecutiveErrors} consecutive errors — will resume on next startup`);
              return;
            }
            await openClient();
          }

          // Pause longer when the user is actively opening messages so background
          // IMAP traffic doesn't compete with click-time body fetches.
          const quietFor = Date.now() - (this.lastUserActivity.get(account.id) || 0);
          const extraDelay = quietFor < QUIET_WINDOW_MS ? QUIET_WINDOW_MS - quietFor : 0;
          await new Promise(r => setTimeout(r, batchDelay + extraDelay));
        }
      }

      console.log(`Snippet indexer complete for ${logAccount(account)} (${batchCount} batches)`);
    } catch (caught) {
      const err = toAppError(caught);
      failed = true;
      console.error(`Snippet indexer error ${logAccount(account)}:`, err.message);
    } finally {
      const sClient = getSiClient();
      if (sClient) { try { await sClient.logout(); } catch { /* already disconnected */ } }
      if (slotHeld) this._bgConnSem.release(host); // free the per-host slot for the next background job
      this.snippetIndexerRunning.delete(account.id);
      // HOST-level circuit breaker: a run that failed without indexing a single batch (e.g. the
      // provider refusing the extra connection at its per-host limit) backs the whole host off
      // exponentially so the scheduler stops reopening competing IMAP connections for every
      // account on it. Any progress — or a clean/no-work finish — clears the host's backoff.
      // Back off when the run made no progress, OR when the provider refused a connection at
      // its limit even if some batches got through — in the refusal case, continuing to reopen
      // connections on the 10-minute cadence keeps competing with the live sync during exactly
      // the window when new mail must not be missed.
      if (refused || (failed && batchCount === 0)) {
        const failures = (this.snippetBackoff.get(host)?.failures || 0) + 1;
        const delay = Math.min(SNIPPET_BACKOFF_BASE_MS * 2 ** (failures - 1), SNIPPET_BACKOFF_MAX_MS);
        this.snippetBackoff.set(host, { failures, until: Date.now() + delay });
        console.log(`Snippet indexer backing off ${logAccount(account)} for ${Math.round(delay / 60000)}m (failure #${failures})`);
      } else {
        this.snippetBackoff.delete(host);
      }
    }
  }

  async appendToFolder(account: EmailAccountRow, folder: string, rawMessage: Buffer, flags = ['\\Seen']) {
    let uid = null;
    let uidValidity: number | null = null;
    await withFreshClient(account, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        const result = await client.append(folder, rawMessage, flags);
        if (result === false) throw new Error('IMAP append returned false — server did not confirm message was stored');
        if (result && typeof result.uid === 'number') uid = result.uid;
        const currentUidValidity = client.mailbox && client.mailbox.uidValidity ? Number(client.mailbox.uidValidity) : null;
        uidValidity = currentUidValidity != null && Number.isSafeInteger(currentUidValidity) && currentUidValidity > 0 ? currentUidValidity : null;
      } finally {
        lock.release();
      }
    });
    console.log(`Appended to IMAP ${logAccount(account)}/${folder} uid=${uid}`);
    return { uid, folder, uidValidity };
  }

  async appendToSent(account: EmailAccountRow, folder: string, rawMessage: Buffer): Promise<{ uid?: number | null }> {
    return this.appendToFolder(account, folder, rawMessage, ['\\Seen']);
  }

  // Persist authoritative Sent metadata right after SMTP/APPEND so a later IMAP sync
  // with an incomplete ENVELOPE (common for multipart/related inline-image mail) cannot
  // wipe subject/from/to.
  async upsertSentMessageRecord(account: EmailAccountRow, folder: string, uid: number | string | null | undefined, {
    messageId,
    subject,
    fromName,
    fromEmail,
    to = [],
    cc = [],
    snippet = '',
    date = new Date(),
    inReplyTo = null,
    references = null,
  }: {
    messageId: string;
    subject?: string | null;
    fromName?: string | null;
    fromEmail?: string | null;
    to?: Array<{ name?: string; email?: string }>;
    cc?: Array<{ name?: string; email?: string }>;
    snippet?: string;
    date?: Date;
    inReplyTo?: string | { address?: string } | null;
    references?: string | string[] | null;
  }) {
    if (!uid || !folder) return;
    const msgId = sanitizeStr(messageId).trim();
    // Thread the Sent copy into its conversation the same way a real sync does — via the
    // RFC 5322 References/In-Reply-To chain — instead of rooting it at its own Message-ID.
    // Self-rooting orphaned every sent message into its own thread, showing as a duplicate
    // "shadow" separate from the conversation (#378).
    const threadId = msgId
      ? await computeThreadId(account.id, msgId, sanitizeStr(inReplyTo), sanitizeStr(references))
      : null;
    await query(`
      INSERT INTO messages (
        account_id, uid, folder, message_id, subject,
        from_name, from_email, to_addresses, cc_addresses,
        in_reply_to, thread_references, date, snippet, is_read, is_starred, has_attachments, flags, thread_id
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12,$13,true,false,false,'[]',$14)
      ON CONFLICT (account_id, uid, folder) DO UPDATE SET
        message_id = COALESCE(EXCLUDED.message_id, messages.message_id),
        subject = CASE
          WHEN EXCLUDED.subject IS NOT NULL AND EXCLUDED.subject <> '' AND EXCLUDED.subject <> '(no subject)'
          THEN EXCLUDED.subject ELSE messages.subject END,
        from_name = COALESCE(NULLIF(EXCLUDED.from_name, ''), messages.from_name),
        from_email = COALESCE(NULLIF(EXCLUDED.from_email, ''), messages.from_email),
        to_addresses = CASE
          WHEN EXCLUDED.to_addresses::text IS NOT NULL AND EXCLUDED.to_addresses::text <> '[]'
          THEN EXCLUDED.to_addresses ELSE messages.to_addresses END,
        cc_addresses = CASE
          WHEN EXCLUDED.cc_addresses::text IS NOT NULL AND EXCLUDED.cc_addresses::text <> '[]'
          THEN EXCLUDED.cc_addresses ELSE messages.cc_addresses END,
        in_reply_to = COALESCE(EXCLUDED.in_reply_to, messages.in_reply_to),
        thread_references = COALESCE(EXCLUDED.thread_references, messages.thread_references),
        date = EXCLUDED.date,
        snippet = CASE WHEN EXCLUDED.snippet <> '' THEN EXCLUDED.snippet ELSE messages.snippet END,
        is_read = true,
        -- #378: adopt the freshly computed conversation root if the stored row was self-rooted.
        thread_id = CASE
          WHEN messages.thread_id = messages.message_id
               AND EXCLUDED.thread_id IS NOT NULL
               AND EXCLUDED.thread_id <> messages.message_id
          THEN EXCLUDED.thread_id
          ELSE COALESCE(messages.thread_id, EXCLUDED.thread_id)
        END
    `, [
      account.id, uid, folder, msgId,
      sanitizeStr(subject || '(no subject)'),
      sanitizeStr(fromName || ''), sanitizeStr(fromEmail || ''),
      JSON.stringify(to), JSON.stringify(cc),
      sanitizeStr(inReplyTo), sanitizeStr(references),
      safeDate(date), sanitizeStr(snippet || ''), threadId,
    ]);
    const row = await query<{ id: string }>('SELECT id FROM messages WHERE account_id = $1 AND uid = $2 AND folder = $3', [account.id, uid, folder]);
    if (row.rows[0]) await persistConversationCopyForRow(row.rows[0].id, account, { messageId: msgId, inReplyTo, references });
  }

  // Persist a local Drafts row immediately after appending a draft to IMAP, so the
  // composer can reopen it (recipient / subject / body) without waiting for a folder
  // re-sync. On a flaky connection that re-sync can be delayed or fail, which used to
  // leave the reopened draft blank because the row it reads from didn't exist yet.
  // Mirrors upsertSentMessageRecord but also stores the body and the \Draft flag.
  // A later real sync of the same (account, uid, folder) keeps these local values
  // (its own upsert COALESCEs the existing body/subject/recipients).
  async upsertDraftMessageRecord(account: EmailAccountRow, folder: string, uid: number | string, {
    messageId,
    subject,
    fromName,
    fromEmail,
    to = [],
    cc = [],
    bcc = [],
    aliasId = null,
    references = null,
    draftComposition = null,
    inReplyTo = null,
    snippet = '',
    bodyHtml = null,
    bodyText = null,
    uidValidity = null,
    date = new Date(),
  }: {
    messageId: string;
    subject?: string | null;
    fromName?: string | null;
    fromEmail?: string | null;
    to?: Array<{ name?: string; email?: string }>;
    cc?: Array<{ name?: string; email?: string }>;
    bcc?: Array<{ name?: string; email?: string }>;
    aliasId?: string | null;
    references?: string | null;
    draftComposition?: Record<string, unknown> | null;
    inReplyTo?: string | { address?: string } | null;
    snippet?: string;
    bodyHtml?: string | null;
    bodyText?: string | null;
    uidValidity?: number | null;
    date?: Date;
  }) {
    if (!uid || !folder) return;
    const msgId = sanitizeStr(messageId).trim();
    await query(`
      INSERT INTO messages (
        account_id, uid, folder, message_id, subject,
        from_name, from_email, to_addresses, cc_addresses,
        in_reply_to, date, snippet, is_read, is_starred, has_attachments,
        flags, body_html, body_text, thread_id, draft_uid_validity, draft_bcc_addresses,
        draft_alias_id, draft_in_reply_to, draft_references, draft_composition
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12,true,false,false,$13::jsonb,$14,$15,$16,$17,$18::jsonb,$19,$20,$21,$22::jsonb)
      ON CONFLICT (account_id, uid, folder) DO UPDATE SET
        -- This is an authoritative APPEND snapshot, not a partial sync merge. In
        -- particular an empty recipient list is meaningful and must erase data from
        -- a stale UID that was reused after UIDVALIDITY changed.
        message_id = EXCLUDED.message_id,
        subject = EXCLUDED.subject,
        from_name = EXCLUDED.from_name,
        from_email = EXCLUDED.from_email,
        to_addresses = EXCLUDED.to_addresses,
        cc_addresses = EXCLUDED.cc_addresses,
        in_reply_to = EXCLUDED.in_reply_to,
        date = EXCLUDED.date,
        snippet = EXCLUDED.snippet,
        flags = EXCLUDED.flags,
        body_html = EXCLUDED.body_html,
        body_text = EXCLUDED.body_text,
        draft_uid_validity = EXCLUDED.draft_uid_validity,
        draft_bcc_addresses = EXCLUDED.draft_bcc_addresses,
        draft_alias_id = EXCLUDED.draft_alias_id,
        draft_in_reply_to = EXCLUDED.draft_in_reply_to,
        draft_references = EXCLUDED.draft_references,
        draft_composition = EXCLUDED.draft_composition
      RETURNING id
    `, [
      account.id, uid, folder, msgId,
      sanitizeStr(subject || '(no subject)'),
      sanitizeStr(fromName || ''), sanitizeStr(fromEmail || ''),
      JSON.stringify(Array.isArray(to) ? to : []), JSON.stringify(Array.isArray(cc) ? cc : []),
      inReplyTo || null, safeDate(date), sanitizeStr(snippet || ''),
      JSON.stringify(['\\Draft', '\\Seen']),
      bodyHtml != null ? sanitizeStr(bodyHtml) : null,
      bodyText != null ? sanitizeStr(bodyText) : null,
      msgId || null,
      uidValidity != null && Number.isSafeInteger(uidValidity) && uidValidity > 0 ? uidValidity : null,
      JSON.stringify(Array.isArray(bcc) ? bcc : []),
      aliasId,
      inReplyTo,
      references,
      draftComposition ? JSON.stringify(draftComposition) : null,
    ]);
    const row = await query<{ id: string }>('SELECT id FROM messages WHERE account_id = $1 AND uid = $2 AND folder = $3', [account.id, uid, folder]);
    if (row.rows[0]) await persistConversationCopyForRow(row.rows[0].id, account, { messageId, inReplyTo, references });
  }

  async findSentMessageByMessageId(account: EmailAccountRow, folder: string, messageId: string): Promise<{ state: 'found' | 'missing' | 'ambiguous'; uid?: number | null }> {
    if (!messageId || !folder) return { state: 'missing' };
    const mid = String(messageId).replace(/[<>]/g, '').trim();
    if (!mid) return { state: 'missing' };
    return withFreshClient(account, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        const uids = await searchUids(client, { header: { 'Message-ID': mid } });
        if (!uids?.length) return { state: 'missing' };
        if (uids.length === 1) return { state: 'found', uid: uids[0] };
        // Multiple RFC Message-ID matches are ambiguous (provider auto-save plus
        // local APPEND, or a genuine collision). Do not choose an arbitrary UID.
        // Callers must not APPEND on ambiguity: at least one physical Sent copy
        // exists already and another one would create a duplicate.
        console.warn(`Ambiguous Sent Message-ID match: ${uids.length} UIDs for ${mid}`);
        return { state: 'ambiguous' };
      } finally {
        lock.release();
      }
    });
  }

  async findUidByMessageId(account: EmailAccountRow, folder: string, messageId: string) {
    const result = await this.findSentMessageByMessageId(account, folder, messageId);
    return result.state === 'found' ? result.uid : null;
  }

  // Periodically pull new mail into the special-use spam/Junk folder. Server-side spam filtering
  // delivers straight into Junk, bypassing INBOX — so the INBOX-only live sync never sees it and the
  // folder (and its unread badge) would only update when the user manually opens it. Runs on the slow
  // folder-sync cadence (~30 min, from the sync tick), on a fresh POOLED connection so the INBOX IDLE
  // connection is undisturbed, and gated by the per-host background-connection semaphore (_bgConnSem,
  // shared with backfill/snippet indexing) so many accounts on one provider can't all open a spam-poll
  // connection at once. Reuses the onDemandSyncing guard so it never collides with a user opening the
  // same folder. Broadcasts folders_synced (badge refresh only) rather than sync_complete, so it never
  // reloads the user's open message list; syncMessages' own new_messages event is inert here because
  // the frontend gates alerts/sounds and the list refresh to INBOX / the visible folder. Best-effort;
  // all failures are non-fatal.
  async _syncSpamFolder(account: EmailAccountRow) {
    let spamPath;
    try {
      spamPath = await resolveSpamFolder(account.id, account.folder_mappings);
    } catch { return; }
    if (!spamPath) return;
    const key = `${account.id}:${spamPath}`;
    if (this.onDemandSyncing.has(key)) return;
    this.onDemandSyncing.add(key);
    const host = (account.imap_host || '').toLowerCase();
    try {
      await this._bgConnSem.acquire(host);
      try {
        await withFreshClient(account, async (client) => {
          await this.syncMessages(account, client, spamPath, 50, false, true);
        });
        this.broadcast({ type: 'folders_synced', accountId: account.id }, account.user_id);
      } finally {
        this._bgConnSem.release(host);
      }
    } catch (caught) {
      const err = toAppError(caught);
      console.warn(`Periodic spam sync failed for ${logAccount(account)}/${spamPath}:`, err.message);
    } finally {
      this.onDemandSyncing.delete(key);
    }
  }

  // Pre-fetch and cache the body for newly arrived messages immediately after sync.
  // Called in the background (via setImmediate) so it doesn't block the sync path.
  // By the time the user clicks the email (typically 2–10s later), the body is already
  // in the DB and the click returns instantly without a live IMAP round-trip.
  async prefetchNewMessageBodies(account: EmailAccountRow, messages: Array<{ id?: string; uid: number | string; folder?: string }>) {
    for (const msg of messages) {
      try {
        // Skip if body already cached (concurrent click may have triggered this too)
        const existing = await query<{ id: string }>(
          'SELECT id FROM messages WHERE id = $1 AND (body_html IS NOT NULL OR body_text IS NOT NULL)',
          [msg.id]
        );
        if (existing.rows.length) continue;

        const { html, text, attachments } = await this.fetchMessageBody(
          account, msg.uid, msg.folder || 'INBOX'
        );
        const safeHtml = html ? sanitizeEmail(html) : null;
        if (safeHtml || text) {
          const snippetSource = text ?? safeHtml;
          if (snippetSource === null) throw new Error('Snippet source invariant violated');
          const snip = snippetFromBody(snippetSource, text === null ? html : safeHtml || html);
          await query(
            `UPDATE messages
             SET body_html = $1, body_text = $2, attachments = $3,
                 snippet = CASE WHEN $5 != '' THEN $5 ELSE snippet END
             WHERE id = $4`,
            [sanitizeStr(safeHtml), sanitizeStr(text), JSON.stringify(attachments || []), msg.id, sanitizeStr(snip)]
          );
        }
      } catch (caught) {
        const err = toAppError(caught);
        console.warn(`Body prefetch failed for uid ${msg.uid}:`, err.message);
      }
    }
  }

  // Background body prefetch for messages currently visible in a folder.
  // Called after GET /messages responds so the user gets a fast first impression
  // without waiting for this work. Respects the quiet window — pauses between
  // messages when the user is actively clicking so live fetches stay snappy.
  // Skipped for providers that throttle background body fetching (e.g. Gmail).
  async prefetchFolderBodies(accountId: string, messageIds: Array<string | number>) {
    if (!messageIds.length) return;
    const result = await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1', [accountId]);
    const account = result.rows[0];
    if (!account) return;
    const native = account.mail_transport === 'gmail_api' || account.mail_transport === 'microsoft_graph';
    if (!native && !providerProfile(account).snippetIndex) return; // respect provider refusal/backoff profiles
    await prefetchVisibleBodies(account, messageIds.map(String), native
      ? (message, immutableIds) => immutableIds === undefined
        ? readNativePrefetchBody(account, message)
        : readNativePrefetchBody(account, message, immutableIds)
      : message => this.fetchMessageBody(account, message.uid, message.folder),
      // Speculative warming must yield to the account's mail sync instead of
      // competing with it for provider connections.
      { isSyncRunning: () => this.syncingAccounts.has(accountId) || isGmailAccountSyncRunning(accountId) });
  }

  // Uses a fresh connection to avoid lock contention with sync connection.
  // Auto-retries once on transient connection errors (stale pool connection, NAT
  // timeout, half-open TCP, etc.) so a single click is enough in all common cases.
  async fetchMessageBody(account: EmailAccountRow, uid: number | string, folder: string) {
    // Inner fetch — called up to twice. `acquire` selects how the connection is obtained:
    // the first attempt uses the pool (withFreshClient); the retry uses a genuinely fresh
    // login (withFreshLogin) so a frozen/half-open pooled connection can't hang or return
    // a blank body for recently-arrived mail.
    const doFetch = (acquire: (account: EmailAccountRow, fn: (client: ImapClient) => Promise<{ html: string | null; text: string | null; attachments: AttachmentRef[] }>) => Promise<{ html: string | null; text: string | null; attachments: AttachmentRef[] }>) => acquire(account, async (client: ImapClient) => {
      let html: string | null = null;
      let text: string | null = null;
      let attachments: AttachmentRef[];
      // Always address by UID string with uid:true option — direct UID FETCH avoids
      // the two-step SEARCH+FETCH path that object-range syntax triggers, which can
      // silently return nothing on stale connections or when a server-side search
      // quota is hit.
      const uidStr = String(uid);

      const lock = await client.getMailboxLock(folder);
      try {
        let structure = null;
        const prefetched = new Map(); // part number -> Buffer

        if (!providerProfile(account).speculativeFetch) {
          // Known to reject speculative part requests (e.g. Gmail, Yahoo) —
          // go straight to two-step to avoid a guaranteed server error.
          for await (const msg of client.fetch(uidStr, { uid: true, bodyStructure: true }, { uid: true })) {
            structure = msg.bodyStructure;
          }
        } else {
          // Try one round-trip: structure + common part numbers together.
          // Most servers silently return absent parts as empty, but fall back to
          // two-step for any unknown provider that rejects speculative requests.
          try {
            for await (const msg of client.fetch(
              uidStr,
              { uid: true, bodyStructure: true, bodyParts: BODY_PREFETCH_PARTS },
              { uid: true }
            )) {
              structure = msg.bodyStructure;
              if (msg.bodyParts) {
                for (const [k, v] of msg.bodyParts) {
                  if (v != null && v.length > 0) prefetched.set(k, v);
                }
              }
            }
          } catch {
            structure = null;
            prefetched.clear();
            for await (const msg of client.fetch(uidStr, { uid: true, bodyStructure: true }, { uid: true })) {
              structure = msg.bodyStructure;
            }
          }
        }

        if (!structure) {
          // Throw a transient error so the outer retry logic gets a fresh connection
          // before giving up — an empty UID FETCH response often means a stale or
          // half-open pool connection, not a missing message.
          throw new Error('Command failed');
        }

        const results: { textParts: BodyPartRef[]; attachments: AttachmentRef[]; inlineImages: BodyPartRef[] } = { textParts: [], attachments: [], inlineImages: [] };
        walkStructure(structure, results);

        // Handle single-part root node (no childNodes, type is the content type)
        if (shouldFallbackToTextPart(results)) {
          const rootType = (structure.type || '').toLowerCase();
          results.textParts.push({
            part: structure.part || '1',
            type: (rootType === 'text/html' || rootType === 'text/plain' || rootType === 'application/xhtml+xml') ? 'text/html' : 'text/plain',
            encoding: structure.encoding || '',
            charset: structure.parameters?.charset || 'utf-8',
          });
        }

        attachments = results.attachments;

        // Fetch any text/image parts not already obtained from the speculative fetch
        const inlineImages = results.inlineImages || [];
        const needed = [
          ...new Set([
            ...results.textParts.map(p => p.part),
            ...inlineImages.map(p => p.part),
          ])
        ].filter(p => !prefetched.has(p));

        if (needed.length > 0) {
          // Batched fetch for parts not already available.
          for await (const msg of client.fetch(uidStr, { uid: true, bodyParts: needed }, { uid: true })) {
            if (msg.bodyParts) {
              for (const [k, v] of msg.bodyParts) {
                if (v != null) prefetched.set(k, v);
              }
            }
          }
        }

        // Per-part individual fetch for text parts. Some IMAP servers return a
        // non-empty but malformed text payload for speculative/batched sibling
        // requests while BODY[2.1] alone is correct; accepting the batched value
        // leaks MIME boundaries and quoted-printable fragments into the UI. Do
        // this even when speculative fetch already returned the part, so the
        // direct text result overwrites any malformed batched value. Inline
        // images keep the batched value because they are binary and are not
        // parsed as HTML.
        for (const part of results.textParts) {
          try {
            for await (const msg of client.fetch(uidStr, { uid: true, bodyParts: [part.part] }, { uid: true })) {
              const v = msg.bodyParts?.get(part.part);
              if (v && v.length > 0) prefetched.set(part.part, v);
            }
          } catch { /* don't let a single part failure block others */ }
        }

        // Inline images normally keep the batched value for performance. Retry
        // only the suspicious ones: some servers return a text/html sibling for
        // an image part in a multi-part batch, producing data:image URLs that
        // contain escaped HTML/QP text and leak quoted-message garbage.
        for (const part of inlineImages) {
          const existing = prefetched.get(part.part);
          if (!looksLikeTextPayload(existing)) continue;
          try {
            for await (const msg of client.fetch(uidStr, { uid: true, bodyParts: [part.part] }, { uid: true })) {
              const v = msg.bodyParts?.get(part.part);
              if (v && v.length > 0) prefetched.set(part.part, v);
            }
          } catch { /* keep the batched value if the direct retry fails */ }
        }

        for (const part of results.textParts) {
          const buf = prefetched.get(part.part);
          if (!buf) continue;
          const decoded = decodeBody(buf, part.encoding, part.charset);
          if (part.type === 'text/html' && !html) html = decoded;
          else if (part.type === 'text/plain' && !text) text = decoded;
        }

        // Step 3: replace cid: references in HTML with data: URIs so inline
        // images render inside the sandboxed srcdoc iframe
        if (html && inlineImages.length > 0) {
          for (const img of inlineImages) {
            if (!img.cid) continue;
            const buf = prefetched.get(img.part);
            if (!buf || looksLikeTextPayload(buf)) continue;
            const enc = (img.encoding || '').toLowerCase();
            const b64 = enc === 'base64'
              ? buf.toString('ascii').replace(/\s/g, '')
              : buf.toString('base64');
            const dataUri = `data:${img.type};base64,${b64}`;
            // cid: refs appear with and without angle brackets — match both.
            // e.g.  src="cid:abc123"  and  src="cid:<abc123>"
            const escapedCid = img.cid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            html = html.replace(new RegExp(`cid:<?${escapedCid}>?`, 'gi'), dataUri);
          }
        }
      } finally {
        lock.release();
      }

      // Some malformed emails include NUL bytes that PostgreSQL rejects in text
      // columns. Strip them once here so all callers are safe.
      return { html: sanitizeStr(html), text: sanitizeStr(text), attachments };
    });

    // Providers flagged preferFreshBodyFetch (e.g. PurelyMail) skip the shared pool on the
    // FIRST attempt too: a brand-new login avoids both contending with flag writes on the
    // size-2 pool and inheriting a frozen/half-open pooled session view that would hang the
    // fetch until its command timeout. Other providers keep pool-first for TLS reuse.
    const firstAcquire = providerProfile(account).preferFreshBodyFetch ? withFreshLogin : withFreshClient;
    try {
      return await doFetch(firstAcquire);
    } catch (firstErr) {
      const detail = extractImapError(firstErr);
      // Retry once on any transient connection-level error (dead pool connection,
      // half-open TCP, NAT expiry, commandTimeout, socket reset, or an empty UID FETCH
      // from a frozen mailbox view). withFreshClient already evicted the bad pooled
      // connection; the retry then goes through a BRAND-NEW login (withFreshLogin) rather
      // than the pool, so a second frozen/dead pooled connection can't hang or blank it.
      // Server-side rejections (auth, permission, unknown mailbox) fail again and propagate.
      const isTransient = (
        detail === 'Command failed' ||
        /Command canceled/i.test(detail) ||
        /ECONNRESET/.test(detail) ||
        /socket hang up/i.test(detail) ||
        /ETIMEDOUT/.test(detail) ||
        /timed out/i.test(detail) ||
        /EPIPE/.test(detail)
      );
      if (isTransient) {
        try {
          return await doFetch(withFreshLogin);
        } catch (retryErr) {
          const retryDetail = extractImapError(retryErr);
          // 'Command failed' on the retry means the UID FETCH returned nothing both
          // times — the message may not exist on the server (deleted, UID mismatch).
          // Return null gracefully rather than surfacing a confusing error to the UI.
          if (retryDetail === 'Command failed') {
            console.warn(`fetchMessageBody: uid=${uid} folder=${folder} account=${logAccount(account)} — no body after retry; message may be missing on server`);
            return { html: null, text: null, attachments: [] };
          }
          const wrapped = new Error(retryDetail);
          wrapped.imapError = true;
          throw wrapped;
        }
      }
      const wrapped = new Error(detail);
      wrapped.imapError = true;
      throw wrapped;
    }
  }

  async fetchHeaders(account: EmailAccountRow, uid: number | string, folder: string) {
    return withFreshClient(account, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        const uidStr = String(uid);
        let headers = '';

        for await (const msg of client.fetch(uidStr, { uid: true, headers: true }, { uid: true })) {
          if (msg.headers) headers = headersToRawString(msg.headers);
        }

        // Some providers return an empty HEADER.FIELDS response — fall back to the
        // leading bytes of the raw message, which always include the header block.
        if (!headers.trim()) {
          for await (const msg of client.fetch(uidStr, { uid: true, source: { start: 0, maxLength: 65536 } }, { uid: true })) {
            if (msg.source) {
              const raw = Buffer.isBuffer(msg.source) ? msg.source.toString('utf8') : String(msg.source);
              const sep = raw.search(/\r?\n\r?\n/);
              headers = sep >= 0 ? raw.slice(0, sep) : raw;
              break;
            }
          }
        }

        return headers;
      } finally {
        lock.release();
      }
    });
  }

  async fetchAttachment(account: EmailAccountRow, uid: number | string, folder: string, partNum: string, maxBytes?: number) {
    return withFreshClient(account, async client => {
      const lock = await client.getMailboxLock(folder);
      try {
        return await readImapAttachment(client, uid, partNum, message => {
          const structure: { textParts: BodyPartRef[]; attachments: AttachmentRef[] } = { textParts: [], attachments: [] };
          if (message.bodyStructure) walkStructure(message.bodyStructure, structure);
          return attachmentTransferEncoding(structure, partNum);
        }, maxBytes === undefined ? {} : { maxBytes });
      } finally { lock.release(); }
    });
  }

  /** Stream one attachment to a consumer under the mailbox lock. The consumer
   * decides whether to forward each chunk, write it to a file or scan it; nothing
   * here retains the whole part. */
  async consumeAttachment<T>(account: EmailAccountRow, uid: number | string, folder: string, partNum: string,
    maxBytes: number, consume: (chunks: AsyncIterable<Buffer>) => Promise<T>): Promise<T> {
    return withFreshClient(account, async client => {
      const lock = await client.getMailboxLock(folder);
      try {
        return await consume(streamImapAttachment(client, uid, partNum, message => {
          const structure: { textParts: BodyPartRef[]; attachments: AttachmentRef[] } = { textParts: [], attachments: [] };
          if (message.bodyStructure) walkStructure(message.bodyStructure, structure);
          return attachmentTransferEncoding(structure, partNum);
        }, { maxBytes }));
      } finally { lock.release(); }
    });
  }

  // Share one connection, but bound each decoded part and the aggregate before
  // retaining its bytes. A single unbounded FETCH defeats the ZIP size budget.
  async fetchMultipleAttachments(account: EmailAccountRow, uid: number | string, folder: string, parts: Array<{ part: string; filename?: string; type?: string; encoding?: string; size?: number; [key: string]: unknown }>) {
    if (parts.length > 100) throw new AttachmentReadLimitError();
    return withFreshClient(account, async client => {
      const lock = await client.getMailboxLock(folder);
      const buffers = new Map<string, Buffer>(); const budget = new AttachmentByteBudget(ATTACHMENT_BATCH_BYTES);
      try {
        for (const part of parts) {
          if (buffers.has(part.part)) continue;
          const buffer = await readImapAttachment(client, uid, part.part, message => {
            const structure: { textParts: BodyPartRef[]; attachments: AttachmentRef[] } = { textParts: [], attachments: [] };
            if (message.bodyStructure) walkStructure(message.bodyStructure, structure);
            return attachmentTransferEncoding(structure, part.part, part.encoding || 'base64');
          }, { maxBytes: Math.min(ATTACHMENT_READ_BYTES, budget.remaining) });
          if (buffer?.length) { budget.consume(buffer.length); buffers.set(part.part, buffer); }
        }
        return buffers;
      } finally { lock.release(); }
    });
  }

  async readMessageFlags(account: EmailAccountRow, uid: number | string, folder: string,
    expectedUidValidity: number | string | null): Promise<{ isRead: boolean; isStarred: boolean } | null> {
    return withFlagClient(account, async (client, beforeRequest) => {
      const lock = await client.getMailboxLock(folder);
      try {
        assertFlagUidValidity(client, expectedUidValidity, folder);
        beforeRequest();
        for await (const message of client.fetch(String(uid), { uid: true, flags: true }, { uid: true })) {
          // Never accept a sequence number or a server's unrelated FETCH response.
          if (String(message.uid) !== String(uid)) continue;
          if (!message.flags) throw new Error('IMAP flag readback omitted flags');
          return { isRead: message.flags.has('\\Seen'), isStarred: message.flags.has('\\Flagged') };
        }
        return null;
      } finally {
        lock.release();
      }
    });
  }

  async setFlag(account: EmailAccountRow, uid: number | string, folder: string, flag: string, value: boolean,
    expectedUidValidity?: number | string | null) {
    await withFlagClient(account, async (client, beforeRequest) => {
      const lock = await client.getMailboxLock(folder);
      try {
        if (expectedUidValidity !== undefined) assertFlagUidValidity(client, expectedUidValidity, folder);
        beforeRequest();
        const result = value
          ? await client.messageFlagsAdd(String(uid), [flag], { uid: true })
          : await client.messageFlagsRemove(String(uid), [flag], { uid: true });
        if (result === false) {
          throw Object.assign(new Error(`server did not apply ${flag}=${value} for uid=${uid}`), { code: 'RESOURCE_NOT_FOUND' });
        }
        // A socket error after STORE is uncertain. The durable owner reads back before
        // deciding anything; replay here could overwrite a newer user/provider edit.
      } finally {
        lock.release();
      }
    });
  }

  async createFolder(account: EmailAccountRow, path: string) {
    return withFreshClient(account, async (client) => {
      await client.mailboxCreate(path);
    });
  }

  // Ensure a mailbox exists, returning { path, created }: `path` is the real server path
  // the mailbox has under this account's personal namespace (e.g. 'INBOX.Todo' on a
  // prefixed server), `created` is true only when THIS call made it. The "create missing
  // folders" action reports both so the settings UI can show the real path and whether it
  // pre-existed. Namespace/delimiter/already-exists handling lives in ensureMailbox.
  async ensureFolder(account: EmailAccountRow, path: string, opts = {}) {
    // A native account has no IMAP session, so the folder is ensured at the provider
    // and then discovered — the discovery run is what produces the local `folders` row
    // and its `mail_folder` collection, which is why this does not write them itself.
    // The branch lives here rather than at each caller because the callers are the
    // labels capability, the folder routes and GTD, and every one of them would
    // otherwise need its own copy of the rule.
    if (account.mail_transport && account.mail_transport !== 'imap_smtp') {
      if (!account.provider_connection_id) throw new Error(`ensureFolder: account ${account.id} has no provider connection`);
      const connectionId = account.provider_connection_id;
      if (account.mail_transport === 'gmail_api') {
        const config = googleConfigFromEnv();
        const resolve = () => gmailLabelIdForPath({ connectionId, accountId: account.id, path });
        if (await resolve()) return { path, created: false };
        try {
          await gmailCreateLabel({ userId: account.user_id, connectionId, config }, path);
        } catch (error) {
          // A concurrent create is not a failure: discovery below finds the label.
          if (!(await resolve())) throw error;
        }
        await syncGmailMailLabelsForAccount({ userId: account.user_id, connectionId, accountId: account.id, config });
        if (!(await resolve())) throw new Error(`ensureFolder: Gmail did not create or discover "${path}"`);
        return { path, created: true };
      }
      const resolve = () => graphFolderIdForPath({ connectionId, accountId: account.id, path });
      if (await resolve()) return { path, created: false };
      await graphCreateMailFolder({ userId: account.user_id, connectionId, config: microsoftConfigFromEnv() }, path);
      await syncGraphMailFoldersForAccount({ userId: account.user_id, connectionId, accountId: account.id, config: microsoftConfigFromEnv() });
      if (!(await resolve())) throw new Error(`ensureFolder: Microsoft Graph did not create or discover "${path}"`);
      return { path, created: true };
    }
    return withFreshClient(account, (client) => ensureMailbox(client, path, opts));
  }

  async moveMessageGetNewUid(account: EmailAccountRow, uid: number | string, fromFolder: string, toFolder: string) {
    let newUid = null;
    try {
      await withFreshClient(account, async (client) => {
        const lock = await client.getMailboxLock(fromFolder);
        try {
          const result = await client.messageMove(String(uid), toFolder, { uid: true });
          if (result === false) throw new Error('messageMove returned false — server did not confirm move');
          if (result?.uidMap) {
            newUid = result.uidMap.get(Number(uid)) || null;
          }
        } finally {
          lock.release();
        }
      });
    } catch (caught) {
      const err = toAppError(caught);
      console.error(`moveMessageGetNewUid failed: uid=${uid}:`, err.message);
      throw err;
    }
    return newUid;
  }

  async deleteFolder(account: EmailAccountRow, path: string) {
    return withFreshClient(account, async (client) => {
      // If the pool connection has this folder selected, switch to INBOX first
      if ((openMailbox(client)?.path || '').toLowerCase() === path.toLowerCase()) {
        const lock = await client.getMailboxLock('INBOX');
        lock.release();
      }
      await client.mailboxDelete(path);
    });
  }

  async renameFolder(account: EmailAccountRow, oldPath: string, newPath: string) {
    return withFreshClient(account, async (client) => {
      await client.mailboxRename(oldPath, newPath);
    });
  }

  async emptyFolder(account: EmailAccountRow, folder: string) {
    return withFreshClient(account, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        if (!client.mailbox || client.mailbox.exists === 0) return;
        await this._deleteAllInFolder(client, folder);
      } catch (caught) {
        const err = toAppError(caught);
        const msg = (err.message || '').toLowerCase();
        // Non-fatal if folder is already empty or server reports no messages
        if (!msg.includes('no messages') && !msg.includes('empty') && !msg.includes('nothing')) throw err;
      } finally {
        lock.release();
      }
    });
  }

  // Apply a whole-folder IMAP write to every matching message in the currently-locked
  // folder, in UID-addressed chunks with a one-shot retry per chunk. A single command over
  // the whole folder (messageDelete('1:*') / messageFlagsAdd('1:*', ...)) gets throttled or
  // times out on some providers on a large folder (observed failing on a 4k+ message Trash,
  // then succeeding on a manual retry), so batch it and confirm each chunk. UID addressing
  // keeps a concurrent EXPUNGE from shifting a sequence range under us. `searchQuery` selects
  // the messages; `apply(client, range)` runs the IMAP command for a UID range and returns
  // imapflow's truthy/false result. Returns the count processed; throws (with progress) if a
  // chunk cannot be confirmed.
  async _chunkedFolderOp(client: ImapClient, folder: string, searchQuery: Parameters<ImapClient['search']>[0], apply: (client: ImapClient, range: string) => Promise<boolean>, { label = 'operation', chunkSize = 500, retryBackoffMs = 500 } = {}) {
    const uids = await searchUids(client, searchQuery);
    if (!uids || uids.length === 0) return 0;
    let done = 0;
    for (let i = 0; i < uids.length; i += chunkSize) {
      const chunk = uids.slice(i, i + chunkSize);
      const range = chunk.join(',');
      let ok = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          ok = await apply(client, range);
        } catch (err) {
          if (attempt === 1) throw err; // exhausted the retry — surface the real error
          ok = false;
        }
        if (ok) break;
        if (attempt === 0 && retryBackoffMs > 0) await new Promise(r => setTimeout(r, retryBackoffMs));
      }
      if (!ok) {
        throw new Error(`${label} could not be confirmed for ${folder} after ${done}/${uids.length} messages`);
      }
      done += chunk.length;
    }
    return done;
  }

  // Delete every message in the locked folder, chunked (see _chunkedFolderOp). The caller
  // leaves the DB rows in place on throw so the next sync reconciles.
  async _deleteAllInFolder(client: ImapClient, folder: string, opts: { label?: string; chunkSize?: number; retryBackoffMs?: number } = {}) {
    return this._chunkedFolderOp(
      client, folder, { all: true },
      (c: ImapClient, range: string) => c.messageDelete(range, { uid: true }),
      { label: 'messageDelete', ...opts },
    );
  }

  // Add \Seen to every unread message in the locked folder, chunked (see _chunkedFolderOp).
  // Searching UNSEEN only touches what needs changing (idempotent, and a no-op on an
  // already-read folder).
  async _markSeenInFolder(client: ImapClient, folder: string, opts: { label?: string; chunkSize?: number; retryBackoffMs?: number; uidSet?: string } = {}) {
    return this._chunkedFolderOp(
      client, folder, { seen: false },
      (c, range) => c.messageFlagsAdd(range, ['\\Seen'], { uid: true }),
      { label: 'messageFlagsAdd', ...opts },
    );
  }

  async markAllReadImap(account: EmailAccountRow, folder: string) {
    return withFreshClient(account, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        if (!client.mailbox || client.mailbox.exists === 0) return;
        // Chunked so a single STORE +FLAGS \Seen over a large folder can't get throttled
        // into a whole-operation failure (which would leave the DB read but the server
        // unread, and the next flag-sync would flip those rows back to unread).
        await this._markSeenInFolder(client, folder);
      } catch (caught) {
        const err = toAppError(caught);
        console.warn(`markAllRead IMAP warning for ${folder}:`, err.message);
        // Non-fatal — DB is already updated; the next sync reconciles any residual unread.
      } finally {
        lock.release();
      }
    });
  }

  async moveMessage(account: EmailAccountRow, uid: number | string, fromFolder: string, toFolder: string): Promise<number | null> {
    // Annotated rather than inferred from `null`: the UIDPLUS answer arrives as
    // `any`, so the inferred type was `null`, which made the caller's
    // `if (newUid != null)` branch look unreachable to the compiler.
    let newUid: number | null = null;
    try {
      await withFreshClient(account, async (client) => {
        const lock = await client.getMailboxLock(fromFolder);
        try {
          const result = await client.messageMove(String(uid), toFolder, { uid: true });
          if (result === false) throw new Error('messageMove returned false — server did not confirm move');
          if (result?.uidMap) newUid = result.uidMap.get(Number(uid)) || null;
        } finally {
          lock.release();
        }
      });
    } catch (caught) {
      const err = toAppError(caught);
      console.error(`moveMessage failed: uid=${uid}:`, err.message);
      throw err;
    }
    return newUid;
  }

  async permanentDeleteMessage(account: EmailAccountRow, uid: number | string, folder: string, expectedUidValidity?: number) {
    await withFreshClient(account, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        if (expectedUidValidity !== undefined) {
          const mailbox = client.mailbox;
          const currentUidValidity = mailbox && mailbox.uidValidity ? Number(mailbox.uidValidity) : null;
          if (currentUidValidity !== expectedUidValidity) {
            throw new Error(`messageDelete refused: UIDVALIDITY changed or is unavailable for ${folder}`);
          }
        }
        const result = await client.messageDelete(String(uid), { uid: true });
        if (result === false) throw new Error('messageDelete returned false — server did not confirm deletion');
      } finally {
        lock.release();
      }
    });
  }

  // Apply a label = COPY the message into the label folder, keeping the source copy.
  // Mirrors moveMessage's connection acquisition, folder lock, and error discipline,
  // but uses COPY (not MOVE) so the source row stays put and the label becomes a
  // sibling row. On UIDPLUS the copyuid is known, so the destination sibling is
  // inserted immediately (label shows without waiting for a sync). Without UIDPLUS the
  // destination UID is unknown, so we pull the folder and let the next sync ingest the
  // copy as a sibling. No _guardMoveUid is
  // needed: COPY leaves the source in place, so nothing looks like an orphan mid-flight.
  // Post-copy notification/re-evaluation is a plugin concern: the generic `afterLabelCopy`
  // hook lets the owning plugin (GTD) broadcast its refresh event and, on the deferred path,
  // reconcile once the sibling lands. copyMessage itself stays label-feature-agnostic.
  async copyMessage(accountId: string, uid: number | string, fromFolder: string, toFolder: string) {
    const accountResult = await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1', [accountId]);
    const account = accountResult.rows[0];
    if (!account) throw new Error(`copyMessage: account ${accountId} not found`);

    let newUid = null;
    try {
      await withFreshClient(account, async (client) => {
        const lock = await client.getMailboxLock(fromFolder);
        try {
          const result = await client.messageCopy(String(uid), toFolder, { uid: true });
          if (result === false) throw new Error('messageCopy returned false — server did not confirm copy');
          if (result?.uidMap) newUid = result.uidMap.get(Number(uid)) || null;
        } finally {
          lock.release();
        }
      });
    } catch (caught) {
      const err = toAppError(caught);
      console.error(`copyMessage failed: uid=${uid}:`, err.message);
      throw err;
    }

    // Hand off to label plugins (GTD broadcasts its section-refresh and, on the deferred path,
    // reconciles once the sibling lands — see plugins/gtd/hooks.js afterLabelCopy). Fired before
    // the sibling INSERT to preserve the historical emit-then-insert order; `newUid` tells the
    // plugin whether the sibling is available now (UIDPLUS) or deferred to a destination sync
    // (null). The hook swallows per-plugin errors and the plugin's deferred work is fire-and-
    // forget, so this never blocks or breaks the copy.
    await pluginRegistry.runHook('afterLabelCopy', { mgr: this.pluginFacade, account, toFolder, fromFolder, srcUid: uid, newUid });

    if (newUid == null) return null;

    await insertCopiedSibling(accountId, uid, fromFolder, toFolder, newUid);
    return newUid;
  }

  // Remove a single label = delete ONE folder's copy of the message, leaving the other
  // sibling rows intact. IMAP delete/expunge mechanics reuse permanentDeleteMessage (which
  // locks the folder and deletes that uid); the DB delete is scoped to that one folder's row.
  // If the IMAP delete throws, the DB row is left in place so the two never silently diverge.
  // Post-remove notification is a plugin concern (generic `afterLabelRemove` hook), so this
  // stays label-feature-agnostic.
  async removeMessageCopy(accountId: string, uid: number | string, folder: string) {
    const accountResult = await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1', [accountId]);
    const account = accountResult.rows[0];
    if (!account) throw new Error(`removeMessageCopy: account ${accountId} not found`);

    // A label copy on a native account is removed at the provider, the same way the
    // copy itself was made: `permanentDeleteMessage` below is an IMAP call, and the
    // GTD transition path reaches this method, so without this branch a native
    // account would build label copies and then fail to remove them.
    if (account.mail_transport && account.mail_transport !== 'imap_smtp') {
      const row = await query<{ id: string; provider_message_id: string | null }>(
        'SELECT id, provider_message_id FROM messages WHERE account_id = $1 AND uid = $2 AND folder = $3',
        [accountId, uid, folder],
      );
      const copy = row.rows[0];
      if (copy?.provider_message_id && account.provider_connection_id) {
        const removed = await deleteGraphMessagePermanently({
          userId: account.user_id,
          accountId,
          connectionId: account.provider_connection_id,
          config: microsoftConfigFromEnv(),
          resourceId: copy.id,
          providerMessageId: copy.provider_message_id,
        });
        if (!removed.deleted) {
          // Not confirmed: the local row stays, so the next delta reconciles rather
          // than Inboxora forgetting a copy the mailbox still holds.
          throw new Error(`removeMessageCopy: Microsoft Graph did not confirm the removal (${removed.code ?? 'unknown'})`);
        }
      }
      const removedRow = await deleteMessageCopyRow(accountId, uid, folder);
      await pluginRegistry.runHook('afterLabelRemove', { mgr: this.pluginFacade, account, folder, uid });
      return removedRow;
    }

    await this.permanentDeleteMessage(account, uid, folder);
    const result = await deleteMessageCopyRow(accountId, uid, folder);
    // Removing a label copy changes label-feed data — let plugins broadcast their refresh.
    await pluginRegistry.runHook('afterLabelRemove', { mgr: this.pluginFacade, account, folder, uid });
    return result;
  }

  // Move a batch of UIDs from one folder to another in a single IMAP command.
  // Returns { uidMap, succeeded, failed } where succeeded/failed are subsets of
  // the input uids array.
  //
  // When the server returns a uidMap (UIDPLUS), use it directly.
  // When no uidMap is returned (no UIDPLUS), attempt UID reconciliation via
  // destination UIDNEXT so the DB can store the correct new UIDs.
  // On command failure, verifies via UID SEARCH and confirms destination arrival
  // before trusting the source-absence result.
  async bulkMoveMessages(account: EmailAccountRow, uids: Array<number | string>, fromFolder: string, toFolder: string) {
    if (!uids.length) return { uidMap: new Map(), succeeded: [], failed: [] };
    let destUidNextBefore = null;

    // Capture UIDNEXT on a dedicated connection so a STATUS failure (e.g. toFolder
    // is the currently selected mailbox on a pooled connection) cannot corrupt the
    // connection used for the actual move.
    try {
      const status = await withFreshClient(account, async (client) => {
        return await client.status(toFolder, { uidNext: true });
      });
      destUidNextBefore = status?.uidNext ?? null;
    } catch (caught) {
      const statusErr = toAppError(caught);
      console.warn(`bulkMoveMessages STATUS ${toFolder} failed (${statusErr.message}) — reconciliation skipped`);
    }

    try {
      const serverUidMap = await withFreshClient(account, async (client) => {
        const lock = await client.getMailboxLock(fromFolder);
        try {
          const result = await client.messageMove(uids.map(Number), toFolder, { uid: true });
          if (result === false) throw new Error('bulk messageMove returned false — server did not confirm move');
          return result?.uidMap?.size ? result.uidMap : null;
        } finally {
          lock.release();
        }
      });

      if (serverUidMap) {
        // #407 fix: report only what the server actually moved. A requested UID the server did
        // NOT move (absent from the UIDPLUS map) is a row our local DB believed lived at that UID
        // but the server no longer had there — a destructive op meeting stale identity (rapid
        // re-archive, a concurrent move, or a UIDVALIDITY shift). The old code reported every UID
        // as succeeded, which made callers delete the local source row for a message that was
        // never moved (a transient wrong-deletion) and silently defeated inboxRules' failure
        // guards. Returning it in `failed` leaves the local row for the next sync to reconcile.
        // `stale_mutation_uid` also measures how often this race actually fires.
        const succeeded = uids.filter((u: number | string) => serverUidMap.has(Number(u)));
        const failed = uids.filter(u => !serverUidMap.has(Number(u)));
        if (failed.length) recordSyncSignal('stale_mutation_uid', { accountId: account.id, magnitude: failed.length });
        return { uidMap: serverUidMap, succeeded, failed };
      }

      // Move succeeded but the server returned no UIDPLUS map. Some servers (e.g. Dovecot/
      // PurelyMail) return an empty map precisely when the batch contains a stale UID — the #407
      // case — so reconcile by UID SEARCH rather than blindly claiming success, which would delete
      // local rows for messages that never moved and lose the destination UIDs of the ones that
      // did. `stale_mutation_uid` records the inferred stale count.
      const bySearch = await this._reconcileMoveBySearch(account, uids, fromFolder, toFolder, destUidNextBefore);
      if (bySearch.staleCount) {
        recordSyncSignal('stale_mutation_uid', { accountId: account.id, magnitude: bySearch.staleCount });
        // The batch is reported all-failed, so the caller leaves local rows untouched. The
        // genuinely-moved messages have already left the source (the server EXPUNGEd them, and the
        // persistent IDLE connection reconciles the source shortly) but are not yet in the local
        // destination. Pull the destination now so they reappear promptly instead of at the next
        // periodic sync — the same on-demand resync the routes already do for non-UIDPLUS moves.
        // Fire-and-forget; syncFolderOnDemand de-dups concurrent runs for the same folder.
        if (toFolder !== fromFolder) {
          this.syncFolderOnDemand(account, toFolder)
            .catch(err => console.warn(`bulkMoveMessages: post-stale destination resync failed (${err.message})`));
        }
      }
      return { uidMap: bySearch.uidMap, succeeded: bySearch.succeeded, failed: bySearch.failed };

    } catch (caught) {
      const err = toAppError(caught);
      console.warn(`bulkMoveMessages ${fromFolder} → ${toFolder}: batch failed (${err.message}), verifying via UID SEARCH`);
      // A thrown move may have applied partway; reconcile by search to report what actually moved.
      // Not counted as stale_mutation_uid — this is a move failure, not a stale-identity meeting.
      const bySearch = await this._reconcileMoveBySearch(account, uids, fromFolder, toFolder, destUidNextBefore);
      return { uidMap: bySearch.uidMap, succeeded: bySearch.succeeded, failed: bySearch.failed };
    }
  }

  // Reconcile a move whose UIDPLUS map is unavailable — the server returned an empty map (some
  // servers do this when the batch contains a stale UID, the #407 case), or the move threw partway.
  // Determines succeeded/failed by which requested UIDs still remain in the source, and rebuilds a
  // destination uidMap only when the counts line up exactly. The pure decision lives in
  // classifyMoveBySearch; this method just does the two IMAP searches and the sorted-order mapping.
  // Returns { uidMap, succeeded, failed, staleCount } (staleCount is the inferred stale-UID count,
  // or null when it could not be determined).
  async _reconcileMoveBySearch(account: EmailAccountRow, uids: Array<number | string>, fromFolder: string, toFolder: string, destUidNextBefore: number | null | undefined) {
    let remaining;
    try {
      remaining = await withFreshClient(account, async (client) => {
        const lock = await client.getMailboxLock(fromFolder);
        try { return await searchUids(client, { uid: uids.join(',') }); }
        finally { lock.release(); }
      });
    } catch (caught) {
      const searchErr = toAppError(caught);
      console.error(`bulkMoveMessages: source UID SEARCH failed (${searchErr.message}) — leaving all ${uids.length} for next sync`);
      return { uidMap: new Map(), succeeded: [], failed: uids, staleCount: null };
    }

    let destArrived = null;
    let destNew: number[] = [];
    if (destUidNextBefore !== null) {
      try {
        destNew = await withFreshClient(account, async (client) => {
          const lock = await client.getMailboxLock(toFolder);
          try { return await searchUids(client, { uid: `${destUidNextBefore}:*` }); }
          finally { lock.release(); }
        });
        destArrived = destNew.length;
      } catch (caught) {
        const destErr = toAppError(caught);
        console.warn(`bulkMoveMessages: destination verification failed (${destErr.message}) — trusting source-absence`);
      }
    }

    const c = classifyMoveBySearch(uids, remaining, destArrived);
    if (c.staleCount) {
      console.warn(`bulkMoveMessages ${fromFolder} → ${toFolder}: ${c.staleCount} stale UID(s) in batch — reporting all ${uids.length} failed for the next sync to reconcile`);
    }
    // IMAP MOVE assigns destination UIDs in ascending source-UID order, so sort both sides before
    // zipping. Only mappable when exactly as many arrived as left the source.
    const uidMap = new Map();
    if (c.mappable) {
      const sortedSrc = c.succeeded.map(Number).sort((a, b) => a - b);
      const sortedNew = [...destNew].sort((a, b) => a - b);
      sortedSrc.forEach((uid: number | string, i) => uidMap.set(uid, sortedNew[i]));
    }
    return { uidMap, succeeded: c.succeeded, failed: c.failed, staleCount: c.staleCount };
  }

  // Permanently delete a batch of UIDs already in the given folder (two-step:
  // flag \Deleted + expunge) in a single IMAP command sequence.
  // Returns { succeeded, failed } — subsets of the input uids array.
  //
  // With UIDPLUS: UID EXPUNGE targets only the specified UIDs — safe.
  // Without UIDPLUS: plain EXPUNGE removes ALL \Deleted messages in the mailbox.
  // To prevent collateral damage, we temporarily unflag any other \Deleted messages
  // before expunging, then restore them in a finally block.
  async bulkPermanentDelete(account: EmailAccountRow, uids: Array<number | string>, folder: string) {
    if (!uids.length) return { succeeded: [], failed: [] };
    try {
      await withFreshClient(account, async (client) => {
        const lock = await client.getMailboxLock(folder);
        try {
          const hasUidPlus = client.capabilities?.has('UIDPLUS');
          if (hasUidPlus) {
            const result = await client.messageDelete(uids.map(String).join(','), { uid: true });
            if (result === false) throw new Error('bulk messageDelete returned false — server did not confirm deletion');
          } else {
            // No UIDPLUS: protect other \Deleted messages from the broad EXPUNGE.
            const ourSet = new Set(uids.map(Number));
            const allDeleted = await searchUids(client, { deleted: true });
            const othersDeleted = allDeleted.filter((uid: number | string) => !ourSet.has(Number(uid)));
            if (othersDeleted.length > 0) {
              await client.messageFlagsRemove(othersDeleted.join(','), ['\\Deleted'], { uid: true });
            }
            try {
              const result = await client.messageDelete(uids.map(String).join(','), { uid: true });
              if (result === false) throw new Error('bulk messageDelete returned false — server did not confirm deletion');
            } finally {
              if (othersDeleted.length > 0) {
                await client.messageFlagsAdd(othersDeleted.join(','), ['\\Deleted'], { uid: true });
              }
            }
          }
        } finally {
          lock.release();
        }
      });
      return { succeeded: uids, failed: [] };
    } catch (caught) {
      const err = toAppError(caught);
      console.warn(`bulkPermanentDelete ${folder}: batch failed (${err.message}), verifying via UID SEARCH`);
      try {
        const remaining = await withFreshClient(account, async (client) => {
          const lock = await client.getMailboxLock(folder);
          try {
            return await searchUids(client, { uid: uids.join(',') });
          } finally {
            lock.release();
          }
        });
        const remainingSet = new Set(remaining.map(Number));
        const succeeded = uids.filter((uid: number | string) => !remainingSet.has(Number(uid)));
        const failed    = uids.filter((uid: number | string) =>  remainingSet.has(Number(uid)));
        if (succeeded.length) {
          console.log(`bulkPermanentDelete: ${succeeded.length}/${uids.length} messages confirmed deleted via UID SEARCH`);
        }
        return { succeeded, failed };
      } catch (caught) {
        const searchErr = toAppError(caught);
        console.error(`bulkPermanentDelete: UID SEARCH verification failed: ${searchErr.message}`);
        return { succeeded: [], failed: uids };
      }
    }
  }

  async syncNow(userId: string, accountId = null) {
    const result = await query<EmailAccountRow>(
      `SELECT * FROM email_accounts WHERE user_id = $1 AND enabled = true AND protocol = $2 AND ${IMAP_TRANSPORT_GUARD}`,
      [userId, 'imap']
    );
    const accounts = accountId
      ? result.rows.filter(a => a.id === accountId)
      : result.rows;

    await Promise.all(accounts.map(async (account) => {
      // Guard against overlapping syncs — interval sync may already be running
      if (this.syncingAccounts.has(account.id)) {
        console.log(`syncNow: ${logAccount(account)} already syncing, skipping`);
        return;
      }
      const client = this.connections.get(account.id);
      if (!client) {
        console.log(`syncNow: ${logAccount(account)} not connected, reconnecting`);
        await this.connectAccount(account);
        return;
      }
      this.syncingAccounts.add(account.id);
      this.syncStartedAt.set(account.id, Date.now());
      let usedFreshSyncClient = false;
      try {
        // noBodyParts=true: metadata-only, same as the periodic interval sync.
        // Bodies are cached on first open; fetching them here would slow manual refresh.
        // For freshInboxSync providers (PurelyMail) the persistent connection can be "deaf"
        // to new mail, so a manual refresh must use a brand-new login too — otherwise the
        // button is less reliable than the automatic poll it's meant to shortcut.
        if (providerProfile(account).freshInboxSync) {
          usedFreshSyncClient = true;
          await this._syncInboxWithFreshLogin(account);
        } else {
          await this.syncMessages(account, client, 'INBOX', 20, false, true);
        }
        console.log(`syncNow complete: ${logAccount(account)}`);
      } catch (caught) {
        const err = toAppError(caught);
        console.error(`syncNow error for ${logAccount(account)}:`, err.message);
        // Identity-guard: if this manual refresh hung and the staleness check meanwhile
        // reconnected a fresh client into the map slot, tear down ONLY the client this
        // syncNow used — never the healthy successor. Skip teardown entirely when the error
        // came from a fresh login (its own connection), not the persistent one.
        if (!usedFreshSyncClient) {
          const conn = this.connections.get(account.id);
          if (conn && conn === client) {
            try { await conn.logout(); } catch { /* already disconnected */ }
            this.connections.delete(account.id);
          }
        }
      } finally {
        this.syncingAccounts.delete(account.id);
        this.syncStartedAt.delete(account.id);
      }
    }));

    this.broadcast({ type: 'sync_complete', accountId: accountId || null }, userId);
  }

  // Manual folder-structure resync (sidebar "Sync folders now" / accounts page).
  // Metadata-only LIST + upsert, so it skips the syncingAccounts lock — safe to
  // run alongside a message sync. Disconnected accounts reconnect instead, which
  // runs syncFolders as part of connectAccount's startup sequence.
  async syncFoldersNow(userId: string, accountId = null) {
    const result = await query<EmailAccountRow>(
      `SELECT * FROM email_accounts WHERE user_id = $1 AND enabled = true AND protocol = $2 AND ${IMAP_TRANSPORT_GUARD}`,
      [userId, 'imap']
    );
    const accounts = accountId
      ? result.rows.filter(a => a.id === accountId)
      : result.rows;

    await Promise.all(accounts.map(async (account) => {
      try {
        const client = this.connections.get(account.id);
        if (!client) {
          console.log(`syncFoldersNow: ${logAccount(account)} not connected, reconnecting`);
          await this.connectAccount(account);
        } else {
          // Timeboxed like the initial connect sync (see connectAccount) so a
          // hung LIST can't wedge the manual-resync request.
          await raceTimeout(this.syncFolders(account, client), 20000, 'Manual folder sync');
        }
        this.lastFolderSyncAt.set(account.id, Date.now());
        this.broadcast({ type: 'folders_synced', accountId: account.id }, account.user_id);
      } catch (caught) {
        const err = toAppError(caught);
        console.error(`syncFoldersNow error for ${logAccount(account)}:`, err.message);
      }
    }));
  }

  startSnoozeWatcher() {
    this._snoozeWakeupRunning = false;
    this._snoozeWatcherTimer = setInterval(() => {
      if (this._snoozeWakeupRunning) return;
      this._snoozeWakeupRunning = true;
      this._runSnoozeWakeup()
        .catch(err => console.error('Snooze wakeup error:', err.message))
        .finally(() => { this._snoozeWakeupRunning = false; });
    }, 60_000);
  }

  /**
   * Wake one snoozed Microsoft Graph message: move it back and mark it unread.
   *
   * The move goes through the same helper the snooze itself uses, so the "adopt the
   * identity a Graph move returns" rule is not implemented twice. Marking it unread
   * is a flag mutation on the *new* id, because the old one no longer exists after
   * the move.
   *
   * Returns false when the provider did not confirm, which the caller turns into a
   * thrown error so the snooze record survives and the row is retried next cycle
   * rather than being dropped.
   */
  private async wakeSnoozedGraphMessage(
    account: EmailAccountRow,
    row: { user_id: string; account_id: string; message_id: string; provider_message_id: string | null; original_folder: string },
  ): Promise<boolean> {
    if (!account.provider_connection_id || !row.provider_message_id) return false;
    const config = microsoftConfigFromEnv();
    const moved = await moveGraphMessageToFolder({
      userId: row.user_id,
      accountId: row.account_id,
      connectionId: account.provider_connection_id,
      config,
      resourceId: row.message_id,
      providerMessageId: row.provider_message_id,
      destinationPath: row.original_folder,
    });
    if (!moved.moved) {
      console.warn(`Snooze wakeup: Microsoft Graph did not move message ${row.message_id} back to ${row.original_folder}`);
      return false;
    }
    const payload = { providerMessageId: moved.newProviderMessageId, flag: '\\Seen', value: false, intentAt: new Date().toISOString() };
    await runProviderMutation(
      {
        userId: row.user_id,
        channel: 'worker',
        operation: 'update',
        accountId: row.account_id,
        resourceId: row.message_id,
        ...graphFlagIntent({ messageId: row.message_id, write: payload }),
        payload,
        retry: { delaySeconds: 300 },
      },
      graphFlagMutationAdapter({ api: { userId: row.user_id, connectionId: account.provider_connection_id, config } }),
    ).catch(error => console.warn('Snooze wakeup: could not mark the message unread on Microsoft Graph:', error instanceof Error ? error.message : error));
    await query('UPDATE messages SET is_read = false, read_changed_at = NOW() WHERE id = $1', [row.message_id]);
    return true;
  }

  /**
   * Wake one snoozed Gmail API message: move it back and mark it unread.
   *
   * Gmail keeps the message's identity across a label change, so unlike Graph there
   * is no new provider id or uid to adopt; the shared move helper re-homes the local
   * row itself. The unread flag goes through the durable flag journal
   * (`mailFlagState`), which is also what projects `UNREAD` back onto the local row
   * once Gmail confirms.
   *
   * The move and the unread write fail separately: when the move already happened but
   * the unread write could not be journaled, the snooze record is kept and re-pointed
   * at the destination folder. The next cycle then retries only the unread write
   * instead of re-applying the move (which could undo later label edits) or dropping
   * the record with the message still read.
   *
   * Folder counts are never adjusted incrementally here: the move marker cannot
   * prove whether an earlier delta ran, so Gmail counts are reconciled from the rows
   * instead (once, in the transaction that drops the record).
   */
  private async wakeSnoozedGmailMessage(
    account: EmailAccountRow,
    row: { snooze_id: string; user_id: string; account_id: string; message_id: string; provider_message_id: string | null; original_folder: string; snoozed_folder: string; is_read: boolean | null },
  ): Promise<boolean> {
    const connectionId = account.provider_connection_id;
    const providerMessageId = row.provider_message_id;
    if (!connectionId || !providerMessageId) return false;
    const config = googleConfigFromEnv();
    // A previous cycle moved the message but could not journal the unread write:
    // snoozed_folder now names the destination and the move's counts are applied.
    const unreadOnly = row.snoozed_folder === row.original_folder;
    if (!unreadOnly) {
      const intentAt = `snooze-wakeup:${row.snooze_id}`;
      const move = (intent: string) => moveGmailMessageToLabel({
        userId: row.user_id,
        accountId: row.account_id,
        connectionId,
        config,
        resourceId: row.message_id,
        providerMessageId,
        destinationPath: row.original_folder,
        sourcePath: row.snoozed_folder,
        // Stable across wakeup retries: a retry after an unknown outcome must replay
        // the journal entry instead of re-sending the label change, which could
        // restore a folder the user has edited since.
        intentAt: intent,
        // The marker commits with the local row in one transaction: if it cannot be
        // written, the row is not re-homed either and the record still matches the
        // snoozed folder, so the next cycle retries instead of losing the record.
        onProjected: async (client, updated) => {
          if (updated === 0) return;
          await client.query('UPDATE snoozed_messages SET snoozed_folder = $1 WHERE id = $2', [row.original_folder, row.snooze_id]);
        },
      });
      let moved = await move(intentAt);
      if (!moved.moved && moved.code === 'MUTATION_OUTCOME_UNKNOWN') {
        // The journal replays the unknown outcome instead of calling Gmail. Read the
        // provider's labels and decide: if the message is still in the source or
        // already in the destination, one informed retry with a fresh intent is safe
        // because it only removes the source and adds the destination.
        const state = await gmailMessageMoveState({
          userId: row.user_id,
          accountId: row.account_id,
          connectionId,
          config,
          providerMessageId,
          sourcePath: row.snoozed_folder,
          destinationPath: row.original_folder,
        }).catch(error => {
          console.warn('Snooze wakeup: could not read Gmail labels for a parked move:', error instanceof Error ? error.message : error);
          return null;
        });
        if (state && (state.inSource || state.inDestination)) {
          moved = await move(`${intentAt}:retry:${Date.now()}`);
        }
      }
      if (!moved.moved) {
        console.warn(`Snooze wakeup: Gmail did not move message ${row.message_id} back to ${row.original_folder}`);
        return false;
      }
    }
    try {
      const flagWrite = {
        userId: row.user_id,
        account,
        accountId: row.account_id,
        messageId: row.message_id,
        providerMessageId,
        flag: '\\Seen',
        value: false,
      };
      // Cleanup recovery resumes the intent the journal already holds instead of
      // reserving a new generation; a terminal row is reported by its outcome.
      let outcome = unreadOnly ? await resumeGmailMessageFlag(flagWrite) : null;
      // No row means the earlier enqueue never persisted: retry it, but only by
      // inserting if still absent. A message that merely reads as read proves
      // nothing (that may predate the move), and a user read that committed after
      // the lookup above must not be replaced by a fresh unread generation.
      if (!outcome) outcome = unreadOnly ? await recoverGmailMessageFlag(flagWrite) : await pushGmailMessageFlag(flagWrite);
      if (outcome?.status === 'permanent') {
        // The unread write cannot be retried. Keep the record (and its marker),
        // reconcile the folders the move already changed, and surface the failure.
        console.error(`Snooze wakeup: Gmail rejected marking message ${row.message_id} unread (${outcome.code ?? 'unknown'}); keeping the snooze record`);
        await withTransaction(client => refreshGmailFolderCounts(client, row.account_id));
        return false;
      }
      // A confirmed (or reconciled) write runs publish(), which recounts the
      // destination folder; anything else is retried by the flag worker. Either way
      // the tail reconciles the counts from the rows, so no delta is inferred here.
      const unreadCounted = outcome !== null && (outcome.status === 'confirmed' || outcome.code === 'RECONCILED_PROVIDER_STATE');
      if (outcome && outcome.status !== 'confirmed' && outcome.status !== 'accepted' && !unreadCounted) {
        console.warn(`Snooze wakeup: Gmail did not confirm marking message ${row.message_id} unread (${outcome.status}${outcome.code ? `: ${outcome.code}` : ''})`);
      }
      return true;
    } catch (error) {
      console.warn('Snooze wakeup: could not mark the message unread on Gmail:', error instanceof Error ? error.message : error);
      // The record (and its marker) stay so the unread write is retried, but the
      // move already changed the folders: reconcile them from the rows now.
      // Recounting is idempotent, so the recovery cycle may safely do it again.
      await withTransaction(client => refreshGmailFolderCounts(client, row.account_id));
      return false;
    }
  }

  /** Wake one snoozed native message through the provider that owns it. */
  private async wakeSnoozedNativeMessage(
    account: EmailAccountRow,
    row: { snooze_id: string; user_id: string; account_id: string; message_id: string; provider_message_id: string | null; original_folder: string; snoozed_folder: string; is_read: boolean | null },
  ): Promise<boolean> {
    if (account.mail_transport === 'microsoft_graph') return this.wakeSnoozedGraphMessage(account, row);
    if (account.mail_transport === 'gmail_api') return this.wakeSnoozedGmailMessage(account, row);
    return false;
  }

  async _runSnoozeWakeup() {
    // Find snoozed messages whose snooze_until has passed and which are still in
    // the snoozed folder (joined via stable Message-ID header).
    const due = await query<{ snooze_id: string; user_id: string; account_id: string; message_id: string; provider_message_id: string | null; message_id_header: string; original_folder: string; snoozed_folder: string; uid: number | string; is_read: boolean | null }>(`
      SELECT sm.id AS snooze_id, sm.user_id, sm.account_id,
             m.id AS message_id, m.provider_message_id,
             sm.message_id_header, sm.original_folder, sm.snoozed_folder, m.uid, m.is_read
      FROM snoozed_messages sm
      JOIN messages m ON m.account_id = sm.account_id
                     AND m.message_id = sm.message_id_header
                     AND m.folder = sm.snoozed_folder
                     AND m.is_deleted = false
      WHERE sm.snooze_until <= NOW()
    `);

    for (const row of due.rows) {
      try {
        const accountResult = await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1', [row.account_id]);
        if (!accountResult.rows.length) continue;
        const account = accountResult.rows[0];

        // Guard source UID before the IMAP move so reconcileDeletes cannot delete
        // the DB row if an EXPUNGE arrives from the Snoozed folder while the move
        // is in flight.
        // A native account wakes through its provider, which re-homes the row itself
        // (Graph re-identifies the message on every move; Gmail keeps the identity and
        // only changes labels), so the IMAP branch below — with its UIDPLUS and
        // non-UIDPLUS cases — is skipped entirely. The snooze record, the counts and
        // the broadcast after this block are shared.
        if (account.mail_transport === 'microsoft_graph' || account.mail_transport === 'gmail_api') {
          const woken = await this.wakeSnoozedNativeMessage(account, row);
          if (!woken) throw new Error(`${account.mail_transport} did not confirm the snooze wakeup`);
          if (account.mail_transport === 'gmail_api') {
            // One mechanism for Gmail counts: reconcile them from the rows in the
            // same transaction that drops the record. A retry then repeats the
            // whole step instead of racing an unawaited delta against the recount.
            await withTransaction(async client => {
              await refreshGmailFolderCounts(client, row.account_id);
              await client.query('DELETE FROM snoozed_messages WHERE id = $1', [row.snooze_id]);
            });
          } else {
            await query('DELETE FROM snoozed_messages WHERE id = $1', [row.snooze_id]);
            adjustFolderCounts(row.account_id, row.snoozed_folder, -1, row.is_read ? 0 : -1);
            adjustFolderCounts(row.account_id, row.original_folder, 1, 1);
          }
          this.broadcast({ type: 'snooze_wakeup', accountId: row.account_id }, row.user_id);
          continue;
        }

        this._guardMoveUid(row.account_id, row.snoozed_folder, row.uid);
        let newUid;
        try {
          // Move back to original folder
          newUid = await this.moveMessageGetNewUid(
            account, row.uid, row.snoozed_folder, row.original_folder
          );

          // Mark as unread so the user notices it
          if (newUid) {
            await this.setFlag(account, newUid, row.original_folder, '\\Seen', false);
          } else if (row.message_id_header) {
            // No UIDPLUS — server moved the message but returned no UID map.
            // Search the destination folder by Message-ID to locate and unflag \Seen.
            try {
              await withFreshClient(account, async (client) => {
                const lock = await client.getMailboxLock(row.original_folder);
                try {
                  const uids = await searchUids(client, { header: { 'Message-ID': row.message_id_header } });
                  if (uids.length > 0) {
                    const r = await client.messageFlagsRemove(String(uids[0]), ['\\Seen'], { uid: true });
                    if (r === false) console.warn(`Snooze wakeup: messageFlagsRemove returned false for ${row.original_folder}`);
                  } else {
                    console.warn(`Snooze wakeup: could not find message in ${row.original_folder} to mark unread (Message-ID: ${row.message_id_header})`);
                  }
                } finally {
                  lock.release();
                }
              });
            } catch (caught) {
              const err = toAppError(caught);
              console.warn(`Snooze wakeup: could not mark message unread on server (no UIDPLUS): ${err.message}`);
            }
          }

          // Update DB: change folder, mark unread, and update UID if the move returned one.
          if (newUid != null) {
            await query(
              'UPDATE messages SET folder = $1, is_read = false, read_changed_at = NOW(), uid = $4 WHERE account_id = $2 AND message_id = $3 AND folder = $5',
              [row.original_folder, row.account_id, row.message_id_header, newUid, row.snoozed_folder]
            );
          } else {
            // Non-UIDPLUS: DB holds the stale source UID at the destination. Guard it so
            // reconcileDeletes does not treat it as an orphan before the next sync corrects it.
            this._guardMoveUid(row.account_id, row.original_folder, row.uid);
            await query(
              'UPDATE messages SET folder = $1, is_read = false, read_changed_at = NOW() WHERE account_id = $2 AND message_id = $3 AND folder = $4',
              [row.original_folder, row.account_id, row.message_id_header, row.snoozed_folder]
            );
            setTimeout(() => this._unguardMoveUid(row.account_id, row.original_folder, row.uid), 10_000);
          }
        } finally {
          this._unguardMoveUid(row.account_id, row.snoozed_folder, row.uid);
        }

        // Remove snooze record
        await query('DELETE FROM snoozed_messages WHERE id = $1', [row.snooze_id]);

        // Update folder counts: message leaves Snoozed and re-enters original_folder as unread.
        // row.is_read reflects the read state in the Snoozed folder before the move.
        adjustFolderCounts(row.account_id, row.snoozed_folder, -1, row.is_read ? 0 : -1);
        adjustFolderCounts(row.account_id, row.original_folder, 1, 1); // always +1 unread on wakeup

        // Notify the user's open clients so the message reappears
        this.broadcast({ type: 'snooze_wakeup', accountId: row.account_id }, row.user_id);

        console.log(`Snooze wakeup: message ${row.message_id_header} restored to ${row.original_folder}`);
      } catch (caught) {
        const err = toAppError(caught);
        console.error(`Snooze wakeup failed for snooze_id ${row.snooze_id}:`, err.message);
      }
    }

    // Clean up orphaned snooze records whose message has left the snoozed folder
    // (e.g. user manually moved it out) and are at least 5 minutes past due.
    await query(`
      DELETE FROM snoozed_messages sm
      WHERE sm.snooze_until <= NOW() - INTERVAL '5 minutes'
        AND NOT EXISTS (
          SELECT 1 FROM messages m
          WHERE m.account_id = sm.account_id
            AND m.message_id = sm.message_id_header
            AND m.folder = sm.snoozed_folder
            AND m.is_deleted = false
        )
    `);
  }

  /** Register an authenticated socket in the per-user fan-out index. */
  trackMailSocket(ws: MailSocket, userId: string): void {
    ws.userId = userId; // untrack() and the fallback scan identify the owner from it
    let sockets = this._wsByUser.get(userId);
    if (!sockets) this._wsByUser.set(userId, sockets = new Set());
    sockets.add(ws);
  }

  /** Remove a socket (closed, or dropped for being too slow). Idempotent. */
  untrackMailSocket(ws: MailSocket): void {
    const userId = ws.userId;
    if (!userId) return;
    const sockets = this._wsByUser.get(userId);
    if (!sockets) return;
    sockets.delete(ws);
    if (!sockets.size) this._wsByUser.delete(userId);
  }

  /** Deliver one event to one socket, or dispose of it when it cannot keep up. */
  private _deliverToSocket(ws: MailSocket, message: string): void {
    if (ws.readyState !== 1) return;
    if ((ws.bufferedAmount ?? 0) > MAX_WS_BUFFERED_BYTES) {
      this.untrackMailSocket(ws);
      console.warn(`Dropping a slow WebSocket client (${ws.bufferedAmount} buffered bytes)`);
      try { if (ws.terminate) ws.terminate(); else ws.close?.(1013, 'Slow client'); } catch { /* already gone */ }
      return;
    }
    try { ws.send(message); } catch (err) {
      console.error('WebSocket broadcast send error:', toAppError(err).message);
      this.untrackMailSocket(ws);
      try { ws.terminate?.(); } catch { /* already gone */ }
    }
  }

  /** Fan one serialized event out to the owner's sockets (or all, for a global event). */
  private _fanout(message: string, userId: string | null): void {
    if (!userId) {
      for (const ws of this.wss.clients) this._deliverToSocket(ws, message);
      return;
    }
    const tracked = this._wsByUser.get(userId);
    if (tracked) {
      // Snapshot: dropping a slow socket mutates the set while we iterate.
      for (const ws of [...tracked]) this._deliverToSocket(ws, message);
      return;
    }
    // A server that never registered sockets (tests, alternate transports)
    // keeps the previous full scan with the owner filter.
    for (const ws of this.wss.clients) if (ws.userId === userId) this._deliverToSocket(ws, message);
  }

  broadcast(data: unknown, userId: string | null = null): void {
    const type = (data as { type?: string } | null)?.type;
    recordBroadcast(type);
    // Every event that can change a message's folder, read state, category set or
    // existence invalidates that user's cached count endpoints. Broadcasts are the
    // one fan-out every mail mutation already passes through, so the caches cannot
    // be left stale by a path that forgot its own invalidation. Other events
    // (connection state, folder metadata) keep the cache.
    if (userId && type && MAIL_COUNT_MUTATION_EVENTS.has(type)) invalidateMailCounts(userId);
    const message = JSON.stringify(data);
    const payload = data as { accountId?: unknown; folder?: unknown } | null;
    const accountId = typeof payload?.accountId === 'string' ? payload.accountId : null;
    if (userId && accountId && type && COALESCED_BROADCAST_TYPES.has(type)) {
      // Bursts of refresh hints for one account collapse into the newest one.
      const folder = typeof payload?.folder === 'string' ? payload.folder : '';
      const key = `${userId}:${accountId}:${type}:${folder}`;
      const pending = this._pendingBroadcasts.get(key);
      if (pending) {
        pending.message = message;
        return;
      }
      const entry = { userId, message, timer: undefined as unknown as ReturnType<typeof setTimeout> };
      entry.timer = setTimeout(() => {
        if (this._pendingBroadcasts.get(key) === entry) this._pendingBroadcasts.delete(key);
        this._fanout(entry.message, entry.userId);
      }, BROADCAST_COALESCE_MS);
      entry.timer.unref?.();
      this._pendingBroadcasts.set(key, entry);
      return;
    }
    this._fanout(message, userId);
  }

  // Guard a specific (accountId, folder, uid) triple so reconcileDeletes skips it.
  // Ref-counted so overlapping guards on the same triple (e.g. a bulk move holding it
  // for the whole batch while an inbox-rule move guards the same message) compose: an
  // unguard only frees the triple once the LAST holder releases it, so one operation
  // cannot strip another's in-flight protection.
  _guardMoveUid(accountId: string, folder: string, uid: number | string) {
    const key = `${accountId}:${folder}:${uid}`;
    this._pendingMoveUids.set(key, (this._pendingMoveUids.get(key) || 0) + 1);
  }

  _unguardMoveUid(accountId: string, folder: string, uid: number | string) {
    const key = `${accountId}:${folder}:${uid}`;
    const n = (this._pendingMoveUids.get(key) || 0) - 1;
    if (n > 0) this._pendingMoveUids.set(key, n);
    else this._pendingMoveUids.delete(key);
  }

  _isMoveUidGuarded(accountId: string, folder: string, uid: number | string) {
    return this._pendingMoveUids.has(`${accountId}:${folder}:${uid}`);
  }

  // Fire-and-forget antispam hook for newly inserted rows. The sync and
  // backfill loops must never await classification: failures only log. The
  // `imap` object passed here is intentionally narrow (move + guards +
  // broadcast) so the pipeline never imports the manager itself.
  classifySpamForIngest(messageRowId: string, opts: { deferAutoMove: boolean; headers: SpamClassifyInput['headers'] }): void {
    const manager = this;
    void (async () => {
      try {
        await classifyAndTagMessage(messageRowId, {
          deferAutoMove: opts.deferAutoMove,
          headers: opts.headers ?? null,
          imap: {
            // Preferred path: the manager resolves the FULL EmailAccountRow
            // (host, port, TLS, auth, OAuth) by id, so auto-move works even
            // when no pooled client is free. The legacy partial-account shape
            // stays available for tests.
            moveSpamCopy: (accountId, uid, fromFolder, toFolder) =>
              manager.moveSpamCopy(accountId, uid, fromFolder, toFolder),
            moveMessage: (account, uid, fromFolder, toFolder) =>
              manager.moveMessage(
                { ...account, id: account.id } as Parameters<typeof manager.moveMessage>[0],
                uid, fromFolder, toFolder,
              ),
            broadcast: (payload, userId) => manager.broadcast(payload, userId),
            _guardMoveUid: (accountId, folder, uid) => manager._guardMoveUid(accountId, folder, uid),
            _unguardMoveUid: (accountId, folder, uid) => manager._unguardMoveUid(accountId, folder, uid),
          },
        });
      } catch (caught) {
        console.warn(`spam classify hook failed for ${messageRowId}:`, toAppError(caught).message);
      }
    })();
  }

  // Serialized, account-scoped auto-move for the spam pipeline: resolves the
  // full account row (never a partial object), coalesces concurrent moves of
  // the same physical copy into ONE IMAP MOVE, and delegates to moveMessage
  // (UIDPLUS-aware with non-UIDPLUS fallback).
  //
  // Note the layering: spamPipeline.autoMove() already single-flights per
  // (account, folder, uid) before calling here. This map is the manager-side
  // guard for any other caller reaching moveSpamCopy directly — the actual
  // moveMessage call below happens exactly once per key either way.
  async moveSpamCopy(accountId: string, uid: number | string, fromFolder: string, toFolder: string): Promise<number | null> {
    const accountResult = await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id = $1', [accountId]);
    const account = accountResult.rows[0];
    if (!account) throw new Error(`spam auto-move: account ${accountId} not found`);
    const key = `spam-move:${accountId}:${fromFolder}:${uid}`;
    const existing = this.spamMoveInflights.get(key);
    if (existing) return existing;
    const promise = this.moveMessage(account, uid, fromFolder, toFolder);
    // Attach an early rejection handler so a rejected move never surfaces as
    // an unhandled rejection between set() and the first await below.
    promise.catch(() => undefined);
    this.spamMoveInflights.set(key, promise);
    try {
      return await promise;
    } finally {
      if (this.spamMoveInflights.get(key) === promise) this.spamMoveInflights.delete(key);
    }
  }

  // One-time repair for the Message-ID relocation era: before the fix, two
  // physical copies sharing a Message-ID (self-sent Gmail, mailing-list
  // mirrors) were collapsed into one row by an UPDATE keyed on message_id.
  // The local copy in the other folder is then simply missing — including
  // old UIDs far below the recent window, which a bounded syncMessages scan
  // would never revisit.
  //
  // Repair = backfill-style SEARCH ALL → UID diff → fetch only the missing
  // UIDs, metadata-only, per folder. A folder whose server UID set is fully
  // present locally is untouched. Completion is recorded durably per account
  // (account_maintenance_state) only after every folder verifies clean; a
  // failed run leaves the marker unset so the next tick retries.
  async runPostRelocateRepair(account: EmailAccountRow): Promise<{ foldersRefreshed: number; uidsRecovered: number }> {
    const marker = await query<{ completed_at: string | null }>(
      `SELECT completed_at FROM account_maintenance_state WHERE account_id = $1 AND key = $2`,
      [account.id, REPAIR_MAINTENANCE_KEY],
    );
    if (marker.rows.length > 0 && marker.rows[0]?.completed_at) {
      return { foldersRefreshed: 0, uidsRecovered: 0 };
    }
    const foldersResult = await query<{ path: string; no_select?: boolean | null; special_use?: string | null }>(
      `SELECT path, no_select, special_use FROM folders WHERE account_id = $1 ORDER BY path`,
      [account.id],
    );
    // Which folders the app actually stores mail in. A duplicate-view folder
    // (Gmail All Mail / Starred / Important) that was never populated must not be
    // "repaired" by ingesting the whole mailbox into it.
    const populatedResult = await query<{ folder: string }>(
      'SELECT DISTINCT folder FROM messages WHERE account_id = $1',
      [account.id],
    );
    const selectable = planRelocateRepairFolders(
      foldersResult.rows,
      new Set(populatedResult.rows.map(row => row.folder)),
    );
    // An empty local folder list proves nothing (e.g. a LIST that has not
    // succeeded yet): it must retry later, never record "repaired forever".
    if (selectable.length === 0) {
      console.warn(`Post-relocate repair deferred for ${logAccount(account)}: no selectable folders known yet`);
      return { foldersRefreshed: 0, uidsRecovered: 0 };
    }
    // One-time repairs across many accounts on one provider share the
    // background-connection budget: an upgrade must not fire N concurrent
    // SEARCH ALL passes and trip the provider's per-IP connection limit.
    const host = (account.imap_host || '').toLowerCase();
    await this._bgConnSem.acquire(host);
    let foldersRefreshed = 0;
    let uidsRecovered = 0;
    let allVerified = true;
    try {
      for (const folder of selectable) {
        try {
          // The repair reports what the SAME SEARCH ALL result still misses
          // after ingest, so verification costs no second pass.
          const { recovered, remaining } = await this.repairFolderMissingUids(account, folder);
          uidsRecovered += recovered;
          // A folder counts as refreshed only when its post-repair UID diff is
          // empty: ingest failures (parse errors) leave the UID missing, and must
          // NOT mark the repair complete.
          if (remaining.length === 0) {
            foldersRefreshed += 1;
          } else {
            allVerified = false;
            console.warn(
              `Post-relocate repair incomplete for ${logAccount(account)}/${folder}: ${remaining.length} UID(s) still missing after repair`,
            );
          }
        } catch (caught) {
          allVerified = false;
          console.warn(`Post-relocate repair skipped ${logAccount(account)}/${folder}:`, toAppError(caught).message);
        }
      }
    } finally {
      this._bgConnSem.release(host);
    }
    if (allVerified) {
      await query(
        `INSERT INTO account_maintenance_state (account_id, key, completed_at, details)
         VALUES ($1, $2, NOW(), $3)
         ON CONFLICT (account_id, key) DO UPDATE
         SET completed_at = NOW(), details = EXCLUDED.details`,
        [account.id, REPAIR_MAINTENANCE_KEY, JSON.stringify({ foldersRefreshed, uidsRecovered })],
      );
      this.broadcast({ type: 'sync_complete', accountId: account.id }, account.user_id);
    }
    return { foldersRefreshed, uidsRecovered };
  }

  // Repair one folder: diff the server UID set against local rows and fetch
  // only the missing UIDs (metadata-only). Returns the recovered UID count and
  // the UIDs that the SAME server result still lacks locally afterwards, so
  // verification needs no second SEARCH ALL pass. A false return from
  // ingestRepairMessage (parse failure) leaves its UID in `remaining`; a UID the
  // server no longer returns from FETCH (vanished/phantom) is not counted as
  // missing, matching the previous re-SEARCH verification.
  async repairFolderMissingUids(account: EmailAccountRow, folder: string): Promise<{ recovered: number; remaining: number[] }> {
    return withFreshClient(account, async (client) => {
      const lock = await client.getMailboxLock(folder);
      let serverUids: number[];
      try {
        serverUids = await searchUids(client, { all: true });
      } finally {
        lock.release();
      }
      if (!serverUids.length) return { recovered: 0, remaining: [] };
      const existing = await query<{ uid: number | string }>(
        'SELECT uid FROM messages WHERE account_id = $1 AND folder = $2',
        [account.id, folder],
      );
      const have = new Set(existing.rows.map(r => Number(r.uid)));
      const missing = serverUids.filter(uid => !have.has(Number(uid)));
      if (!missing.length) return { recovered: 0, remaining: [] };
      // Reuse the normal ingest path in small UID batches so parsing,
      // threading, conversation persistence and spam tagging all apply.
      // Metadata-only (no bodies): repair must not stall on slow servers.
      let recovered = 0;
      const fetchedUids = new Set<number>();
      for (let i = 0; i < missing.length; i += REPAIR_BATCH_SIZE) {
        const batch = missing.slice(i, i + REPAIR_BATCH_SIZE);
        const lock2 = await client.getMailboxLock(folder);
        try {
          for await (const msg of client.fetch(batch.join(','), {
            uid: true, flags: true, envelope: true, bodyStructure: true,
            size: true, internalDate: true, headers: true,
          }, { uid: true })) {
            if (msg.uid) fetchedUids.add(Number(msg.uid));
            const inserted = await this.ingestRepairMessage(account, folder, msg);
            if (inserted) recovered += 1;
          }
        } finally {
          lock2.release();
        }
      }
      // Verify against the UID set already fetched: only a UID the server
      // actually returned and that is still absent locally is a real gap.
      const after = await query<{ uid: number | string }>(
        'SELECT uid FROM messages WHERE account_id = $1 AND folder = $2',
        [account.id, folder],
      );
      const haveAfter = new Set(after.rows.map(r => Number(r.uid)));
      const remaining = serverUids.filter(uid => fetchedUids.has(uid) && !haveAfter.has(uid));
      return { recovered, remaining };
    });
  }

  /**
   * Search broad provider folders before narrow label folders. A real \\All
   * mailbox is the fastest complete corpus on Gmail-like IMAP servers;
   * otherwise Inbox, Sent and Archive get the request budget first.
   */
  static planSearchFolders(rows: Array<{ path: string; special_use?: string | null }>): Array<{ path: string; special_use?: string | null }> {
    const score = (row: { path: string; special_use?: string | null }) => {
      const special = String(row.special_use || '').toLowerCase();
      if (special === '\\all') return 0;
      if (special === '\\inbox' || row.path.toUpperCase() === 'INBOX') return 1;
      if (special === '\\sent') return 2;
      if (special === '\\archive') return 3;
      if (special === '\\junk') return 4;
      if (special === '\\drafts') return 5;
      if (special === '\\trash') return 99;
      return 10;
    };
    const sorted = [...rows].sort((left, right) => score(left) - score(right) || left.path.localeCompare(right.path));
    const all = sorted.find(row => String(row.special_use || '').toLowerCase() === '\\all');
    if (!all) return sorted;
    // \\All already covers ordinary mail. Keep Junk as the only additional corpus;
    // Trash is deliberately excluded by ordinary Inboxora search semantics.
    const junk = sorted.find(row => String(row.special_use || '').toLowerCase() === '\\junk');
    return junk ? [all, junk] : [all];
  }

  /**
   * Walk the mailbox from its newest UID downwards in growing windows. IMAP
   * SEARCH answers with every matching UID in the range at once, so a broad
   * query used to materialize and sort the whole folder just to keep the newest
   * page. One window at a time lets the caller stop as soon as the page is
   * filled; the window doubles so a rare query costs O(log n) searches instead
   * of one round trip per fixed-size slice.
   */
  static *searchUidWindows(highestUid: number, initialWindow: number, maxWindow = 5000): Generator<{ lower: number; upper: number }> {
    let upper = Math.floor(highestUid);
    let size = Math.max(1, Math.floor(initialWindow));
    const ceiling = Math.max(size, Math.floor(maxWindow));
    while (upper >= 1) {
      const lower = Math.max(1, upper - size + 1);
      yield { lower, upper };
      upper = lower - 1;
      size = Math.min(size * 2, ceiling);
    }
  }
  /** Read server-side search hits without advancing sync cursors, classifying spam,
   * marking mail read or issuing another command inside an IMAP FETCH iterator. */
  async searchAccountMessages(input: RemoteSearchInput): Promise<RemoteSearchResult> {
    const found = await query<EmailAccountRow>('SELECT * FROM email_accounts WHERE id=$1 AND user_id=$2 AND enabled=true', [input.accountId, input.userId]);
    const account = found.rows[0];
    if (!account) throw new Error('Search account is unavailable.');
    assertImapAccount(account);
    const folderRows = (await query<{ path: string; special_use: string | null }>(
      "SELECT path,special_use FROM folders WHERE account_id=$1 AND no_select IS NOT true", [account.id])).rows
      .filter(folder => input.folders === null || input.folders.includes(folder.path));
    const folders = ImapManager.planSearchFolders(folderRows);
    const selected = folders.slice(0, 50);
    const maximum = Math.min(1000, Math.max(1, input.maxResults));
    const rowIds: string[] = []; const errors: string[] = []; let truncated = folders.length > selected.length; let retryable = false;
    const expires = Date.now() + 35000;
    await withFreshClient(account, async client => {
      const timer = setTimeout(() => client.close(), Math.max(1, expires - Date.now())); timer.unref();
      try {
        for (let folderIndex = 0; folderIndex < selected.length; folderIndex++) {
          if (Date.now() >= expires) { truncated = true; retryable = true; break; }
          const folder = selected[folderIndex].path;
          try {
            const lock = await client.getMailboxLock(folder);
            const fetched: RawMessageInput[] = [];
            try {
              if (Date.now() >= expires) { retryable = true; throw new Error('Search deadline exceeded.'); }
              // Newest UID windows only: a broad SEARCH would materialize and
              // sort every matching UID in the folder before fetching the page.
              const need = maximum - rowIds.length;
              const uidNext = Number(openMailbox(client)?.uidNext);
              const hits: number[] = [];
              let unvisited = false;
              if (Number.isFinite(uidNext) && uidNext > 0) {
                for (const range of ImapManager.searchUidWindows(uidNext - 1, Math.max(need, 50))) {
                  if (hits.length >= need || Date.now() >= expires) { unvisited = true; break; }
                  const found = await searchUids(client, { ...imapSearchQuery(input.query), uid: `${range.lower}:${range.upper}` });
                  hits.push(...found.sort((a, b) => b - a));
                }
              } else {
                // No mailbox metadata (bare client): keep the whole-folder search.
                hits.push(...(await searchUids(client, imapSearchQuery(input.query))).sort((a, b) => b - a));
              }
              if (Date.now() >= expires) retryable = true;
              const uids = hits.slice(0, need);
              truncated ||= hits.length > uids.length || unvisited;
              if (uids.length) for await (const message of client.fetch(uids.join(','), providerFetchQuery(account, {
                uid: true, flags: true, envelope: true, bodyStructure: true, internalDate: true, size: true, headers: true,
              }, providerCapabilitiesFromClient(client)), { uid: true })) fetched.push(message);
            } finally { lock.release(); }
            for (const message of fetched) {
              const parsed = await parseMessage(message);
              enrichParsedMetadata(parsed, { accountEmail: account.email_address, accountName: account.name,
                senderName: account.sender_name, folderPath: folder, sentFolderPath: account.folder_mappings?.sent ?? undefined });
              if (!parsed.uid) { truncated = true; continue; }
              const result = await this.upsertIngestedMessage(account, folder, parsed, { sanitizeHtml: null, textBody: null, attachments: [] });
              const id = result.rows[0]?.id;
              if (!id) { truncated = true; continue; }
              rowIds.push(id);
              await persistConversationCopyForRow(id, account, message);
            }
          } catch (caught) {
            const error = toAppError(caught);
            console.warn('IMAP search folder failed:', JSON.stringify({accountId:account.id,folder,code:error.code ?? error.name}));
            errors.push(`Search could not finish folder ${folder}.`); truncated = true;
            if (Date.now() >= expires || error.name === 'TimeoutError' || error.name === 'AbortError') retryable = true;
          }
          if (rowIds.length >= maximum) { truncated ||= folderIndex < selected.length - 1; break; }
        }
      } finally { clearTimeout(timer); }
    });
    return { rowIds, truncated, coverageIncomplete: retryable || errors.length > 0 || folders.length > selected.length, ...(retryable ? { retryable: true } : {}), ...(errors.length ? { errors } : {}) };
  }

  // Shared INSERT/UPSERT for one fetched message. Extracted so the normal
  // sync path, backfill, and the post-relocate repair all persist through
  // the same statement (ON CONFLICT on the physical triple, healing merge
  // semantics, #378 self-root fix). Returns the row id + is_new flag.
  // Thin method wrapper: the module-level function holds the SQL so unit
  // tests calling syncMessages with a bare `{}` context keep working.
  async upsertIngestedMessage(
    account: EmailAccountRow,
    folder: string,
    parsed: IngestedParsedMessage,
    opts: { sanitizeHtml: string | null; textBody: string | null; attachments: unknown[] },
  ): Promise<{ rows: Array<{ id: string; is_new?: boolean }> }> {
    return upsertIngestedMessageRow(account, folder, parsed, opts);
  }

  // Repair-path ingest for one fetched UID: parse, upsert through the shared
  // statement, persist conversation/calendar rows, tag spam (deferred move).
  // Returns true when the row was newly inserted.
  async ingestRepairMessage(account: EmailAccountRow, folder: string, msg: RawMessageInput): Promise<boolean> {
    try {
      const parsed = await parseMessage(msg);
      const folderMappings = account.folder_mappings;
      let sentFolderPath: string | undefined;
      if (folderMappings && folderMappings.sent !== null) {
        sentFolderPath = folderMappings.sent;
      }
      enrichParsedMetadata(parsed, {
        accountEmail: account.email_address,
        accountName: account.name,
        senderName: account.sender_name,
        folderPath: folder,
        sentFolderPath,
      });
      if (!parsed.uid) return false;
      const result = await this.upsertIngestedMessage(account, folder, parsed, {
        sanitizeHtml: null, textBody: null, attachments: [],
      });
      const rowId = result.rows[0]?.id;
      if (!rowId) return false;
      await persistConversationCopyForRow(rowId, account, msg);
      await persistInboundCalendarInvitationFromMessage({ client: null, message: msg, messageId: rowId })
        .catch(error => console.warn('Inbound calendar invitation persistence failed: ' + error.message));
      if (result.rows[0]?.is_new) {
        void this.classifySpamForIngest(rowId, { deferAutoMove: true, headers: parsed.parsedHeaders ?? null });
        return true;
      }
      return false;
    } catch (caught) {
      console.error('Repair ingest parse error:', toAppError(caught).message);
      return false;
    }
  }

  // Phase 1 of reconcileDeletes: read each folder's mailbox metadata and run UID
  // SEARCH ALL only when it can have changed. UIDNEXT is deliberately not used —
  // an expunge does not move it. CONDSTORE's HIGHESTMODSEQ is preferred because it
  // moves on expunges too; without it, MESSAGES + UIDVALIDITY gate the pass and the
  // scheduled daily sweep is the safety net. The baseline is recorded only after
  // a successful SEARCH ALL, so a failed folder is retried on the next cycle.
  async _collectReconcileServerUids(
    account: EmailAccountRow,
    client: ImapClient,
    folders: string[],
    now = Date.now(),
  ): Promise<Map<string, Set<number>>> {
    const serverUidsByFolder = new Map<string, Set<number>>();
    for (const folder of folders) {
      let serverUids: number[];
      try {
        const lock = await client.getMailboxLock(folder);
        try {
          const box = openMailbox(client);
          const uidValidity = box?.uidValidity != null ? Number(box.uidValidity) : null;
          const messages = box?.exists != null ? Number(box.exists) : 0;
          // NOMODSEQ means the mailbox does not support mod-sequences, so a
          // HIGHESTMODSEQ value (if any) is not a reliable change signal.
          const highestModseq = !box?.noModseq && box?.highestModseq != null ? String(box.highestModseq) : null;
          const key = `${account.id}:${folder}`;
          const baseline = this._reconcileState.get(key);
          if (decideReconcileSearch({ baseline, uidValidity, messages, highestModseq, now }) === 'skip') continue;
          serverUids = await searchUids(client, { all: true });
          this._reconcileState.set(key, { uidValidity, messages, highestModseq, fullSweepAt: now });
        } finally {
          lock.release();
        }
      } catch (err) {
        // Folder may no longer exist on server or be temporarily inaccessible — skip it.
        console.warn(`Reconcile: could not open ${logAccount(account)}/${folder}: ${extractImapError(err)}`);
        continue;
      }
      serverUidsByFolder.set(folder, new Set(serverUids));
    }
    return serverUidsByFolder;
  }

  // Compare the server's UID set for every folder that has local messages against our DB
  // and hard-delete rows whose UIDs no longer exist on the server (deleted by another
  // client). Phase 1: collect all server UID sets via one pool connection (IMAP-only, no
  // DB writes). Phase 2: diff and delete outside the IMAP connection so a DB error never
  // evicts a healthy pool client.
  async reconcileDeletes(account: EmailAccountRow) {
    // Captured before the Phase 1 snapshot. Any row inserted or re-synced after this
    // instant (new IDLE mail, a bulk-move reinsert) is NOT in the snapshot yet, so it
    // would look like an orphan. Excluding rows synced at/after the cutoff closes that
    // TOCTOU window without an extra IMAP round-trip. synced_at defaults to now() on
    // every insert; null-synced legacy rows are treated as old and stay eligible.
    const reconcileStartedAt = new Date();
    // Only folders the server still advertises. A message row whose folder has been pruned
    // describes a mailbox that no longer exists, and trying to open it fails on every cycle.
    // syncFolders now removes those rows, so this is the second line of defence: it keeps a
    // single stranded row from reviving the loop if a folder disappears by another route.
    const folderResult = await query<{ folder: string }>(
      `SELECT DISTINCT m.folder FROM messages m
        WHERE m.account_id = $1
          AND EXISTS (SELECT 1 FROM folders f WHERE f.account_id = m.account_id AND f.path = m.folder)`,
      [account.id]
    );
    if (!folderResult.rows.length) return;

    const folders = folderResult.rows.map(r => r.folder);

    // Phase 1 — fetch server UID sets for each folder (IMAP only, inside withFreshClient).
    const serverUidsByFolder = new Map(); // folder -> Set<number>
    try {
      await withFreshClient(account, async (client) => {
        for (const [folder, uids] of await this._collectReconcileServerUids(account, client, folders)) {
          serverUidsByFolder.set(folder, uids);
        }
      });
    } catch (err) {
      console.warn(`Reconcile connection error for ${logAccount(account)}: ${extractImapError(err)}`);
      return;
    }

    // Phase 2 — diff each folder's server UIDs against the DB and delete orphans.
    // Runs outside withFreshClient so DB errors never cause unnecessary pool eviction.
    let deletedCount = 0;
    for (const [folder, serverUidSet] of serverUidsByFolder) {
      const dbResult = await query(
        'SELECT uid FROM messages WHERE account_id = $1 AND folder = $2 AND (synced_at IS NULL OR synced_at < $3)',
        [account.id, folder, reconcileStartedAt]
      );
      const orphanUids = dbResult.rows
        .map(r => Number(r.uid))
        .filter(uid => !serverUidSet.has(uid) && !this._isMoveUidGuarded(account.id, folder, uid));

      if (orphanUids.length === 0) continue;

      console.log(`Reconcile: removing ${orphanUids.length} server-deleted message(s) from ${logAccount(account)}/${folder}`);
      // Re-assert the cutoff in the DELETE: a row updated to a fresh synced_at between
      // the SELECT above and here (e.g. a concurrent bulk-move reinsert) is spared.
      await query(
        'DELETE FROM messages WHERE account_id = $1 AND folder = $2 AND uid = ANY($3::bigint[]) AND (synced_at IS NULL OR synced_at < $4)',
        [account.id, folder, orphanUids, reconcileStartedAt]
      );
      // Resync cached folder counts from actual row data — reconcile deletes rows
      // without going through adjustFolderCounts, so counts would otherwise drift.
      await query(
        `UPDATE folders f
         SET total_count  = (SELECT COUNT(*)              FROM messages m WHERE m.account_id = $1 AND m.folder = $2),
             unread_count = (SELECT COUNT(*) FILTER (WHERE m.is_read = false)
                                             FROM messages m WHERE m.account_id = $1 AND m.folder = $2)
         WHERE f.account_id = $1 AND f.path = $2`,
        [account.id, folder]
      );
      deletedCount += orphanUids.length;
    }

    if (deletedCount > 0) {
      this.broadcast({ type: 'sync_complete', accountId: account.id }, account.user_id);
      // Reconcile just removed server-deleted rows across one or more folders. If any was a GTD
      // thread's INBOX (or label) copy GTD section data is now stale — this covers threads archived or
      // deleted by an external mail client, which nothing else here would refresh. Cheap gate.
      await emitSectionsChanged(this.pluginFacade, account, deletedCount);
    }
  }

  async connectAllForUser(userId: string) {
    // Load the user's preferred sync interval before starting any account intervals.
    // Without this, a user who set e.g. 30 s would silently revert to 60 s after
    // a container restart until they next change the setting.
    try {
      const prefResult = await query<{ preferences?: { syncInterval?: string | number | null; folderSyncInterval?: string | number | null; [key: string]: unknown } | null }>('SELECT preferences FROM users WHERE id = $1', [userId]);
      const prefs = prefResult.rows[0]?.preferences || {};
      const sec = Number(prefs.syncInterval);
      if (sec >= 15 && sec <= 120) {
        this.userSyncIntervalMs.set(userId, sec * 1000);
      }
      const folderSec = Number(prefs.folderSyncInterval);
      if ([0, 900, 1800, 3600].includes(folderSec)) {
        this.userFolderSyncIntervalMs.set(userId, folderSec * 1000);
      }
    } catch (caught) {
      const err = toAppError(caught);
      console.warn(`Failed to load sync preference for user ${userId}:`, err.message);
    }

    const result = await query<EmailAccountRow>(
      `SELECT * FROM email_accounts WHERE user_id = $1 AND enabled = true AND protocol = $2 AND ${IMAP_TRANSPORT_GUARD}`,
      [userId, 'imap']
    );
    // Space out initial connects to stay under per-IP connection rate limits — wider for strict
    // providers (PurelyMail) and scaled by account count, so a large fleet doesn't storm the
    // server and trip an IP ban / account lock. (#218)
    // Skip accounts already connected OR mid-connect (e.g. via the health check).
    const eligible = result.rows.filter(a =>
      !this.connections.has(a.id) && !this.connectingAccounts.has(a.id));
    if (eligible.length) {
      const staggers = eligible.map(a => connectStaggerFor(providerProfile(a), eligible.length));
      const min = Math.min(...staggers), max = Math.max(...staggers);
      const totalMs = staggers.reduce((sum, v) => sum + v, 0);
      const range = min === max ? `${min}ms` : `${min}-${max}ms`;
      // Soak diagnostic (#218): shows the pacing at a glance so you don't have to infer it
      // from the gaps between the per-account "Connecting …" lines.
      console.log(`Auto-connecting ${eligible.length} account(s): connect stagger ${range}, ~${Math.round(totalMs / 1000)}s total spread`);
      let delay = 0;
      for (let i = 0; i < eligible.length; i++) {
        const account = eligible[i];
        setTimeout(
          () => this.connectAccount(account).catch(err =>
            console.error(`Auto-connect failed for ${logAccount(account)}:`, err.message)
          ),
          delay,
        );
        delay += staggers[i];
      }
    }
  }
}

// Pure decision helper — unit-testable without a live IMAP connection. A folder needs a refresh
// when its server UIDNEXT, message count, or unseen count no longer matches what we have cached.
export function evaluateFolderStatusChange({
  cachedUidNext, cachedTotal, cachedUnseen, serverUidNext, serverMessages, serverUnseen,
}: {
  cachedUidNext: number | null; cachedTotal: number | null; cachedUnseen: number | null;
  serverUidNext: number | null; serverMessages: number | null; serverUnseen: number | null;
}): { uidNextChanged: boolean; totalChanged: boolean; unseenChanged: boolean } {
  return {
    uidNextChanged: serverUidNext != null && serverUidNext !== cachedUidNext,
    totalChanged: serverMessages != null && serverMessages !== cachedTotal,
    unseenChanged: serverUnseen != null && serverUnseen !== cachedUnseen,
  };
}

/**
 * Folders the one-time post-relocate repair should walk.
 *
 * Without an All Mail mailbox every selectable folder is repaired, exactly as
 * before. With one, All Mail is the single corpus for the common folders (it
 * contains every message except Spam and Trash) but only when the account
 * already stores mail there: Inboxora deliberately never populates All Mail
 * from sync/backfill, and repairing it would duplicate the whole mailbox under
 * a view the app keeps empty. Spam and Trash are always covered separately
 * because All Mail excludes them. Folders holding local rows are covered when
 * All Mail is not, since that is where a collapsed copy can be missing.
 */
export function planRelocateRepairFolders(
  rows: Array<{ path: string; special_use?: string | null; no_select?: boolean | null }>,
  populatedFolders: ReadonlySet<string>,
): string[] {
  const selectable = rows.filter(row => !row.no_select);
  const special = (row: { special_use?: string | null }) => String(row.special_use || '').toLowerCase();
  const allMail = selectable.find(row => special(row) === '\\all');
  // No All Mail mailbox: repair every selectable folder, exactly as before.
  if (!allMail) return selectable.map(row => row.path);
  const repairAllMail = populatedFolders.has(allMail.path);
  const planned: string[] = [];
  const add = (path: string) => { if (!planned.includes(path)) planned.push(path); };
  if (repairAllMail) add(allMail.path);
  // All Mail excludes Spam and Trash, so they always get their own pass.
  for (const row of selectable) {
    if (special(row) === '\\junk' || special(row) === '\\trash') add(row.path);
  }
  if (!repairAllMail) {
    for (const row of selectable) {
      if (!populatedFolders.has(row.path)) continue;
      // Duplicate views are only worth repairing through All Mail above.
      if (['\\all', '\\starred', '\\important'].includes(special(row))) continue;
      add(row.path);
    }
  }
  return planned;
}

/** Parsed message shape the ingest upsert consumes (subset of parseMessage output). */
export interface IngestedParsedMessage {
  uid: unknown; messageId: unknown; subject: unknown; fromName: unknown; fromEmail: unknown;
  to: unknown; cc: unknown; replyTo: unknown; inReplyTo: unknown; references: unknown;
  date: unknown; snippet: unknown; isRead: boolean; isStarred: boolean;
  hasAttachments: unknown; flags: unknown; parsedHeaders?: Record<string, string> | undefined;
  deliveryAddresses: unknown; senderName: unknown; senderEmail: unknown; isBulk?: boolean | null;
}

/** Shared INSERT/UPSERT for one fetched message (module-level so bare-`{}` test
 * contexts keep working; the class method delegates to it). */
export async function upsertIngestedMessageRow(
  account: EmailAccountRow,
  folder: string,
  parsed: IngestedParsedMessage,
  opts: { sanitizeHtml: string | null; textBody: string | null; attachments: unknown[] },
): Promise<{ rows: Array<{ id: string; is_new?: boolean }> }> {
  const [threadId] = await computeThreadIds(account.id, [
    { messageId: parsed.messageId, inReplyTo: parsed.inReplyTo, references: parsed.references },
  ]);
  const socialDomains = await categorizationContext(account);
  let msgCategory: string | null = null;
  if (socialDomains) {
    try {
      msgCategory = classifyMessage(parsed.parsedHeaders, parsed.fromEmail as string | null ?? null, socialDomains);
      if (msgCategory === 'primary') msgCategory = null;
    } catch { /* non-fatal — leave category NULL */ }
  }
  const entry: PreparedIngestMessage = {
    msg: {},
    parsed,
    opts,
    msgId: sanitizeStr(parsed.messageId).trim(),
    inReplyTo: sanitizeStr(parsed.inReplyTo),
    references: sanitizeStr(parsed.references),
    threadId,
    category: msgCategory,
  };
  const result = await withImapFlagObservation(account.id, folder, [parsed.uid], async tx => {
    const inserted = await tx.query<{ id: string; is_new?: boolean }>(messagesUpsertSql(1), messagesUpsertParams(account, folder, entry));
    return { rows: inserted.rows };
  });
  // Propagate resolved thread_id to any earlier messages that used this
  // message as a provisional thread root (out-of-order delivery / sync).
  await propagateThreadId({ query }, account.id, entry);
  return result;
}
