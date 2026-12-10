import { hydrateRequiredImapRuleBody } from './imapRuleBody.js';
import { query } from './db.js';
import { pushProviderMessageFlag, pushProviderMessageFlags } from './providerMailFlagWrite.js';
import { resolveArchiveFolder, isAllMailFolder, resolveTrashFolder, resolveAllTrashPaths, getDeleteStrategy, adjustFolderCounts } from '../utils/mailUtils.js';
import type { FolderMappings } from '../utils/mailUtils.js';
import { toAppError } from '../utils/errors.js';
import type { MailActionPort } from './mailActionPort.js';

/** One condition of a stored rule. */
interface RuleCondition { field?: string; operator?: string; value?: string; headerName?: string; [key: string]: unknown }

/** One action of a stored rule. */
interface RuleAction { type?: string; value?: string; folder?: string; [key: string]: unknown }

/** A stored inbox rule (or block-list entry) row. */
interface InboxRuleRow { id: string; match_type?: string; conditions?: RuleCondition[]; actions?: RuleAction[]; [key: string]: unknown }

/** A recipient on an ingest message. */
interface RuleRecipient { email?: string; name?: string }

/** An ingest message the rules run against. */
interface RuleMessage {
  id: string;
  /**
   * The transport's own coordinate for the message: an IMAP uid, or the derived value a provider row carries.
   *
   * A provider's derived uid can exceed what a JavaScript number holds exactly, so it stays a string where the
   * row stores one; nothing here does arithmetic on it, it is only handed back to the port.
   */
  uid: number | string;
  folder: string;
  subject?: string;
  fromEmail?: string;
  fromName?: string;
  isRead?: boolean;
  is_read?: boolean;
  hasAttachments?: boolean;
  to?: RuleRecipient[];
  parsedHeaders?: unknown;
  _bodyText?: string;
  [key: string]: unknown;
}

/** The account a rule batch is scoped to. */
type RuleAccount = { id: string; user_id: string; folder_mappings?: FolderMappings | null; [key: string]: unknown }

/** The mail-engine slice the rule actions use. */
async function getRulesForAccount(userId: string, accountId: string): Promise<InboxRuleRow[]> {
  const result = await query<InboxRuleRow>(
    `SELECT * FROM inbox_rules
     WHERE user_id = $1 AND enabled = true
       AND (account_id IS NULL OR account_id = $2)
     ORDER BY priority ASC, created_at ASC`,
    [userId, accountId]
  );
  return result.rows;
}

/** The lazy message data an enabled rule may need before it is safe to apply any rule effect. */
export interface RuleDataRequirements { needsBody: boolean; needsHeaders: boolean }

export async function ruleDataRequirementsForAccount(userId: string, accountId: string): Promise<RuleDataRequirements> {
  const rules = await getRulesForAccount(userId, accountId);
  let needsBody = false;
  let needsHeaders = false;
  for (const rule of rules) {
    for (const condition of Array.isArray(rule.conditions) ? rule.conditions : []) {
      if (condition?.field === 'body') needsBody = true;
      if (condition?.field === 'header') needsHeaders = true;
    }
  }
  return { needsBody, needsHeaders };
}

function normalizeStr(val: unknown): string {
  return String(val || '').toLowerCase().trim();
}

/** IMAP body fallback reads per rule batch: enough to hide latency, few enough for the account pool. */
const RULE_BODY_HYDRATION_CONCURRENCY = 4;

/** Run `task` over `items` with at most `limit` in flight; results keep the input order. */
async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, task: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await task(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return results;
}

/** True when a parsed-headers value is a header bag (a plain object of header values). */
function isHeaderBag(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

// Returns true if a user-supplied regex is unsafe to run: too long, uncompilable,
// or a catastrophic-backtracking shape. User regexes run synchronously on the event
// loop for every incoming message, so a single bad pattern can freeze the whole
// server (ReDoS). Exported so rules can be rejected at creation time too.
export function isDangerousRegex(src: unknown): boolean {
  if (!src || typeof src !== 'string' || src.length > 200) return true;
  // Quantified alternation / quantifier-then-quantifier, e.g. (a|a)+, (a+).*+ .
  if (/\(.*[+*]\).*[+*]|\(.*\|.*\).*[+*]/.test(src)) return true;
  // Nested quantifiers of any form, incl. bounded {n,m}: (a+)+, (a{1,9}){1,9}, (a*)? .
  // Linear scan tracking whether the current group already contains a quantifier;
  // a quantifier applied to such a group is the classic exponential shape.
  const groupHasQuant: boolean[] = [];
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') { i++; continue; }                                   // escaped literal
    if (c === '[') { i++; while (i < src.length && src[i] !== ']') { if (src[i] === '\\') i++; i++; } continue; } // char class
    if (c === '(') { groupHasQuant.push(false); continue; }
    if (c === '*' || c === '+' || c === '{' || c === '?') { if (groupHasQuant.length) groupHasQuant[groupHasQuant.length - 1] = true; continue; }
    if (c === ')') {
      const inner = groupHasQuant.pop();
      const next = src[i + 1];
      if (inner && (next === '*' || next === '+' || next === '{' || next === '?')) return true;
    }
  }
  try { new RegExp(src); } catch { return true; }
  return false;
}

