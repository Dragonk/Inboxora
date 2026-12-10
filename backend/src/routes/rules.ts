import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import type { EmailAccountRow } from '../services/imapManager.js';
import { query } from '../services/db.js';
import { requireAuth } from '../middleware/auth.js';
import { applyInboxRules, isDangerousRegex } from '../services/inboxRules.js';
import { toAppError } from '../utils/errors.js';
import type { Request, Response } from 'express';

const router = Router();
router.use(requireAuth);

const DESTINATION_ACTIONS = new Set(['move', 'archive', 'delete']);
const FORWARD_EMAIL_RE = /^[^\s@<>(),;:]+@[^\s@<>(),;:]+\.[^\s@<>(),;:]+$/;

// Fields where the condition value must be a non-empty string.
// has_attachment has no value; all others are string-match conditions.
const FIELDS_REQUIRING_VALUE = new Set(['from', 'to', 'subject', 'body', 'header']);

// Validates condition shapes. Returns an error string on the first problem,
// or null when all conditions are valid. Exported for unit testing.
// A stored rule condition. has_attachment carries no value; the rest match a field.
export interface RuleCondition {
  field: string;
  value: string;
  operator?: string;
  headerName?: string;
  status?: string;
  pattern?: string;
}

// A stored rule action. Extra keys are preserved because the engine round-trips them.
export interface RuleAction {
  type: string;
  value?: string;
  [key: string]: unknown;
}

interface RuleMessageRow {
  id: string;
  uid: number;
  folder: string;
  from_email?: string | null;
  from_name?: string | null;
  to_addresses?: unknown;
  subject?: string | null;
  has_attachments?: boolean | null;
  is_read?: boolean | null;
}

