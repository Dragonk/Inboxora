import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

describe('sidebar folder loading contract', () => {
  it('routes folder reads through the shared resource instead of the API', async () => {
    const sidebar = await readFile(new URL('./Sidebar.tsx', import.meta.url), 'utf8');
    // Expanding an account and the accounts-ready effect both use the resource,
    // so the first expand cannot fire two identical requests.
    assert.doesNotMatch(sidebar, /api\.getFolders\(/);
    assert.match(sidebar, /foldersResource\(id\)/);
    assert.match(sidebar, /foldersResource\(account\.id\)/);
  });
});
