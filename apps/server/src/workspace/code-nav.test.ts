import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodeNav, declarations, findDefinitions, parseJvmImports, parseTsImports } from './code-nav.js';
import { candidates } from './file-index.js';

const lines = (text: string, word: string, group: Parameters<typeof declarations>[3]) => declarations(text, 'f', word, group).map(item => item.line);

const roots: string[] = [];

async function fixture(files: Record<string, string>): Promise<{ root: string; nav: CodeNav }> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'riffet-code-nav-'));
  roots.push(root);
  const relPaths = Object.keys(files).sort();
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content, 'utf8');
  }
  const listed = await candidates(relPaths);
  return { root, nav: new CodeNav(root, async () => listed) };
}

afterEach(async () => {
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true });
});

describe('declaration patterns', () => {
  it('finds Kotlin declarations and not their uses', () => {
    const text = ['class Foo(val bar: Int) {', '  fun String.shout(loud: Boolean) = this', '  private lateinit var baz: Foo', '  val x = shout()', '}', 'typealias Alias = Foo'].join('\n');
    expect(lines(text, 'Foo', 'kotlin')).toEqual([1]);
    expect(lines(text, 'bar', 'kotlin')).toEqual([1]);
    expect(lines(text, 'shout', 'kotlin')).toEqual([2]);
    expect(lines(text, 'baz', 'kotlin')).toEqual([3]);
    expect(lines(text, 'Alias', 'kotlin')).toEqual([6]);
  });

  it('finds Java methods, fields and parameters but not calls', () => {
    const text = ['public class Foo {', '  private final int count;', '  @Override public <T> List<T> load(String key, int count) {', '    return load(key, count);', '    helper.load(key);', '  }', '}'].join('\n');
    expect(lines(text, 'Foo', 'java')).toEqual([1]);
    expect(lines(text, 'load', 'java')).toEqual([3]);
    expect(lines(text, 'count', 'java')).toEqual([2, 3]);
  });

  it('finds TypeScript declarations', () => {
    const text = ['export async function run(job: Job) {', '  const { a, b } = job;', '  run(a);', '}', 'class K { private cache = new Map(); fetch(id: string) { return 1; } }'].join('\n');
    expect(lines(text, 'run', 'ts')).toEqual([1]);
    expect(lines(text, 'b', 'ts')).toEqual([2]);
    expect(lines(text, 'job', 'ts')).toEqual([1]);
  });
});

describe('imports', () => {
  it('parses Kotlin and Java imports', () => {
    expect(parseJvmImports('package a\nimport a.b.C\nimport a.b.D as E\nimport static a.b.F.m;\nimport a.g.*\n')).toEqual([
      { fqn: 'a.b.C', star: false }, { fqn: 'a.b.D', star: false, alias: 'E' }, { fqn: 'a.b.F.m', star: false }, { fqn: 'a.g', star: true },
    ]);
  });

  it('parses TypeScript imports and re-exports', () => {
    const { bindings, stars } = parseTsImports(["import x, { a as b, type C } from './x';", "import * as ns from './ns.js'", "export { d as e } from './d'", "export * from './all'"].join('\n'));
    expect(bindings.map(item => [item.local, item.imported, item.reexport])).toEqual([['x', 'default', false], ['b', 'a', false], ['C', 'C', false], ['ns', '*', false], ['e', 'd', true]]);
    expect(stars).toEqual(['./all']);
  });
});