function matchOperator(operator: unknown, fieldVal: unknown, ruleVal: unknown): boolean {
  const f = normalizeStr(fieldVal);
  const r = normalizeStr(ruleVal);
  // A blank rule value with contains/starts_with/ends_with matches every string
  // in JavaScript (e.g. 'anything'.includes('') === true). Treat it as no-match
  // so a rule whose condition value was accidentally left empty never becomes a
  // silent match-all that deletes or moves every incoming message.
  if (!r) return false;
  switch (operator) {
    case 'contains':     return f.includes(r);
    case 'not_contains': return !f.includes(r);
    case 'equals':       return f === r;
    case 'starts_with':  return f.startsWith(r);
    case 'ends_with':    return f.endsWith(r);
    case 'regex': {
      // Reject catastrophic-backtracking patterns before compiling (ReDoS guard);
      // user patterns run synchronously on every incoming message.
      if (isDangerousRegex(ruleVal)) return false;
      try {
        return new RegExp(r, 'i').test(f);
      } catch {
        return false;
      }
    }
    default:             return false;
  }
}

function evaluateCondition(cond: RuleCondition | null | undefined, msg: RuleMessage): boolean {
  if (!cond || typeof cond.field !== 'string') return false;
  const { field, operator, value } = cond;
  switch (field) {
    case 'from': {
      // not_contains must require BOTH email and name to not contain the value.
      // A sender "Alice <alice@example.com>" would wrongly escape a not_contains filter
      // using OR because the display name "Alice" doesn't contain the domain.
      if (operator === 'not_contains') {
        if (msg.fromEmail === undefined || msg.fromName === undefined) return false;
        return matchOperator('not_contains', msg.fromEmail, value) &&
               matchOperator('not_contains', msg.fromName, value);
      }
      return matchOperator(operator, msg.fromEmail, value) ||
             matchOperator(operator, msg.fromName, value);
    }
    case 'to': {
      if (msg.to === undefined) return false;
      const addrs = Array.isArray(msg.to) ? msg.to : [];
      if (!addrs.length) return false;
      // not_contains must mean none of the recipients contain the value.
      // Using some() for not_contains would fire whenever any single address or name
      // field does not contain the value — almost always true for multi-recipient messages.
      if (operator === 'not_contains') {
        return addrs.every(a =>
          matchOperator('not_contains', a.email, value) &&
          matchOperator('not_contains', a.name, value)
        );
      }
      return addrs.some(a =>
        matchOperator(operator, a.email, value) ||
        matchOperator(operator, a.name, value)
      );
    }
    case 'subject': {
      if (msg.subject === undefined) return false;
      return matchOperator(operator, msg.subject, value);
    }
    case 'has_attachment': {
      if (msg.hasAttachments === undefined) return false;
      return !!msg.hasAttachments;
    }
    case 'read_status': {
      if (msg.isRead === undefined && msg.is_read === undefined) return false;
      // value is 'read' or 'unread'. Mirror the msg.isRead ?? msg.is_read fallback
      // used by the action handlers so both the real-time and run-rules message
      // shapes are covered. Any non-'read' value is treated as 'unread'.
      const isRead = !!(msg.isRead ?? msg.is_read);
      return value === 'read' ? isRead : !isRead;
    }
    case 'body': {
      // Missing body is an unknown lazy-fetch state, not an empty body. In particular,
      // `not_contains` must not perform a destructive action on content not fetched yet.
      if (msg._bodyText === undefined) return false;
      return matchOperator(operator, msg._bodyText, value);
    }
    case 'header': {
      const headerName = (cond.headerName || '').toLowerCase().trim();
      if (!headerName || msg.parsedHeaders === undefined) return false;
      const headers = isHeaderBag(msg.parsedHeaders) ? msg.parsedHeaders : {};
      const headerVal = headers[headerName];
      if (headerVal === undefined) return false;
      return matchOperator(operator, headerVal, value);
    }
    default:
      return false;
  }
}

