import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Plugin } from '@riffet/plugin-api';
import { createApp } from '../../apps/server/src/app.js';

/**
 * Shared boot/fixture for the split app route suites. Each test file calls
 * createAppHarness() to get its own cleanup list and afterEach drain, so the
 * temporary state/project directories of different files never share state.
 */
export function createAppHarness() {
  const cleanups: Array<() => Promise<void>> = [];

  async function boot(savedSettings?: Record<string, unknown>, webHtml?: string, plugins?: Plugin[], authenticated = false) {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-app-'));
    const projectDir = await mkdtemp(join(tmpdir(), 'riffet-project-'));
    const previousClaudeDir = process.env.CLAUDE_CONFIG_DIR;
    const previousCodexHome = process.env.CODEX_HOME;
    if (previousClaudeDir === undefined) process.env.CLAUDE_CONFIG_DIR = join(stateDir, 'claude-config');
    if (previousCodexHome === undefined) process.env.CODEX_HOME = join(stateDir, 'codex-home');
    if (savedSettings) await writeFile(join(stateDir, 'settings.json'), JSON.stringify(savedSettings), { mode: 0o600 });
    // Tests pass a nonexistent CLI path to isolate from the host; keep the plugin agent backends enabled unless overridden.
    if (!plugins) await writeFile(join(stateDir, 'plugins.json'), JSON.stringify({ version: 1, items: { 'riffet.cursor': { enablement: 'on' }, 'riffet.antigravity': { enablement: 'on' } } }), { mode: 0o600 });
    if (webHtml !== undefined) await writeFile(join(projectDir, 'index.html'), webHtml);
    const { app, settings, orchestration, store, workItems, terminal, nativeBackends, plugins: pluginRegistry, dispatch, git, quickChats, riffetMcp, notices, contextReferences, timeline, ingest } = await createApp({ stateDir, auth: authenticated, cliPath: '/nonexistent/cursor-agent', ...(webHtml !== undefined ? { webRoot: projectDir } : {}), ...(plugins ? { plugins } : {}) });
    cleanups.push(async () => {
      if (previousClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousClaudeDir;
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousCodexHome;
      await app.close();
      await rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      await rm(projectDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    const status = authenticated
      ? await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: '127.0.0.1:4317' }, payload: { token: (await readFile(join(stateDir, 'access-token'), 'utf8')).trim() } })
      : await app.inject({ method: 'GET', url: '/api/auth/status', headers: { host: '127.0.0.1:4317' } });
    const cookie = String(status.headers['set-cookie']).split(';')[0]!;
    const csrf = (status.json() as { csrfToken: string }).csrfToken;
    const call = (app: FastifyInstance, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: unknown) => app.inject({
      method, url, headers: { host: '127.0.0.1:4317', cookie, 'x-csrf-token': csrf },
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
    return { app, cookie, csrf, projectDir, stateDir, settings, orchestration, store, workItems, terminal, nativeBackends, pluginRegistry, dispatch, git, quickChats, riffetMcp, notices, contextReferences, timeline, ingest, call: (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: unknown) => call(app, method, url, payload) };
  }

  async function cleanup() {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  }

  return { boot, cleanups, cleanup };
}
