// Verification of downloaded update artifacts before they are ever opened.
//
// Every platform must pass at least one strong check:
//
// - Windows: the Authenticode signature must be valid and belong to the same
//   publisher as the installed application.
// - macOS: `codesign`/`spctl` must accept the artifact and its TeamIdentifier
//   must match the installed application.
// - Linux: AppImage, deb and rpm updates have no code-signing infrastructure
//   that this application can verify, so the only available check is the
//   SHA-256 digest published with the release asset. A release without a
//   published digest is rejected instead of being opened.
//
// A published digest is always verified when present, on every platform, so a
// compromised or truncated download is caught even where a signature exists.
// The digest comes from the same GitHub release metadata as the download URL;
// it protects against a corrupted or swapped artifact, not against a
// compromised release account - that is what the platform signatures cover.

const SHA256_DIGEST = /^sha256:([a-f0-9]{64})$/i;

/**
 * Returns the lowercase hex SHA-256 from a `sha256:<hex>` release digest, or
 * `null` when the release published no digest. An unsupported format is an
 * error, not a reason to skip verification.
 */
function normalizeExpectedDigest(digest) {
  const value = String(digest == null ? '' : digest).trim();
  if (!value) return null;

  const match = value.match(SHA256_DIGEST);
  if (!match) {
    throw new Error('The release asset has an unsupported digest.');
  }

  return match[1].toLowerCase();
}

/** Whether this platform has a code signature the update path can verify. */
function platformHasSignatureVerification(platform) {
  return platform === 'win32' || platform === 'darwin';
}

/**
 * Verifies a downloaded update. `hashFile(filePath)` must resolve to the hex
 * SHA-256 of the file; `verifyPlatformSignature(filePath)` must throw when the
 * platform signature is missing or does not match the installed application.
 *
 * Rejects when no verification applies: a missing digest is only acceptable
 * on a platform whose mandatory signature check still runs. On Linux there is
 * no signature check, so a missing digest rejects the update.
 */
async function verifyUpdateArtifact({
  filePath,
  digest,
  platform = process.platform,
  hashFile,
  verifyPlatformSignature,
}) {
  const expected = normalizeExpectedDigest(digest);
  const signedPlatform = platformHasSignatureVerification(platform);

  if (!expected && !signedPlatform) {
    throw new Error(
      'The update has no published SHA-256 digest, and this platform has no code-signature verification to fall back on.',
    );
  }

  if (expected) {
    const actual = String(await hashFile(filePath)).toLowerCase();
    if (actual !== expected) {
      throw new Error('The update digest does not match the release asset.');
    }
  }

  if (signedPlatform) {
    verifyPlatformSignature(filePath);
  }
}

module.exports = {
  normalizeExpectedDigest,
  platformHasSignatureVerification,
  verifyUpdateArtifact,
};
