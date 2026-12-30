import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { THEME_ROLES } from '../../../../packages/contracts/src/index.js';

export type AcceptanceFixture = 'workbench-sample' | 'gateway-models' | 'graphite-theme' | 'echo';

const manifests: Record<AcceptanceFixture, unknown> = {
  'workbench-sample': {
    id: 'example.workbench-sample',
    vendor: 'Example',
    name: 'Workbench sample',
    apiVersion: 1,
    version: '0.1.0',
    defaultEnabled: false,
    title: { 'zh-Hans': '工作台样例', en: 'Workbench sample' },
    hostApi: { server: '>=1', web: '>=1' },
    entries: { server: 'server/index.mjs' },
    activation: ['view', 'command'],
    contributes: {
      views: [{
        id: 'example.workbench-sample/main',
        title: { 'zh-Hans': '工作台样例', en: 'Workbench sample' },
        locations: ['main'],
        clients: ['web'],
        instances: 'single',
        requires: ['bridge.plugin.query', 'bridge.commands.execute'],
      }],
      queries: [{ id: 'example.workbench-sample/summary', title: { 'zh-Hans': '摘要', en: 'Summary' } }],
      commands: [{ id: 'example.workbench-sample/bump', title: { 'zh-Hans': '计数加一', en: 'Increment counter' }, scope: 'global' }],
    },
  },
  'gateway-models': {
    id: 'example.gateway-models',
    vendor: 'Example',
    name: 'Gateway models',
    apiVersion: 1,
    version: '1.0.0',
    defaultEnabled: true,
    title: { 'zh-Hans': '网关模型', en: 'Gateway models' },
    hostApi: { server: '^1' },
    capabilities: ['models.provide', 'network'],
    settings: [
      { key: 'baseUrl', label: 'Gateway address', kind: 'text' },
      { key: 'apiKey', label: 'Secret key', kind: 'secret' },
    ],
    entries: { server: 'server/index.mjs' },
    contributes: {
      modelSources: [{ id: 'example.gateway-models.gateway', title: { en: 'Example gateway', 'zh-Hans': '示例网关' } }],
    },
  },
  'graphite-theme': {
    id: 'example.graphite-theme',
    vendor: 'Example',
    name: 'Graphite',
    apiVersion: 1,
    version: '1.0.0',
    defaultEnabled: true,
    title: { 'zh-Hans': '石墨', en: 'Graphite' },
    contributes: {
      appearance: {
        palettes: [{ id: 'example.graphite-theme/graphite', title: { 'zh-Hans': '石墨', en: 'Graphite' }, asset: 'assets/graphite.json' }],
        presets: [{ id: 'example.graphite-theme/standard', title: { 'zh-Hans': '石墨', en: 'Graphite' }, palette: 'example.graphite-theme/graphite' }],
      },
    },
  },
  echo: {
    id: 'example.echo',
    vendor: 'Example',
    name: 'Echo',
    apiVersion: 1,
    version: '1.0.0',
    defaultEnabled: true,
    title: { 'zh-Hans': '回声', en: 'Echo' },
    hostApi: { server: '^1', agent: '^1' },
    contributes: {
      agentBackends: [{ id: 'example.echo', title: { 'zh-Hans': '回声', en: 'Echo' } }],
    },
    entries: { server: 'server/index.mjs' },
  },
};

const workbenchServer = `
export function activate(host) {
  let count = 0;
  let updatedAt = new Date().toISOString();
  return {
    queries: {
      'example.workbench-sample/summary': {
        async run() { return { count, updatedAt }; },
      },
    },
    commands: {
      'example.workbench-sample/bump': {
        async run() {
          count += 1;
          updatedAt = new Date().toISOString();
          host.views?.invalidate('summary');
          return { kind: 'done' };
        },
      },
    },
  };
}
export default { activate };
`;

const gatewayServer = `
const PROBE_TIMEOUT_MS = 8000;
export default {
  activate(host) {
    const answers = new Map();
    const addressOf = overrides => (overrides.apiEndpoint || host.settings().baseUrl || '').trim().replace(/\\/+$/, '');
    const keyOf = overrides => overrides.apiKey || host.secrets.get('apiKey');
    async function ask(overrides) {
      const baseUrl = addressOf(overrides);
      if (!baseUrl) return;
      try {
        const models = await host.gateway.fetchModels({ baseUrl, apiKey: keyOf(overrides), timeoutMs: PROBE_TIMEOUT_MS });
        answers.set(baseUrl, { models });
      } catch (error) {
        answers.set(baseUrl, { error: error instanceof Error ? error.message : String(error) });
      }
    }
    return {
      modelSources: [{
        id: host.id + '.gateway',
        label: 'Example gateway',
        backends: ['codex'],
        resolve(overrides) {
          const baseUrl = addressOf(overrides);
          const key = keyOf(overrides);
          if (!baseUrl) return { reason: 'Set the gateway address in the plugin settings' };
          if (!key) return { reason: 'Set the secret key in the plugin settings' };
          const failed = answers.get(baseUrl)?.error;
          return {
            codexBaseUrl: host.gateway.baseUrl(baseUrl, '/v1'),
            credential: { kind: 'static', key },
            ...(failed ? { reason: 'The gateway did not answer: ' + failed } : {}),
          };
        },
        prepare: ask,
        async catalog(_backend, overrides) {
          await ask(overrides);
          const answer = answers.get(addressOf(overrides));
          if (!answer) throw new Error('Set the gateway address in the plugin settings');
          if (answer.error) throw new Error(answer.error);
          return answer.models;
        },
      }],
      status: async () => host.settings().baseUrl && host.secrets.get('apiKey')
        ? { state: 'ready', message: host.settings().baseUrl }
        : { state: 'attention', message: 'Set the gateway address and the secret key' },
    };
  },
};
`;

