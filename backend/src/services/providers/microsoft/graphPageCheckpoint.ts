import { query } from '../../db.js';

/**
 * The durable paging position of a Graph delta/baseline run.
 *
 * It is stored in `sync_states.page_checkpoint` and is the *continuation*, never the cursor: the sync
 * cursor stays where the last fully applied page's delta link put it, so a run that is interrupted can
 * only resume at or before the first unapplied page. `baselineStartedAt` is captured from the database
 * clock before the first page of a full baseline, so rows observed while the baseline runs can be told
 * apart from rows that pre-date it.
 */
export interface GraphPageCheckpoint {
  nextLink: string;
  fullSync: boolean;
  /**
   * Wall-clock start of the full baseline, or null for a checkpoint written before it was recorded.
   *
   * A baseline checkpoint without it cannot safely support destructive reconciliation, so the caller
   * restarts that baseline instead of guessing.
   */
  baselineStartedAt: string | null;
}

/** Parse a durable Graph paging checkpoint, rejecting malformed or legacy-unsafe state. */
export function parseGraphPageCheckpoint(value: string | null | undefined): GraphPageCheckpoint | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object') return null;
    const checkpoint = parsed as Partial<GraphPageCheckpoint>;
    if (typeof checkpoint.nextLink !== 'string' || typeof checkpoint.fullSync !== 'boolean') return null;
    const baselineStartedAt =
      typeof checkpoint.baselineStartedAt === 'string'
      && Number.isFinite(Date.parse(checkpoint.baselineStartedAt))
        ? checkpoint.baselineStartedAt
        : null;
    return { nextLink: checkpoint.nextLink, fullSync: checkpoint.fullSync, baselineStartedAt };
  } catch {
    return null;
  }
}

/** The database clock, so a baseline watermark is comparable with `synced_at`/`updated_at` written by SQL. */
export async function graphDatabaseNowIso(): Promise<string> {
  const result = await query<{ now: Date }>('SELECT clock_timestamp() AS now');
  const value = result.rows[0]?.now;
  if (!value) throw new Error('Database did not return a baseline timestamp');
  return new Date(value).toISOString();
}
