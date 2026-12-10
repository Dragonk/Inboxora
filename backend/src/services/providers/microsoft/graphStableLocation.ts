import {
  classifyGraphError,
  graphBatch,
  graphPost,
  IMMUTABLE_ID_PREFERENCE,
} from './graphApiClient.js';
import type { GraphApiOptions, GraphBatchRequest } from './graphApiClient.js';

interface ConversionResponse { value?: Array<{ sourceId?: string; targetId?: string }> }

/** Reject absent, partial and ambiguous identity conversions instead of treating them as deletion. */
export function singleConvertedId(sourceId: string, response: ConversionResponse | null): string {
  if (!response || !Array.isArray(response.value)) throw new Error('Graph returned no ID conversion collection');
  const targets = [...new Set(response.value
    .filter(item => item.sourceId === sourceId && typeof item.targetId === 'string' && item.targetId.trim())
    .map(item => item.targetId!))];
  if (targets.length !== 1) throw new Error('Graph identity conversion is missing or ambiguous');
  return targets[0]!;
}

/**
 * Convert a whole set of ids in one `translateExchangeIds` call.
 *
 * The response is validated per id rather than per call: one id Graph cannot convert leaves the
 * others usable, and the caller decides whether the missing entry is fatal for that row. A
 * conversion endpoint failure still throws, because it says nothing about any single id.
 */
async function translateMany(
  api: GraphApiOptions,
  ids: readonly string[],
  source: string,
  target: string,
): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Map();
  const response = await graphPost<ConversionResponse>(api, '/me/translateExchangeIds', {
    inputIds: unique, sourceIdType: source, targetIdType: target,
  });
  if (!response || !Array.isArray(response.value)) throw new Error('Graph returned no ID conversion collection');
  const bySource = new Map<string, Set<string>>();
  for (const item of response.value) {
    if (typeof item?.sourceId !== 'string') continue;
    if (typeof item.targetId !== 'string' || !item.targetId.trim()) continue;
    const targets = bySource.get(item.sourceId) ?? new Set<string>();
    targets.add(item.targetId);
    bySource.set(item.sourceId, targets);
  }
  const converted = new Map<string, string>();
  for (const id of unique) {
    const targets = bySource.get(id);
    if (targets?.size === 1) converted.set(id, [...targets][0]!);
  }
  return converted;
}

export type GraphStableLocation =
  | { kind: 'found'; id: string; parentFolderId: string; immutableId: string }
  | { kind: 'gone'; immutableId: string };

/** One row's read: a verified location, or the reason this row could not be verified (deferred, never deleted). */
export type GraphStableLocationOutcome =
  | GraphStableLocation
  | { kind: 'unverifiable'; error: unknown };

/** Graph accepts at most 20 sub-requests per JSON batch. */
const LOCATION_BATCH_SIZE = 20;

/**
 * Resolve the current location of many physical items with a bounded number of Graph calls.
 *
 * Per item the former read did up to four sequential requests (two conversions, a GET and a
 * reverse conversion). Here the conversions are one call per direction for the whole set and the
 * GETs travel in `$batch` envelopes, so a batch of 50 costs two or three conversions plus a few
 * batched reads instead of two hundred round trips. The validation rules are unchanged: only a
 * successful identity conversion followed by a 404 on the stable id classifies absence, an
 * ambiguous conversion is never deletion, and a throttled or unauthorized response stops the run.
 */
