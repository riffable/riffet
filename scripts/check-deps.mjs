import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { RESOLVED } from './runtime-package.ts';
import { collectInstalledPackages } from './third-party-notices.ts';

// See docs/guide/dependencies.md. Run with `pnpm check:deps` after installing dependencies.
const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const dependencies = Object.entries(manifest.dependencies ?? {});
// Existing SheetJS tarball, see docs/guide/dependencies.md §6.
const sheetJs = 'https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz';
const stableVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:\+[0-9a-z-]+(?:\.[0-9a-z-]+)*)?$/i;
const scriptFile = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const toolOrTestFile = /\.(?:test|spec)\.|\.d\.[cm]?ts$|^(?:vite|vitest|lingui)\.config\./;
const skipped = new Set(['node_modules', 'build', 'dist', 'fixtures', 'scripts', 'test', 'testing', 'tests', '__tests__']);
const unreferenced = new Set(dependencies.map(([name]) => name).filter(name => !RESOLVED.includes(name)));

function* walk(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || skipped.has(entry.name) || toolOrTestFile.test(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (entry.isFile() && (scriptFile.test(entry.name) || entry.name.endsWith('.css'))) yield path;
  }
}

function record(specifier) {
  const [first, second] = specifier.split('/');
  unreferenced.delete(first.startsWith('@') ? `${first}/${second}` : first);
}

function loadsModule(expression) {
  const identifier = (node, name) => ts.isIdentifier(node) && node.text === name;
  const createRequire = node => ts.isCallExpression(node) && identifier(node.expression, 'createRequire');
  if (expression.kind === ts.SyntaxKind.ImportKeyword || identifier(expression, 'require') || createRequire(expression)) return true;
  if (!ts.isPropertyAccessExpression(expression)) return false;
  const owner = expression.expression;
  if (expression.name.text === 'require') return identifier(owner, 'module');
  if (expression.name.text !== 'resolve') return false;
  return identifier(owner, 'require') || createRequire(owner) || (ts.isMetaProperty(owner) && owner.keywordToken === ts.SyntaxKind.ImportKeyword);
}

function inspectScript(path, text) {
  function visit(node) {
    let specifier;
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      const typeOnly = bindings && ts.isNamedImports(bindings) && bindings.elements.length && bindings.elements.every(entry => entry.isTypeOnly);
      if (!clause?.isTypeOnly && (clause?.name || !typeOnly)) specifier = node.moduleSpecifier;
    } else if (ts.isExportDeclaration(node)) {
      const clause = node.exportClause;
      const typeOnly = clause && ts.isNamedExports(clause) && clause.elements.length && clause.elements.every(entry => entry.isTypeOnly);
      if (!node.isTypeOnly && !typeOnly) specifier = node.moduleSpecifier;
    } else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
      specifier = node.moduleReference.expression;
    } else if (ts.isCallExpression(node) && loadsModule(node.expression)) {
      specifier = node.arguments[0];
    }
    if (specifier && ts.isStringLiteralLike(specifier)) record(specifier.text);
    ts.forEachChild(node, visit);
  }
  visit(ts.createSourceFile(path, text, ts.ScriptTarget.Latest));
}

for (const directory of ['apps', 'packages', 'plugins']) {
  for (const path of walk(join(root, directory))) {
    const text = readFileSync(path, 'utf8');
    if (scriptFile.test(path)) inspectScript(path, text);
    else for (const [, quoted, unquoted] of text.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/@import\s+(?:(?:url\(\s*)?["']([^"']+)["']|url\(\s*([^)'"\s]+))/g)) record(quoted ?? unquoted);
  }
}

const problems = [];
if (Object.hasOwn(manifest, 'overrides') || Object.hasOwn(manifest.pnpm ?? {}, 'overrides')) {
  problems.push('Move package.json overrides to pnpm-workspace.yaml.');
}
for (const [name, version] of dependencies) {
  if (!stableVersion.test(version) && !(name === 'xlsx' && version === sheetJs)) {
    problems.push(`${name}: pin an exact stable npm version (found ${version}).`);
  }
  if (unreferenced.has(name)) problems.push(`${name}: no production reference. Remove it or move it to devDependencies.`);
}
try {
  collectInstalledPackages(dependencies.map(([name]) => name), root);
} catch (error) {
  problems.push(error.message);
}

if (problems.length) {
  console.error(`dependencies: see docs/guide/dependencies.md\n${problems.map(problem => `  ${problem}`).join('\n')}`);
  process.exitCode = 1;
} else {
  console.log(`dependencies: ok (${dependencies.length} direct production dependencies)`);
}
