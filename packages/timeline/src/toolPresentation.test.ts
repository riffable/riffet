import { describe, expect, it } from 'vitest';
import { compactDisplayPath, compactSearchQuery, describeJobRow, describeToolRow, runCommonPrologueSegmentCount } from './toolPresentation.js';
import { stripRoot } from './toolTitle.js';

const ROOT = '/Users/dev/workspace/riffet';

describe('describeToolRow', () => {
  it('compacts complex search queries and strips redundant scope prefixes', () => {
    expect(compactSearchQuery(`'additive|latest|tag|version'`)).toBe('additive|latest…');
    expect(compactSearchQuery(`\\b(decideProcessFold|canReleaseDeferredProcessFold)\\b`)).toBe('decideProcessFold|canR…');

    const rgChained = describeToolRow({
      kind: 'execute',
      rawInput: { command: `rg -n 'additive|latest|tag|version' scripts/gen-contracts.ts | tail -35; git config --get core.hooksPath; git tag --list` },
    }, 'Tool', ROOT);
    expect(rgChained).toMatchObject({
      icon: 'search',
      verb: 'Search',
      primary: 'additive|latest…',
      secondary: 'gen-contracts.ts',
      extraCommands: 2,
    });

    const nativeGrep = describeToolRow({
      kind: 'search',
      title: 'grep useTranscriptScroll',
      locations: [{ path: `${ROOT}/apps/web/src/app/session` }],
    }, 'Tool', ROOT);
    expect(nativeGrep).toMatchObject({
      icon: 'search',
      verb: 'Search',
      primary: 'useTranscriptScroll',
      secondary: 'app/session',
    });

    const globAll = describeToolRow({
      kind: 'search',
      toolName: 'Glob',
      rawInput: { glob_pattern: '*', target_directory: `${ROOT}/apps/mobile/client/src/commonMain/kotlin/riffet/ui/timeline` },
    }, 'Tool', ROOT);
    expect(globAll).toMatchObject({
      icon: 'read',
      verb: 'List',
      primary: 'ui/timeline',
      primaryKind: 'code',
    });

    const rgFiles = describeToolRow({
      kind: 'execute',
      rawInput: { command: 'rg --files apps/server/src/backends/claude' },
    }, 'Tool', ROOT);
    expect(rgFiles).toMatchObject({
      icon: 'read',
      verb: 'List',
      primary: 'backends/claude',
      primaryKind: 'code',
    });

    const sqlite = describeToolRow({
      kind: 'execute',
      rawInput: { command: 'sqlite3 /Users/dev/.local/share/riffet/workbench.db "SELECT id, title FROM sessions LIMIT 5"' },
    }, 'Tool', ROOT);
    expect(sqlite).toMatchObject({
      icon: 'execute',
      verb: 'Run',
      prefix: 'sqlite3',
      primary: '~/.local/…/riffet/workbench.db',
      primaryKind: 'path',
    });
  });

  it('applies the 5-tier inline script rules for python3 and node', () => {
    // Tier 1: observed file edits upgrade to Edit with affected files
    const edited = describeToolRow({
      kind: 'execute',
      rawInput: { command: "python3 - <<'PY'\nfrom pathlib import Path\nPY" },
      content: [
        { type: 'diff', path: `${ROOT}/CHANGELOG.md`, oldText: 'a', newText: 'b' },
        { type: 'diff', path: `${ROOT}/CHANGELOG.zh-CN.md`, oldText: 'a', newText: 'b' },
      ],
    }, 'Tool', ROOT);
    expect(edited).toMatchObject({
      icon: 'edit',
      verb: 'Edit',
      prefix: 'python3',
      primary: 'CHANGELOG.md, CHANGELOG.zh-CN.md',
    });

    // Tier 2: leading comment
    const commented = describeToolRow({
      kind: 'execute',
      rawInput: { command: "python3 - <<'PY'\n# Verify release tarball excludes internal paths\nimport tarfile\nPY" },
    }, 'Tool', ROOT);
    expect(commented).toMatchObject({
      icon: 'execute',
      verb: 'Run',
      prefix: 'python3',
      primary: 'Verify release tarball excludes internal paths',
      primaryKind: 'prose',
    });

    // Tier 3: static scan of file references
    const scanned = describeToolRow({
      kind: 'execute',
      rawInput: { command: "python3 - <<'PY'\nimport json, pathlib\ncat = json.loads(pathlib.Path('apps/macos/Riffet/Resources/Localizable.xcstrings').read_text())\nPY" },
    }, 'Tool', ROOT);
    expect(scanned).toMatchObject({
      icon: 'execute',
      verb: 'Run',
      prefix: 'python3',
      primary: 'apps/macos/Riffet/Resources/Localizable.xcstrings',
      primaryKind: 'path',
    });

    // Tier 3 on node -e
    const nodeInline = describeToolRow({
      kind: 'execute',
      rawInput: { command: `node -e "const fs = require('fs'); console.log(fs.readFileSync('packages/contracts/package.json', 'utf8'))"` },
    }, 'Tool', ROOT);
    expect(nodeInline).toMatchObject({
      icon: 'execute',
      verb: 'Run',
      prefix: 'node',
      primary: 'packages/contracts/package.json',
      primaryKind: 'path',
    });

    // Tier 4: short one-liner
    const shortOne = describeToolRow({
      kind: 'execute',
      rawInput: { command: `python3 -c "import time; print(int(time.time()))"` },
    }, 'Tool', ROOT);
    expect(shortOne).toMatchObject({
      icon: 'execute',
      verb: 'Run',
      prefix: 'python3',
      primary: 'print(int(time.time()))',
    });

    // Tier 5: fallback line count
    const fallback = describeToolRow({
      kind: 'execute',
      rawInput: { command: "python3 - <<'PY'\na = 1\nb = 2\nc = a + b\nprint(c)\nPY" },
    }, 'Tool', ROOT);
    expect(fallback).toMatchObject({
      icon: 'execute',
      verb: 'Run',
      primary: 'python3',
      lineCount: 4,
    });
  });

  it('normalizes git, gh api polling, runners, outside paths and multi-agent tools', () => {
    const merge = describeToolRow({
      kind: 'execute',
      rawInput: { command: `git fetch --quiet --no-tags . refs/heads/main && git merge --no-edit FETCH_HEAD` },
    }, 'Tool', ROOT);
    expect(merge).toMatchObject({ icon: 'git', verb: 'Git', primary: 'merge', secondary: 'main', extraCommands: 1 });

    const gh1 = describeToolRow({
      kind: 'execute',
      rawInput: { command: `gh api repos/riffable/riffet/actions/runs/44989512781/jobs --jq '.jobs[]'` },
    }, 'Tool', ROOT);
    const gh2 = describeToolRow({
      kind: 'execute',
      rawInput: { command: `gh api repos/riffable/riffet/actions/runs/44989512777/jobs --jq '.jobs[]'` },
    }, 'Tool', ROOT);
    expect(gh1.mergeKey).toBe('gh-api:actions/runs/…/jobs');
    expect(gh2.mergeKey).toBe(gh1.mergeKey);
    expect(gh1.mergedSecondary).toBe('actions/runs/…/jobs');

    const build = describeToolRow({
      kind: 'execute',
      rawInput: { command: `RIFFET_PUBLIC_BUILD=1 pnpm build > /tmp/riffet-release-0.10.0.QkaHBlRC/public-build.log 2>&1 && pnpm pack --pack-destination /tmp/out` },
    }, 'Tool', ROOT);
    expect(build).toMatchObject({ icon: 'execute', verb: 'Run', primary: 'pnpm build', extraCommands: 1 });

    expect(compactDisplayPath('/Users/dev/.cursor/projects/Users-dev-workspace-riffet/terminals/426378.txt', ROOT))
      .toBe('~/.cursor/…/terminals/426378.txt');
    expect(compactDisplayPath('/tmp/riffet-release-0.10.0.QkaHBlRC/pack.log', ROOT))
      .toBe('/tmp/riffet-release-0.10.0…/pack.log');
    // Opaque PID-named artifact keeps the readable run prefix, not just the number.
    expect(compactDisplayPath('/tmp/riffet-a15.gxdK5rvB/17884', ROOT))
      .toBe('/tmp/riffet-a15…/17884');

    const readLines = describeToolRow({
      kind: 'read',
      title: 'Read ingest.test.ts lines 155-194',
      locations: [{ path: `${ROOT}/apps/server/src/journal/ingest.test.ts` }],
    }, 'Tool', ROOT);
    expect(readLines).toMatchObject({
      icon: 'read',
      verb: 'Read',
      primary: 'apps/server/src/journal/ingest.test.ts',
      lineRange: 'L155–194',
    });

    const fetchZh = describeToolRow({
      kind: 'fetch',
      title: '抓取 https://docs.anthropic.com/en/docs/claude-code/hooks',
    }, 'Tool', ROOT);
    expect(fetchZh).toMatchObject({
      icon: 'fetch',
      verb: 'Fetch',
      primary: 'docs.anthropic.com',
      secondary: '/en/docs/claude-code/hooks',
    });

    const mcp = describeToolRow({
      kind: 'other',
      toolName: 'mcp__plugin_riffet_tools__browser_snapshot',
      rawInput: { url: 'http://localhost:5173/design' },
    }, 'Tool', ROOT);
    expect(mcp).toMatchObject({
      icon: 'mcp',
      verb: 'MCP',
      primary: 'browser · snapshot',
      secondary: 'localhost:5173/design',
    });

    const claudeDesc = describeToolRow({
      kind: 'execute',
      title: 'Run all ingest-contract suites, sync test, modules, and typecheck',
      rawInput: {
        command: 'npx vitest run apps/server/src/journal && pnpm typecheck',
        description: 'Run all ingest-contract suites, sync test, modules, and typecheck',
      },
    }, 'Tool', ROOT);
    expect(claudeDesc).toMatchObject({
      icon: 'execute',
      verb: 'Run',
      primary: 'Run all ingest-contract suites, sync test, modules, and typecheck',
      primaryKind: 'prose',
    });

    const gradleJob = describeJobRow(
      `./gradlew :client:jvmTest --tests "riffet.ui.timeline.TimelineRowsTest" :shared:compileCommonMainKotlinMetadata`,
      `./gradlew :client:jvmTest --tests "riffet.ui.timeline.TimelineRowsTest" :shared:compileCommonMainKotlinMetadata`,
      ROOT,
    );
    expect(gradleJob).toMatchObject({
      icon: 'execute',
      verb: 'Run',
      primary: 'gradlew :client:jvmTest',
      secondary: 'TimelineRowsTest',
      extraCommands: 1,
    });

    const verifyJob = describeJobRow(
      `pnpm verify packages/timeline/src/toolTitle.ts apps/web/src/app/session/transcriptRows.ts apps/web/src/app/session/Timeline.tsx`,
      `pnpm verify packages/timeline/src/toolTitle.ts apps/web/src/app/session/transcriptRows.ts apps/web/src/app/session/Timeline.tsx`,
      ROOT,
    );
    expect(verifyJob).toMatchObject({
      icon: 'execute',
      verb: 'Run',
      primary: 'pnpm verify',
      secondary: 'packages/timeline/src/toolTitle.ts',
      extraFiles: 2,
    });
  });

  it('handles quoted operators, multiline scripts, option flags, and non-MCP dot titles', () => {
    const sqlGt = describeToolRow({
      kind: 'execute',
      rawInput: { command: 'sqlite3 workbench.db "SELECT id FROM sessions WHERE id > 5"' },
    }, 'Tool', ROOT);
    expect(sqlGt).toMatchObject({ verb: 'Run', prefix: 'sqlite3', primary: 'workbench.db', primaryKind: 'path' });

    const rgArrow = describeToolRow({
      kind: 'execute',
      rawInput: { command: "rg 'a -> b' apps/web/src/app/session/Timeline.tsx" },
    }, 'Tool', ROOT);
    expect(rgArrow).toMatchObject({ verb: 'Search', primary: 'a -> b', secondary: 'Timeline.tsx' });

    const multilinePy = describeToolRow({
      kind: 'execute',
      rawInput: { command: 'python3 -c "\n# Inspect session timeline\nprint(1 << 2)\n"' },
    }, 'Tool', ROOT);
    expect(multilinePy).toMatchObject({ verb: 'Run', prefix: 'python3', primary: 'Inspect session timeline', primaryKind: 'prose' });

    const ghPost = describeToolRow({
      kind: 'execute',
      rawInput: { command: 'gh api -X POST repos/riffable/riffet/pulls/42/comments --jq ".id"' },
    }, 'Tool', ROOT);
    expect(ghPost).toMatchObject({ verb: 'Run', primary: 'gh api', secondary: 'pulls/42/comments', mergeKey: 'gh-api:pulls/…/comments' });

    const rgFiles = describeToolRow({
      kind: 'execute',
      rawInput: { command: "rg --files -g '*.ts' apps/server/src/backends/claude" },
    }, 'Tool', ROOT);
    expect(rgFiles).toMatchObject({ verb: 'List', primary: 'backends/claude', primaryKind: 'code' });

    const planWithDot = describeToolRow({
      kind: 'plan',
      title: 'Phase 1 · Design',
    }, 'Tool', ROOT);
    expect(planWithDot).toMatchObject({ icon: 'plan', verb: 'Plan', primary: 'Phase 1 · Design' });
  });
});

