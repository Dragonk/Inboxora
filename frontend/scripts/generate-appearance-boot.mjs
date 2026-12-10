// Regenerates public/appearance-boot.js from the real theme/font/layout modules.
// Run with: npm run appearance:boot (node --import tsx scripts/generate-appearance-boot.mjs)
// The boot script test fails when the committed file drifts from the generator.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { APPEARANCE_BOOT_FILE, buildAppearanceBootScript } from '../src/boot/appearanceBoot.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const target = join(root, APPEARANCE_BOOT_FILE);
writeFileSync(target, buildAppearanceBootScript());
console.log(`Wrote ${APPEARANCE_BOOT_FILE}`);