export async function readGraphStableLocations(
  api: GraphApiOptions,
  storedIds: readonly string[],
): Promise<Map<string, GraphStableLocationOutcome>> {
  const unique = [...new Set(storedIds)];
  const outcomes = new Map<string, GraphStableLocationOutcome>();
  if (!unique.length) return outcomes;

  const stableByStored = new Map<string, string>();
  const unverifiable = (storedId: string, error: unknown) => {
    outcomes.set(storedId, { kind: 'unverifiable', error });
  };

  if (api.immutableIds) {
    // Validate a historical mutable id by a cross-format round trip instead of trusting the
    // connection-level flag: only an id that converts to a rest id and back to itself is the
    // immutable identity it claims to be.
    const restIds = await translateMany(api, unique, 'restImmutableEntryId', 'restId');
    const roundTrip = await translateMany(api, [...restIds.values()], 'restId', 'restImmutableEntryId');
    for (const storedId of unique) {
      const restId = restIds.get(storedId);
      if (!restId) { unverifiable(storedId, new Error('Graph identity conversion is missing or ambiguous')); continue; }
      if (roundTrip.get(restId) !== storedId) { unverifiable(storedId, new Error('Stored Graph ID does not match its immutable format')); continue; }
      stableByStored.set(storedId, storedId);
    }
  } else {
    const stableIds = await translateMany(api, unique, 'restId', 'restImmutableEntryId');
    for (const storedId of unique) {
      const stableId = stableIds.get(storedId);
      if (!stableId) { unverifiable(storedId, new Error('Graph identity conversion is missing or ambiguous')); continue; }
      stableByStored.set(storedId, stableId);
    }
  }

  const located: Array<{ storedId: string; stableId: string; parentFolderId: string }> = [];
  const entries = [...stableByStored.entries()];
  for (let offset = 0; offset < entries.length; offset += LOCATION_BATCH_SIZE) {
    const chunk = entries.slice(offset, offset + LOCATION_BATCH_SIZE);
    const requests: GraphBatchRequest[] = chunk.map(([, stableId], index) => ({
      id: String(index),
      method: 'GET',
      // A batch sub-request addresses Graph relatively; an absolute URL would name another host.
      url: `/me/messages/${encodeURIComponent(stableId)}?$select=id,parentFolderId`,
      headers: { Prefer: IMMUTABLE_ID_PREFERENCE },
    }));
    const responses = await graphBatch(api, requests);
    for (const [index, response] of responses.entries()) {
      const [storedId, stableId] = chunk[index]!;
      if (response.status === 404) {
        outcomes.set(storedId, { kind: 'gone', immutableId: stableId });
        continue;
      }
      if (response.status < 200 || response.status >= 300) {
        const error = classifyGraphError(response.status, response.body, new Headers(response.headers ?? {}));
        // Throttling and authorization are run-wide, exactly as the per-item read treated them.
        if (response.status === 429 || response.status === 401 || response.status === 403) throw error;
        unverifiable(storedId, error);
        continue;
      }
      const current = response.body as { id?: string; parentFolderId?: string } | null;
      if (!current || current.id !== stableId || typeof current.parentFolderId !== 'string' || !current.parentFolderId.trim()) {
        unverifiable(storedId, new Error('Graph returned an invalid stable message location'));
        continue;
      }
      located.push({ storedId, stableId, parentFolderId: current.parentFolderId });
    }
  }

  if (api.immutableIds) {
    for (const item of located) {
      outcomes.set(item.storedId, { kind: 'found', id: item.stableId, parentFolderId: item.parentFolderId, immutableId: item.stableId });
    }
  } else {
    // The reverse conversion is one call for every item that still exists; a failure here is
    // run-wide and must never be mistaken for absence.
    const restIds = await translateMany(api, located.map(item => item.stableId), 'restImmutableEntryId', 'restId');
    for (const item of located) {
      const id = restIds.get(item.stableId);
      if (!id) { unverifiable(item.storedId, new Error('Graph identity conversion is missing or ambiguous')); continue; }
      outcomes.set(item.storedId, { kind: 'found', id, parentFolderId: item.parentFolderId, immutableId: item.stableId });
    }
  }
  return outcomes;
}

/**
 * Resolve this specific physical item, without an RFC Message-ID search.
 * The account preference chooses a conversion format, not deletion authority.
 * Validate immutable-format inputs by a cross-format round trip, so a historical
 * mutable id cannot be authorized by merely setting a connection-level flag.
 */
export async function readGraphStableLocation(api: GraphApiOptions, storedId: string): Promise<GraphStableLocation> {
  const outcome = (await readGraphStableLocations(api, [storedId])).get(storedId);
  if (!outcome) throw new Error('Graph identity conversion is missing or ambiguous');
  if (outcome.kind === 'unverifiable') throw outcome.error;
  return outcome;
}