describe('stripRoot', () => {
  const memberRoot = '/home/alice/.local/share/riffet/team/d7581bcf-034b-45f2-bcbf-e0da28f6abf3';

  it('strips project roots only at path token boundaries without corrupting symlink-prefixed or sibling paths', () => {
    expect(stripRoot(`${memberRoot}/files/bench/cases.json`, memberRoot)).toBe('files/bench/cases.json');
    expect(stripRoot(memberRoot, memberRoot)).toBe('.');
    expect(stripRoot(`${memberRoot}/`, memberRoot)).toBe('.');
    expect(stripRoot(`cd ${memberRoot}/ && ls`, memberRoot)).toBe('cd . && ls');
    expect(stripRoot(`rg foo '${memberRoot}/src/[id]/page.tsx'`, memberRoot)).toBe("rg foo 'src/[id]/page.tsx'");
    expect(stripRoot(`--cwd=${memberRoot}`, memberRoot)).toBe('--cwd=.');

    // Canonical path with a symlink target prefix (e.g. /home/alice -> /data00/home/alice) must stay intact.
    const canonicalPath = `/data00${memberRoot}/files/bench/cases.json`;
    expect(stripRoot(canonicalPath, memberRoot)).toBe(canonicalPath);

    // Sibling directories sharing the root prefix and file:// URIs must stay intact.
    expect(stripRoot(`${memberRoot}-other/files/cases.json`, memberRoot)).toBe(`${memberRoot}-other/files/cases.json`);
    expect(stripRoot(`file://${memberRoot}/files/cases.json`, memberRoot)).toBe(`file://${memberRoot}/files/cases.json`);

    // macOS /private aliases still strip cleanly.
    expect(stripRoot('/private/var/folders/x/a.ts', '/var/folders/x')).toBe('a.ts');
    expect(stripRoot('/var/folders/x/a.ts', '/private/var/folders/x')).toBe('a.ts');
    expect(stripRoot('/a/b', '/')).toBe('/a/b');
  });
});