function evaluateRule(rule: InboxRuleRow, msg: RuleMessage): boolean {
  const conditions = Array.isArray(rule.conditions) ? rule.conditions : [];
  if (conditions.length === 0) return false;
  if (rule.condition_logic === 'OR') {
    return conditions.some(c => evaluateCondition(c, msg));
  }
  return conditions.every(c => evaluateCondition(c, msg));
}

// Applies inbox rules to a batch of new INBOX messages. Returns { remaining, mutedIds }:
//   remaining — messages still in INBOX after rules ran (moved/archived/deleted excluded)
//   mutedIds  — IDs of remaining messages that had mark_read applied by a rule;
//               the caller uses this to suppress sound/toast/push for silenced mail
export async function applyInboxRules<T extends RuleMessage>(
  messages: T[],
  account: RuleAccount,
  mailActions: MailActionPort,
  options: { beforeAction?: (input: { messageId: string; ruleId: string; actionType: string | undefined }) => Promise<boolean> } = {},
) {
  if (!messages.length) return { remaining: messages, mutedIds: new Set() };

  let rules: InboxRuleRow[];
  try {
    rules = await getRulesForAccount(account.user_id, account.id);
  } catch (caught) {
    const err = toAppError(caught);
    console.error('inboxRules: failed to load rules:', err.message);
    return { remaining: messages, mutedIds: new Set() };
  }
  if (!rules.length) return { remaining: messages, mutedIds: new Set() };

  // If any rule matches on body, batch-fetch body_text from DB (it's not on the
  // parsed message object — it was stored to DB during processMsg).
  const needsBody = rules.some(r =>
    Array.isArray(r.conditions) && r.conditions.some(c => c?.field === 'body')
  );

  if (needsBody) {
    const ids = messages.map(m => m.id);
    try {
      const res = await query<{ id: string; body_text?: string | null }>(
        'SELECT id, body_text FROM messages WHERE id = ANY($1::uuid[])',
        [ids]
      );
      const byId: Record<string, (typeof res.rows)[number]> = {};
      for (const row of res.rows) byId[row.id] = row;
      // One body read per message is a network round trip on IMAP, so the
      // fallback reads run with bounded concurrency instead of one at a time.
      // Each message keeps its own failure: a missing body is "unknown" for
      // that message's body conditions, never an empty body.
      await mapWithConcurrency(messages, RULE_BODY_HYDRATION_CONCURRENCY, async msg => {
        const body = byId[msg.id]?.body_text;
        if (typeof body === 'string') { msg._bodyText = body; return; }
        delete msg._bodyText;
        // Native accounts already have a durable provider-rule hydration path.
        // IMAP rules need an explicit read when metadata-first sync did not
        // cache the body; never depend on a user opening the message first.
        if (byId[msg.id] && (!account.mail_transport || account.mail_transport === 'imap_smtp')
          && typeof mailActions.fetchMessageBody === 'function') {
          try {
            msg._bodyText = await hydrateRequiredImapRuleBody({ messageId: msg.id,
              accountId: account.id, userId: account.user_id, uid: msg.uid, folder: msg.folder,
              read: mailActions.fetchMessageBody.bind(mailActions) });
          } catch (error) {
            console.warn('inboxRules: required IMAP body unavailable:', toAppError(error).code ?? 'READ_FAILED');
          }
        }
        if (msg._bodyText === undefined) console.warn(`inboxRules: body unavailable for message ${msg.id} — body conditions remain unknown`);
      });
    } catch (caught) {
      const err = toAppError(caught);
      console.error('inboxRules: failed to fetch body_text for rules:', err.message);
    }
  }

  // parsedHeaders is already present on each msg from messageParser.js — no DB
  // fetch needed; header conditions can use msg.parsedHeaders directly.

  // Lazy resolver cache shared across the message loop. Populated on first actual use
  // inside applyAction so resolvers are never called for actions that are deduped or
  // skipped, but results are reused across messages to avoid N+1 DB queries.
  const resolverCache: ResolverCache = {};

  const lastForwardRuleIndex = rules.reduce(
    (lastIndex, rule, index) =>
      Array.isArray(rule.actions) &&
      rule.actions.some(action => action?.type === 'forward')
        ? index
        : lastIndex,
    -1
  );

  const { removedIds, mutedIds } = await runRuleBatch({
    messages, rules, account, mailActions, options, resolverCache, lastForwardRuleIndex,
  });

  return {
    remaining: messages.filter(m => !removedIds.has(m.id)),
    mutedIds,
  };
}

