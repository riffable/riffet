#!/usr/bin/env node
// Fails when a build still carries a marker from a deny-list, such as a vendor left out by
// `RIFFET_EXCLUDED_VENDORS` (docs/PLUGIN_ARCHITECTURE.md). Run it after the excluded build:
//
//   RIFFET_EXCLUDED_VENDORS=acme pnpm build
//   RIFFET_ARTIFACT_DENYLIST='acme.example,plugins/acme/' pnpm check:public-artifacts
//   pnpm check:public-artifacts dist apps/macos/build/server-payload
//
// Each excluded vendor's `plugins/<vendor>/` path is always a marker. Further markers are
// comma-separated in `RIFFET_ARTIFACT_DENYLIST`, and one per line in the file named by
// `RIFFET_ARTIFACT_DENYLIST_FILE` (keep that file out of version control), and in
// `~/.config/riffet/private-words.txt` when present (scripts/privacy-words.mjs). A hit means code from
// an excluded vendor, a source map path or a copied asset still reached the artifacts.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadMarkers, markerPattern } from './privacy-words.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const argv = process.argv.slice(2);
const allowEmpty = argv.includes('--allow-empty');
const positional = argv.filter(arg => !arg.startsWith('--'));
const targets = (positional.length ? positional : [join(root, 'dist')])
  .map(target => resolve(target));

// Marker sources that are explicitly configured through the environment. An explicit source that
// yields no marker is a misconfiguration (an empty vendor list / missing word file), not "nothing
// to scan": it must fail rather than silently pass.
const MARKER_ENV_KEYS = [
  'RIFFET_EXCLUDED_VENDORS',
  'RIFFET_ARTIFACT_DENYLIST',
  'RIFFET_ARTIFACT_DENYLIST_FILE',
  'RIFFET_PRIVATE_WORDS_FILE',
];
const markerEnvConfigured = MARKER_ENV_KEYS.some(key => Object.prototype.hasOwnProperty.call(process.env, key));

let markers;
try { markers = loadMarkers(); } catch (error) {
  console.error(error.message);
  process.exit(2);
}
if (!markers.length) {
  // Strict by default: a release scan with no configured marker is suspicious. The generic CI build
  // passes `--allow-empty` because it holds no private-word list; that skip is only honoured when no
  // marker environment variable was set, so a configured-but-empty release scan still exits 2.
  if (allowEmpty && !markerEnvConfigured) {
    console.log('No artifact markers configured (RIFFET_EXCLUDED_VENDORS / RIFFET_ARTIFACT_DENYLIST / private-words.txt); skipping public-artifact scan.');
    process.exit(0);
  }
  console.error(markerEnvConfigured
    ? 'No artifact markers loaded although a marker environment variable is set; check the vendor/denylist configuration.'
    : 'No artifact markers configured (RIFFET_EXCLUDED_VENDORS / RIFFET_ARTIFACT_DENYLIST / RIFFET_ARTIFACT_DENYLIST_FILE / RIFFET_PRIVATE_WORDS_FILE or ~/.config/riffet/private-words.txt). Pass --allow-empty to skip this check.');
  process.exit(2);
}
const patterns = markers.map(marker => ({ marker, pattern: markerPattern(marker) }));

function* files(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* files(path);
    else if (entry.isFile()) yield path;
  }
}

const hits = [];
for (const target of targets) {
  const info = statSync(target, { throwIfNoEntry: false });
  if (!info) {
    console.error(`No build at ${relative(root, target)}; run pnpm build first.`);
    process.exit(2);
  }
  for (const file of info.isDirectory() ? files(target) : [target]) {
    // latin1 maps every byte to one character, so binaries (the bundled node runtime, .node
    // modules) are scanned without failing on invalid UTF-8 or shifting line counts.
    const text = readFileSync(file).toString('latin1');
    for (const { marker, pattern } of patterns) {
      const match = pattern.exec(text);
      if (match) hits.push(`${relative(root, file)}:${text.slice(0, match.index).split('\n').length} (${marker})`);
    }
  }
}

if (hits.length) {
  console.error(`Denied markers remain:\n${hits.map(hit => `  ${hit}`).join('\n')}`);
  process.exit(1);
}
console.log(`No denied markers in ${targets.map(target => relative(root, target)).join(', ')}.`);
