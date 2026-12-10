import { mailFlagReadbackTicket, projectMailFlagIntents } from './mailFlagIntents.ts';
import { mailListCache, invalidateMailListCacheForAccounts, type MailListSnapshot } from './mailListCache.ts';
import type { StoreMessageRow } from '../store/index.ts';
import type { GtdFolderMap } from './gtd.ts';
import { getAuthEpoch, isCurrentAuthEpoch } from './authEpoch.ts';

const BASE = '/api';

// Sent on every /api request so the backend CSRF guard accepts it. A cross-site
// form/navigation cannot set a custom header, and a cross-origin fetch that tries
// triggers a CORS preflight the server rejects. Any raw fetch() to /api elsewhere
// in the app must include this same header (see CSRF_HEADER).
export const CSRF_HEADER = 'X-Requested-With';
export const CSRF_VALUE = 'MailFlow';
const messageBodyRequests = new Map();

export interface CollectionDeletionResponse {
  state: 'confirmed' | 'pending' | 'retryable' | 'outcome_unknown' | 'conflict' | 'failed';
  operationId?: string;
  code?: string;
}

/** An empty or malformed remote response cannot confirm provider absence. */
export function normalizeCollectionDeletionResponse(value: unknown): CollectionDeletionResponse {
  if (!value || typeof value !== 'object') return { state: 'outcome_unknown' };
  const row = value as Record<string, unknown>;
  const state = row.state;
  return {
    state: state === 'confirmed' || state === 'pending' || state === 'retryable' || state === 'conflict' || state === 'failed' ? state : 'outcome_unknown',
    ...(typeof row.operationId === 'string' ? { operationId: row.operationId } : {}),
    ...(typeof row.code === 'string' ? { code: row.code } : {}),
  };
}

/** Query-string parameters as callers pass them. */
/** A folder as GET /accounts/:id/folders returns it. */
export interface FolderListEntry {
  path: string;
  name?: string;
  special_use?: string | null;
  delimiter?: string | null;
  [key: string]: unknown;
}

/** A calendar event payload (updateEvent reads recurrenceId to target an occurrence). */
export interface CalendarEventPayload {
  recurrenceId?: string | null;
  [key: string]: unknown;
}

export type QueryParams = Record<string, string | number | boolean | null | undefined>;

export interface ThreadResponse {
  messages: StoreMessageRow[];
}

/** Serialise query parameters, dropping absent values. */
export function toSearchParams(params: QueryParams): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) search.set(key, String(value));
  }
  return search.toString();
}

async function request(method: string, path: string, body: unknown = undefined, extraHeaders: Record<string, string> | undefined = undefined, extraOptions: RequestInit = {}, mailCacheAccountIds?: readonly unknown[]) {
  // Capture before either cache fence, so a late write cannot invalidate a
  // newer session. Keep the scope stable until the write settles.
  const requestAuthEpoch = getAuthEpoch();
  const affectsMailCache = method !== 'GET' && path.startsWith('/mail/') && !path.endsWith('/body-access');
  const cacheScope = mailCacheAccountIds ? [...mailCacheAccountIds] : undefined;
  if (affectsMailCache) invalidateMailListCacheForAccounts(cacheScope);
  try {
    const headers: Record<string, string> = { [CSRF_HEADER]: CSRF_VALUE, ...(extraHeaders || {}) };
    if (body) headers['Content-Type'] = 'application/json';
    const opts: RequestInit = {
      method,
      credentials: 'include',
      headers,
      ...extraOptions,
    };
    if (body) opts.body = JSON.stringify(body);
    const res = await fetch(BASE + path, opts);
    if (!res.ok) {
      if (res.status === 423 && isCurrentAuthEpoch(requestAuthEpoch)) {
        // Server-enforced screen lock (#235) — surface the lock overlay from current-session calls only.
        window.dispatchEvent(new CustomEvent('inboxora:locked'));
      }
      if (res.status === 401 && !path.startsWith('/auth/') && isCurrentAuthEpoch(requestAuthEpoch)) {
        window.dispatchEvent(new CustomEvent('inboxora:session_expired'));
      }
      const err: unknown = await res.json().catch(() => ({ error: 'Request failed' }));
      const payload = typeof err === 'object' && err !== null ? err as Record<string, unknown> : {};
      // Routes may include structured `details`, but Error.message must always be safe, short text — never
      // JavaScript's "[object Object]" fallback.
      const message = typeof payload.error === 'string' ? payload.error
        : typeof payload.message === 'string' ? payload.message : 'Request failed';
      const error = new Error(message);
      error.status = res.status;
      // The domain code, so a caller can answer in the user's own language rather than matching the server's prose.
      if (typeof payload.code === 'string') (error as Error & { code?: string }).code = payload.code;
      // Source context is a stable, server-whitelisted diagnostic value. It can be
      // a short scope string or a persisted calendar-source descriptor; retain it
      // without coercing structured context to an unusable message.
      if (payload.source !== undefined) (error as unknown as Record<string, unknown>).source = payload.source;
      if (payload.sync !== undefined) (error as unknown as Record<string, unknown>).sync = payload.sync;
      if (payload.details) (error as Error & { details?: unknown }).details = payload.details;
      throw error;
    }
    // A successful DELETE may deliberately return no representation (HTTP 204).
    if (res.status === 204) return null;
    return await res.json();
  } finally {
    // An overlapping GET may contain pre-commit data. Fence entries and tickets
    // on success and failure: a network failure need not mean nothing changed.
    if (affectsMailCache && isCurrentAuthEpoch(requestAuthEpoch)) invalidateMailListCacheForAccounts(cacheScope);
  }
}

// Aborting a request rejects with a DOMException named AbortError (or, in some
// runtimes, an object carrying that name). Callers use this to tell a deliberate
// cancellation from a real failure, so a cancelled load never surfaces an error.
export function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if ('name' in error && error.name === 'AbortError') return true;
  if ('code' in error && error.code === 20) return true;
  return false;
}

