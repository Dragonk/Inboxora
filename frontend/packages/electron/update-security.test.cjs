const assert = require('node:assert/strict');
const test = require('node:test');
const {
  normalizeExpectedDigest,
  platformHasSignatureVerification,
  verifyUpdateArtifact,
} = require('./update-security.cjs');

const SHA256_HEX = 'a'.repeat(64);
const DIGEST = `sha256:${SHA256_HEX}`;

function artifact(overrides = {}) {
  const calls = [];
  const options = {
    filePath: '/tmp/Inboxora-update',
    digest: DIGEST,
    platform: 'linux',
    hashFile: async () => {
      calls.push('hash');
      return SHA256_HEX;
    },
    verifyPlatformSignature: () => {
      calls.push('signature');
    },
    ...overrides,
  };
  return { calls, options };
}

test('normalizes a published sha256 digest and rejects unsupported formats', () => {
  assert.equal(normalizeExpectedDigest(` sha256:${SHA256_HEX.toUpperCase()} `), SHA256_HEX);
  assert.equal(normalizeExpectedDigest(null), null);
  assert.equal(normalizeExpectedDigest(''), null);

  for (const digest of ['sha1:abcd', 'sha256:abc', `md5:${SHA256_HEX}`, `sha256:${'g'.repeat(64)}`]) {
    assert.throws(() => normalizeExpectedDigest(digest), /unsupported digest/);
  }
});

test('only Windows and macOS have a verifiable platform signature', () => {
  assert.equal(platformHasSignatureVerification('win32'), true);
  assert.equal(platformHasSignatureVerification('darwin'), true);
  assert.equal(platformHasSignatureVerification('linux'), false);
});

test('Linux rejects an update without a published digest', async () => {
  const { calls, options } = artifact({ digest: null });

  await assert.rejects(verifyUpdateArtifact(options), /no published SHA-256 digest/);
  assert.deepEqual(calls, []);
});

test('Linux accepts an update whose digest matches the release manifest', async () => {
  const { calls, options } = artifact();

  await verifyUpdateArtifact(options);
  assert.deepEqual(calls, ['hash']);
});

test('Linux rejects an update whose digest does not match the release manifest', async () => {
  const { calls, options } = artifact();
  options.hashFile = async () => {
    calls.push('hash');
    return 'b'.repeat(64);
  };

  await assert.rejects(verifyUpdateArtifact(options), /does not match the release asset/);
  assert.deepEqual(calls, ['hash']);
});

test('Linux rejects an unsupported digest instead of skipping verification', async () => {
  const { calls, options } = artifact({ digest: 'sha512:abcd' });

  await assert.rejects(verifyUpdateArtifact(options), /unsupported digest/);
  assert.deepEqual(calls, []);
});

test('Windows and macOS still require a valid signature when no digest is published', async () => {
  for (const platform of ['win32', 'darwin']) {
    const accepted = artifact({ platform, digest: null });
    await verifyUpdateArtifact(accepted.options);
    assert.deepEqual(accepted.calls, ['signature'], platform);

    const rejected = artifact({
      platform,
      digest: null,
      verifyPlatformSignature: () => {
        throw new Error('The update is not signed by the installed Inboxora publisher.');
      },
    });
    await assert.rejects(verifyUpdateArtifact(rejected.options), /not signed by the installed Inboxora/);
  }
});

test('Windows and macOS verify both the digest and the signature when both exist', async () => {
  for (const platform of ['win32', 'darwin']) {
    const { calls, options } = artifact({ platform });

    await verifyUpdateArtifact(options);
    assert.deepEqual(calls, ['hash', 'signature'], platform);
  }
});

test('Windows and macOS reject a signature mismatch even when the digest matches', async () => {
  for (const platform of ['win32', 'darwin']) {
    const { options } = artifact({
      platform,
      verifyPlatformSignature: () => {
        throw new Error('The update is not signed by the installed Inboxora team.');
      },
    });

    await assert.rejects(verifyUpdateArtifact(options), /not signed by the installed Inboxora team/);
  }
});

test('a digest mismatch rejects before the platform signature is checked', async () => {
  const { calls, options } = artifact({ platform: 'win32' });
  options.hashFile = async () => {
    calls.push('hash');
    return 'b'.repeat(64);
  };

  await assert.rejects(verifyUpdateArtifact(options), /does not match the release asset/);
  assert.deepEqual(calls, ['hash']);
});
