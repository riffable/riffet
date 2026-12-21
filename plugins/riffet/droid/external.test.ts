import type { AgentProfile, AgentProjectView, AgentSessionView } from '@riffet/plugin-api/experimental/agent';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DroidExternalSessions, droidHoldersFromProcesses, parsePsOutput, stripLeadingSystemReminders } from './external.js';

const tempDirs: string[] = [];
const makeTempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'droid-external-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeDroidJsonl(sessionsRoot: string, dirName: string, sessionId: string, lines: unknown[]): string {
  const dir = join(sessionsRoot, dirName);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${sessionId}.jsonl`);
  writeFileSync(filePath, lines.map(line => JSON.stringify(line)).join('\n') + '\n', 'utf8');
  return filePath;
}

describe('DroidExternalSessions', () => {
  it('scans JSONL sessions, strips system reminders, and skips empty placeholder sessions', async () => {
    const root = makeTempDir();
    const sessionsRoot = join(root, 'factory-sessions');
    const cwd = join(root, 'repo');
    mkdirSync(cwd, { recursive: true });

    writeDroidJsonl(sessionsRoot, '-repo', 'droid-named', [
      { type: 'session_start', id: 'droid-named', title: 'Export reply image', cwd },
      { type: 'message', id: 'context-1', message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>ctx</system-reminder>' }] } },
      { type: 'message', id: 'u-1', message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>note</system-reminder>\nBuild the export button' }] } },
    ]);

    writeDroidJsonl(sessionsRoot, '-repo', 'droid-placeholder', [
      { type: 'session_start', id: 'droid-placeholder', title: 'Start new chat', cwd },
      { type: 'message', id: 'u-1', message: { role: 'user', content: [{ type: 'text', text: 'Inspect CI logs' }] } },
    ]);

    writeDroidJsonl(sessionsRoot, '-repo', 'droid-empty', [
      { type: 'session_start', id: 'droid-empty', title: 'Start new chat', cwd },
      { type: 'message', id: 'context-1', message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>only context</system-reminder>' }] } },
    ]);

    const scanner = new DroidExternalSessions();
    const profile: AgentProfile = { id: 'local', name: 'Droid', isDefault: true, config: {} };
    const found = await scanner.list(profile, new Set(), { includeNonInteractive: false, limit: 50, signal: new AbortController().signal }, sessionsRoot);
    expect(found.map(item => item.nativeSessionId).sort()).toEqual(['droid-named', 'droid-placeholder']);

    const named = found.find(item => item.nativeSessionId === 'droid-named')!;
    expect(named).toMatchObject({ cwd, title: 'Export reply image', preview: 'Build the export button', source: 'cli' });

    const placeholder = found.find(item => item.nativeSessionId === 'droid-placeholder')!;
    expect(placeholder).toMatchObject({ cwd, title: 'Inspect CI logs', source: 'cli' });
  });

  it('matches live droid resume processes and distinguishes Riffet children', () => {
    const ps = parsePsOutput([
      '  500   100 droid exec --session-id droid-ours',
      '  600   300 droid -r droid-ext',
      '  700   300 /usr/local/bin/droid resume droid-ext2',
    ].join('\n'));
    const holders = droidHoldersFromProcesses(ps, new Set([500]), 'droid');
    expect(holders.get('droid-ours')).toEqual({ pid: 500, ours: true });
    expect(holders.get('droid-ext')).toEqual({ pid: 600, ours: false });
    expect(holders.get('droid-ext2')).toEqual({ pid: 700, ours: false });
  });

  it('builds resumeCommand without secrets and prepares terminalLaunch with secretEnv', async () => {
    const root = makeTempDir();
    const sessionsRoot = join(root, 'factory-sessions');
    const cwd = join(root, 'repo');
    mkdirSync(cwd, { recursive: true });
    writeDroidJsonl(sessionsRoot, '-repo', 'droid-1', [
      { type: 'session_start', id: 'droid-1', title: 'Test', cwd },
    ]);

    const scanner = new DroidExternalSessions();
    const profile: AgentProfile = {
      id: 'local',
      name: 'Droid',
      isDefault: true,
      config: { executable: 'droid', apiKey: 'secret-factory-key' },
    };
    const session = { id: 's1', projectId: 'p1', title: 'Droid', mode: 'agent', state: 'idle', nativeSessionId: 'droid-1' } as AgentSessionView;
    const project = { id: 'p1', name: 'repo', cwd } as AgentProjectView;

    const cmd = scanner.resumeCommand(session, profile);
    expect(cmd.argv).toEqual(['droid', '--resume', 'droid-1']);
    expect(cmd.credentialsOmitted).toBe(true);
    expect(JSON.stringify(cmd)).not.toContain('secret-factory-key');

    const term = await scanner.terminalLaunch(session, project, profile, sessionsRoot);
    expect(term.spec.args).toContain('--resume');
    expect(term.spec.args).toContain('droid-1');
    expect(term.spec.secretEnv?.FACTORY_API_KEY).toBe('secret-factory-key');
    expect(term.spec.args.join(' ')).not.toContain('secret-factory-key');
  });
});

describe('stripLeadingSystemReminders', () => {
  it('removes a leading injected wrapper and keeps the prompt that follows', () => {
    expect(stripLeadingSystemReminders('<system-reminder>note</system-reminder>\nBuild the export button'))
      .toBe('Build the export button');
  });

  it('removes consecutive leading wrapper blocks, including whitespace between them', () => {
    expect(stripLeadingSystemReminders('  <system-reminder>one</system-reminder>\n\n<system-reminder>two</system-reminder>\nHello'))
      .toBe('Hello');
  });

  it('returns undefined-equivalent empty string when only a wrapper is present', () => {
    expect(stripLeadingSystemReminders('<system-reminder>only context</system-reminder>')).toBe('');
  });

  it('preserves user prose that mentions the tag later in the message', () => {
    const prompt = 'Explain why the regex <system-reminder>x</system-reminder> is unsafe here';
    expect(stripLeadingSystemReminders(prompt)).toBe(prompt);
  });

  it('preserves a literal closing tag the user quotes inside their prompt', () => {
    const prompt = 'The marker is <system-reminder></system-reminder>; keep it';
    expect(stripLeadingSystemReminders(prompt)).toBe(prompt);
  });

  it('does not strip a wrapper that is not at the top of the message', () => {
    const prompt = 'Prefix\n<system-reminder>later</system-reminder>';
    expect(stripLeadingSystemReminders(prompt)).toBe(prompt);
  });
});
