-- no-transaction
--
-- One in-flight mail action claim per message.
--
-- A conversation action now claims each message in `provider_operations`
-- before it performs provider I/O outside a transaction. This partial unique
-- index is the durable in-flight guard: two actions on the same message (of any
-- action class) cannot both own a claim, and the finishing transaction
-- revalidates the claim token + generation under FOR UPDATE before it writes.
--
-- It is partial on the mail-action namespace and on non-terminal states, so
-- unrelated provider operations on the same resource are unaffected. Additive
-- only: no row is rewritten and no existing index is dropped. Built
-- CONCURRENTLY so live mail traffic keeps flowing.

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS provider_operations_mail_action_inflight_idx
  ON provider_operations (user_id, resource_id)
  WHERE resource_type = 'message'
    AND operation LIKE 'mail-action:%'
    AND status IN ('pending', 'in_flight');