interface RuleRecipient {
  email: string;
  name: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeRecipient(value: unknown): RuleRecipient {
  if (!isRecord(value)) return { email: '', name: '' };
  const email = typeof value.address === 'string'
    ? value.address
    : typeof value.email === 'string'
      ? value.email
      : '';
  return { email, name: typeof value.name === 'string' ? value.name : '' };
}

// Untrusted as stored or posted: the validators below are what turn these into the shapes above.
export interface RuleConditionInput {
  field?: unknown;
  value?: unknown;
  operator?: unknown;
  headerName?: unknown;
  status?: unknown;
  pattern?: unknown;
  [key: string]: unknown;
}

export interface RuleActionInput {
  type?: unknown;
  value?: unknown;
  [key: string]: unknown;
}

export function validateConditions(conditions: ReadonlyArray<unknown>): string | null {
  for (const cond of conditions) {
    if (!isRecord(cond) || typeof cond.field !== 'string') {
      return 'Each condition must have a valid field';
    }
    if (FIELDS_REQUIRING_VALUE.has(cond.field) && !String(cond.value || '').trim()) {
      return 'Condition value cannot be empty';
    }
    if (cond.field === 'header' && !String(cond.headerName || '').trim()) {
      return 'Header name is required for header conditions';
    }
    if (cond.field === 'read_status' && !['read', 'unread'].includes(String(cond.value))) {
      return 'Read status condition must be "read" or "unread"';
    }
    if (cond.operator === 'regex' && isDangerousRegex(String(cond.value || ''))) {
      return 'Regex pattern is invalid or too complex (possible catastrophic backtracking)';
    }
  }
  return null;
}

export function validateActions(actions: ReadonlyArray<unknown>): string | null {
  for (const action of actions) {
    if (!isRecord(action) || action.type !== 'forward') continue;
    const value = typeof action.value === 'string' ? action.value.trim() : '';
    if (!FORWARD_EMAIL_RE.test(value) || /[\r\n\0]/.test(value)) {
      return 'Forward action requires one valid email address';
    }
  }
  return null;
}

// Strip duplicate destination and forward actions (keeping the first) and trim
// move and forward values.
// Silently drops malformed entries (null, non-object, missing/non-string type).
function isMoveActionWithDestination(action: RuleAction): action is RuleAction & { type: 'move'; value: string } {
  return action.type === 'move' && typeof action.value === 'string' && action.value.trim().length > 0;
}

export function normalizeActions(actions: ReadonlyArray<unknown>): RuleAction[] {
  let destSeen = false;
  let forwardSeen = false;
  return actions
    .filter((a): a is RuleAction => {
      if (!isRecord(a) || typeof a.type !== 'string') return false;
      if (DESTINATION_ACTIONS.has(a.type)) {
        if (destSeen) return false;
        destSeen = true;
      }
      if (a.type === 'forward') {
        if (forwardSeen) return false;
        forwardSeen = true;
      }
      return true;
    })
    .map(a => (
      ['move', 'forward'].includes(a.type) && typeof a.value === 'string'
        ? { ...a, value: a.value.trim() }
        : a
    ));
}

router.get('/', async (req: Request, res: Response) => {
  try {
    const result = await query(
      'SELECT * FROM inbox_rules WHERE user_id = $1 ORDER BY priority ASC, created_at ASC',
      [req.session.userId]
    );
    res.json(result.rows);
  } catch (caught) {
    const err = toAppError(caught);
    console.error('GET /rules error:', err.message);
    res.status(500).json({ error: 'Failed to load rules' });
  }
});

/**
 * A rule run over a whole INBOX is minutes of provider work, so the request only
 * starts it. Progress and the terminal state go to the owner over WebSocket; the
 * job stays queryable for a while afterwards so a client that missed one event
 * can still read the final counters.
 */
interface RulesRunJob {
  id: string;
  userId: string;
  processed: number;
  matched: number;
  state: 'running' | 'completed' | 'failed';
  error?: string;
  startedAt: string;
  finishedAt?: string;
}

const rulesRunJobs = new Map<string, RulesRunJob>();
const activeRulesRunByUser = new Map<string, string>();
const RULES_RUN_RETENTION_MS = 10 * 60_000;

/** The one WebSocket event a client needs: counters plus whether the run ended. */
function rulesRunPayload(job: RulesRunJob) {
  return {
    type: 'rules_run_progress',
    jobId: job.id,
    processed: job.processed,
    matched: job.matched,
    state: job.state,
    ...(job.error ? { error: job.error } : {}),
  };
}

async function runRulesJob(job: RulesRunJob, accountIds: string[], imapMgr: import('../services/imapManager.js').ImapManager): Promise<void> {
  try {
    for (const acctId of accountIds) {
      try {
        const rulesCheck = await query<{ cnt: string }>(
          'SELECT COUNT(*) AS cnt FROM inbox_rules WHERE user_id = $1 AND enabled = true AND (account_id IS NULL OR account_id = $2)',
          [job.userId, acctId]
        );
        if (parseInt(rulesCheck.rows[0].cnt, 10) === 0) continue;

        const acctResult = await query<EmailAccountRow>(
          'SELECT * FROM email_accounts WHERE id = $1',
          [acctId]
        );
        const account = acctResult.rows[0];
        if (!account) continue;

        const BATCH = 500;
        let lastId: string | null = null;
        while (true) {
          const msgResult: { rows: RuleMessageRow[]; rowCount?: number } = await query<RuleMessageRow>(
            `SELECT id, uid, folder, from_email, from_name, to_addresses, subject, has_attachments, is_read
             FROM messages
             WHERE account_id = $1 AND lower(folder) = 'inbox'
               ${lastId ? 'AND id > $3' : ''}
             ORDER BY id
             LIMIT $2`,
            lastId ? [acctId, BATCH, lastId] : [acctId, BATCH]
          );
          if (!msgResult.rows.length) break;

          lastId = msgResult.rows[msgResult.rows.length - 1].id;

          const messages = msgResult.rows.map(row => {
            let toArr: Array<{ email: string; name: string }> = [];
            try {
              const raw: unknown = typeof row.to_addresses === 'string'
                ? JSON.parse(row.to_addresses)
                : row.to_addresses;
              if (Array.isArray(raw)) {
                toArr = raw.map((value: unknown) => normalizeRecipient(value));
              }
            } catch { /* malformed to_addresses — leave toArr empty */ }
            return {
              id: row.id,
              uid: row.uid,
              folder: row.folder,
              fromEmail: row.from_email || '',
              fromName: row.from_name || '',
              to: toArr,
              subject: row.subject || '',
              hasAttachments: !!row.has_attachments,
              isRead: !!row.is_read,
              is_read: !!row.is_read,
              parsedHeaders: {},
            };
          });

          const before = messages.length;
          const { remaining } = await applyInboxRules(messages, account, imapMgr);
          job.processed += before;
          job.matched += before - remaining.length;
          imapMgr.broadcast(rulesRunPayload(job), job.userId);

          if (msgResult.rows.length < BATCH) break;
        }
      } catch (caught) {
        const err = toAppError(caught);
        console.error(`POST /rules/run error for account ${acctId}:`, err.message);
      }
    }
    job.state = 'completed';
  } catch (caught) {
    const err = toAppError(caught);
    job.state = 'failed';
    job.error = err.message;
    console.error(`POST /rules/run job ${job.id} error:`, err.message);
  } finally {
    job.finishedAt = new Date().toISOString();
    if (activeRulesRunByUser.get(job.userId) === job.id) activeRulesRunByUser.delete(job.userId);
    imapMgr.broadcast(rulesRunPayload(job), job.userId);
    const timer = setTimeout(() => rulesRunJobs.delete(job.id), RULES_RUN_RETENTION_MS);
    timer.unref?.();
  }
}

router.post('/run', async (req: Request, res: Response) => {
  const imapMgr = req.app.get('imapManager');
  const userId = req.session.userId;
  if (!userId) return res.status(401).json({ error: 'Not authenticated' });
  const { accountId } = req.body;

  let accountIds;
  try {
    if (accountId) {
      const owned = await query<{ id: string }>(
        'SELECT id FROM email_accounts WHERE id = $1 AND user_id = $2',
        [accountId, userId]
      );
      if (!owned.rows.length) return res.status(404).json({ error: 'Account not found' });
      accountIds = [accountId];
    } else {
      const accts = await query<{ id: string }>(
        'SELECT id FROM email_accounts WHERE user_id = $1',
        [userId]
      );
      accountIds = accts.rows.map(r => r.id);
    }
  } catch (caught) {
    const err = toAppError(caught);
    console.error('POST /rules/run account lookup error:', err.message);
    return res.status(500).json({ error: 'Failed to run rules' });
  }

  // One run per user: a second click joins the running job instead of scanning
  // the same INBOX twice (each run would race the other's moves).
  const running = activeRulesRunByUser.get(userId);
  if (running) return res.status(202).json({ jobId: running, alreadyRunning: true });

  const job: RulesRunJob = {
    id: randomUUID(), userId, processed: 0, matched: 0,
    state: 'running', startedAt: new Date().toISOString(),
  };
  rulesRunJobs.set(job.id, job);
  activeRulesRunByUser.set(userId, job.id);
  res.status(202).json({ jobId: job.id, accepted: true });
  void runRulesJob(job, accountIds, imapMgr);
});

router.get('/run/:jobId', (req: Request, res: Response) => {
  const job = rulesRunJobs.get(String(req.params.jobId));
  if (!job || job.userId !== req.session.userId) return res.status(404).json({ error: 'Run not found' });
  res.json(job);
});

router.post('/', async (req: Request, res: Response) => {
  const { name, accountId, conditionLogic, conditions, actions, enabled, stopProcessing } = req.body;
  if (!Array.isArray(conditions) || !Array.isArray(actions)) {
    return res.status(400).json({ error: 'conditions and actions must be arrays' });
  }
  const conditionError = validateConditions(conditions);
  if (conditionError) return res.status(400).json({ error: conditionError });
  let normalizedActions = normalizeActions(actions);
  const actionError = validateActions(normalizedActions);
  if (actionError) return res.status(400).json({ error: actionError });
  normalizedActions = normalizedActions
    .filter(a => accountId || a.type !== 'move');
  try {
    if (accountId) {
      const owned = await query<{ id: string }>(
        'SELECT id FROM email_accounts WHERE id = $1 AND user_id = $2',
        [accountId, req.session.userId]
      );
      if (!owned.rows.length) return res.status(403).json({ error: 'Account not found' });
    }
    // Strip move actions for all-account rules — a move needs a known account to
    // resolve folder paths. The UI enforces this but a direct API call could bypass it.
    const moveAction = normalizedActions.find(isMoveActionWithDestination);
    if (moveAction && accountId) {
      const folderResult = await query<{ total: string; match: string }>(
        `SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE path = $2) AS match
         FROM folders WHERE account_id = $1`,
        [accountId, moveAction.value.trim()]
      );
      const { total, match } = folderResult.rows[0];
      if (parseInt(total) > 0 && parseInt(match) === 0) {
        return res.status(400).json({ error: 'Move destination folder not found for this account' });
      }
    }
    const countResult = await query<{ cnt: string }>(
      'SELECT COUNT(*) AS cnt FROM inbox_rules WHERE user_id = $1',
      [req.session.userId]
    );
    const priority = parseInt(countResult.rows[0].cnt);
    const result = await query(
      `INSERT INTO inbox_rules
         (user_id, account_id, name, enabled, stop_processing, priority, condition_logic, conditions, actions)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING *`,
      [
        req.session.userId,
        accountId || null,
        name || '',
        enabled !== false,
        !!stopProcessing,
        priority,
        conditionLogic === 'OR' ? 'OR' : 'AND',
        JSON.stringify(conditions),
        JSON.stringify(normalizedActions),
      ]
    );
    res.status(201).json(result.rows[0]);
  } catch (caught) {
    const err = toAppError(caught);
    console.error('POST /rules error:', err.message);
    res.status(500).json({ error: 'Failed to create rule' });
  }
});

router.put('/:id', async (req: Request, res: Response) => {
  const { name, accountId, conditionLogic, conditions, actions, enabled, stopProcessing } = req.body;
  if (!Array.isArray(conditions) || !Array.isArray(actions)) {
    return res.status(400).json({ error: 'conditions and actions must be arrays' });
  }
  const conditionError = validateConditions(conditions);
  if (conditionError) return res.status(400).json({ error: conditionError });
  let normalizedActions = normalizeActions(actions);
  const actionError = validateActions(normalizedActions);
  if (actionError) return res.status(400).json({ error: actionError });
  normalizedActions = normalizedActions
    .filter(a => accountId || a.type !== 'move');
  try {
    if (accountId) {
      const owned = await query<{ id: string }>(
        'SELECT id FROM email_accounts WHERE id = $1 AND user_id = $2',
        [accountId, req.session.userId]
      );
      if (!owned.rows.length) return res.status(403).json({ error: 'Account not found' });
    }
    const moveAction = normalizedActions.find(isMoveActionWithDestination);
    if (moveAction && accountId) {
      const folderResult = await query<{ total: string; match: string }>(
        `SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE path = $2) AS match
         FROM folders WHERE account_id = $1`,
        [accountId, moveAction.value.trim()]
      );
      const { total, match } = folderResult.rows[0];
      if (parseInt(total) > 0 && parseInt(match) === 0) {
        return res.status(400).json({ error: 'Move destination folder not found for this account' });
      }
    }
    const result = await query(
      `UPDATE inbox_rules
       SET name = $1, account_id = $2, enabled = $3, stop_processing = $4,
           condition_logic = $5, conditions = $6, actions = $7, updated_at = NOW()
       WHERE id = $8 AND user_id = $9
       RETURNING *`,
      [
        name || '',
        accountId || null,
        enabled !== false,
        !!stopProcessing,
        conditionLogic === 'OR' ? 'OR' : 'AND',
        JSON.stringify(conditions),
        JSON.stringify(normalizedActions),
        req.params.id,
        req.session.userId,
      ]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Rule not found' });
    res.json(result.rows[0]);
  } catch (caught) {
    const err = toAppError(caught);
    console.error('PUT /rules/:id error:', err.message);
    res.status(500).json({ error: 'Failed to update rule' });
  }
});

router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const result = await query(
      'DELETE FROM inbox_rules WHERE id = $1 AND user_id = $2 RETURNING id',
      [req.params.id, req.session.userId]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Rule not found' });
    res.json({ ok: true });
  } catch (caught) {
    const err = toAppError(caught);
    console.error('DELETE /rules/:id error:', err.message);
    res.status(500).json({ error: 'Failed to delete rule' });
  }
});

router.patch('/reorder', async (req: Request, res: Response) => {
  const { ids } = req.body;
  if (!Array.isArray(ids)) return res.status(400).json({ error: 'ids must be an array' });
  try {
    // Verify all ids belong to this user before updating
    const owned = await query<{ id: string }>(
      'SELECT id FROM inbox_rules WHERE id = ANY($1::uuid[]) AND user_id = $2',
      [ids, req.session.userId]
    );
    if (owned.rows.length !== ids.length) {
      return res.status(403).json({ error: 'One or more rules not found' });
    }
    for (let i = 0; i < ids.length; i++) {
      await query('UPDATE inbox_rules SET priority = $1 WHERE id = $2', [i, ids[i]]);
    }
    res.json({ ok: true });
  } catch (caught) {
    const err = toAppError(caught);
    console.error('PATCH /rules/reorder error:', err.message);
    res.status(500).json({ error: 'Failed to reorder rules' });
  }
});

export default router;
