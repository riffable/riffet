import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { promisify } from 'node:util';
import { createApp } from '../apps/server/src/app.js';
import {
  CLAUDE_CODE_PASTE_PLACEHOLDER_PATTERN, claudeAgentRows, claudeBackgroundScreen, claudeComposerText,
  claudeTasksEntryFocused, claudeTasksEntryShown, claudeViewsSubagent,
} from '../apps/server/src/adapters/cli/claude-code.js';
import { applyIsolatedProcessEnv, assertIsolatedPath } from './cli-compat/sandbox.js';
import { currentTurnToolResults, MockLlmHub, replyDisconnect, replyError, replyText, replyToolCall, routeByTag, sleep } from './cli-compat/mock-llm/index.js';
import { sampleSurface, surfaceRedactor, writeSurfaceRecording, type SurfaceCapture } from './record-claude-frame-io.js';
import type { RecordedSurfaceInput } from '../apps/server/src/backends/claude/fixtures/surface-recording.js';
import { parseClaudeScreenQuestion } from '../apps/server/src/backends/claude/screen-dialog.js';

const exec = promisify(execFile);
const MODEL = 'claude-sonnet-4-6';
const KEY = 'fixture-mock-key';
const LONG_TOOL = 'printf "tool started\\n"; sleep 40';
const STREAM_TEXT = Array.from({ length: 10 }, (_, i) =>
  `Sample paragraph ${i + 1}. Each paragraph has enough words to demonstrate incremental output in the terminal.`).join('\n\n');
const SPINNER = /^[·✢✳✶✻✽]\s+[^\n]+…/m;
const GROUPS = ['composer', 'wrap', 'hardware', 'spinner', 'stream', 'settle', 'interrupt', 'shell', 'agent', 'permission', 'question', '429', '500', 'disconnect',
  'transition-shell', 'transition-shells', 'transition-list-stop', 'transition-list-stop-two', 'transition-footer',
  'transition-agent', 'transition-agent-composer', 'transition-question', 'transition-question-up', 'transition-free-text'] as const;
type Group = typeof GROUPS[number];

