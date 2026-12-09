/** Parameters describe an already-authorized mailbox scope; values remain bound by the caller. */
type MailboxScope = { accountIdParam: number } | { accountIdsParam: number } | { userIdParam: number };

function parameter(index: number): string {
  if (!Number.isSafeInteger(index) || index < 1) throw new Error('Invalid mailbox query parameter');
  return `$${index}`;
}

function accountScope(scope: MailboxScope, alias: 'm' | 'ml' | 'direct'): string {
  return 'accountIdParam' in scope
    ? `${alias}.account_id = ${parameter(scope.accountIdParam)}`
    : 'accountIdsParam' in scope
      ? `${alias}.account_id = ANY(${parameter(scope.accountIdsParam)}::uuid[])`
      : `${alias}.account_id IN (SELECT id FROM email_accounts WHERE user_id = ${parameter(scope.userIdParam)} AND enabled = true)`;
}

/**
 * Ordered-list membership: match a physical folder or its Gmail labels.
 *
 * The first branch keeps the owning account's folder predicate independent from
 * the label lookup, so an ordered `(account_id, date, id)` index scan can stop
 * after the requested page instead of materializing every folder member first.
 * The EXISTS branch is a semi-join: it stops at the first matching label and
 * deduplicates by construction, including when a message matches both branches.
 * `ml.account_id = m.account_id` preserves ownership even for malformed label
 * rows, and the scope is repeated inside both branches so the predicate stays
 * safe without an outer account filter.
 * Outer message alias: m. No folder parameter means the literal INBOX.
 */
export function messageFolderMembershipSql(scope: MailboxScope, folderParam?: number): string {
  const folder = folderParam === undefined ? "'INBOX'" : parameter(folderParam);
  return `((${accountScope(scope, 'm')} AND m.folder = ${folder}) OR EXISTS (
    SELECT 1 FROM message_labels ml
    WHERE ml.account_id = m.account_id AND ml.message_id = m.id
      AND ${accountScope(scope, 'ml')} AND ml.folder_path = ${folder}
  ))`;
}

/**
 * Whole-set membership for COUNT/aggregate callers (and threaded lists, which
 * group the complete set instead of reading an ordered page).
 *
 * This keeps the uncorrelated union: PostgreSQL hashes the folder membership
 * once and probes it per message, which measured faster than the ordered OR
 * when every matching row is aggregated anyway. It also lets a rare label drive
 * the plan from `message_labels` instead of scanning the account in date order
 * looking for rows the label index already knows. Semantics are identical to
 * `messageFolderMembershipSql`; the union deduplicates physical copies.
 * Outer message alias: m. No folder parameter means the literal INBOX.
 */
export function messageFolderMembershipSetSql(scope: MailboxScope, folderParam?: number): string {
  const folder = folderParam === undefined ? "'INBOX'" : parameter(folderParam);
  return `((m.account_id, m.id) IN (
    SELECT direct.account_id, direct.id FROM messages direct
    WHERE ${accountScope(scope, 'direct')} AND direct.folder = ${folder}
    UNION
    SELECT ml.account_id, ml.message_id FROM message_labels ml
    WHERE ${accountScope(scope, 'ml')} AND ml.folder_path = ${folder}
  ))`;
}
