import 'global-jsdom/register';
import test from 'node:test';
import assert from 'node:assert/strict';
import { downloadPathThroughNative } from './nativeDownload.ts';
import { downloadMailAttachment } from '../../components/mailPresentationDownloads.ts';

function setNative(value: unknown) {
  Object.defineProperty(window, 'inboxoraNative', { configurable: true, writable: true, value });
}
function clearNative() {
  Reflect.deleteProperty(window, 'inboxoraNative');
}

test('native downloads use the saved host and validated attachment path', async () => {
  const calls: Array<[string, string | undefined]> = [];
  setNative({
    getHost: async () => ({ host: 'https://mail.example.test///' }),
    attachments: {
      download: async (url: string, filename?: string) => {
        calls.push([url, filename]);
        return { queued: true };
      },
    },
  });
  try {
    assert.equal(await downloadPathThroughNative('/api/mail/messages/m1/attachments/0', 'report.pdf'), true);
    assert.deepEqual(calls, [['https://mail.example.test/api/mail/messages/m1/attachments/0', 'report.pdf']]);

    // A plain string host returned by older compat bridges is accepted too.
    setNative({
      getHost: async () => 'https://legacy.example.test/',
      attachments: { download: async (url: string) => { calls.push([url, undefined]); return { queued: true }; } },
    });
    assert.equal(await downloadPathThroughNative('/api/mail/scheduled/q/attachments/0?revision=2'), true);
    assert.deepEqual(calls.at(-1), ['https://legacy.example.test/api/mail/scheduled/q/attachments/0?revision=2', undefined]);
  } finally {
    clearNative();
  }
});

test('native downloads refuse unsafe paths, non-http hosts and failed queueing', async () => {
  setNative({
    getHost: async () => ({ host: 'https://mail.example.test' }),
    attachments: { download: async () => ({ queued: true }) },
  });
  try {
    for (const path of ['https://evil.test/file', '//evil.test/file', '/api/users', '/api/mail/messages/x/attachments/y?password=x']) {
      await assert.rejects(() => downloadPathThroughNative(path));
    }
  } finally {
    clearNative();
  }
  assert.equal(await downloadPathThroughNative('/api/mail/messages/m1/attachments/0'), false);

  for (const host of ['ftp://files.example.test', '', null, { host: 'javascript:alert(1)' },
    'https://user:pass@mail.example.test', 'https://mail.example.test/subpath', 'https://mail.example.test/?x=1']) {
    setNative({
      getHost: async () => host,
      attachments: { download: async () => ({ queued: true }) },
    });
    assert.equal(await downloadPathThroughNative('/api/mail/messages/m1/attachments/0'), false, String(host));
  }

  for (const result of [{ queued: false }, {}, null, undefined]) {
    setNative({
      getHost: async () => ({ host: 'https://mail.example.test' }),
      attachments: { download: async () => result },
    });
    assert.equal(await downloadPathThroughNative('/api/mail/messages/m1/attachments/0'), false, JSON.stringify(result));
  }

  setNative({
    getHost: async () => { throw new Error('bridge gone'); },
    attachments: { download: async () => ({ queued: true }) },
  });
  assert.equal(await downloadPathThroughNative('/api/mail/messages/m1/attachments/0'), false);
  clearNative();
});

test('downloadMailAttachment routes through the native queue and falls back to fetch', async context => {
  const nativePaths: string[] = [];
  setNative({
    getHost: async () => ({ host: 'https://mail.example.test' }),
    attachments: {
      download: async (url: string, filename?: string) => {
        nativePaths.push(`${url}|${filename ?? ''}`);
        return { queued: nativePaths.length === 1 };
      },
    },
  });
  const fetched = context.mock.method(globalThis, 'fetch', async () => new Response('fallback bytes'));
  const created = context.mock.method(URL, 'createObjectURL', () => 'blob:fallback');
  context.mock.method(URL, 'revokeObjectURL', () => {});
  const anchor = { href: '', download: '', click: context.mock.fn(), remove: context.mock.fn() };
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { createElement: () => anchor, body: { appendChild: context.mock.fn() } },
  });
  context.after(() => {
    clearNative();
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  const path = '/api/mail/messages/m1/attachments/0';

  await downloadMailAttachment(path, 'first.pdf', new AbortController().signal, () => true);
  assert.deepEqual(nativePaths, ['https://mail.example.test/api/mail/messages/m1/attachments/0|first.pdf']);
  assert.equal(fetched.mock.callCount(), 0);

  await downloadMailAttachment(path, 'second.pdf', new AbortController().signal, () => true);
  assert.equal(fetched.mock.callCount(), 1);
  assert.equal(anchor.download, 'second.pdf');
  assert.equal(created.mock.callCount(), 1);
});

test('a cancelled scheduled download does not queue after the host lookup', async () => {
  const downloads: string[] = [];
  let releaseHost!: (value: { host: string }) => void;
  setNative({
    getHost: () => new Promise(resolve => { releaseHost = resolve; }),
    attachments: {
      download: async (url: string) => { downloads.push(url); return { queued: true }; },
    },
  });
  try {
    const controller = new AbortController();
    const pending = downloadPathThroughNative(
      '/api/mail/messages/m1/attachments/0',
      'cancelled.pdf',
      () => controller.signal.aborted,
    );
    controller.abort();
    releaseHost({ host: 'https://mail.example.test' });
    assert.equal(await pending, false);
    assert.deepEqual(downloads, []);
  } finally {
    clearNative();
  }
});
