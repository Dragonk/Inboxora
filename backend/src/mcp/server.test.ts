import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Grant } from './policy.js';

const f = vi.hoisted(() => ({ query: vi.fn(), runOperation: vi.fn() }));
vi.mock('../services/db.js', () => ({ query: f.query, withTransaction: vi.fn() }));
vi.mock('./operations.js', () => ({ runOperation: f.runOperation }));

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { createProtocolServer } from './server.js';
import { readTool, writeTool } from './registry.js';

const grant: Grant = {
  id: '11111111-1111-4111-8111-111111111111', user_id: '22222222-2222-4222-8222-222222222222', client_id: null,
  name: 'Server test', scopes: ['mail.read', 'mail.send'],
  restrictions: { accounts: null, folders: null, calendars: null, addressBooks: null },
  require_confirmation: true, expires_at: new Date(Date.now() + 60_000), revoked_at: null,
};
const tool = readTool('synthetic_read', 'Synthetic read', 'mail.read', {}, async () => ({ ok: true }));
const write = writeTool('synthetic_write', 'Synthetic write', 'mail.send', { marker: z.boolean() },
  async () => {}, async () => ({ status: 200, body: { ok: true } }));

async function connect(server: Server) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'server-test', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

beforeEach(() => {
  vi.clearAllMocks();
  f.query.mockResolvedValue({ rows: [] });
  f.runOperation.mockResolvedValue({ state: 'succeeded' });
});

describe('protocol server grant reuse', () => {
  it('lists tools from the request grant without another grant query', async () => {
    const client = await connect(createProtocolServer(grant, [tool], 'test'));
    const listed = await client.listTools();
    expect(listed.tools.map(definition => definition.name)).toEqual(['synthetic_read']);
    expect(f.query).not.toHaveBeenCalled();
  });

  it('passes the request grant into a read tool instead of resolving it again', async () => {
    const read = vi.fn(async (_grant: Grant) => ({ ok: true }));
    const reader = readTool('synthetic_read', 'Synthetic read', 'mail.read', {}, read);
    const client = await connect(createProtocolServer(grant, [reader], 'test'));

    await client.callTool({ name: 'synthetic_read', arguments: {} });

    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0][0]).toBe(grant);
    expect(f.query).not.toHaveBeenCalled();
  });

  it('hands the request grant to a write operation as its entry check', async () => {
    const client = await connect(createProtocolServer(grant, [write], 'test'));

    await client.callTool({ name: 'synthetic_write', arguments: { marker: true, requestId: 'stable-request' } });

    expect(f.runOperation).toHaveBeenCalledTimes(1);
    expect(f.runOperation.mock.calls[0].at(-1)).toBe(grant);
  });

  it('re-reads the grant when a tool is invoked without a live one', async () => {
    f.query.mockResolvedValue({ rows: [{
      id: grant.id, user_id: grant.user_id, client_id: null, name: grant.name, scopes: grant.scopes,
      restrictions: grant.restrictions, require_confirmation: true, expires_at: grant.expires_at, revoked_at: null,
    }] });
    const read = vi.fn(async (_grant: Grant) => ({ ok: true }));
    const reader = readTool('synthetic_read', 'Synthetic read', 'mail.read', {}, read);

    await reader.invoke(grant, {});
    expect(f.query).toHaveBeenCalledTimes(1);
    expect(String(f.query.mock.calls[0][0])).toContain('FROM mcp_grants');

    await reader.invoke(grant, {}, grant);
    expect(f.query).toHaveBeenCalledTimes(1);
  });
});