describe('shell leading prologue', () => {
  it('does not let a repeated bootstrap prefix become the headline or chain count', () => {
    const command = `export RUN5=/tmp/riffet-a7; export ANDROID_HOME=/home/u/Android/Sdk; [ ! -f $RUN5/env ] || source $RUN5/env; tail -7 "$RUN5/claude.log"|cut -c1-260; date; head -9 scripts/probe.ts; ls "$RUN5"/frame-*.png|wc -l`;
    const p = describeToolRow({ kind: 'execute', toolName: 'Command', title: command, rawInput: { command } }, 'Tool', ROOT);
    expect(p).toMatchObject({ verb: 'Read', primary: '$RUN5/claude.log', extraCommands: 3 });
  });

  it('strips setup by shell role, independent of file names, variables or guard spelling', () => {
    // `[[ … ]]` guard + dot-source of an arbitrary script: no `env`/`RUN5` token.
    const bracketed = describeToolRow(
      { kind: 'execute', rawInput: { command: `[[ -f /etc/app/config ]] && . /etc/app/config; systemctl restart app` } },
      'Tool',
      ROOT,
    );
    expect(bracketed).toMatchObject({ verb: 'Run', primary: 'systemctl restart app' });

    // Bare assignment + unconditional source of a non-env bootstrap script.
    const assigned = describeToolRow(
      { kind: 'execute', rawInput: { command: `BOOTSTRAP=1; source scripts/init-dev.sh; rg foo src` } },
      'Tool',
      ROOT,
    );
    expect(assigned).toMatchObject({ verb: 'Search', primary: 'foo' });

    // Directory/option setup builtins.
    const builtins = describeToolRow(
      { kind: 'execute', rawInput: { command: `pushd /opt/app; shopt -s nullglob; ./build.sh` } },
      'Tool',
      ROOT,
    );
    expect(builtins.primary).toBe('./build.sh');
  });

  it('reveals the single real command after a guard with one action', () => {
    const guard = `[ ! -f $RUN5/env ] || source $RUN5/env`;
    const p = describeToolRow({ kind: 'execute', rawInput: { command: `${guard}; ls -lh "$RUN5/game.apk"` } }, 'Tool', ROOT);
    expect(p).toMatchObject({ verb: 'List', primary: 'game.apk' });
    expect(p.extraCommands).toBeUndefined();

    const dotForm = describeToolRow({ kind: 'execute', rawInput: { command: `test -f "$X/env" || . "$X/env"; adb devices` } }, 'Tool', ROOT);
    expect(dotForm).toMatchObject({ verb: 'Run', primary: 'adb devices' });
  });

  it('drops an if/then/fi block whose body is only setup, for any sourced file', () => {
    const p = describeToolRow(
      { kind: 'execute', rawInput: { command: `if [ ! -f cfg.sh ]; then source cfg.sh; fi; tail -5 x.log` } },
      'Tool',
      ROOT,
    );
    expect(p).toMatchObject({ verb: 'Read', primary: 'x.log' });
    expect(p.extraCommands).toBeUndefined();
  });

  it('does not strip an if block whose body carries real work', () => {
    const p = describeToolRow(
      { kind: 'execute', rawInput: { command: `if [ -f migrate ]; then ./migrate.sh; fi; git status` } },
      'Tool',
      ROOT,
    );
    expect(p.primary.startsWith('if [ -f migrate ]')).toBe(true);
  });

  it('drops an unconditional leading source and umask setup', () => {
    const p = describeToolRow(
      { kind: 'execute', rawInput: { command: `export RUN5=/tmp/riffet-a7; source "$RUN5/env"; umask 077; mkdir -p "$RUN5/work"; cat > start.mjs <<'EOT'\nbody\nEOT` } },
      'Tool',
      ROOT,
    );
    expect(p.primary).toBe('mkdir -p "$RUN5/work"');
    expect(p.extraCommands).toBe(1);
  });

  it('skips an all-prologue headline to the first real later line', () => {
    const command = `export RUN5=/tmp/riffet-a7; export ANDROID_HOME=/home/u/Android/Sdk; [ ! -f $RUN5/env ] || source $RUN5/env; set -e\nexport DEST="$PWD/out"\numask 077; mkdir -p "$DEST"\ncd "$RUN5"`;
    const p = describeToolRow({ kind: 'execute', rawInput: { command } }, 'Tool', ROOT);
    expect(p).toMatchObject({ verb: 'Run', primary: 'mkdir -p "$DEST"' });
  });

  it('falls back to the raw line when the whole call is only a guard', () => {
    const onlyGuard = describeToolRow({ kind: 'execute', rawInput: { command: `[ ! -f /tmp/x ]` } }, 'Tool', ROOT);
    expect(onlyGuard.primary).toBe('[ ! -f /tmp/x ]');

    const guardAndSilent = describeToolRow({ kind: 'execute', rawInput: { command: `[ ! -f /tmp/x ] && echo missing` } }, 'Tool', ROOT);
    expect(guardAndSilent.primary).toBe('[ ! -f /tmp/x ] && echo missing');
  });
});