export async function streamAiChat(messages: unknown[], { signal, onDelta }: { signal?: AbortSignal; onDelta?: (fullText: string, delta: string) => void } = {}) {
  const response = await fetch(`${BASE}/ai/chat`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', [CSRF_HEADER]: CSRF_VALUE },
    body: JSON.stringify({ messages }),
    signal,
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({ error: 'AI request failed' }));
    throw new Error(error.error || 'AI request failed');
  }
  if (!response.body) throw new Error('AI response body is unavailable');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let fullText = '';
  let completed = false;

  function consumeLine(line: string) {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data) return;
    if (data === '[DONE]') {
      completed = true;
      return;
    }
    try {
      const parsed = JSON.parse(data);
      if (parsed?.error) {
        const message = typeof parsed.error === 'string' ? parsed.error : parsed.error.message;
        throw new Error(message || 'AI request failed');
      }
      const delta = parsed?.choices?.[0]?.delta?.content;
      if (typeof delta === 'string' && delta) {
        fullText += delta;
        onDelta?.(fullText, delta);
      }
    } catch (error) {
      if (error instanceof SyntaxError) return;
      throw error;
    }
  }

  try {
    while (!completed) {
      const { done, value } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        consumeLine(line);
        if (completed) break;
      }
    }
    if (!completed && buffer) consumeLine(buffer);
    if (!completed) throw new Error('AI response ended before completion');
    return fullText;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function getMessageBody(id: string, remoteImages = false, copyId: string | null = null) {
  const key = `${id}:${copyId || 'default'}:${remoteImages ? 'remote' : 'blocked'}`;
  const existing = messageBodyRequests.get(key);
  if (existing) return existing;
  const query = new URLSearchParams();
  if (remoteImages) query.set('remoteImages', '1');
  if (copyId) query.set('copyId', copyId);
  const suffix = query.toString() ? `?${query.toString()}` : '';
  const promise = request('GET', `/mail/messages/${id}/body${suffix}`)
    .finally(() => messageBodyRequests.delete(key));
  messageBodyRequests.set(key, promise);
  return promise;
}

