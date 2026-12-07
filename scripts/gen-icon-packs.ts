import { existsSync, readFileSync, writeFileSync } from 'node:fs';

// Keep the bundled Android notices in sync with the source notices.
const source = 'apps/mobile/shared/NOTICE';
const bundled = 'apps/mobile/shared/src/commonMain/composeResources/files/licenses/NOTICE.txt';
const content = readFileSync(source, 'utf8');

if (process.argv.includes('--check')) {
  if (!existsSync(bundled) || readFileSync(bundled, 'utf8') !== content) {
    throw new Error('Stale Android notices. Run pnpm gen:icon-packs.');
  }
} else {
  writeFileSync(bundled, content);
}
