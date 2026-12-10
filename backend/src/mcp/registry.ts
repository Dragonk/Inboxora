import { z } from 'zod';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { liveGrant, requireScope, type Grant, type Scope } from './policy.js';
import { runOperation } from './operations.js';
import type { DomainResult } from './bridge.js';

export interface RegisteredTool {
  definition: Tool & { securitySchemes: Array<{ type: 'oauth2'; scopes: string[] }> };
  scope: Scope | null;
  /**
   * `activeGrant` is the live grant the HTTP entry point already resolved for
   * this request. Callers without one (tests, direct invocation) omit it and the
   * tool re-reads the grant itself, exactly as before.
   */
  invoke: (grant: Grant, input: unknown, activeGrant?: Grant) => Promise<Record<string, unknown>>;
}
export function readTool<S extends z.ZodRawShape>(name: string, description: string, scope: Scope | null,
  shape: S, read: (grant: Grant, args: z.output<z.ZodObject<S>>) => Promise<Record<string, unknown>>): RegisteredTool {
  const schema = z.object(shape).strict();
  return {
    scope,
    definition: { name, description, securitySchemes: [{ type: 'oauth2', scopes: scope ? [scope] : [] }],
      _meta: { securitySchemes: [{ type: 'oauth2', scopes: scope ? [scope] : [] }] }, inputSchema: z.toJSONSchema(schema, { io: 'input' }) as Tool['inputSchema'],
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } },
    async invoke(grant, input, activeGrant) {
      const current = activeGrant ?? await liveGrant(grant.id, grant.user_id, grant.scopes);
      if (scope) requireScope(current, scope);
      return read(current, schema.parse(input));
    },
  };
}
const requestId = z.string().min(1).max(128).describe('Stable unique ID for this exact intended operation, reused for approval and retries. Never change it to retry an uncertain result.');
export function writeTool<S extends z.ZodRawShape>(name: string, description: string, scope: Scope, shape: S,
  authorize: (grant: Grant, args: z.output<z.ZodObject<S & { requestId: typeof requestId }>>) => Promise<void>,
  execute: (grant: Grant, args: z.output<z.ZodObject<S & { requestId: typeof requestId }>>, operationId: string, prepared: Record<string, unknown>) => Promise<DomainResult>,
  prepare?: (grant: Grant, args: z.output<z.ZodObject<S & { requestId: typeof requestId }>>) => Promise<Record<string, unknown>>): RegisteredTool {
  const schema = z.object({ ...shape, requestId }).strict();
  return {
    scope,
    definition: { name, securitySchemes: [{ type: 'oauth2', scopes: [scope] }],
      _meta: { securitySchemes: [{ type: 'oauth2', scopes: [scope] }] }, description: `${description} Writes may require user approval in Inboxora. A pending approval is not a completed operation.`,
      inputSchema: z.toJSONSchema(schema, { io: 'input' }) as Tool['inputSchema'],
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true } },
    async invoke(grant, input, activeGrant) {
      const args = schema.parse(input);
      requireScope(activeGrant ?? grant, scope);
      return runOperation(grant, name, args, async current => { requireScope(current, scope); await authorize(current, args); },
        (operationId, prepared) => execute(grant, args, operationId, prepared),
        prepare ? () => prepare(grant, args) : undefined, activeGrant);
    },
  };
}
export const id = z.uuid();
export const page = { limit: z.number().int().min(1).max(100).default(50), offset: z.number().int().min(0).max(5000).default(0) };
export function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object' && !Array.isArray(item)) : [];
}
export function selectedFields(value: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(fields.filter(field => Object.prototype.hasOwnProperty.call(value, field)).map(field => [field, value[field]]));
}
export function queryPath(path: string, params: Record<string, string | number | boolean | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined) query.set(key, String(value));
  return `${path}?${query}`;
}
