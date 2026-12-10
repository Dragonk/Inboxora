// The native release build refuses to run when the Android manifest version
// does not match the released tag. Keep the Gradle values derived from the one
// version in frontend/package.json so a release bump cannot forget Android.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const gradle = readFileSync(join(__dirname, 'app/build.gradle'), 'utf8');
const { version } = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf8'));

test('Android versionName matches the frontend version', () => {
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(gradle, new RegExp(`versionName "${escaped}"`));
});

test('Android versionCode is the packed major.minor.patch form', () => {
  const [major, minor, patch] = version.split('.').map(Number);
  assert.match(gradle, new RegExp(`versionCode ${major * 1000000 + minor * 10000 + patch * 100}`));
});