describe('shell heredoc', () => {
  it('names the file a cat heredoc writes instead of the delimiter marker', () => {
    const p = describeToolRow(
      { kind: 'execute', rawInput: { command: `cat > "$D/form" <<'EOF'\nda dump\nEOF` } },
      'Tool',
      ROOT,
    );
    expect(p).toMatchObject({ icon: 'edit', verb: 'Write', primary: '$D/form', primaryKind: 'path' });
    expect(p.mergeKey).toBe('write:$D/form');
  });

  it('handles any delimiter spelling and spacing', () => {
    for (const command of [
      `cat > $D/relay.mjs <<JS\ncode\nJS`,
      `cat >> "$D/log" <<-EOT\nline\nEOT`,
      `cat > f.txt << "EOF"\nbody\nEOF`,
    ]) {
      const p = describeToolRow({ kind: 'execute', rawInput: { command } }, 'Tool', ROOT);
      expect(p.verb).toBe('Write');
      expect(p.primary).not.toMatch(/^<</);
    }
    expect(describeToolRow({ kind: 'execute', rawInput: { command: `cat > $D/relay.mjs <<JS\nc\nJS` } }, 'Tool', ROOT).primary).toBe('$D/relay.mjs');
    expect(describeToolRow({ kind: 'execute', rawInput: { command: `cat >> "$D/log" <<-EOT\nl\nEOT` } }, 'Tool', ROOT).primary).toBe('$D/log');
  });

  it('uses the positional file for tee heredoc writes', () => {
    const p = describeToolRow(
      { kind: 'execute', rawInput: { command: `tee "$D/relay.mjs" <<'JS'\ncode\nJS` } },
      'Tool',
      ROOT,
    );
    expect(p).toMatchObject({ icon: 'edit', verb: 'Write', primary: '$D/relay.mjs' });
  });

  it('does not label a marker-only cat heredoc as Read <<DELIM', () => {
    const p = describeToolRow({ kind: 'execute', rawInput: { command: `cat <<'EOF'\nhello\nEOF` } }, 'Tool', ROOT);
    expect(p).toMatchObject({ verb: 'Run', primary: 'cat' });
    expect(p.primary).not.toContain('EOF');
  });

  it('joins a heredoc introducer split across lines by a trailing redirect operator', () => {
    const command = `export D=/tmp/x; [ ! -f $D/env ] || source $D/env; cat >\n"$D/form" <<'EOF'\nbody\nEOF`;
    const p = describeToolRow({ kind: 'execute', rawInput: { command } }, 'Tool', ROOT);
    expect(p).toMatchObject({ verb: 'Write', primary: '$D/form' });
  });

  it('keeps interpreter heredocs on the inline-script path', () => {
    const p = describeToolRow(
      { kind: 'execute', rawInput: { command: `python3 - <<'PY'\n# Verify the build\nprint(1)\nPY` } },
      'Tool',
      ROOT,
    );
    expect(p).toMatchObject({ verb: 'Run', prefix: 'python3', primary: 'Verify the build' });
  });
});

