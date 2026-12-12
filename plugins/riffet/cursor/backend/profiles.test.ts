import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cursorChatsKey, cursorNativeSteerEnabled, shareCursorChats } from './profiles.js';
import { CursorProjectConfigs } from './project-configs.js';

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function dirs() {
  const root = mkdtempSync(join(tmpdir(), 'riffet-cursor-chats-'));
  roots.push(root);
  return { login: join(root, 'login'), gateway: join(root, 'gateway') };
}

function chat(configDir: string, workspace: string, id: string, body = id): void {
  mkdirSync(join(configDir, 'chats', workspace, id), { recursive: true });
  writeFileSync(join(configDir, 'chats', workspace, id, 'store.db'), body);
}

it('opts in only the profile IDs enabled in valid private plugin settings', () => {
  const { gateway } = dirs();
  mkdirSync(gateway);
  const settings = join(gateway, 'native-steer.json');
  expect(cursorNativeSteerEnabled(gateway, 'gateway')).toBe(false);
  writeFileSync(settings, JSON.stringify({ nativeSteer: { gateway: true, default: false } }));
  expect(cursorNativeSteerEnabled(gateway, 'gateway')).toBe(true);
  expect(cursorNativeSteerEnabled(gateway, 'default')).toBe(false);
  expect(cursorNativeSteerEnabled(gateway, 'unconfigured')).toBe(false);
  writeFileSync(settings, JSON.stringify({ nativeSteer: { gateway: true, other: 'true' } }));
  expect(cursorNativeSteerEnabled(gateway, 'gateway')).toBe(false);
});

describe('shareCursorChats', () => {
  it('moves a gateway profile’s conversations into the login’s chats and links them back', () => {
    const { login, gateway } = dirs();
    chat(login, 'w1', 'a');
    chat(gateway, 'w1', 'b');
    chat(gateway, 'w2', 'c');

    shareCursorChats(gateway, login);

    expect(lstatSync(join(gateway, 'chats')).isSymbolicLink()).toBe(true);
    expect(readdirSync(join(login, 'chats', 'w1')).sort()).toEqual(['a', 'b']);
    expect(readFileSync(join(gateway, 'chats', 'w2', 'c', 'store.db'), 'utf8')).toBe('c');
    expect(cursorChatsKey(gateway)).toBe(cursorChatsKey(login));
  });

  it('links a profile that has no conversations yet', () => {
    const { login, gateway } = dirs();
    shareCursorChats(gateway, login);
    chat(gateway, 'w1', 'a');
    expect(readdirSync(join(login, 'chats', 'w1'))).toEqual(['a']);
  });

  it('keeps a profile’s own directory when a conversation exists on both sides', () => {
    const { login, gateway } = dirs();
    chat(login, 'w1', 'same', 'login');
    chat(gateway, 'w1', 'same', 'gateway');
    chat(gateway, 'w1', 'other');

    shareCursorChats(gateway, login);

    expect(lstatSync(join(gateway, 'chats')).isDirectory()).toBe(true);
    expect(readFileSync(join(gateway, 'chats', 'w1', 'same', 'store.db'), 'utf8')).toBe('gateway');
    expect(readFileSync(join(login, 'chats', 'w1', 'same', 'store.db'), 'utf8')).toBe('login');
    expect(cursorChatsKey(gateway)).not.toBe(cursorChatsKey(login));
  });

  it('produces identical cursorChatsKey across symlinked home spellings even before chats/ exists', () => {
    const root = mkdtempSync(join(tmpdir(), 'riffet-cursor-chats-link-'));
    roots.push(root);
    const realHome = join(root, 'data00-home');
    const linkedHome = join(root, 'home-link');
    mkdirSync(join(realHome, '.cursor'), { recursive: true });
    symlinkSync(realHome, linkedHome);

    expect(cursorChatsKey(join(linkedHome, '.cursor'))).toBe(cursorChatsKey(join(realHome, '.cursor')));
  });

  it('abbreviates user config paths consistently when userRoot is canonical and HOME is symlinked', async () => {
    const root = mkdtempSync(join(tmpdir(), 'riffet-cursor-configs-link-'));
    roots.push(root);
    const realHome = join(root, 'data00-home');
    const linkedHome = join(root, 'home-link');
    const projectDir = join(root, 'repo');
    const stateDir = join(root, 'state');
    mkdirSync(join(realHome, '.cursor'), { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(realHome, '.cursor', 'mcp.json'), '{"mcpServers":{}}\n');
    symlinkSync(realHome, linkedHome);
    vi.stubEnv('HOME', linkedHome);

    const fromCanonical = new CursorProjectConfigs(stateDir, join(realHome, '.cursor'));
    const fromLogical = new CursorProjectConfigs(stateDir, join(linkedHome, '.cursor'));
    const canonicalUserMcp = (await fromCanonical.list({ cwd: projectDir })).find(item => item.scope === 'user' && item.kind === 'mcp');
    const logicalUserMcp = (await fromLogical.list({ cwd: projectDir })).find(item => item.scope === 'user' && item.kind === 'mcp');
    expect(canonicalUserMcp?.path).toBe('~/.cursor/mcp.json');
    expect(logicalUserMcp?.path).toBe('~/.cursor/mcp.json');
    expect(canonicalUserMcp?.id).toBe(logicalUserMcp?.id);
  });
});