/**
 * One provider action a rule batch can coalesce with the same action on other messages.
 *
 * The rule walk yields these instead of awaiting them, so a page of 500 matching
 * messages becomes one MOVE per destination and one flag batch instead of 500 of
 * each. The runner resumes a message only after its yielded action completed, which
 * keeps every later rule's view of the message (folder, uid, isRead) identical to the
 * old one-message-at-a-time loop.
 */
type RuleBatchOp =
  | { kind: 'flag'; msg: RuleMessage; ruleId: string; actionType: 'mark_read' | 'star'; flag: string; value: boolean }
  | { kind: 'move'; msg: RuleMessage; ruleId: string; actionType: 'move' | 'archive' | 'delete'; sourceFolder: string; sourceUid: number | string; destination: string; allMail: boolean }
  | { kind: 'expunge'; msg: RuleMessage; ruleId: string; folder: string; uid: number | string };

/** State shared by one message's rule walk and the batch runner executing its actions. */
interface RuleRunContext {
  msg: RuleMessage;
  rules: InboxRuleRow[];
  account: RuleAccount;
  mailActions: MailActionPort;
  options: { beforeAction?: (input: { messageId: string; ruleId: string; actionType: string | undefined }) => Promise<boolean> };
  resolverCache: ResolverCache;
  removedIds: Set<string>;
  destinationBlockedIds: Set<string>;
  mutedIds: Set<string>;
  lastForwardRuleIndex: number;
}

