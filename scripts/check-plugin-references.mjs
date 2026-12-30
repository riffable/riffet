#!/usr/bin/env node
// Every plugin extension point and static declaration has a row in the public reference table
// (docs/PLUGINS.md「Reference implementations」/ docs/PLUGINS.zh-CN.md「参考实现」). Checks both tables against the source: each key of `Contributions`
// (packages/plugin-api/src/index.ts) and `PluginDeclarations` (packages/contracts/src/plugins.ts), and each
// value of `COMMAND_MENUS`, has a row. Local directories must exist and use what the row says. Rows may also
// link to the official external plugin repository or say why no implementation exists yet
// ("None yet (...)" / "暂无（…）"). External sources are not checked here. Run by `pnpm check:plugins`.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const read = path => readFileSync(join(root, path), 'utf8');

/** Top-level member names of `export interface <name> { … }` in [source]. */
function members(source, name) {
  const start = source.indexOf(`export interface ${name} {`);
  if (start < 0) throw new Error(`interface ${name} not found`);
  const names = [];
  let depth = 0;
  for (const line of source.slice(source.indexOf('{', start)).split('\n')) {
    if (depth === 1) {
      const member = /^\s*(?:readonly\s+)?([A-Za-z_]\w*)\??\s*[:(]/.exec(line);
      if (member) names.push(member[1]);
    }
    for (const char of line) { if (char === '{') depth += 1; else if (char === '}') depth -= 1; }
    if (depth <= 0) break;
  }
  return names;
}

const contracts = read('packages/contracts/src/plugins.ts');
const menus = [...(/COMMAND_MENUS = \[([^\]]*)\]/.exec(contracts)?.[1] ?? '').matchAll(/'([^']+)'/g)].map(match => match[1]);
const required = new Set([
  ...members(read('packages/plugin-api/src/index.ts'), 'Contributions').filter(name => name !== 'dispose'),
  ...members(contracts, 'PluginDeclarations'),
  ...menus.map(menu => `commands.menus: ${menu}`),
]);

const files = directory => {
  const out = [];
  const walk = path => {
    for (const entry of readdirSync(path)) {
      if (['node_modules', 'dist', 'vendor', 'assets'].includes(entry)) continue;
      const full = join(path, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(?:ts|tsx|mjs|js|json)$/.test(entry) && !/\.test\./.test(entry)) out.push(full);
    }
  };
  walk(join(root, directory));
  return out;
};
const uses = (texts, key) => texts.some(text => new RegExp(`(?:^|[^\\w.])["']?${key}["']?\\s*\\??\\s*:`, 'm').test(text));

function checkGuide(guidePath, heading, nonePrefix, nonePattern, noneLabel) {
  const guide = read(guidePath);
  const start = guide.indexOf(heading);
  const lines = start < 0 ? [] : guide.slice(start).split('\n');
  const end = lines.findIndex((line, index) => index > 0 && /^#/.test(line));
  const rows = (end < 0 ? lines : lines.slice(0, end)).filter(line => line.startsWith('| `'));
  if (!rows.length) {
    problems.push(`${guidePath} has no ${heading} table`);
    return;
  }
  const covered = new Set();
  for (const row of rows) {
    const [names, references] = row.split('|').slice(1, 3).map(cell => cell.trim());
    const keys = [...names.matchAll(/`([^`]+)`/g)].map(match => match[1]);
    for (const key of keys) covered.add(key);
    if (references.startsWith(nonePrefix)) {
      if (!nonePattern.test(references)) problems.push(`${guidePath}: ${keys.join(', ')}: say why there is no reference, as ${noneLabel}`);
      continue;
    }
    const directories = [...references.matchAll(/`([^`]+)`/g)].map(match => match[1]);
    const external = /https:\/\/github\.com\/riffable\/riffet-plugins\/tree\/main\/plugins\//.test(references);
    if (!directories.length && !external) { problems.push(`${guidePath}: ${keys.join(', ')}: names no local directory or official external reference`); continue; }
    const texts = [];
    for (const directory of directories) {
      if (!/^plugins\/riffet\/[^/]+$/.test(directory)) problems.push(`${guidePath}: ${directory}: a local reference must live in plugins/riffet/`);
      else if (!existsSync(join(root, directory))) problems.push(`${guidePath}: ${directory}: does not exist`);
      else texts.push(...files(directory).map(file => readFileSync(file, 'utf8')));
    }
    for (const key of keys) {
      if (!directories.length) continue;
      const menu = /^commands\.menus: (.+)$/.exec(key);
      const ok = menu ? uses(texts, 'menus') && texts.some(text => text.includes(`'${menu[1]}'`) || text.includes(`"${menu[1]}"`)) : uses(texts, key);
      if (!ok) problems.push(`${guidePath}: ${key}: none of ${directories.join(', ')} uses it`);
    }
  }
  for (const key of required) if (!covered.has(key)) problems.push(`${guidePath}: ${key}: no row in ${heading}`);
  for (const key of covered) if (!required.has(key)) problems.push(`${guidePath}: ${key}: not an extension point or static declaration any more`);
}

const problems = [];
checkGuide('docs/PLUGINS.md', '### Reference implementations', 'None yet', /^None yet \(.+\)$/, 'None yet (...)');
checkGuide('docs/PLUGINS.zh-CN.md', '### 参考实现', '暂无', /^暂无（.+）$/, '暂无（…）');

if (problems.length) {
  console.error(`plugin references: ${problems.length} problem(s)\n${problems.map(line => `  ${line}`).join('\n')}`);
  process.exit(1);
}
console.log(`plugin references: every extension point has a reference (${required.size} keys, ${relative(root, join(root, 'docs/PLUGINS.md'))} + ${relative(root, join(root, 'docs/PLUGINS.zh-CN.md'))}).`);