describe('Android XML class navigation', () => {
  it('resolves FQN attributes, custom view tags, nested classes, and leading-dot context via AndroidManifest', async () => {
    const { nav } = await fixture({
      'app/src/main/AndroidManifest.xml': [
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android"',
        '  package="com.example.app">',
        '  <application>',
        '    <activity android:name=".ui.HomeActivity" />',
        '  </application>',
        '</manifest>',
      ].join('\n'),
      'app/src/main/res/layout/activity_home.xml': [
        '<LinearLayout xmlns:android="http://schemas.android.com/apk/res/android"',
        '  xmlns:tools="http://schemas.android.com/tools"',
        '  tools:context=".ui.HomeActivity">',
        '  <fragment android:name="com.example.app.MyFragment" />',
        '  <com.example.app.CustomView android:layout_width="match_parent" />',
        '  <view class="com.example.app.Outer$Inner" />',
        '  <CustomView />',
        '</LinearLayout>',
      ].join('\n'),
      'app/src/main/java/com/example/app/MyFragment.kt': 'package com.example.app\n\nclass MyFragment\n',
      'app/src/main/java/com/example/app/CustomView.java': 'package com.example.app;\n\npublic class CustomView {}\n',
      'app/src/main/java/com/example/app/Outer.kt': 'package com.example.app\n\nclass Outer {\n  class Inner\n}\n',
      'app/src/main/java/com/example/app/ui/HomeActivity.kt': 'package com.example.app.ui\n\nclass HomeActivity\n',
    });

    const fragment = await findDefinitions(nav, { path: 'app/src/main/res/layout/activity_home.xml', line: 4, word: 'MyFragment' });
    expect(fragment.locations.map(item => `${item.path}:${item.line}`)).toEqual(['app/src/main/java/com/example/app/MyFragment.kt:3']);

    const tagView = await findDefinitions(nav, { path: 'app/src/main/res/layout/activity_home.xml', line: 5, word: 'CustomView' });
    expect(tagView.locations.map(item => `${item.path}:${item.line}`)).toEqual(['app/src/main/java/com/example/app/CustomView.java:3']);

    const nested = await findDefinitions(nav, { path: 'app/src/main/res/layout/activity_home.xml', line: 6, word: 'Outer$Inner' });
    expect(nested.locations.map(item => `${item.path}:${item.line}`)).toEqual(['app/src/main/java/com/example/app/Outer.kt:4']);

    const context = await findDefinitions(nav, { path: 'app/src/main/res/layout/activity_home.xml', line: 3, word: 'HomeActivity' });
    expect(context.locations.map(item => `${item.path}:${item.line}`)).toEqual(['app/src/main/java/com/example/app/ui/HomeActivity.kt:3']);

    const manifestActivity = await findDefinitions(nav, { path: 'app/src/main/AndroidManifest.xml', line: 4, word: 'HomeActivity' });
    expect(manifestActivity.locations.map(item => `${item.path}:${item.line}`)).toEqual(['app/src/main/java/com/example/app/ui/HomeActivity.kt:3']);

    const bareTag = await findDefinitions(nav, { path: 'app/src/main/res/layout/activity_home.xml', line: 7, word: 'CustomView' });
    expect(bareTag.locations.map(item => `${item.path}:${item.line}`)).toEqual(['app/src/main/java/com/example/app/CustomView.java:3']);
  });

  it('resolves leading-dot classes via Gradle namespace and falls back by class name when no package is declared', async () => {
    const { nav } = await fixture({
      'feature/build.gradle.kts': 'android {\n  namespace = "com.example.feature"\n}\n',
      'feature/src/main/res/layout/feed.xml': '<FrameLayout tools:context=".FeedActivity" />\n',
      'feature/src/main/java/com/example/feature/FeedActivity.kt': 'package com.example.feature\nclass FeedActivity\n',
      'plain/res/layout/other.xml': '<FrameLayout tools:context=".StandaloneActivity" />\n',
      'plain/src/StandaloneActivity.kt': 'class StandaloneActivity\n',
    });

    const fromGradle = await findDefinitions(nav, { path: 'feature/src/main/res/layout/feed.xml', line: 1, word: 'FeedActivity' });
    expect(fromGradle.locations.map(item => `${item.path}:${item.line}`)).toEqual(['feature/src/main/java/com/example/feature/FeedActivity.kt:2']);

    const fallback = await findDefinitions(nav, { path: 'plain/res/layout/other.xml', line: 1, word: 'StandaloneActivity' });
    expect(fallback.locations.map(item => `${item.path}:${item.line}`)).toEqual(['plain/src/StandaloneActivity.kt:1']);
  });
});

