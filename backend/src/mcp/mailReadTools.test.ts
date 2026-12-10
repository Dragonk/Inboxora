import { beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({ query: vi.fn(), read: vi.fn(), message: vi.fn() }));

vi.mock('../services/db.js', () => ({ query: f.query, withTransaction: vi.fn() }));
vi.mock('./bridge.js', () => ({ domainRead: f.read }));
vi.mock('./config.js', () => ({ publicOrigin: () => 'https://mail.example.test' }));
vi.mock('../services/mailSearch.js', () => ({ searchMail: vi.fn() }));
vi.mock('./policy.js', async original => ({
  ...await original<typeof import('./policy.js')>(),
  requireMessage: f.message,
}));

import { McpError, type Grant } from './policy.js';
import { readMail } from './mailReadTools.js';

const message = '22222222-2222-4222-8222-222222222222';
const account = '11111111-1111-4111-8111-111111111111';
const grant: Grant = {
  id: '33333333-3333-4333-8333-333333333333', user_id: '44444444-4444-4444-8444-444444444444', client_id: null,
  name: 'Synthetic reader', scopes: ['mail.read'],
  restrictions: { accounts: null, folders: null, calendars: null, addressBooks: null },
  require_confirmation: false, expires_at: new Date(Date.now() + 60_000), revoked_at: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  f.message.mockResolvedValue({ id: message, account_id: account, folder: 'INBOX' });
});

describe('MCP mail reads', () => {
  it('requests only the returned text slice and checks permissions once', async () => {
    f.read.mockImplementation(async (_userId: string, path: string) => path.includes('/body?')
      ? { text: 'window', textOffset: 100, maxCharacters: 50, totalCharacters: 500, nextTextOffset: 150, truncated: true,
        attachments: [{ part: '1', filename: 'a.txt', type: 'text/plain', size: 10, disposition: 'attachment' }] }
      : { id: message, subject: 'Subject' });

    const result = await readMail(grant, message, 100, 50);
    expect(result).toMatchObject({
      text: 'window', textOffset: 100, totalCharacters: 500, nextTextOffset: 150,
      attachments: [{ part: '1', filename: 'a.txt', type: 'text/plain', size: 10, disposition: 'attachment' }],
      url: `https://mail.example.test/?m=${message}`, contentIsUntrusted: true,
    });
    // Metadata first, then one bounded body request: no second ownership round trip.
    expect(f.read).toHaveBeenNthCalledWith(1, grant.user_id, `/mail/messages/${message}`);
    expect(f.read).toHaveBeenNthCalledWith(2, grant.user_id, `/mail/messages/${message}/body?textOnly=1&offset=100&maxCharacters=50`);
    expect(f.message).toHaveBeenCalledTimes(1);
    const bodyPaths = f.read.mock.calls.map(call => String(call[1])).filter(path => path.includes('/body'));
    expect(bodyPaths.every(path => path.includes('textOnly=1'))).toBe(true);
  });

  it('does not read the metadata or body when the message is outside the grant', async () => {
    f.message.mockRejectedValue(new McpError('RESOURCE_UNAVAILABLE', 'Message not found within the integration permissions.', 404));
    await expect(readMail(grant, message)).rejects.toThrow('Message not found within the integration permissions.');
    expect(f.read).not.toHaveBeenCalled();
  });

  it('keeps an unknown total null instead of inventing one', async () => {
    f.read.mockImplementation(async (_userId: string, path: string) => path.includes('/body?')
      ? { text: 'A'.repeat(100), textOffset: 0, maxCharacters: 100, totalCharacters: null, nextTextOffset: 100, truncated: true, attachments: [] }
      : { id: message });
    const result = await readMail(grant, message, 0, 100);
    expect(result.totalCharacters).toBeNull();
    expect(result.nextTextOffset).toBe(100);
    expect(result.textOffset).toBe(0);
  });
});
