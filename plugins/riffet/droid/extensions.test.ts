import { afterEach, describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { DROID_EXTENSION_LAYOUT } from './extensions.js';

afterEach(() => { vi.unstubAllEnvs(); });

describe('DROID_EXTENSION_LAYOUT', () => {
  it('roots user extensions at ~/.factory and honors FACTORY_HOME_OVERRIDE', () => {
    expect(DROID_EXTENSION_LAYOUT.userRoot({}, undefined)).toBe(path.resolve(os.homedir(), '.factory'));
    vi.stubEnv('FACTORY_HOME_OVERRIDE', '/tmp/custom-factory-home');
    expect(DROID_EXTENSION_LAYOUT.userRoot({}, undefined)).toBe(path.resolve('/tmp/custom-factory-home', '.factory'));
  });

  it('rejects a profile configDir the native runtime did not choose', () => {
    const factory = path.resolve(os.homedir(), '.factory');
    expect(DROID_EXTENSION_LAYOUT.userRoot({}, factory)).toBe(factory);
    try {
      DROID_EXTENSION_LAYOUT.userRoot({}, path.resolve(os.tmpdir(), 'other-factory'));
      throw new Error('expected userRoot to throw');
    } catch (error) {
      expect(error).toMatchObject({ code: 'EXTENSION_PROFILE_UNSUPPORTED', statusCode: 409 });
    }
  });

  it('declares the Factory config files and skill directories', () => {
    expect(DROID_EXTENSION_LAYOUT.configFiles.user.map(file => file.relative)).toEqual(['settings.json', 'mcp.json', 'hooks.json', 'hooks/hooks.json']);
    expect(DROID_EXTENSION_LAYOUT.configFiles.project.map(file => file.relative)).toEqual([
      '.factory/settings.json', '.factory/mcp.json', '.factory/hooks.json', '.factory/hooks/hooks.json',
    ]);
    expect(DROID_EXTENSION_LAYOUT.directories.project.skill).toEqual(['.factory/skills', '.agents/skills', '.agent/skills']);
    expect(DROID_EXTENSION_LAYOUT.directories.user).toMatchObject({ skill: ['skills'], rule: ['rules'], command: ['commands'], plugin: ['plugins'] });
    expect(DROID_EXTENSION_LAYOUT.ruleFiles.project).toEqual(['AGENTS.md', 'CLAUDE.md']);
  });

  it('creates mcp/hook targets with the empty-object hook template', () => {
    const userHook = DROID_EXTENSION_LAYOUT.create.user.find(target => target.id === 'hook')!;
    const projectHook = DROID_EXTENSION_LAYOUT.create.project.find(target => target.id === 'hook')!;
    expect(userHook).toMatchObject({ directory: '', fileName: 'hooks.json', template: '{}\n' });
    expect(projectHook).toMatchObject({ directory: '.factory', fileName: 'hooks.json', template: '{}\n' });
    expect(DROID_EXTENSION_LAYOUT.create.user.find(target => target.id === 'mcp')).toMatchObject({ fileName: 'mcp.json' });
    expect(DROID_EXTENSION_LAYOUT.create.project.find(target => target.id === 'mcp')).toMatchObject({ directory: '.factory', fileName: 'mcp.json' });
  });

  it('declares root-level hook maps and name-array skill settings', () => {
    expect(DROID_EXTENSION_LAYOUT.hookMapLocation).toBe('root');
    expect(DROID_EXTENSION_LAYOUT.skillSettings).toMatchObject({
      minimumCliVersion: '0.173.0',
      state: { shape: 'list', key: 'disabledSkills' },
      frontmatterEnabled: true,
      requireName: true,
      nameRule: 'lowercase-kebab',
      conflict: { code: 'SKILL_STILL_DISABLED', statusCode: 409 },
    });
    expect(DROID_EXTENSION_LAYOUT.skillSettings?.files).toEqual([
      { scope: 'user', relative: 'settings.json', writable: true },
      { scope: 'project', relative: '.factory/settings.json', writable: true },
    ]);
  });

  it('declares the shared home skill root beside .factory', () => {
    const root = DROID_EXTENSION_LAYOUT.extraRoots?.[0];
    expect(root?.directories?.skill).toEqual(['.agents/skills', '.agent/skills']);
    expect(root!.root({}, undefined)).toBe(path.resolve(os.homedir()));
  });

  it('maps the management command and enforces the same configDir constraint', () => {
    const spec = DROID_EXTENSION_LAYOUT.command!({ executable: '/usr/bin/droid' }, ['plugin', '--help']);
    expect(spec.command).toBe('/usr/bin/droid');
    expect(spec.args).toEqual(['plugin', '--help']);
    expect(() => DROID_EXTENSION_LAYOUT.command!({ configDir: '~/elsewhere' }, [])).toThrowError(/custom configDir/);
    const homeSpec = DROID_EXTENSION_LAYOUT.command!({ configDir: '~/.factory' }, []);
    expect(homeSpec.env).toBeTruthy();
  });
});