/** One message's rule walk, as a generator yielding the provider actions to batch. */
async function* runMessageRules(ctx: RuleRunContext): AsyncGenerator<RuleBatchOp> {
  const { msg, rules, account, mailActions, options, resolverCache, removedIds, destinationBlockedIds, lastForwardRuleIndex } = ctx;
  const deferredDestinations: Array<{ action: RuleAction; ruleId: string }> = [];
  let forwardBarrierPassed = lastForwardRuleIndex === -1;

  async function* executeNonForwardAction(action: RuleAction, ruleId: string): AsyncGenerator<RuleBatchOp> {
    try {
      if (options.beforeAction && !await options.beforeAction({ messageId: msg.id, ruleId, actionType: action.type })) return;
      switch (action.type) {
        case 'mark_read':
          yield { kind: 'flag', msg, ruleId, actionType: 'mark_read', flag: '\\Seen', value: true };
          return;
        case 'star':
          yield { kind: 'flag', msg, ruleId, actionType: 'star', flag: '\\Flagged', value: true };
          return;
        case 'move': {
          const destination = action.value;
          if (!destination) return;
          yield { kind: 'move', msg, ruleId, actionType: 'move', sourceFolder: msg.folder, sourceUid: msg.uid, destination, allMail: false };
          return;
        }
        case 'archive': {
          if (!resolverCache._archiveResolved) {
            resolverCache._archiveResolved = true;
            resolverCache.archiveFolder = await resolveArchiveFolder(account.id, account.folder_mappings);
            // Gmail's All Mail (special_use '\All') is excluded from sync/backfill and the
            // relocate guard (actions.js) — see mailUtils.js resolveArchiveFolder/isAllMailFolder.
            resolverCache.archiveIsAllMail = resolverCache.archiveFolder
              ? await isAllMailFolder(account.id, resolverCache.archiveFolder)
              : false;
          }
          const destination = resolverCache.archiveFolder;
          if (!destination) return;
          yield { kind: 'move', msg, ruleId, actionType: 'archive', sourceFolder: msg.folder, sourceUid: msg.uid, destination, allMail: resolverCache.archiveIsAllMail === true };
          return;
        }
        case 'delete': {
          if (!resolverCache._trashResolved) {
            resolverCache._trashResolved = true;
            [resolverCache.trashFolder, resolverCache.allTrashPaths] = await Promise.all([
              resolveTrashFolder(account.id, account.folder_mappings),
              resolveAllTrashPaths(account.id, account.folder_mappings),
            ]);
          }
          const strategy = getDeleteStrategy(msg.folder, resolverCache.trashFolder, resolverCache.allTrashPaths);
          if (strategy.action === 'no_trash') return;
          if (strategy.action === 'move' && typeof strategy.destination === 'string') {
            yield { kind: 'move', msg, ruleId, actionType: 'delete', sourceFolder: msg.folder, sourceUid: msg.uid, destination: strategy.destination, allMail: false };
          } else if (strategy.action === 'expunge') {
            yield { kind: 'expunge', msg, ruleId, folder: msg.folder, uid: msg.uid };
          }
          return;
        }
        default:
          return;
      }
    } catch (caught) {
      const err = toAppError(caught);
      console.error(`inboxRules: action ${action.type} failed for msg ${msg.id}:`, err.message);
    }
  }

  async function* flushDeferredDestinations(): AsyncGenerator<RuleBatchOp> {
    while (deferredDestinations.length) {
      const next = deferredDestinations.shift();
      if (!next) continue;
      if (removedIds.has(msg.id) || destinationBlockedIds.has(msg.id)) continue;
      yield* executeNonForwardAction(next.action, next.ruleId);
    }
  }

  for (let ruleIndex = 0; ruleIndex < rules.length; ruleIndex++) {
    const rule = rules[ruleIndex]!;
    let matches;
    try {
      matches = evaluateRule(rule, msg);
    } catch (caught) {
      const err = toAppError(caught);
      console.error(`inboxRules: rule ${rule.id} evaluation error for msg ${msg.id}:`, err.message);
      if (!forwardBarrierPassed && ruleIndex === lastForwardRuleIndex) {
        forwardBarrierPassed = true;
        yield* flushDeferredDestinations();
      }
      continue;
    }
    if (!matches) {
      if (!forwardBarrierPassed && ruleIndex === lastForwardRuleIndex) {
        forwardBarrierPassed = true;
        yield* flushDeferredDestinations();
      }
      continue;
    }

    const actions = Array.isArray(rule.actions) ? rule.actions : [];

    // Forward first within the matching rule. A failed attempt does not stop
    // independent forwards or non-destination actions, but it permanently
    // blocks relocation of this source for the remainder of the batch.
    for (const action of actions.filter(action => action.type === 'forward')) {
      try {
        if (options.beforeAction && !await options.beforeAction({ messageId: msg.id, ruleId: rule.id, actionType: action.type })) continue;
        await applyAction(action, msg, account, mailActions, rule.id);
      } catch {
        destinationBlockedIds.add(msg.id);
        console.error('inboxRules: forward action failed; destination actions suppressed');
      }
    }

    // Once no later rule can run a forward, release destinations queued by
    // higher-priority rules before continuing this rule's ordinary actions.
    // A matching stop_processing rule also makes all later rules unreachable.
    if (!forwardBarrierPassed && (ruleIndex === lastForwardRuleIndex || rule.stop_processing)) {
      forwardBarrierPassed = true;
      yield* flushDeferredDestinations();
    }

    let destSeen = false;
    for (const action of actions.filter(action => action.type !== 'forward')) {
      const isDest = action.type === 'move' || action.type === 'archive' || action.type === 'delete';
      if (isDest && destSeen) continue;
      // Skip destination actions for already-relocated messages — the source UID no
      // longer exists in its original folder. Non-destination actions (mark_read, star)
      // are allowed to continue: they use msg.id for the DB update and msg.folder/uid
      // is kept current after each move so setFlag and adjustFolderCounts target the
      // correct destination folder.
      if (isDest && removedIds.has(msg.id)) continue;
      if (isDest && destinationBlockedIds.has(msg.id)) continue;
      if (isDest) destSeen = true;
      if (isDest && !forwardBarrierPassed) {
        deferredDestinations.push({ action, ruleId: rule.id });
        continue;
      }
      yield* executeNonForwardAction(action, rule.id);
    }

    if (rule.stop_processing) break;
  }

  yield* flushDeferredDestinations();
}

type FlagOp = Extract<RuleBatchOp, { kind: 'flag' }>;
type MoveOp = Extract<RuleBatchOp, { kind: 'move' }>;
type ExpungeOp = Extract<RuleBatchOp, { kind: 'expunge' }>;