describe('shell primary selection skips filler', () => {
  it('leads with the inspected file rather than a leading date marker', () => {
    const p = describeToolRow(
      { kind: 'execute', rawInput: { command: `date;cat "$D/ilog3";tail -8 "$D/verify";git status -sb` } },
      'Tool',
      ROOT,
    );
    expect(p).toMatchObject({ verb: 'Read', primary: '$D/ilog3' });
  });

  it('skips a bare unknown helper when a concrete action follows', () => {
    const p = describeToolRow(
      { kind: 'execute', rawInput: { command: `set -e;own;send12 quit;sleep 1;mv "$D/v" "$D/vC"` } },
      'Tool',
      ROOT,
    );
    expect(p.primary).toBe('send12 quit');
  });

  it('skips a guard exit branch and assignments to reach the real command', () => {
    const p = describeToolRow(
      { kind: 'execute', rawInput: { command: `test -s "$D/server" || exit 1;node "$D/relay.mjs" 2>"$D/err"` } },
      'Tool',
      ROOT,
    );
    expect(p).toMatchObject({ verb: 'Run', prefix: 'node', primary: '$D/relay.mjs' });
  });

  it('keeps a lone marker and a path-like bare invocation', () => {
    expect(describeToolRow({ kind: 'execute', rawInput: { command: 'date' } }, 'Tool', ROOT).primary).toBe('date');
    expect(describeToolRow({ kind: 'execute', rawInput: { command: 'pushd /opt; ./build.sh' } }, 'Tool', ROOT).primary).toBe('./build.sh');
  });
});

