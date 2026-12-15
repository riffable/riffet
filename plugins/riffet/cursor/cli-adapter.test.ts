import { describe, expect, it } from 'vitest';
import { cursorAgentAdapter, cursorAgentProjectSlug, cursorAgentTranscriptPath, CURSOR_AGENT_BUSY_PATTERN, CURSOR_AGENT_READY_PATTERN, splitCursorPasteChunks } from './cli-adapter.js';

describe('cursor-agent adapter', () => {
  it('slugs the project directory the way the CLI does', () => {
    expect(cursorAgentProjectSlug('/srv/home/alice/project')).toBe('srv-home-alice-project');
    expect(cursorAgentProjectSlug('/')).toBe('');
    expect(cursorAgentProjectSlug('srv/home/alice/project')).toBe('srv-home-alice-project');
  });

  it('resolves the transcript JSONL path under ~/.cursor', () => {
    const path = cursorAgentTranscriptPath('/srv/home/alice/project', '29846c62-123d-4c49-bddc-7da93361b97a');
    expect(path.endsWith('/srv-home-alice-project/agent-transcripts/29846c62-123d-4c49-bddc-7da93361b97a/29846c62-123d-4c49-bddc-7da93361b97a.jsonl')).toBe(true);
  });

  it('builds a bare launch argv with the required trust flag', () => {
    // `allowlist` is the CLI's own default, so an unset approval adds no autorun flag.
    expect(cursorAgentAdapter.buildArgs({})).toEqual(['--trust']);
  });

  it('bakes in an initial prompt behind a `--` guard', () => {
    expect(cursorAgentAdapter.buildArgs({ initialPrompt: 'hello world' })).toEqual(['--trust', '--', 'hello world']);
  });

  it('encodes mode, approval and model in the CLI launch order', () => {
    expect(cursorAgentAdapter.buildArgs({ mode: 'plan', approval: 'unrestricted', model: 'claude-opus-5-5' }))
      .toEqual(['--trust', '--mode', 'plan', '--force', '--model', 'claude-opus-5-5']);
    expect(cursorAgentAdapter.buildArgs({ mode: 'agent', approval: 'auto-review' })).toEqual(['--trust', '--auto-review']);
  });

  it('opens the resume picker only when no stored session id exists', () => {
    // TerminalService emits `--resume <id>` itself, so the adapter must not add a second one.
    expect(cursorAgentAdapter.buildArgs({ resumePicker: true, model: 'claude-opus-5-5' })).toEqual(['--resume', '--trust']);
    expect(cursorAgentAdapter.buildArgs({ resumePicker: true, hasStoredSession: true })).toEqual(['--trust']);
  });

  it('recognises the ready footer in a terminal frame', () => {
    const footer = '  → Add a follow-up                      ctrl+c to stop';
    expect(CURSOR_AGENT_READY_PATTERN.test(footer)).toBe(true);
  });

  it('recognises a busy frame by the ctrl+c hint', () => {
    expect(CURSOR_AGENT_BUSY_PATTERN.test('  Working... ctrl+c to stop')).toBe(true);
    expect(CURSOR_AGENT_BUSY_PATTERN.test('  → Add a follow-up')).toBe(false);
  });
});

it('splits bare bracketed-paste markers and removes escaped framing sequences', () => {
  const prompt = 'strip `ESC[201~` and `ESC[200~` in mux';
  const chunks = splitCursorPasteChunks(prompt);
  expect(chunks).toEqual(['strip `ESC[', '201~` and `ESC[', '200~` in mux']);
  expect(chunks.join('')).toBe(prompt);
  expect(splitCursorPasteChunks('[\x1b[201~201~')).toEqual(['[', '201~']);
});