/** Run a page of messages together, one rule step per message per round. */
async function runRuleBatch(input: {
  messages: RuleMessage[];
  rules: InboxRuleRow[];
  account: RuleAccount;
  mailActions: MailActionPort;
  options: { beforeAction?: (value: { messageId: string; ruleId: string; actionType: string | undefined }) => Promise<boolean> };
  resolverCache: ResolverCache;
  lastForwardRuleIndex: number;
}): Promise<{ removedIds: Set<string>; mutedIds: Set<string> }> {
  const removedIds = new Set<string>();
  const destinationBlockedIds = new Set<string>();
  const mutedIds = new Set<string>();
  const runs = input.messages.map(msg => runMessageRules({
    msg, rules: input.rules, account: input.account, mailActions: input.mailActions, options: input.options,
    resolverCache: input.resolverCache, removedIds, destinationBlockedIds, mutedIds,
    lastForwardRuleIndex: input.lastForwardRuleIndex,
  }));
  const active = new Set(runs.keys());
  while (active.size) {
    const ops: RuleBatchOp[] = [];
    for (const index of [...active]) {
      const step = await runs[index]!.next();
      if (step.done) active.delete(index);
      else ops.push(step.value);
    }
    await executeRuleBatch(ops, input.account, input.mailActions, { removedIds, mutedIds });
  }
  return { removedIds, mutedIds };
}

/** Execute one round of yielded actions, coalescing equal provider operations. */
async function executeRuleBatch(ops: RuleBatchOp[], account: RuleAccount, mailActions: MailActionPort, state: { removedIds: Set<string>; mutedIds: Set<string> }): Promise<void> {
  if (!ops.length) return;
  const flagGroups = new Map<string, FlagOp[]>();
  const moveGroups = new Map<string, MoveOp[]>();
  const expunges: ExpungeOp[] = [];
  for (const op of ops) {
    if (op.kind === 'flag') {
      const key = `${op.flag}\u0000${op.value}`;
      const group = flagGroups.get(key);
      if (group) group.push(op); else flagGroups.set(key, [op]);
    } else if (op.kind === 'move') {
      const key = `${op.sourceFolder}\u0000${op.destination}`;
      const group = moveGroups.get(key);
      if (group) group.push(op); else moveGroups.set(key, [op]);
    } else {
      expunges.push(op);
    }
  }
  const tasks = [
    ...[...flagGroups.values()].map(group => () => runFlagGroup(group, account, mailActions, state)),
    ...[...moveGroups.values()].map(group => () => runMoveGroup(group, account, mailActions, state)),
  ];
  await mapWithConcurrency(tasks, 3, task => task());
  for (const op of expunges) await runExpungeOp(op, account, mailActions, state);
}

async function runFlagGroup(group: FlagOp[], account: RuleAccount, mailActions: MailActionPort, state: { mutedIds: Set<string> }): Promise<void> {
  const apply = (op: FlagOp, confirmed: boolean) => {
    if (!confirmed || op.actionType !== 'mark_read') return;
    // mark_read: add to mutedIds so caller suppresses sound/push.
    // star: intentionally NOT muted — a star-only rule should still alert.
    op.msg.isRead = true;
    op.msg.is_read = true;
    state.mutedIds.add(op.msg.id);
  };
  if (group.length === 1) {
    const op = group[0]!;
    try {
      const result = await pushProviderMessageFlag({ manager: mailActions, userId: account.user_id, accountId: account.id,
        account, messageId: op.msg.id, uid: op.msg.uid, folder: op.msg.folder, flag: op.flag, value: op.value });
      apply(op, result.status === 'confirmed');
    } catch (caught) {
      console.error(`inboxRules: action ${op.actionType} failed for msg ${op.msg.id}:`, toAppError(caught).message);
    }
    return;
  }
  try {
    const outcomes = await pushProviderMessageFlags(
      group.map(op => ({ userId: account.user_id, accountId: account.id, messageId: op.msg.id, flag: op.flag, value: op.value })),
      { manager: mailActions },
    );
    const byId = new Map(outcomes.map(outcome => [outcome.id, outcome]));
    for (const op of group) apply(op, byId.get(op.msg.id)?.status === 'confirmed');
  } catch (caught) {
    const message = toAppError(caught).message;
    for (const op of group) console.error(`inboxRules: action ${op.actionType} failed for msg ${op.msg.id}:`, message);
  }
}

