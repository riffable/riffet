import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
for (const name of Object.keys(scripts).filter(name => /^gen:.*:check$/.test(name))) {
  // Skia's path operations are pinned only on macOS, where this icon catalog is generated.
  if (name === 'gen:mac-icons:check' && process.platform !== 'darwin') {
    console.log(`Skipping ${name} on ${process.platform}`);
    continue;
  }
  console.log(`Running ${name}`);
  const result = spawnSync('pnpm', ['run', name], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = result.status ?? 1;
}
