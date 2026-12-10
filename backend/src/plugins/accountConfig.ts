// Per-account plugin config store (v3.0 plugin platform).
//
// A plugin's configuration for one account (an opaque JSON blob the plugin interprets), kept in
// the generic plugin_account_config table — cascade-cleaned when the account is deleted. Plugins
// reach this only through the getAccountConfig / setAccountConfig capabilities (barrel); core owns
// the storage. Replaces GTD's former gtd_enabled / gtd_folders columns on email_accounts.
import { query } from '../services/db.js';

// The plugin's config for an account, or {} when none is stored yet.
export async function getAccountConfig(pluginId: string, accountId: string): Promise<Record<string, unknown>> {
  const { rows } = await query<{ config?: Record<string, unknown> | null }>(
    'SELECT config FROM plugin_account_config WHERE plugin_id = $1 AND account_id = $2',
    [pluginId, accountId]
  );
  return rows[0]?.config ?? {};
}

// Several accounts' configs in one read (the accounts list endpoint), keyed by account id.
// Accounts without a stored row are absent from the result; callers default them.
export async function getAccountConfigs(pluginId: string, accountIds: string[]): Promise<Record<string, Record<string, unknown>>> {
  if (!accountIds.length) return {};
  const { rows } = await query<{ account_id: string; config?: Record<string, unknown> | null }>(
    'SELECT account_id, config FROM plugin_account_config WHERE plugin_id = $1 AND account_id = ANY($2::uuid[])',
    [pluginId, accountIds]
  );
  const configs: Record<string, Record<string, unknown>> = {};
  for (const row of rows) configs[row.account_id] = row.config ?? {};
  return configs;
}

// Upsert the plugin's config for an account (replaces the whole blob).
export async function setAccountConfig(pluginId: string, accountId: string, config: Record<string, unknown>): Promise<void> {
  await query(
    `INSERT INTO plugin_account_config (plugin_id, account_id, config, updated_at)
     VALUES ($1, $2, $3::jsonb, now())
     ON CONFLICT (plugin_id, account_id)
       DO UPDATE SET config = EXCLUDED.config, updated_at = now()`,
    [pluginId, accountId, JSON.stringify(config ?? {})]
  );
}