describe('run common prologue', () => {
  const prefix = `export D=/tmp/x; [ ! -f $D/env ] || source $D/env; `;
  const commands = [
    prefix + 'date; cat $D/a',
    prefix + 'date; tail $D/b',
    prefix + 'git status',
  ];

  it('counts the shared leading segments', () => {
    expect(runCommonPrologueSegmentCount(commands, undefined)).toBeGreaterThanOrEqual(3);
    expect(runCommonPrologueSegmentCount(['only one command'], undefined)).toBe(0);
  });

  it('lets describeToolRow skip the shared prefix to reach the action', () => {
    const skip = runCommonPrologueSegmentCount(commands, undefined);
    const p = describeToolRow({ kind: 'execute', rawInput: { command: commands[0] } }, 'Tool', undefined, { skipLeadingSegments: skip });
    expect(p).toMatchObject({ verb: 'Read', primary: '$D/a' });
  });
});

describe('shell parser false-positive regressions (corpus audit)', () => {
  const row = (command: string) => describeToolRow({ kind: 'execute', toolName: 'Command', rawInput: { command } }, 'Tool', ROOT);

  it('does not title a bare group opener/closer as ( or {', () => {
    const p = row('(\n  cd /tmp/x\n  node scripts/check.mjs\n)\ngit commit -m x');
    expect(p.primary).toContain('check.mjs');
    expect(p.primary).not.toBe('(');
    const b = row('{\n  "$IOS_CLI" recover --name a\n} > "$DH/logs/r.log" 2>&1');
    expect(b.primary).toContain('recover');
    expect(b.primary).not.toBe('{');
  });

  it('skips a multi-line marker line to reach the later action', () => {
    expect(row('sleep 2\nadb -s 10.0.0.1:45893 shell input tap 663 2082').primary).toContain('input tap');
    const tsx = row('date +%H:%M:%S\npnpm exec tsx /tmp/eff.ts');
    expect(`${tsx.primary} ${tsx.secondary ?? ''}`).toContain('eff.ts');
  });

  it('consumes values of value-taking search flags', () => {
    expect(row('rg --color never -n "expired" src/Kt.kt')).toMatchObject({ verb: 'Search', primary: 'expired' });
    expect(row("rg -n --max-columns 240 'a|b' apps/x")).toMatchObject({ verb: 'Search', primary: 'a|b' });
  });

  it('does not turn command-substitution args into comma-split fake files', () => {
    const a = row("sed -n '108,144p' $(find apps/mobile/shared/src -name HtmlPreview.android.kt)");
    expect(a.verb).toBe('Run');
    expect(a.primary).not.toContain('$(find,');
    const b = row('head -15 $(find apps/mobile -name ConversationComposer.swift)');
    expect(b.verb).toBe('Run');
  });

  it('strips balanced substitution assignments without leaking interior fragments', () => {
    expect(row('FOO=$(echo hi) npm test')).toMatchObject({ verb: 'Run', primary: 'npm test' });
    expect(row('SHA=$(git rev-parse HEAD) make release').primary).toBe('make release');
    expect(row('A=$(echo 1) B=$(echo 2) npm test').primary).toBe('npm test');
  });

  it('names the stdout heredoc target, not an FD stderr redirect or /dev/null', () => {
    expect(row("cat 2>/dev/null > f <<'EOF'\nbody\nEOF")).toMatchObject({ verb: 'Write', primary: 'f' });
    expect(row("cat 2>err.log > out.txt <<'EOF'\nx\nEOF")).toMatchObject({ verb: 'Write', primary: 'out.txt' });
    expect(row("cat 2>/dev/null <<'EOF'\nx\nEOF")).toMatchObject({ verb: 'Run', primary: 'cat' });
  });

  it('matches nested if depth so the title is not a stray fi', () => {
    const p = row('if [ -f a ]; then if [ -f b ]; then source b; fi; source a; fi');
    expect(p.primary).not.toBe('fi');
    expect(p.primary).toContain('if');
  });

  it('keeps real bare build tools, backslash heredocs and input redirects', () => {
    expect(row('date; make').primary).toBe('make');
    expect(row("cat > f <<\\EOF\nx\nEOF")).toMatchObject({ verb: 'Write', primary: 'f' });
    expect(row('cat < /etc/hosts')).toMatchObject({ verb: 'Read', primary: '/etc/hosts' });
  });
});