export const api = {
  mcp: { request: (method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown) => request(method, `/mcp${path}`, body) },
  get: (path: string, extraOptions = {}) => request('GET', path, undefined, undefined, extraOptions),
  post: (path: string, body: unknown, extraHeaders?: Record<string, string>) => request('POST', path, body, extraHeaders),
  put: (path: string, body: unknown) => request('PUT', path, body),
  patch: (path: string, body: unknown) => request('PATCH', path, body),
  delete: (path: string) => request('DELETE', path),

  touchMessageBody: (id: string) => request('POST', `/mail/messages/${id}/body-access`),

  // Auth
  login: (username: string, password: string) => request('POST', '/auth/login', { username, password }),
  register: (username: string, password: string, inviteToken: string | null) => request('POST', '/auth/register', { username, password, inviteToken }),
  logout: () => request('POST', '/auth/logout'),
  lock: () => request('POST', '/auth/lock'),
  unlock: async (pin: string) =>{
    // Custom (not request()) so we can read the lockout flag on failure: after too many
    // attempts the server destroys the session and returns { signedOut: true }; route to
    // login via session_expired rather than showing an error.
    const res = await fetch(BASE + '/auth/unlock', {
      method: 'POST', credentials: 'include',
      headers: { [CSRF_HEADER]: CSRF_VALUE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) return data;
    if (data.signedOut) {
      window.dispatchEvent(new CustomEvent('inboxora:session_expired'));
      const e = new Error('signed_out'); e.signedOut = true; throw e;
    }
    throw new Error(data.error || 'Incorrect PIN');
  },
  setLockPin: (pin: string, currentPin?: string) => request('POST', '/auth/lock-pin', { pin, currentPin }),
  removeLockPin: (currentPin: string) => request('DELETE', '/auth/lock-pin', { currentPin }),
  me: () => request('GET', '/auth/me'),
  forgotPassword: (email: string) => request('POST', '/auth/forgot-password', { email }),
  resetPassword: (token: string, password: string) => request('POST', '/auth/reset-password', { token, password }),
  getPreferences: () => request('GET', '/auth/preferences'),
  savePreferences: (prefs: Record<string, unknown>) => request('PATCH', '/auth/preferences', prefs),
  updateProfile: (data: unknown) => request('PATCH', '/auth/profile', data),
  uploadAvatar: (avatar: unknown) => request('POST', '/auth/avatar', { avatar }),
  deleteAvatar: () => request('DELETE', '/auth/avatar'),
  getRegistrationStatus: () => request('GET', '/auth/registration-status'),
  validateInvite: (token: string) => request('GET', `/auth/invite/${token}`),

  // Recovery email (profile security)
  getRecoveryEmail: () => request('GET', '/auth/profile/recovery-email'),
  updateRecoveryEmail: (email: string | null, credential: { password?: string; totpCode?: string }) =>
    request('PATCH', '/auth/profile/recovery-email', { email, ...credential }),
  confirmRecoveryEmail: (token: string) => request('POST', '/auth/profile/recovery-email/confirm', { token }),

  // TOTP / 2FA
  totp: {
    setup: () => request('POST', '/totp/setup'),
    enable: (code: string) => request('POST', '/totp/enable', { code }),
    disable: (password: string) => request('POST', '/totp/disable', { password }),
    cancel: () => request('POST', '/totp/cancel'),
    challenge: (code: string, rememberDevice: boolean) => request('POST', '/auth/2fa/challenge', { code, rememberDevice }),
    sendEmailOtp: () => request('POST', '/auth/2fa/send-email-otp'),
    verifyEmailOtp: (code: string, rememberDevice: boolean) => request('POST', '/auth/2fa/verify-email-otp', { code, rememberDevice }),
    enrollmentSetup: () => request('POST', '/auth/2fa/enrollment/setup'),
    enrollmentEnable: (code: string) => request('POST', '/auth/2fa/enrollment/enable', { code }),
  },

  // Admin
  admin: {
    getUsers: (params: QueryParams) => request('GET', '/admin/users' + (params ? '?' + toSearchParams(params) : '')),
    updateUser: (id: string, data: unknown) => request('PATCH', `/admin/users/${id}`, data),
    deleteUser: (id: string) => request('DELETE', `/admin/users/${id}`),
    disableUserTotp: (id: string) => request('POST', `/admin/users/${id}/totp/disable`),
    getSettings: () => request('GET', '/admin/settings'),
    getRetention: () => request('GET', '/admin/retention'),
    updateRetention: (data: unknown) => request('PATCH', '/admin/retention', data),
    updateSettings: (data: unknown) => request('PATCH', '/admin/settings', data),
    getInvites: (params: QueryParams) => request('GET', '/admin/invites' + (params ? '?' + toSearchParams(params) : '')),
    createInvite: (email: string) => request('POST', '/admin/invites', { email }),
    deleteInvite: (id: string) => request('DELETE', `/admin/invites/${id}`),
    getSystemEmail: () => request('GET', '/admin/system-email'),
    saveSystemEmail: (data: unknown) => request('POST', '/admin/system-email', data),
    testSystemEmail: () => request('POST', '/admin/system-email/test'),
    deleteSystemEmail: () => request('DELETE', '/admin/system-email'),
    getAuthEvents: (params: QueryParams) => request('GET', '/admin/auth-events?' + toSearchParams(params)),
    oidc: {
      getProviders: () => request('GET', '/admin/oidc'),
      createProvider: (data: unknown) => request('POST', '/admin/oidc', data),
      updateProvider: (id: string, data: unknown) => request('PATCH', `/admin/oidc/${id}`, data),
      deleteProvider: (id: string) => request('DELETE', `/admin/oidc/${id}`),
    },
  },

  // OIDC
  oidc: {
    getProviders: () => request('GET', '/auth/oidc/providers'),
    getIdentities: () => request('GET', '/auth/oidc/identities'),
    unlinkIdentity: (id: string) => request('DELETE', `/auth/oidc/identities/${id}`),
  },

  // Accounts
  // Per-user view preferences, separate from provider write permissions.
  contactPresentation: {
    get: () => request('GET', '/contacts/presentation'),
    update: (data: { selectedIds?: string[] | null; collapsedSourceIds?: string[] }) => request('PATCH', '/contacts/presentation', data),
  },

  getAccounts: () => request('GET', '/accounts'),

  addAccount: (data: unknown) => request('POST', '/accounts', data),
  updateAccount: (id: string, data: unknown) => request('PUT', `/accounts/${id}`, data),
  deleteAccount: (id: string) => request('DELETE', `/accounts/${id}`),
  reconnectAccount: (id: string) => request('POST', `/accounts/${id}/reconnect`),
  reindexAccount: (id: string) => request('POST', `/accounts/${id}/reindex`),
  getFolders: (accountId: string, options: { signal?: AbortSignal } = {}) => request('GET', `/accounts/${accountId}/folders`, undefined, undefined, options),
  getAliases: (accountId: string) => request('GET', `/accounts/${accountId}/aliases`),
  setDefaultSender: (accountId: string, aliasId: string | null): Promise<{ id: string; default_alias_id: string | null }> => request('PUT', `/accounts/${accountId}/default-sender`, { aliasId }),
  addAlias: (accountId: string, data: unknown) => request('POST', `/accounts/${accountId}/aliases`, data),
  updateAlias: (accountId: string, aliasId: string, data: unknown) => request('PUT', `/accounts/${accountId}/aliases/${aliasId}`, data),
  deleteAlias: (accountId: string, aliasId: string) => request('DELETE', `/accounts/${accountId}/aliases/${aliasId}`),

  // Mail
  getCachedMessages: (params: QueryParams): MailListSnapshot | undefined => mailListCache.get(params, getAuthEpoch()),
  getMessages: async (params: QueryParams, options: { signal?: AbortSignal } = {}): Promise<MailListSnapshot> => {
    const epoch = getAuthEpoch();
    const ticket = mailListCache.begin(params, epoch);
    const flagTicket = mailFlagReadbackTicket();
    try {
      const data: MailListSnapshot = await request('GET', `/mail/messages?${toSearchParams(params)}`, undefined, undefined, options);
      // A stale/mis-scoped backend response must never be cached or acknowledge
      // another account's pending flags under the requested mailbox tab.
      if (params.accountId && data.messages.some(row => row.account_id !== params.accountId)) {
        throw new Error('Mail response does not match the requested account');
      }
      const projected = isCurrentAuthEpoch(epoch) ? { ...data, messages: projectMailFlagIntents(data.messages, flagTicket).map(row => Number(row.message_count) > 1 ? ({
        ...row, _mailReadbackSequence: flagTicket.sequence, _mailProjectionScope: { folder: params.accountId ? params.folder || 'INBOX' : 'INBOX', category: params.category },
      }) : row) } : data;
      if (isCurrentAuthEpoch(epoch) && !options.signal?.aborted) mailListCache.finish(ticket, projected);
      return projected;
    } finally {
      mailListCache.finish(ticket);
    }
  },
  getMessage: (id: string) => request('GET', `/mail/messages/${id}`),
  // Resolve a deep-link reference (stable Message-ID header, or a legacy UUID) to the
  // current message row — durable across folder moves (#270).
  resolveMessage: (ref: string, accountId: string | undefined = undefined) => {
    const qs = new URLSearchParams({ ref });
    if (accountId) qs.set('accountId', accountId);
    return request('GET', `/mail/resolve-message?${qs}`);
  },
  getMessageBody,
  getThread: async (threadId: string, folder: string, unified = false, accountId: string | null = null): Promise<ThreadResponse> =>{
    const qs = new URLSearchParams();
    if (folder) qs.set('folder', folder);
    if (unified) qs.set('unified', 'true');
    if (accountId) qs.set('accountId', accountId);
    const query = qs.size ? `?${qs}` : '';
    const epoch = getAuthEpoch();
    const flagTicket = mailFlagReadbackTicket();
    const data: ThreadResponse = await request('GET', `/mail/thread/${encodeURIComponent(threadId)}${query}`);
    return isCurrentAuthEpoch(epoch) ? { ...data, messages: projectMailFlagIntents(data.messages, flagTicket) } : data;
  },
  bulkRead: (ids: string[], read: boolean, accountIds?: readonly unknown[]) =>
    request('POST', '/mail/messages/bulk-read', { ids, read }, undefined, {}, accountIds),
  markStarred: (id: string, starred: boolean) => request('PATCH', `/mail/messages/${id}/star`, { starred }),
  markAllRead: (accountId: string, folder: string) => request('POST', '/mail/mark-all-read', { accountId, folder }),
  deleteMessage: (id: string) => request('DELETE', `/mail/messages/${id}`),
  bulkDelete: (ids: string[]) => request('POST', '/mail/messages/bulk-delete', { ids }),
  bulkMove: (ids: string[], folder: string) => request('POST', '/mail/messages/bulk-move', { ids, folder }),
  bulkArchive: (ids: string[]) => request('POST', '/mail/messages/bulk-archive', { ids }),
  getUnreadCounts: () => request('GET', '/mail/unread-counts'),

  // Mailbox cleanup (read-only analysis; actual cleanup reuses bulkDelete above).
  mailboxUsage: (accountId: string) => request('GET', `/mail/mailbox-usage?accountId=${encodeURIComponent(accountId)}`),
  cleanupPreview: (accountId: string, fromEmail: string) =>
    request('GET', `/mail/cleanup-preview?accountId=${encodeURIComponent(accountId)}&fromEmail=${encodeURIComponent(fromEmail)}`),

  // Antispam (v0.1) — manual user feedback.
  // markSpam moves the message to the account's spam/junk folder and
  // records the decision in spam_training_log. markHam moves it back to
  // INBOX. No automatic classification runs here yet.
  markSpam: (id: string) => request('POST', `/mail/messages/${id}/spam`),
  markHam:  (id: string) => request('POST', `/mail/messages/${id}/ham`),
  // One request for a selection: the server bounds the moves and commits all
  // training rows in one transaction. `failed` is per message.
  bulkMarkSpam: (ids: string[]) => request('POST', '/mail/messages/bulk-spam', { ids }),
  bulkMarkHam:  (ids: string[]) => request('POST', '/mail/messages/bulk-ham', { ids }),

  getMessageHeaders: (id: string) => request('GET', `/mail/messages/${id}/headers`),
  snoozeMessage: (id: string, until: unknown) => request('POST', `/mail/messages/${id}/snooze`, { until }),

  // Sanitized diagnostics report (server-owned sections; scoped to the user).
  diagnosticsReport: (salt: string) => request('POST', '/diagnostics/report', { salt }),

  // Integrations
  getIntegrations: () => request('GET', '/integrations'),
  getIntegrationsStatus: () => request('GET', '/integrations/status'),
  // The Google mail migration recommendation for the signed-in user's own mailboxes, and its durable
  // per-user-per-account suppression. The wording is the interface's; the server sends identity only.
  getNotices: () => request('GET', '/integrations/notices'),
  // The size limits the sending account's transport is measured against (P06). The server answers with the
  // effective numbers; `null` means the transport declares no such ceiling.
  getSendLimits: (accountId: string) => request('GET', `/mail/send-limits?accountId=${encodeURIComponent(accountId)}`),
  suppressNotice: (accountId: string) => request('POST', `/integrations/notices/${encodeURIComponent(accountId)}/suppress`, {}),
  // Add a native mailbox for a provider authorization the user already gave (Settings -> Accounts). The
  // identity comes from the provider; an existing account for that address answers ACCOUNT_EXISTS with its id
  // so the interface offers the migration instead of duplicating the mailbox.
  addNativeAccount: (body: { provider: 'microsoft' | 'google'; connectionId?: string; name?: string }) =>
    request('POST', '/accounts/native', body),
  // One account's provider services: mail transport and whether the native one is available, plus its
  // calendar, contacts and push state. Account-centric, so the card does not have to guess.
  accountProviderFeatures: (accountId: string) =>
    request('GET', `/accounts/${encodeURIComponent(accountId)}/provider-features`),
  accountProviderStatus: (accountId: string) =>
    request('GET', `/accounts/${encodeURIComponent(accountId)}/provider-status`),
  // The same capability view plus what the last runs did, for the account's own diagnostics section. The
  // server never includes a token, a secret or a raw provider payload.
  accountProviderDiagnostics: (accountId: string) =>
    request('GET', `/accounts/${encodeURIComponent(accountId)}/provider-diagnostics`),
  syncAccountProviderFeature: (accountId: string, feature: 'calendars' | 'contacts') =>
    request('POST', `/accounts/${encodeURIComponent(accountId)}/provider-features/${feature}/sync`),
  // Native calendar lifecycle is account-scoped. The server owns collection identity,
  // default/shared-calendar protection and journal replay; clients send only an intent key.
  createAccountProviderCalendar: (accountId: string, body: { name: string; idempotencyKey: string }) =>
    request('POST', `/accounts/${encodeURIComponent(accountId)}/provider-calendars`, body),
  deleteAccountProviderCalendar: (accountId: string, collectionId: string, body: { idempotencyKey: string; confirmName?: string }) =>
    request('DELETE', `/accounts/${encodeURIComponent(accountId)}/provider-calendars/${encodeURIComponent(collectionId)}`, body),
  setAccountProviderFeature: (accountId: string, feature: 'calendars' | 'contacts', enabled: boolean) =>
    request('PATCH', `/accounts/${encodeURIComponent(accountId)}/provider-features/${feature}`, { enabled }),
  nativeAccountCandidates: (provider: 'microsoft' | 'google') =>
    request('GET', `/accounts/native/candidates?provider=${provider}`),
  // Move one existing account onto its provider's native transport, in place. The server decides whether
  // that is Google or Microsoft from the account itself and refuses with a code when it cannot.
  migrateAccount: (accountId: string, body: Record<string, unknown> = {}) =>
    request('POST', `/accounts/${encodeURIComponent(accountId)}/migrate`, body),
  // Disconnect a provider account the signed-in user connected. Imported data is kept.
  disconnectProviderConnection: (id: string) => request('POST', `/integrations/provider-connections/${encodeURIComponent(id)}/disconnect`),
  // Enable or disable write-back for one pulled collection. The server refuses when the provider does not
  // allow writes to it, so the interface does not need to guess.
  setCollectionWriteBack: (collectionId: string, writeBack: boolean) =>
    request('PATCH', `/integrations/collections/${encodeURIComponent(collectionId)}`, { writeBack }),
  // Push-assisted synchronisation: whether it can be offered here, what is registered, and how it is doing.
  // The server derives the callback URLs from APP_URL; a client never supplies one.
  getProviderPushStatus: () => request('GET', '/integrations/push-status'),
  enableConnectionPush: (connectionId: string) => request('POST', `/integrations/push/connections/${encodeURIComponent(connectionId)}/enable`, {}),
  disableConnectionPush: (connectionId: string) => request('POST', `/integrations/push/connections/${encodeURIComponent(connectionId)}/disable`, {}),
  testProviderConfiguration: (provider: 'google' | 'microsoft') =>
    request('POST', `/integrations/${provider}/test`),
  saveIntegration: (provider: string, config: unknown) => request('POST', `/integrations/${provider}`, config),
  deleteIntegration: (provider: string) => request('DELETE', `/integrations/${provider}`),
  startMsDeviceFlow: async () => {
    const res = await fetch('/oauth/microsoft/device', { method: 'POST', credentials: 'include' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to start device code flow');
    return data;
  },
  pollMsDeviceFlow: async (flowId?: string) => {
    // The flow id names which pending flow to poll: a second start for another mailbox must not make
    // the first one unobservable.
    const suffix = flowId ? `?flowId=${encodeURIComponent(flowId)}` : '';
    const res = await fetch(`/oauth/microsoft/device/poll${suffix}`, { method: 'POST', credentials: 'include', headers: { [CSRF_HEADER]: 'XMLHttpRequest' } });
    return res.json();
  },
  // The provider (Graph) connection via device code: a public client, so it needs neither a secret nor
  // a callback. It records a provider connection and grant, never a mailbox account.
  startProviderMsDeviceFlow: async (purpose = 'contacts_enable', access: 'source' | 'read_only' = 'read_only') => {
    const res = await fetch('/oauth/provider/microsoft/device', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose, access }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to start device authorization');
    return data;
  },
  pollProviderMsDeviceFlow: async (flowId: string) => {
    const res = await fetch('/oauth/provider/microsoft/device/poll', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ flowId }),
    });
    return res.json();
  },

  // Sync
  syncNow: (accountId?: string | undefined) => request('POST', '/mail/sync', accountId ? { accountId } : {}),
  syncFolder: (accountId: string, folder: string) => request('POST', '/mail/sync-folder', { accountId, folder }),
  syncFoldersNow: (accountId: string) => request('POST', '/mail/sync-folders', accountId ? { accountId } : {}),

  // Folder management
  createFolder: (accountId: string, name: string, parentPath: string | null | undefined) => request('POST', '/mail/folders', { accountId, name, parentPath }),
  deleteFolder: (accountId: string, path: string) => request('POST', '/mail/folders/delete', { accountId, path }),
  renameFolder: (accountId: string, oldPath: string, newName: string) => request('POST', '/mail/folders/rename', { accountId, oldPath, newName }),
  emptyFolder: (accountId: string, path: string) => request('POST', '/mail/folders/empty', { accountId, path }),

  // Search
  search: async (q: string, accountId?: string | undefined, { offset = 0, limit, folder }: { offset?: number; limit?: string | number; folder?: string } = {}) =>{
    const params = new URLSearchParams({ q });
    if (accountId) params.set('accountId', accountId);
    if (limit) params.set('limit', String(limit));
    if (folder) params.set('folder', folder);
    if (offset) params.set('offset', String(offset));
    const epoch = getAuthEpoch();
    const flagTicket = mailFlagReadbackTicket();
    const data = await request('GET', `/search?${params}`);
    if (accountId && Array.isArray(data?.messages) && data.messages.some((row: { account_id?: unknown }) => row.account_id !== accountId)) {
      throw new Error('Search response does not match the requested account');
    }
    return isCurrentAuthEpoch(epoch) && Array.isArray(data?.messages)
      ? { ...data, messages: projectMailFlagIntents(data.messages, flagTicket) } : data;
  },
  suggestContacts: (q: string) => request('GET', `/search/contacts?q=${encodeURIComponent(q)}`),

  // Contacts
  getContacts:   ({ q, limit, offset, is_auto, addressBookId, addressBookIds }: { q?: string; limit?: string | number; offset?: string | number; is_auto?: string | boolean; addressBookId?: string; addressBookIds?: readonly string[] } = {}) => {
    const p = new URLSearchParams();
    if (q) p.set('q', q);
    if (limit !== undefined) p.set('limit', String(limit));
    if (offset !== undefined) p.set('offset', String(offset));
    if (is_auto !== undefined) p.set('is_auto', String(is_auto));
    if (addressBookIds !== undefined) p.set('addressBookIds', addressBookIds.join(','));
    else if (addressBookId) p.set('addressBookId', addressBookId);
    const qs = p.toString();
    return request('GET', `/contacts${qs ? '?' + qs : ''}`);
  },
  getContact:    (id: string)       => request('GET',    `/contacts/${id}`),
  createContact: (data: unknown)     => request('POST',   '/contacts', data),
  updateContact: (id: string, data: unknown) => request('PATCH',  `/contacts/${id}`, data),
  deleteContact: (id: string)       => request('DELETE', `/contacts/${id}`),
  addressBooks: {
    list: ({ includeDeletionCapabilities = false }: { includeDeletionCapabilities?: boolean } = {}) => request('GET', `/contacts/address-books${includeDeletionCapabilities ? '?includeDeletionCapabilities=true' : ''}`),
    create: (name: string) => request('POST', '/contacts/address-books', { name }),
    update: (id: string, data: unknown) => request('PATCH', `/contacts/address-books/${encodeURIComponent(id)}`, data),
    remove: async (id: string, confirmation?: { confirmName: string; idempotencyKey: string }): Promise<CollectionDeletionResponse | null> => {
      const result: unknown = await request('DELETE', `/contacts/address-books/${encodeURIComponent(id)}`, confirmation);
      return !confirmation && result === null ? null : normalizeCollectionDeletionResponse(result);
    },
    importGoogleCsv: (id: string, csv: string) => request('POST', `/contacts/address-books/${encodeURIComponent(id)}/import/google-csv`, { csv }),
    // A .vcf file, keyed by the vCard UID so a re-import updates instead of duplicating.
    importVCard: (id: string, vcard: string) => request('POST', `/contacts/address-books/${encodeURIComponent(id)}/import/vcard`, { vcard }),
    exportUrl: (id: string, format: string) =>`${BASE}/contacts/address-books/${encodeURIComponent(id)}/export?format=${encodeURIComponent(format)}`,
  },
  // Google People pull: status is safe for any user, sync is idempotent per cursor.
  googleContacts: {
    status: () => request('GET', '/contacts/providers/google/status'),
    sync: () => request('POST', '/contacts/providers/google/sync'),
  },
  // The same pair for the Microsoft Graph connector; the providers are independent.
  microsoftContacts: {
    status: () => request('GET', '/contacts/providers/microsoft/status'),
    sync: () => request('POST', '/contacts/providers/microsoft/sync'),
  },

  // CardDAV contact sync (Nextcloud etc.)
  carddav: {
    status:     ()     => request('GET',    '/carddav'),
    connect:    (data: unknown) => request('POST',   '/carddav/connect', data),
    update:     (data: unknown) => request('PATCH',  '/carddav', data),
    sync:       (sourceId?: string) => request('POST', '/carddav/sync', sourceId ? { sourceId } : undefined),
    disconnect: (sourceId?: string) => request('DELETE', '/carddav', sourceId ? { sourceId } : undefined),
    forgetLegacy: (sourceIdentity: string) =>
      request('DELETE', `/carddav/legacy/${encodeURIComponent(sourceIdentity)}`),
  },

  // DAV Hub — dedicated, revocable app passwords for CardDAV/CalDAV clients.
  davCredentials: {
    list:   () => request('GET', '/dav-credentials'),
    // The mode is this device password's ceiling; it can only narrow a collection.
    create: (label: string, maxDavMode: 'read_only' | 'read_write' = 'read_write') => request('POST', '/dav-credentials', { label, maxDavMode }),
    revoke: (id: string) => request('DELETE', `/dav-credentials/${id}`),
  },

  // Local calendar resources shared with the built-in CalDAV service.
  calendar: {
    getInvitation: (id: string) => request('GET', `/calendar/invitations/${encodeURIComponent(id)}`),
    addInvitation: (id: string, calendarId: string) => request('POST', `/calendar/invitations/${encodeURIComponent(id)}`, { calendarId }),
    removeInvitation: (id: string) => request('DELETE', `/calendar/invitations/${encodeURIComponent(id)}`),
    listCalendars: ({ signal, includeDeletionCapabilities = false }: { signal?: AbortSignal; includeDeletionCapabilities?: boolean } = {}) => request('GET', `/calendar/calendars${includeDeletionCapabilities ? '?includeDeletionCapabilities=true' : ''}`, undefined, undefined, { signal }),
    createCalendar: (data: { name: string; color: string; displayVisible: boolean }) => request('POST', '/calendar/calendars', data),
    updateCalendar: (id: string, data: unknown) => request('PATCH', `/calendar/calendars/${encodeURIComponent(id)}`, data),
    deleteCalendar: async (id: string, confirmation: string | { confirmName: string; idempotencyKey: string }): Promise<CollectionDeletionResponse | null> => {
      const result: unknown = await request('DELETE', `/calendar/calendars/${encodeURIComponent(id)}`, typeof confirmation === 'string' ? { confirmName: confirmation } : confirmation);
      return typeof confirmation === 'string' && result === null ? null : normalizeCollectionDeletionResponse(result);
    },
    // Reads accept an AbortSignal so a superseded range or an unmounting page can
    // cancel work the user no longer needs. `calendarIds` narrows the expansion
    // server-side; `null` means every calendar, `[]` means none.
    listEvents: (from: string, to: string, { signal, calendarIds }: { signal?: AbortSignal; calendarIds?: string[] | null } = {}) => {
      const params = new URLSearchParams({ from, to });
      if (Array.isArray(calendarIds)) params.set('calendarIds', calendarIds.join(','));
      return request('GET', `/calendar/events?${params}`, undefined, undefined, { signal });
    },
    createEvent: (data: CalendarEventPayload, idempotencyKey: string | undefined = undefined) => request('POST', '/calendar/events', data, idempotencyKey ? { 'X-Idempotency-Key': idempotencyKey } : undefined),
    // One event's full stored representation, including the master recurrence rule
    // the list rows do not carry. Used by the editor to open the whole series.
    getEvent: (id: string, { signal }: { signal?: AbortSignal } = {}) => request('GET', `/calendar/events/${encodeURIComponent(id)}`, undefined, undefined, { signal }),
    updateEvent: (id: string, data: CalendarEventPayload, idempotencyKey: string | undefined = undefined) => request('PATCH', `/calendar/events/${id}${data.recurrenceId ? '/occurrence' : ''}`, data, idempotencyKey ? { 'X-Idempotency-Key': idempotencyKey } : undefined),
    getCancellationDelivery: (id: string, { signal }: { signal?: AbortSignal } = {}) => request('GET', `/calendar/events/${encodeURIComponent(id)}/cancellation-delivery`, undefined, undefined, { signal }),
    retryCancellationDelivery: (id: string) => request('POST', `/calendar/events/${encodeURIComponent(id)}/cancellation-delivery/retry`),
    // scope 'following' ends the series just before this occurrence; with no recurrenceId the
    // whole event is removed. Removing an entire series goes through the plain event DELETE,
    // which is also the path that notifies invited attendees.
    deleteEvent: (id: string, calendarId: string, recurrenceId: string | null | undefined = undefined, scope: string | null | undefined = undefined) =>recurrenceId ? request('DELETE', `/calendar/events/${encodeURIComponent(id)}/occurrence`, { calendarId, recurrenceId, ...(scope ? { scope } : {}) }) : request('DELETE', `/calendar/events/${encodeURIComponent(id)}?calendarId=${encodeURIComponent(calendarId)}`),
    listSources: () => request('GET', '/calendar/sources'),
    presentation: () => request('GET', '/calendar/presentation'),
    updateSourcePresentation: (id: string, collapsed: boolean) => request('PATCH', `/calendar/presentation/sources/${encodeURIComponent(id)}`, { collapsed }),
    updateCalendarPresentation: (id: string, sidebarHidden: boolean) => request('PATCH', `/calendar/presentation/calendars/${encodeURIComponent(id)}`, { sidebarHidden }),
    updateCalendarColorOverride: (id: string, colorOverride: string | null) => request('PATCH', `/calendar/presentation/calendars/${encodeURIComponent(id)}`, { colorOverride }),
    // A local .ics import into one calendar; keyed by UID server-side.
    importIcs: (id: string, ics: string) => request('POST', `/calendar/calendars/${encodeURIComponent(id)}/import/ics`, { ics }),
    // Google Calendar pull: status is safe for any user, sync is idempotent per cursor.
    providerCalendars: {
      status: (provider: 'google' | 'microsoft') => request('GET', `/calendar/providers/${provider}/status`),
      sync: (provider: 'google' | 'microsoft') => request('POST', `/calendar/providers/${provider}/sync`),
    },
    // Compatibility aliases; new source-management UI uses providerCalendars.
    googleCalendars: {
      status: () => request('GET', '/calendar/providers/google/status'),
      sync: () => request('POST', '/calendar/providers/google/sync'),
    },
    microsoftCalendars: {
      status: () => request('GET', '/calendar/providers/microsoft/status'),
      sync: () => request('POST', '/calendar/providers/microsoft/sync'),
    },
    createSource: (data: unknown) => request('POST', '/calendar/sources', data),
    updateSource: (id: string, data: unknown) => request('PATCH', `/calendar/sources/${encodeURIComponent(id)}`, data),
    syncSource: (id: string) => request('POST', `/calendar/sources/${encodeURIComponent(id)}/sync`),
    deleteSource: (id: string) => request('DELETE', `/calendar/sources/${encodeURIComponent(id)}`),
    forgetLegacySource: (sourceIdentity: string) =>
      request('DELETE', `/calendar/legacy-sources/${encodeURIComponent(sourceIdentity)}`),
    // Calendar reminder cascade (global -> calendar -> event override), resolved server-side.
    getReminderSettings: () => request('GET', '/calendar/reminder-settings'),
    updateReminderSettings: (data: { enabled?: boolean; minutes?: number; mode?: 'notification' | 'alarm' }) =>
      request('PUT', '/calendar/reminder-settings', data),
    getReminderPreview: (hours: number = 48) =>
      request('GET', `/calendar/reminder-preview?hours=${encodeURIComponent(String(hours))}`),
    getEventReminder: (eventId: string) =>
      request('GET', `/calendar/events/${encodeURIComponent(eventId)}/reminder`),
    setEventReminder: (eventId: string, data: { enabled?: boolean; minutesBefore?: number; mode?: 'notification' | 'alarm' | null }) =>
      request('PUT', `/calendar/events/${encodeURIComponent(eventId)}/reminder`, data),
    clearEventReminder: (eventId: string) =>
      request('DELETE', `/calendar/events/${encodeURIComponent(eventId)}/reminder`),
  },

  // Image whitelist
  addToImageWhitelist: (entry: Record<string, unknown>) => request('POST', '/auth/preferences/whitelist-add', entry),

  // Web Push
  getPushVapidKey:  ()           => request('GET',    '/auth/push/vapid-key'),
  pushSubscribe:    (subscription: PushSubscriptionJSON) => request('POST',   '/auth/push/subscribe',    subscription),
  pushUnsubscribe:  (body: unknown)       => request('POST',    '/auth/push/unsubscribe',   body),

  // Native (Android) push device registry. Registration is normally driven from
  // the native layer (it owns the provider endpoint/token); these calls back the
  // settings UI and the logout path.
  getPushStatus:        ()         => request('GET',    '/push/status'),
  listPushDevices:      ()         => request('GET',    '/push/devices'),
  removePushDevice:     (deviceId: string) => request('DELETE', `/push/devices/${encodeURIComponent(deviceId)}`),
  removeAllPushDevices: ()         => request('DELETE', '/push/devices'),

  // Inbox Rules
  getRules:    ()         => request('GET',    '/rules'),
  createRule:  (data: unknown)     => request('POST',   '/rules', data),
  updateRule:  (id: string, data: unknown) => request('PUT',    `/rules/${id}`, data),
  deleteRule:  (id: string)       => request('DELETE', `/rules/${id}`),
  reorderRules:(ids: string[])      => request('PATCH',  '/rules/reorder', { ids }),
  runRules:    (accountId: string | undefined = undefined) => request('POST',  '/rules/run', accountId ? { accountId } : {}),

  // Drafts
  saveDraft:   (data: unknown)              => request('POST',   '/mail/draft', data),
  // `uidValidity` is the IMAP guard on the draft's identity. A provider-native draft has none — its
  // identity is the provider's own id, held server-side — so the parameter is omitted rather than sent
  // as a placeholder the server would have to ignore.
  deleteDraft: (accountId: string, uid: number | string, folder: string, uidValidity: number | null) =>
    request('DELETE', `/mail/draft/${uid}?accountId=${encodeURIComponent(accountId)}&folder=${encodeURIComponent(folder)}`
      + (uidValidity != null ? `&uidValidity=${encodeURIComponent(uidValidity)}` : '')),

  // Block List
  getBlockList:          ()      => request('GET',    '/block-list'),
  addToBlockList:        (email: string) => request('POST',   '/block-list', { emailAddress: email }),
  removeFromBlockList:   (id: string)    => request('DELETE', `/block-list/${id}`),

  // AI assistant
  ai: {
    getConfig: () => request('GET', '/admin/ai'),
    saveConfig: (data: unknown) => request('PATCH', '/admin/ai', data),
    deleteConfig: () => request('DELETE', '/admin/ai'),
    test: () => request('POST', '/admin/ai/test'),
    status: () => request('GET', '/ai/status'),
    chat: streamAiChat,
    codex: {
      start: () => request('POST', '/admin/ai/codex/device'),
      poll: (flowId: string) => request('POST', '/admin/ai/codex/device/poll', { flowId }),
      status: () => request('GET', '/admin/ai/codex/status'),
      cancel: (flowId: string) => request('DELETE', '/admin/ai/codex/device', { flowId }),
      disconnect: () => request('DELETE', '/admin/ai/codex'),
    },
  },

  // Category counts for inbox tab badges
  getCategoryCounts: (params: QueryParams) =>{
    const qs = toSearchParams(params || {});
    return request('GET', `/mail/category-counts${qs ? '?' + qs : ''}`);
  },

  // Manual category override for a single message
  setMessageCategory: (id: string, category: unknown) => request('PATCH', `/mail/messages/${id}/category`, { category }),

  // Trigger unsubscribe for a newsletter message
  unsubscribeMessage: (id: string) => request('POST', `/mail/messages/${id}/unsubscribe`),

  // Email categorization
  categories: {
    getSources: () => request('GET', '/categories/sources'),
    addSource: (data: unknown) => request('POST', '/categories/sources', data),
    toggleSource: (id: string, enabled: boolean) => request('PATCH', `/categories/sources/${id}`, { enabled }),
    deleteSource: (id: string) => request('DELETE', `/categories/sources/${id}`),
    refreshSource: (id: string) => request('POST', `/categories/sources/${id}/refresh`),
    recategorize: (accountId: string) => request('POST', `/categories/recategorize/${accountId}`),
    aiClassify: (messageId: string) => request('POST', `/categories/ai-classify/${messageId}`),
  },

  // GTD — sections feed (rail + tabs) and classify/unclassify (COPY / remove copy)
  getGtdSections: (params: QueryParams) =>{
    const p = new URLSearchParams();
    if (params?.accountId) p.set('accountId', String(params.accountId));
    if (params?.limit != null) p.set('limit', String(params.limit));
    const qs = p.toString();
    return request('GET', `/gtd/sections${qs ? '?' + qs : ''}`);
  },
  gtdClassify: (messageId: string, state: string) => request('POST', '/gtd/classify', { messageId, state }),
  gtdUndoClassify: (undoToken: unknown) => request('POST', '/gtd/classify/undo', undoToken),
  gtdUnclassify: (messageId: string, state: string) => request('DELETE', '/gtd/classify', { messageId, state }),
  // GTD "done": strip the row's label(s) for these states, mark read, archive the INBOX
  // copy. id is the rail head's row id (its label-folder copy); the server resolves the
  // INBOX copy from the shared Message-ID.
  gtdDone: (id: string, states: string[] | undefined = undefined) => request('POST', '/gtd/done', { id, states }),
  gtdEnsureFolders: (accountId: string, folders: GtdFolderMap) => request('POST', '/gtd/folders/ensure', { accountId, folders }),

  // GTD — Inbox-Zero pet. Import uploads your own pet (pet.json text + a base64 spritesheet)
  // and caches it server-side; meta returns the animation descriptor; the sheet URL is used
  // directly as an <img>/background src (authenticated same-origin, cookies ride along).
  importGtdPet: (payload: unknown) => request('POST', '/gtd/pet/import', payload),
  getGtdPetMeta: (slug: string) => request('GET', `/gtd/pet/${encodeURIComponent(slug)}/meta`),
  gtdPetSheetUrl: (slug: string) => `${BASE}/gtd/pet/${encodeURIComponent(slug)}/sheet`,

  // Plugins — registered plugins for this build plus the user's per-user activation. Activation is
  // independent of a plugin's own per-account config (e.g. GTD's gtd_enabled).
  plugins: {
    list: () => request('GET', '/plugins'),
    setActivated: (id: string, activated: boolean) => request('PATCH', `/plugins/${encodeURIComponent(id)}`, { activated }),
  },

  // Todoist integration
  todoist: {
    status:       ()       => request('GET',    '/todoist/status'),
    connect:      (token: string)  => request('POST',   '/todoist/connect', { token }),
    disconnect:   ()       => request('DELETE', '/todoist/disconnect'),
    getProjects:  ()       => request('GET',    '/todoist/projects'),
    getLabels:    ()       => request('GET',    '/todoist/labels'),
    createTask:   (data: unknown)   => request('POST',   '/todoist/tasks', data),
  },
};
