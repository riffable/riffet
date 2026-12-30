import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROTECTED_STATE_SECRET_FILES, auditStateDirSecrets, detectSandboxCapabilities, sanitizeRemoteEnv } from './exec-sandbox.js';

describe('exec-sandbox zero-friction credential boundary', () => {
  it('strips Riffet internal secret env vars while preserving all developer tool vars', () => {
    const env = sanitizeRemoteEnv(
      {
        PATH: '/usr/local/bin:/usr/bin',
        HOME: '/home/dev',
        SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
        DOCKER_HOST: 'unix:///var/run/docker.sock',
        DEVELOPER_DIR: '/Applications/Xcode.app/Contents/Developer',
        RIFFET_ACCESS_TOKEN: 'super-secret-token',
        RIFFET_LINK_PSK: 'secret-psk',
        RIFFET_SECRET_CUSTOM: 'secret-custom',
      },
      {
        CUSTOM_BUILD_FLAG: '1',
        RIFFET_TOKEN_OVERRIDE: 'should-be-stripped',
      },
    );

    expect(env.PATH).toBe('/usr/local/bin:/usr/bin');
    expect(env.SSH_AUTH_SOCK).toBe('/tmp/ssh-agent.sock');
    expect(env.DOCKER_HOST).toBe('unix:///var/run/docker.sock');
    expect(env.DEVELOPER_DIR).toBe('/Applications/Xcode.app/Contents/Developer');
    expect(env.CUSTOM_BUILD_FLAG).toBe('1');
    expect(env.TERM).toBe('xterm-256color');
    expect(env.RIFFET_ACCESS_TOKEN).toBeUndefined();
    expect(env.RIFFET_LINK_PSK).toBeUndefined();
    expect(env.RIFFET_SECRET_CUSTOM).toBeUndefined();
    expect(env.RIFFET_TOKEN_OVERRIDE).toBeUndefined();
  });

  it('audits stateDir secret file permissions and flags world/group-readable keys', () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-sbx-'));
    try {
      chmodSync(dir, 0o700);
      writeFileSync(join(dir, 'link-key.pem'), 'fake', { mode: 0o600 });
      writeFileSync(join(dir, 'auth.json'), '{}', { mode: 0o644 });

      const audits = auditStateDirSecrets(dir);
      const linkKey = audits.find(item => item.file === 'link-key.pem');
      const authJson = audits.find(item => item.file === 'auth.json');
      expect(linkKey?.modeOk).toBe(true);
      expect(authJson?.modeOk).toBe(false);

      const caps = detectSandboxCapabilities(dir);
      expect(caps.stateDirIsolatedByMode).toBe(true);
      expect(caps.weakSecretFiles).toEqual(['auth.json']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('audits newly protected secrets and flags dangling symlinks at secret paths', () => {
    for (const required of ['access-token', 'cookie-secret', 'sessions.json', 'gate-key.json', 'gate-server.json']) {
      expect(PROTECTED_STATE_SECRET_FILES).toContain(required);
    }
    const dir = mkdtempSync(join(tmpdir(), 'riffet-sbx-sym-'));
    try {
      chmodSync(dir, 0o700);
      writeFileSync(join(dir, 'gate-key.json'), '{}', { mode: 0o600 });
      writeFileSync(join(dir, 'gate-server.json'), '{}', { mode: 0o640 });
      writeFileSync(join(dir, 'cookie-secret'), 'secret', { mode: 0o644 });
      symlinkSync(join(dir, 'nonexistent-target'), join(dir, 'access-token'));

      const audits = auditStateDirSecrets(dir);
      expect(audits.find(a => a.file === 'gate-key.json')).toMatchObject({ exists: true, modeOk: true });
      expect(audits.find(a => a.file === 'gate-server.json')).toMatchObject({ exists: true, modeOk: false });
      expect(audits.find(a => a.file === 'cookie-secret')).toMatchObject({ exists: true, modeOk: false });
      expect(audits.find(a => a.file === 'access-token')).toMatchObject({ exists: true, modeOk: false });

      const caps = detectSandboxCapabilities(dir);
      expect(caps.weakSecretFiles).toEqual(expect.arrayContaining(['access-token', 'cookie-secret', 'gate-server.json']));
      expect(caps.weakSecretFiles).not.toContain('gate-key.json');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