async function runMoveGroup(group: MoveOp[], account: RuleAccount, mailActions: MailActionPort, state: { removedIds: Set<string> }): Promise<void> {
  const sourceFolder = group[0]!.sourceFolder;
  const destination = group[0]!.destination;
  // The same physical message can appear twice in a page (a legacy alias and its
  // canonical row). The old sequential loop moved the first and failed the second;
  // keep that: only the first row adopts the destination UID.
  const seenUids = new Set<string>();
  const requested = new Map<string, number | string>();
  for (const op of group) {
    const key = String(op.sourceUid);
    if (seenUids.has(key)) continue;
    seenUids.add(key);
    requested.set(key, op.sourceUid);
  }
  for (const op of group) mailActions._guardMoveUid(account.id, sourceFolder, op.sourceUid);
  try {
    let result: Awaited<ReturnType<MailActionPort['bulkMoveMessages']>>;
    try {
      result = await mailActions.bulkMoveMessages(account, [...requested.values()], sourceFolder, destination);
    } catch (caught) {
      const message = toAppError(caught).message;
      for (const op of group) console.error(`inboxRules: action ${op.actionType} failed for msg ${op.msg.id}:`, message);
      return;
    }
    const failed = new Set((result.failed ?? []).map(String));
    const adopted = new Set<string>();
    for (const op of group) {
      const key = String(op.sourceUid);
      if (failed.has(key) || adopted.has(key)) {
        console.error(`inboxRules: action ${op.actionType} failed for msg ${op.msg.id}: IMAP move to ${destination} failed for uid ${op.sourceUid}`);
        continue;
      }
      adopted.add(key);
      try {
        const newUid = result.uidMap?.get(Number(op.sourceUid));
        const wasUnread = !(op.msg.isRead ?? op.msg.is_read);
        if (op.allMail) {
          // No sync loop maintains a messages row filed under All Mail — the message
          // vanishes from our view instead of getting re-homed there.
          await query('DELETE FROM messages WHERE id = $1', [op.msg.id]);
          adjustFolderCounts(account.id, sourceFolder, -1, wasUnread ? -1 : 0);
        } else if (newUid) {
          // Update UID alongside folder: IMAP MOVE assigns a new destination UID, and a
          // stale source UID would be treated as an orphan by reconcileDeletes.
          await query('UPDATE messages SET folder = $1, uid = $2 WHERE id = $3', [destination, newUid, op.msg.id]);
          adjustFolderCounts(account.id, sourceFolder, -1, wasUnread ? -1 : 0);
          adjustFolderCounts(account.id, destination, 1, wasUnread ? 1 : 0);
          op.msg.folder = destination;
          op.msg.uid = newUid;
        } else {
          // Non-UIDPLUS server: guard the stale source UID in the destination until the
          // next sync corrects it, exactly as the single-message path did.
          mailActions._guardMoveUid(account.id, destination, op.sourceUid);
          await query('UPDATE messages SET folder = $1 WHERE id = $2', [destination, op.msg.id]);
          setTimeout(() => mailActions._unguardMoveUid(account.id, destination, op.sourceUid), 10_000);
          adjustFolderCounts(account.id, sourceFolder, -1, wasUnread ? -1 : 0);
          adjustFolderCounts(account.id, destination, 1, wasUnread ? 1 : 0);
          op.msg.folder = destination;
        }
        state.removedIds.add(op.msg.id);
      } catch (caught) {
        // One row's projection failure is that message's failure; the move already
        // happened for its siblings and a rejected batch would fail the whole ingest.
        console.error(`inboxRules: action ${op.actionType} failed for msg ${op.msg.id}:`, toAppError(caught).message);
      }
    }
  } finally {
    for (const op of group) mailActions._unguardMoveUid(account.id, sourceFolder, op.sourceUid);
  }
}

async function runExpungeOp(op: ExpungeOp, account: RuleAccount, mailActions: MailActionPort, state: { removedIds: Set<string> }): Promise<void> {
  try {
    await mailActions.setFlag(account, op.uid, op.folder, '\\Deleted', true);
    await query('UPDATE messages SET is_deleted = true WHERE id = $1', [op.msg.id]);
    const wasUnread = !(op.msg.isRead ?? op.msg.is_read);
    adjustFolderCounts(account.id, op.folder, -1, wasUnread ? -1 : 0);
    state.removedIds.add(op.msg.id);
  } catch (caught) {
    console.error(`inboxRules: action delete failed for msg ${op.msg.id}:`, toAppError(caught).message);
  }
}