describe('TypeScript tsconfig paths navigation', () => {
  it('resolves wildcard aliases, exact aliases, baseUrl, JSONC comments/trailing commas, and single-level extends', async () => {
    const { nav } = await fixture({
      'tsconfig.base.json': [
        '{',
        '  // base aliases',
        '  "compilerOptions": {',
        '    "baseUrl": ".",',
        '    "paths": {',
        '      "@contracts": ["packages/contracts/src/index.ts",],',
        '    },',
        '  },',
        '}',
      ].join('\n'),
      'apps/web/tsconfig.json': [
        '{',
        '  /* multi-line',
        '     JSONC comment */',
        '  "extends": "../../tsconfig.base.json",',
        '  "compilerOptions": {',
        '    "baseUrl": "./src",',
        '    "paths": {',
        '      "@/*": ["./*",], // wildcard keeps /* intact',
        '      "@escape/*": ["../../../../outside/*"],',
        '    },',
        '  },',
        '}',
      ].join('\n'),
      'packages/contracts/src/index.ts': 'export interface Foo {\n  id: string;\n}\n',
      'apps/web/src/components/ui/button.tsx': 'export function Button() {\n  return null;\n}\n',
      'apps/web/src/utils/helper.ts': 'export const helper = () => 1;\n',
      'apps/web/src/pages/Home.tsx': [
        "import { Button } from '@/components/ui/button';",
        "import type { Foo } from '@contracts';",
        "import { helper } from 'utils/helper';",
        "import { secret } from '@escape/secret';",
        'export function Home(foo: Foo) {',
        '  return [Button, helper, secret, foo];',
        '}',
      ].join('\n'),
    });

    const wildcard = await findDefinitions(nav, { path: 'apps/web/src/pages/Home.tsx', line: 6, word: 'Button' });
    expect(wildcard.locations.map(item => `${item.path}:${item.line}`)).toEqual(['apps/web/src/components/ui/button.tsx:1']);

    const exact = await findDefinitions(nav, { path: 'apps/web/src/pages/Home.tsx', line: 5, word: 'Foo' });
    expect(exact.locations.map(item => `${item.path}:${item.line}`)).toEqual(['packages/contracts/src/index.ts:1']);

    const baseUrl = await findDefinitions(nav, { path: 'apps/web/src/pages/Home.tsx', line: 6, word: 'helper' });
    expect(baseUrl.locations.map(item => `${item.path}:${item.line}`)).toEqual(['apps/web/src/utils/helper.ts:1']);

    const escaped = await findDefinitions(nav, { path: 'apps/web/src/pages/Home.tsx', line: 6, word: 'secret' });
    expect(escaped.locations).toEqual([]);
  });

  it('blocks tsconfig paths that attempt to escape the project root even when the target exists', async () => {
    const parent = await mkdtemp(path.join(os.tmpdir(), 'riffet-code-nav-escape-'));
    roots.push(parent);
    const root = path.join(parent, 'project');
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(path.join(parent, 'secret.ts'), 'export const leaked = 1;\n', 'utf8');
    await writeFile(path.join(root, 'tsconfig.json'), JSON.stringify({
      compilerOptions: {
        baseUrl: '.',
        paths: { '@escape/*': ['../*'] },
      },
    }), 'utf8');
    await writeFile(path.join(root, 'src/index.ts'), "import { leaked } from '@escape/secret';\nvoid leaked;\n", 'utf8');
    const listed = await candidates(['src/index.ts', 'tsconfig.json']);
    const nav = new CodeNav(root, async () => listed);

    const defs = await findDefinitions(nav, { path: 'src/index.ts', line: 2, word: 'leaked' });
    expect(defs.locations).toEqual([]);
  });

  it('refreshes tsConfigCache after TTL expiry when tsconfig.json changes', async () => {
    let now = 1_000_000;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const { root, nav } = await fixture({
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            baseUrl: '.',
            paths: { '@alias/*': ['src/v1/*'] },
          },
        }),
        'src/v1/target.ts': 'export const target = 1;\n',
        'src/v2/target.ts': 'export const target = 2;\n',
        'src/entry.ts': "import { target } from '@alias/target';\nvoid target;\n",
      });

      const first = await findDefinitions(nav, { path: 'src/entry.ts', line: 2, word: 'target' });
      expect(first.locations.map(item => item.path)).toEqual(['src/v1/target.ts']);

      await writeFile(path.join(root, 'tsconfig.json'), JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: { '@alias/*': ['src/v2/*'] },
        },
      }), 'utf8');

      now += 6_000;
      const refreshed = await findDefinitions(nav, { path: 'src/entry.ts', line: 2, word: 'target' });
      expect(refreshed.locations.map(item => item.path)).toEqual(['src/v2/target.ts']);
    } finally {
      spy.mockRestore();
    }
  });
});
