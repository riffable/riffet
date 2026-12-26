import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

// The SVG shape conversion lives in the contracts package, where the server's icon route reads it too.
export { num, toPath, translateY } from '../packages/contracts/src/svg-paths.js';

const require = createRequire(import.meta.url);
const lucideRoot = dirname(require.resolve('lucide-react/package.json'));

/** lucide-react's own element list for a glyph, as the Android generator reads it. */
export function lucideNodes(name: string): [string, Record<string, string | number>][] {
  const file = resolve(lucideRoot, 'dist/esm/icons', name + '.js');
  if (!existsSync(file)) throw new Error('lucide-react has no glyph "' + name + '"');
  const source = readFileSync(file, 'utf8');
  const alias = /export \{ default \} from '\.\/([\w-]+)\.js'/.exec(source);
  if (alias) return lucideNodes(alias[1]!);
  const match = source.match(/const __iconNode = (\[[\s\S]*?\]);\s*\nconst /);
  if (!match) throw new Error('Cannot find __iconNode in ' + file);
  return Function('return ' + match[1])() as [string, Record<string, string | number>][];
}