// Moves messages from blocked senders to trash before inbox rules run.
export async function applyBlockList<T extends RuleMessage>(messages: T[], account: RuleAccount, mailActions: MailActionPort) {
  if (!messages.length) return messages;

  let blockedRows;
  try {
    const res = await query<{ email_address: string }>(
      'SELECT email_address FROM block_list WHERE user_id = $1',
      [account.user_id]
    );
    blockedRows = res.rows;
  } catch (caught) {
    const err = toAppError(caught);
    console.error('blockList: failed to load:', err.message);
    return messages;
  }
  if (!blockedRows.length) return messages;

  const blockedSet = new Set(blockedRows.map(r => r.email_address.toLowerCase()));

  // Resolve trash folders once before iterating — avoids N+1 DB queries when many messages
  // are blocked in the same sync batch.
  let trashFolder, allTrashPaths;
  try {
    [trashFolder, allTrashPaths] = await Promise.all([
      resolveTrashFolder(account.id, account.folder_mappings),
      resolveAllTrashPaths(account.id, account.folder_mappings),
    ]);
  } catch (caught) {
    const err = toAppError(caught);
    console.error('blockList: failed to resolve trash folders:', err.message);
    return messages;
  }

  const remaining: T[] = [];
  for (const msg of messages) {
    if (!blockedSet.has((msg.fromEmail || '').toLowerCase())) {
      remaining.push(msg);
      continue;
    }
    try {
      const strategy = getDeleteStrategy(msg.folder, trashFolder, allTrashPaths);
      if (strategy.action === 'move' && typeof strategy.destination === 'string') {
        const destFolder = strategy.destination;
        mailActions._guardMoveUid(account.id, msg.folder, msg.uid);
        try {
          const result = await mailActions.bulkMoveMessages(account, [msg.uid], msg.folder, destFolder);
          if (!result.failed?.length) {
            const newUid = result.uidMap?.get(Number(msg.uid));
            if (newUid) {
              await query('UPDATE messages SET folder = $1, uid = $2 WHERE id = $3', [destFolder, newUid, msg.id]);
            } else {
              mailActions._guardMoveUid(account.id, destFolder, msg.uid);
              await query('UPDATE messages SET folder = $1 WHERE id = $2', [destFolder, msg.id]);
              setTimeout(() => mailActions._unguardMoveUid(account.id, destFolder, msg.uid), 10_000);
            }
            const wasUnread = !(msg.isRead ?? msg.is_read);
            adjustFolderCounts(account.id, msg.folder, -1, wasUnread ? -1 : 0);
            adjustFolderCounts(account.id, destFolder, 1, wasUnread ? 1 : 0);
          } else {
            remaining.push(msg);
          }
        } finally {
          mailActions._unguardMoveUid(account.id, msg.folder, msg.uid);
        }
      } else if (strategy.action === 'expunge') {
        await mailActions.setFlag(account, msg.uid, msg.folder, '\\Deleted', true);
        await query('UPDATE messages SET is_deleted = true WHERE id = $1', [msg.id]);
        const wasUnread = !(msg.isRead ?? msg.is_read);
        adjustFolderCounts(account.id, msg.folder, -1, wasUnread ? -1 : 0);
      } else {
        remaining.push(msg);
      }
    } catch (caught) {
      const err = toAppError(caught);
      console.error(`blockList: failed to move msg ${msg.id}:`, err.message);
      remaining.push(msg);
    }
  }
  return remaining;
}

interface ResolverCache {
  _archiveResolved?: boolean;
  archiveFolder?: string | null;
  archiveIsAllMail?: boolean;
  _trashResolved?: boolean;
  trashFolder?: string | null;
  allTrashPaths?: Set<string> | null;
}

/**
 * Run a forward action. It stays inline (not batched): it sends mail through
 * SMTP and its failure has to block later destination actions for this source.
 */
async function applyAction(action: RuleAction, msg: RuleMessage, account: RuleAccount, mailActions: MailActionPort, ruleId: string) {
  if (action.type !== 'forward') return false;
  // Load this path only when a forward action actually runs. ruleForwarder
  // reaches SMTP/OAuth setup, which should not initialize for ordinary rule
  // evaluation or route validation.
  const { forwardRuleMessage } = await import('./ruleForwarder.js');
  const recipient = action.value;
  if (typeof recipient !== 'string') return false;
  return forwardRuleMessage({
    ruleId,
    message: msg,
    account,
    imapManager: mailActions,
    recipient,
  });
}