const echoServer = `
const ID = 'example.echo';
// perf-rules: allow test-only turn state; completion, interruption, and stop delete each entry.
const turns = new Map();
const at = () => new Date().toISOString();
const text = value => ({ type: 'text', text: value });
function conclude(host, sessionId, turn, status) {
  turns.delete(sessionId);
  const events = status === 'completed'
    ? [{ type: 'agent_message_chunk', nativeId: turn.id + ':reply', nativeTurnId: turn.id, createdAt: at(), data: { content: text(turn.prompt) } }]
    : [];
  return host.transcript.ingest(sessionId, {
    events,
    turns: [{ edge: 'ended', turnId: turn.id, at: at(), status }],
    cursor: null,
    caughtUp: true,
  }).then(() => host.emit(sessionId, { type: 'status', status: { phase: 'idle' } }));
}
const backend = {
  protocolVersion: 1,
  id: ID,
  label: 'Echo',
  profiles: () => [{ id: 'default', name: 'Echo', isDefault: true, config: {} }],
  capabilities: () => ({
    modes: [{ id: 'agent', label: 'Echo' }], permissions: [],
    interactionTransport: 'none', supportsResume: true, supportsInterrupt: true, supportsHistory: false,
    supportsModelSelection: false, supportsModeSelection: false, supportsPermissionSelection: false,
  }),
  available: async () => ({ available: true }),
  async open(_host, { session }) {
    return { nativeSessionId: session.nativeSessionId ?? 'echo-' + session.id, status: { phase: 'idle' } };
  },
  async send(host, { context, commandId, runId, input }) {
    const sessionId = context.session.id;
    const turn = { id: 'turn-' + runId, prompt: input.text };
    const nativeSessionId = context.session.nativeSessionId ?? 'echo-' + sessionId;
    await host.commitDispatchFence(runId, { nativeSessionId, nativeTurnId: turn.id, renderedText: input.text });
    turns.set(sessionId, { ...turn, timer: undefined });
    host.emit(sessionId, { type: 'status', status: { phase: 'busy', activeTurnId: runId } });
    await host.transcript.ingest(sessionId, {
      events: [{ type: 'user_message_chunk', nativeId: turn.id + ':prompt', nativeTurnId: turn.id, createdAt: at(), data: { commandId, content: text(input.text) } }],
      turns: [{ edge: 'started', turnId: turn.id, at: at(), runId }],
      cursor: null,
      caughtUp: true,
    });
    turns.get(sessionId).timer = setTimeout(() => { void conclude(host, sessionId, turn, 'completed'); }, 150);
    return { state: 'accepted', nativeTurnId: turn.id };
  },
  async interrupt(host, { session }) {
    const turn = turns.get(session.id);
    if (!turn) return;
    clearTimeout(turn.timer);
    await conclude(host, session.id, turn, 'cancelled');
  },
  stop(_host, sessionId) {
    clearTimeout(turns.get(sessionId)?.timer);
    turns.delete(sessionId);
  },
};
export default { activate: () => ({ agentBackends: [backend] }) };
`;

function graphitePalette(): string {
  const half = (accent: string) => Object.fromEntries(THEME_ROLES.map(role => [role, role === 'accent' ? accent : '#808080']));
  const ansi = () => Array.from({ length: 16 }, () => '#808080');
  return JSON.stringify({
    id: 'custom-graphite-grey',
    name: 'Graphite',
    palette: { light: half('#3d6384'), dark: half('#8fb0cf') },
    ansi: { light: ansi(), dark: ansi() },
  });
}

const files: Record<AcceptanceFixture, Record<string, string>> = {
  'workbench-sample': { 'server/index.mjs': workbenchServer },
  'gateway-models': { 'server/index.mjs': gatewayServer },
  'graphite-theme': { 'assets/graphite.json': graphitePalette() },
  echo: { 'server/index.mjs': echoServer },
};

export async function writeAcceptanceFixture(directory: string, name: AcceptanceFixture): Promise<void> {
  const entries = { 'riffet-plugin.json': JSON.stringify(manifests[name], null, 2), ...files[name] };
  for (const [path, body] of Object.entries(entries)) {
    const target = join(directory, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, body);
  }
}