describe('Riffet phone/device MCP tools', () => {
  it('formats screen observations and distinguishes screenshots from tree reads', () => {
    expect(describeToolRow({ toolName: 'mcp__riffet__device_observe', rawInput: {} }, 'Tool', ROOT))
      .toMatchObject({ icon: 'read', verb: 'Read', prefix: 'phone', primary: 'screen', mergeKey: 'mcp:device_observe:tree' });
    expect(describeToolRow({ toolName: 'mcp__riffet__device_observe', rawInput: { since: 'snap-1' } }, 'Tool', ROOT))
      .toMatchObject({ icon: 'read', verb: 'Read', prefix: 'phone', primary: 'screen diff', mergeKey: 'mcp:device_observe:tree' });
    expect(describeToolRow({ toolName: 'mcp__riffet__device_observe', rawInput: { includeScreenshot: true, annotateRefs: true } }, 'Tool', ROOT))
      .toMatchObject({ icon: 'image', verb: 'Image', prefix: 'phone', primary: 'screenshot', secondary: 'annotated', mergeKey: 'mcp:device_observe:shot' });
  });

  it('summarizes device_act steps without echoing input text and merges repeated single-step actions', () => {
    const scroll = describeToolRow(
      { toolName: 'mcp__riffet__device_act', rawInput: { steps: [{ action: 'scroll', direction: 'down', ref: '@e4' }] } },
      'Tool',
      ROOT,
    );
    expect(scroll).toMatchObject({ icon: 'execute', verb: 'Run', prefix: 'phone', primary: 'scroll down', mergeKey: 'mcp:device_act:scroll down' });

    const batch = describeToolRow(
      {
        toolName: 'mcp__riffet__device_act',
        rawInput: {
          steps: [
            { action: 'tap', ref: '@e1' },
            { action: 'type_when', target: { resourceId: 'q' }, text: 'secret text' },
            { action: 'wait_for', target: { label: 'OK' } },
            { action: 'tap_when', target: { label: 'OK' } },
          ],
        },
      },
      'Tool',
      ROOT,
    );
    expect(batch).toMatchObject({ icon: 'execute', verb: 'Run', prefix: 'phone', primary: 'tap · type · wait', extraCommands: 1 });
    expect(batch.primary).not.toContain('secret');
    expect(batch.mergeKey).toBeUndefined();
  });

  it('formats app launch, app listing, authorization, and help calls', () => {
    expect(describeToolRow({ toolName: 'mcp__riffet__device_launch_app', rawInput: { package: 'com.android.settings', observe: true } }, 'Tool', ROOT))
      .toMatchObject({ icon: 'execute', verb: 'Run', prefix: 'phone', primary: 'com.android.settings', secondary: 'open · observe' });
    expect(describeToolRow({ toolName: 'mcp__riffet__device_list_apps', rawInput: { query: 'map' } }, 'Tool', ROOT))
      .toMatchObject({ icon: 'search', verb: 'List', prefix: 'phone', primary: 'map', mergeKey: 'mcp:device_list_apps:map' });
    expect(describeToolRow({ toolName: 'mcp__riffet__device_authorize', rawInput: { app: 'com.tencent.mm', action: 'send', summary: 'Send reply' } }, 'Tool', ROOT))
      .toMatchObject({ icon: 'question', verb: 'Ask', prefix: 'phone', primary: 'Send reply', secondary: 'com.tencent.mm' });
    expect(describeToolRow({ toolName: 'mcp__riffet__device_help', rawInput: { topic: 'steps' } }, 'Tool', ROOT))
      .toMatchObject({ icon: 'read', verb: 'Read', prefix: 'phone', primary: 'help · steps', mergeKey: 'mcp:device_help:steps' });
  });
});