/** Use the real renderer and terminal control stream with synthetic inputs and a loopback model. */
export async function recordMockClaudeFrames(out: string, version: string, cli: string, groups: readonly string[]): Promise<number> {
  if (groups.some(name => !GROUPS.some(group => name === group))) throw new Error(`Available recording groups: ${GROUPS.join(', ')}`);
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'riffet-claude-frames-')));
  assertIsolatedPath(directory);
  const projectDir = join(directory, 'project');
  const configDir = join(directory, 'claude');
  const mock = new MockLlmHub({ strict: false });
  const restoreEnv = applyIsolatedProcessEnv({ RIFFET_PORT: undefined, TMUX: undefined, TMUX_PANE: undefined,
    NO_COLOR: undefined, ANTHROPIC_CUSTOM_HEADERS: undefined });
  const redact = surfaceRedactor(directory, projectDir, [KEY, MODEL]);
  let services: Awaited<ReturnType<typeof createApp>> | undefined;
  let cleaning: Promise<void> | undefined;
  function cleanup() {
    return cleaning ??= (async () => {
      if (services) {
        const socketDir = services.terminal.socketDir;
        try { await services.app.close(); }
        finally {
          if (!socketDir.startsWith(directory + sep)) await rm(socketDir, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    })().finally(async () => {
      try { await mock.close(); }
      finally { restoreEnv(); await rm(directory, { recursive: true, force: true }); }
    });
  }
  const interrupt = () => { void cleanup().finally(() => process.exit(130)); };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);

  try {
    await mkdir(projectDir);
    await writeFile(join(projectDir, 'README.md'), '# Sample project\n');
    await mkdir(configDir);
    await writeFile(join(configDir, '.claude.json'), JSON.stringify({
      hasCompletedOnboarding: true,
      numStartups: 1,
      projects: { [projectDir]: { hasTrustDialogAccepted: true, allowedTools: [] } },
      customApiKeyResponses: { approved: [KEY], rejected: [] },
    }));
    await writeFile(join(configDir, 'settings.json'), JSON.stringify({ skipDangerousModePermissionPrompt: true }));
    await mock.start();
    mock.addRoute(routeByTag('fixture-spinner', () => replyText('The sample is complete.', { delayMs: 2300 })));
    mock.addRoute(routeByTag('fixture-stream', () => replyText(STREAM_TEXT.split('\n\n').slice(0, 4).join('\n\n'),
      { chunkSize: 22, chunkDelayMs: 215 })));
    mock.addRoute(routeByTag('fixture-settle', () => replyText(STREAM_TEXT.split('\n\n')[0]!)));
    mock.addRoute({ id: 'fixture-replacement', priority: 100,
      match: req => req.stream && req.messages.some(message => message.role === 'user' && message.text.includes('fixture-replacement')),
      handle: () => replyText('Replacement answer complete.', { delayMs: 1300 }) });
    for (const [tag, call] of [
      ['tool', { name: 'Bash', arguments: { command: LONG_TOOL, description: 'Run the long sample' } }],
      ['shell', { name: 'Bash', arguments: { command: LONG_TOOL, description: 'Run the background sample', run_in_background: true } }],
      ['agent', { name: 'Agent', arguments: { description: 'Run a sample helper', prompt: 'fixture-helper', run_in_background: true } }],
      ['permission', { name: 'Bash', arguments: { command: 'touch approved.txt', description: 'Create a sample file' } }],
      ['question', { name: 'AskUserQuestion', arguments: { questions: [{ question: 'Which letter should we use?', header: 'Letter', multiSelect: false, options: [
        { label: 'Alpha', description: 'The first letter' }, { label: 'Beta', description: 'The second letter' },
      ] }] } }],
    ] as const) {
      mock.addRoute(routeByTag(`fixture-${tag}`, req => {
        if (currentTurnToolResults(req).length) return replyText('The sample is complete.');
        return replyToolCall({ ...call, id: `toolu_fixture_${tag}` });
      }));
    }
    mock.addRoute(routeByTag('fixture-helper', () => replyText('Helper answer complete.', { delayMs: 35_000 }), { priority: 1 }));
    mock.addRoute(routeByTag('fixture-two-shells', req => {
      const count = currentTurnToolResults(req).length;
      if (count >= 2) return replyText('Two sample shells are running.');
      return replyToolCall({ name: 'Bash', id: `toolu_fixture_shell_${count}`, arguments: {
        command: `printf "sample shell ${count + 1}\\n"; sleep 40`, description: `Run sample shell ${count + 1}`, run_in_background: true,
      } });
    }));
    mock.addRoute(routeByTag('fixture-429', () => replyError(429, 'Fixture rate limit', { retryAfterMs: 100 })));
    mock.addRoute(routeByTag('fixture-500', () => replyError(500, 'Fixture internal server error')));
    mock.addRoute(routeByTag('fixture-disconnect', () => replyDisconnect(STREAM_TEXT, 3, { chunkSize: 35, chunkDelayMs: 300 })));

    services = await createApp({ stateDir: join(directory, 'state'), auth: false, plugins: [], sweepHostMux: false });
    await services.app.listen({ host: '127.0.0.1', port: 0 });
    const { store, terminal } = services;
    const project = store.createProject(projectDir, 'Fixture');
    console.error(`Isolated recorder listening on ${(services.app.server.address() as { port: number }).port}; mux ${terminal.socketDir}`);
    let skipped = 0;

    type Pane = { key: (...keys: string[]) => Promise<void>; paste: (value: string, submit?: boolean) => Promise<void>;
      wait: (label: string, test: (text: string, capture: SurfaceCapture) => boolean, timeout?: number) => Promise<SurfaceCapture>;
      series: (first: SurfaceCapture, count: number, interval: number) => Promise<SurfaceCapture[]> };
    const screen = ({ frame }: SurfaceCapture) => Array.from({ length: frame.rows }, (_, y) => frame.grid.rowText(y) ?? '').join('\n');
    const save = async (scenario: string, ...captures: SurfaceCapture[]) => {
      await writeSurfaceRecording(out, version, scenario, captures, redact);
      console.log(`${scenario}: ${captures.length} frame(s)`);
    };
    async function run(name: Group, scenario: (pane: Pane) => Promise<void>, permissionMode = 'bypassPermissions', cols = 100): Promise<void> {
      if (groups.length && !groups.includes(name)) return;
      let id: string | undefined;
      try {
        ({ id } = await terminal.create(project, { kind: 'login', cols, rows: 40,
          appearance: { foreground: '#eeeeee', background: '#181818' }, launchSpec: {
            cwd: projectDir, command: cli,
            args: ['--model', MODEL, '--permission-mode', permissionMode, '--strict-mcp-config',
              ...(['stream', 'settle'].includes(name) ? ['--settings', '{"showTurnDuration":false}'] : [])],
            env: { CLAUDE_CONFIG_DIR: configDir, ANTHROPIC_BASE_URL: mock.url,
              CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_MAX_RETRIES: '0',
              CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1', CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '1',
              ...(name === 'hardware' ? { CLAUDE_CODE_NATIVE_CURSOR: '1' } : {}),
              NO_PROXY: '127.0.0.1,localhost' },
            secretEnv: { ANTHROPIC_API_KEY: KEY },
          } }));
        const read = () => sampleSurface(terminal, id!);
        const pane: Pane = {
          key: (...keys) => terminal.sendKeys(id!, keys),
          paste: (value, submit = false) => terminal.paste(id!, value, submit),
          async wait(label, test, timeout = 10_000) {
            const until = performance.now() + timeout;
            let last: SurfaceCapture | undefined;
            do {
              const captured = await read();
              if (captured) {
                last = captured;
                if (test(screen(captured), captured)) return captured;
              }
              await sleep(80);
            } while (performance.now() < until);
            const diagnostic = last ? redact(last.rawLines).join('\n').replace(/\x1b\[[\d;:]*m/g, '').split('\n').filter(line => line.trim()).slice(-9).join('\n') : 'pane unavailable';
            throw new Error(`${label}: timed out\n${diagnostic}`);
          },
          async series(first, count, interval) {
            const captures = [first];
            while (captures.length < count) {
              await sleep(interval);
              const next = await read();
              if (!next) throw new Error('Pane became unavailable during frame sequence');
              captures.push(next);
            }
            return captures;
          },
        };
        await pane.wait('startup composer', value => claudeComposerText(value) !== undefined, 15_000);
        await scenario(pane);
      } catch (error) {
        skipped++;
        console.error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        if (id) await terminal.stop(id);
      }
    }
    const composer = (text: string) => claudeComposerText(text);
    const idle = (text: string) => composer(text) !== undefined && !SPINNER.test(text);
    const vacant = (text: string) => idle(text) && (composer(text) === '' || /^Try"/.test(composer(text) ?? ''));
    type Input = { key: string } | { paste: string };
    type Expected = Parameters<Pane['wait']>[1];
    const tasksFocused: Expected = (_text, { rawLines }) => claudeTasksEntryFocused(rawLines.join('\n'));
    const selected = (name: string): Expected => text => claudeAgentRows(text).some(row => row.selected && row.name === name);
    const background = (kind: string): Expected => text => claudeBackgroundScreen(text)?.kind === kind;
    const questionFocus = (label: string): Expected => text => {
      const question = parseClaudeScreenQuestion(text);
      return question !== undefined && [...question.options.map(option => option.label), 'Type something.', 'Chat about this'][question.focus] === label;
    };
    const transition = (pane: Pane, scenario: string, initial: SurfaceCapture) => {
      const frames = [initial];
      const inputs: RecordedSurfaceInput[] = [];
      return {
        async step(input: Input, expected: Expected) {
          inputs.push({ after: frames.length, ...input });
          if ('key' in input) await pane.key(input.key);
          else await pane.paste(input.paste);
          await pane.wait(`${scenario} step ${inputs.length} after ${'key' in input ? input.key : 'paste'}`, (text, capture) => {
            frames.push(capture);
            const previous = frames[inputs.at(-1)!.after - 1]!.frame;
            return (previous.outputRevision === undefined || capture.frame.outputRevision !== previous.outputRevision)
              && expected(text, capture) && (capture.frame.quietMs ?? 0) >= 80;
          }, 3000);
        },
        async save() {
          await writeSurfaceRecording(out, version, scenario, frames, redact, inputs);
          console.log(`${scenario}: ${inputs.length} inputs, ${frames.length} frames`);
        },
      };
    };
    await run('transition-shell', async pane => {
      await pane.paste('fixture-shell', true);
      const recording = transition(pane, 'stop-shell', await pane.wait('idle with background shell', text => idle(text) && claudeTasksEntryShown(text)));
      await recording.step({ key: 'Down' }, tasksFocused);
      await recording.step({ key: 'Enter' }, background('task'));
      await recording.step({ key: 'Left' }, background('list'));
      await recording.step({ key: 'Enter' }, background('task'));
      await recording.step({ key: 'x' }, background('empty'));
      await recording.step({ key: 'Escape' }, vacant);
      await recording.save();
    });
    await run('transition-shells', async pane => {
      await pane.paste('fixture-two-shells', true);
      const recording = transition(pane, 'stop-two-shells', await pane.wait('idle with two shells',
        text => idle(text) && text.includes('Two sample shells are running.') && /· 2 shells\b/.test(text)));
      await recording.step({ key: 'Down' }, tasksFocused);
      await recording.step({ key: 'Enter' }, background('list'));
      await recording.step({ key: 'Enter' }, background('task'));
      await recording.step({ key: 'x' }, background('list'));
      await recording.step({ key: 'Enter' }, background('task'));
      await recording.step({ key: 'x' }, background('empty'));
      await recording.step({ key: 'Escape' }, vacant);
      await recording.save();
    });
    await run('transition-list-stop', async pane => {
      await pane.paste('fixture-shell', true);
      const recording = transition(pane, 'stop-shell-from-list', await pane.wait('idle with background shell', text => idle(text) && claudeTasksEntryShown(text)));
      await recording.step({ key: 'Down' }, tasksFocused);
      await recording.step({ key: 'Enter' }, background('task'));
      await recording.step({ key: 'Left' }, background('list'));
      await recording.step({ key: 'x' }, background('empty'));
      await recording.step({ key: 'Escape' }, vacant);
      await recording.save();
    });
    await run('transition-list-stop-two', async pane => {
      await pane.paste('fixture-two-shells', true);
      const recording = transition(pane, 'stop-two-shells-from-list', await pane.wait('idle with two shells',
        text => idle(text) && text.includes('Two sample shells are running.') && /· 2 shells\b/.test(text)));
      await recording.step({ key: 'Down' }, tasksFocused);
      await recording.step({ key: 'Enter' }, background('list'));
      await recording.step({ key: 'x' }, text => {
        const panel = claudeBackgroundScreen(text);
        return panel?.kind === 'list' && panel.active === 1;
      });
      await recording.step({ key: 'Escape' }, vacant);
      await recording.step({ key: 'Down' }, tasksFocused);
      await recording.step({ key: 'Enter' }, background('task'));
      await recording.step({ key: 'Left' }, background('list'));
      await recording.step({ key: 'x' }, background('empty'));
      await recording.step({ key: 'Escape' }, vacant);
      await recording.save();
    });
    await run('transition-footer', async pane => {
      await pane.paste('fixture-shell', true);
      await pane.wait('idle with background shell', text => idle(text) && claudeTasksEntryShown(text));
      await pane.key('Down');
      const recording = transition(pane, 'focus-from-tasks-entry', await pane.wait('focused tasks entry', tasksFocused));
      await recording.step({ key: 'Up' }, (text, capture) => vacant(text) && !tasksFocused(text, capture));
      await recording.save();
    });
    await run('transition-agent', async pane => {
      await pane.paste('fixture-agent', true);
      await pane.wait('agent available', text => idle(text) && claudeAgentRows(text).length >= 2);
      await pane.key('Down');
      await pane.wait('main row', selected('main'));
      await pane.key('Down');
      await pane.wait('helper row', selected('general-purpose'));
      await pane.key('Enter');
      const recording = transition(pane, 'focus-main', await pane.wait('helper view', claudeViewsSubagent));
      await recording.step({ key: 'Up' }, selected('main'));
      await recording.step({ key: 'Enter' }, (text, capture) => !claudeViewsSubagent(text) && selected('main')(text, capture));
      await recording.step({ key: 'Up' }, text => !claudeViewsSubagent(text) && !claudeAgentRows(text).some(row => row.selected) && vacant(text));
      await recording.save();
    });
    await run('transition-agent-composer', async pane => {
      await pane.paste('fixture-agent', true);
      await pane.wait('agent available', text => idle(text) && claudeAgentRows(text).length >= 2);
      await pane.key('Down');
      await pane.wait('main row', selected('main'));
      await pane.key('Down');
      await pane.wait('helper row', selected('general-purpose'));
      await pane.key('Enter');
      await pane.wait('helper view', claudeViewsSubagent);
      await pane.key('Up');
      await pane.wait('main row in helper view', selected('main'));
      await pane.key('Up');
      const recording = transition(pane, 'focus-from-subagent-composer', await pane.wait('helper composer', text =>
        claudeViewsSubagent(text) && !claudeAgentRows(text).some(row => row.selected)));
      await recording.step({ key: 'Down' }, selected('main'));
      await recording.step({ key: 'Enter' }, (text, capture) => !claudeViewsSubagent(text) && selected('main')(text, capture));
      await recording.step({ key: 'Up' }, text => !claudeViewsSubagent(text) && !claudeAgentRows(text).some(row => row.selected) && vacant(text));
      await recording.save();
    });
    for (const group of ['transition-question', 'transition-free-text'] as const) await run(group, async pane => {
      await pane.paste('fixture-question', true);
      const recording = transition(pane, group === 'transition-question' ? 'answer-choice' : 'answer-free-text',
        await pane.wait('question at Alpha', questionFocus('Alpha')));
      await recording.step({ key: 'Down' }, questionFocus('Beta'));
      if (group === 'transition-free-text') {
        await recording.step({ key: 'Down' }, questionFocus('Type something.'));
        await recording.step({ paste: 'Sample free answer' }, text => parseClaudeScreenQuestion(text)?.typed === 'Sample free answer');
      }
      await recording.step({ key: 'Enter' }, vacant);
      await recording.save();
    });
    await run('transition-question-up', async pane => {
      await pane.paste('fixture-question', true);
      await pane.wait('question at Alpha', questionFocus('Alpha'));
      await pane.key('Down');
      const recording = transition(pane, 'answer-choice-up', await pane.wait('question at Beta', questionFocus('Beta')));
      await recording.step({ key: 'Up' }, questionFocus('Alpha'));
      await recording.step({ key: 'Enter' }, vacant);
      await recording.save();
    });
    await run('composer', async pane => {
      await save('composer-suggestion', await pane.wait('idle suggestion', text => idle(text) && /^Try"/.test(composer(text) ?? '')));
      await pane.paste('sample single line');
      await save('composer-paste-single', await pane.wait('single-line draft', text => composer(text) === 'samplesingleline'));
      await pane.key('C-u');
      await pane.wait('cleared composer', vacant);
      await pane.paste('first line\nsecond line\nthird line\nfourth line\nfifth line');
      await save('composer-paste-multi', await pane.wait('folded paste chip', text => CLAUDE_CODE_PASTE_PLACEHOLDER_PATTERN.test(text)));
      await pane.key('C-u');
      await pane.wait('cleared paste chip', vacant);
      await pane.paste('fixture-composer', true);
      await save('composer-empty', await pane.wait('empty composer after answer', text => idle(text) && composer(text) === '' && /⏺ mock-ok/.test(text)));
    });
    for (const cols of [177, 202]) {
      await run('wrap', async pane => {
        // 173 editable columns on the narrower pane. The two spaces land on the break.
        await pane.paste('测试'.repeat(42) + ' Demo  终点');
        await save(`composer-wrap-spaces-${cols}`, await pane.wait('two spaces',
          (text, { frame }) => text.includes('终点') && (frame.quietMs ?? 0) >= 80));
      }, undefined, cols);
    }
    await run('wrap', async pane => {
      await pane.paste('send\nme');
      await save('composer-explicit-newline', await pane.wait('explicit newline',
        (text, { frame }) => composer(text) === 'sendme' && (frame.quietMs ?? 0) >= 80));
    });
    await run('hardware', async pane => {
      await save('composer-hardware-cursor', await pane.wait('visible hardware cursor',
        (text, { frame }) => vacant(text) && frame.cursorVisible));
    });
    await run('spinner', async pane => {
      await pane.paste('fixture-spinner', true);
      const first = await pane.wait('spinner', text => SPINNER.test(text));
      const frames = await pane.series(first, 3, 250);
      if (!frames.every(frame => SPINNER.test(screen(frame)))) throw new Error('Spinner stopped before the sequence finished');
      await save('spinner', ...frames);
    });
    await run('stream', async pane => {
      await pane.paste('fixture-stream', true);
      const streaming = (text: string) => idle(text) && /esc to interrupt/i.test(text);
      const first = await pane.wait('stream without spinner', (text, { frame }) =>
        streaming(text) && /⏺ Sample paragraph 1/.test(text) && frame.coverage === 'continuous');
      const frames = [first];
      while (frames.length < 3) {
        const previous = screen(frames.at(-1)!);
        frames.push(await pane.wait('growth without spinner', (text, { frame }) => streaming(text)
          && text !== previous && frame.coverage === 'continuous', 3000));
      }
      await save('stream', ...frames);
      const lastStream = await pane.wait('streaming fourth paragraph', (text, { frame }) =>
        streaming(text) && text.includes('Sample paragraph 4') && frame.coverage === 'continuous');
      const finished = await pane.wait('stream completed', (text, { frame }) =>
        idle(text) && !streaming(text) && text.includes('Sample paragraph 4') && frame.coverage === 'continuous');
      await save('stream-finish', lastStream, ...await pane.series(finished, 3, 1200));
    });
    await run('settle', async pane => {
      await pane.paste('fixture-settle', true);
      const first = await pane.wait('wrapped answer', text => idle(text) && text.includes('incremental output') && /^  terminal\./m.test(text));
      await save('wrapped-answer-settle', ...await pane.series(first, 3, 1200));
    });
    await run('interrupt', async pane => {
      await pane.paste('fixture-tool', true);
      const running = await pane.wait('foreground tool', text => SPINNER.test(text)
        && /\$ printf .*sleep 40 \(\d+s · \d+ lines?\)/.test(text) && composer(text) !== undefined);
      await save('tool-running', running);
      await pane.key('Escape');
      const stopped = await pane.wait('interrupted tool', text => idle(text) && /Interrupted/.test(text));
      await pane.paste('fixture-replacement', true);
      const replacement = await pane.wait('replacement turn busy', text => SPINNER.test(text) && /❯ fixture-replacement/.test(text));
      const finished = await pane.wait('replacement finished', text => idle(text) && /Replacement answer complete\./.test(text));
      await save('interrupt-replace', running, stopped, replacement, finished);
    });
    await run('shell', async pane => {
      await pane.paste('fixture-shell', true);
      await save('composer-tasks', await pane.wait('idle with background shell', text => idle(text) && claudeTasksEntryShown(text)));
      await pane.key('Down');
      await save('tasks-entry-focused', await pane.wait('inverse tasks entry', (_text, { rawLines }) => claudeTasksEntryFocused(rawLines.join('\n'))));
      await pane.key('Enter');
      const panel = await pane.wait('Background panel', text => claudeBackgroundScreen(text) !== undefined);
      if (claudeBackgroundScreen(screen(panel))?.kind === 'list') {
        await save('background-list', panel);
        await pane.key('Enter');
        await save('background-task', await pane.wait('Background detail', text => claudeBackgroundScreen(text)?.kind === 'task'));
      } else {
        await save('background-task', panel);
        await pane.key('Left');
        await save('background-list', await pane.wait('Background list', text => claudeBackgroundScreen(text)?.kind === 'list'));
      }
    });
    await run('agent', async pane => {
      await pane.paste('fixture-agent', true);
      await save('agent-list', await pane.wait('agent list', text => idle(text) && claudeAgentRows(text).some(row => row.name === 'main') && claudeAgentRows(text).length >= 2));
      for (let i = 0; i < 5; i++) {
        await pane.key('Down');
        await sleep(160);
        try {
          await pane.wait('agent row focus', text => claudeAgentRows(text).some(row => row.selected && row.name !== 'main'), 150);
          break;
        } catch (error) { if (i === 4) throw error; }
      }
      await pane.key('Enter');
      await save('agent-view', await pane.wait('agent view', claudeViewsSubagent));
    });
    await run('permission', async pane => {
      await pane.paste('fixture-permission', true);
      await save('permission-dialog', await pane.wait('Bash permission', text => /Do you want to proceed\?/.test(text)));
    }, 'default');
    await run('question', async pane => {
      await pane.paste('fixture-question', true);
      await save('question', await pane.wait('question dialog', text => /Which letter should we use\?/.test(text) && /Alpha/.test(text) && /Beta/.test(text)));
    });
    for (const error of ['429', '500', 'disconnect'] as const) {
      await run(error, async pane => {
        await pane.paste(`fixture-${error}`, true);
        const signature = error === 'disconnect' ? /(?:API Error:|Connection error|stream .*?(?:ended|closed))/i : new RegExp(`API Error:.*\\b${error}\\b`);
        await save(`error-${error}`, await pane.wait('terminal error', text => idle(text) && signature.test(text), 55_000));
      });
    }
    return skipped ? 1 : 0;
  } finally {
    try { await cleanup(); }
    finally {
      process.removeListener('SIGINT', interrupt);
      process.removeListener('SIGTERM', interrupt);
    }
  }
}
