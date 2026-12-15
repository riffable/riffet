import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { LoadedExtensions, ModelInfo, NativeStatus } from '@contracts';
import { parseSelection } from '@contracts';
import { canonicalPathSync, isCliMissing, parseVersion, resolveCliExecutable, runProcess } from '@riffet/plugin-api/kit';
import {
  AGENT_PROTOCOL_VERSION, type AgentBackend, type AgentCapabilities, type AgentContext, type AgentDispatchHold, type AgentHistoryOptions, type AgentHost,
  type AgentInterruptOutcome, type AgentModelQuery, type AgentOpenResult, type AgentProfile, type AgentProjectView, type AgentReport, type AgentRunRef, type AgentSendRequest, type AgentStopOptions,
} from '@riffet/plugin-api/experimental/agent';
import { GROK_ENV_MANAGED, hasAuth, open } from './launch.js';
import { GROK_KEY_ENV, GROK_PROTOCOLS, GROK_TESTED_VERSION, grokContinuationKey, grokHome, grokLaunchConfig, isBuiltinProvider, parseGrokProfile, sharedGrokData } from './config.js';
import { interrupt } from './control.js';
import { attach, checkInputRelease, detach, exited, requestInterrupt, turnLog, type Hub } from './runtime.js';
import { grokReady, grokStartupError } from './screen.js';
import { send } from './send.js';
import { GrokTranscriptSource, readGrokHistory } from './transcript.js';
import type { GrokTurnOutcomes } from './turns.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PERMISSIONS = [
  { id: 'allowlist', label: 'Ask each time' },
  { id: 'auto-review', label: 'Auto review' },
  { id: 'unrestricted', label: 'Run everything' },
];

export class GrokBackend implements AgentBackend {
  readonly protocolVersion = AGENT_PROTOCOL_VERSION;
  readonly id = 'riffet.grok' as const;
  readonly label = 'Grok Build';
  readonly cliVersions = { testedThrough: GROK_TESTED_VERSION };
  readonly readOnlyHistory = true;
  readonly traits = {
    survivesRestart: true,
    resumesByNativeId: true,
    resumeNeedsActivity: true,
    terminalName: 'Grok',
    profileSettings: { apiProtocols: GROK_PROTOCOLS, managedConfigDir: true },
    // A model source serving either protocol is offered to Grok's providers (`grokLaunchConfig` resolves it).
    consumesProtocols: GROK_PROTOCOLS,
  };
  readonly launchEnv = { managed: GROK_ENV_MANAGED, secrets: [GROK_KEY_ENV] };
  readonly terminal = { title: 'Grok', ready: grokReady, startupError: grokStartupError };
  private readonly hub: Hub;

  constructor(options: { stateDir: string; logger?: Hub['logger']; hookScript?: string }) {
    this.hub = {
      stateDir: canonicalPathSync(options.stateDir), closed: false, runtimes: new Map(), attaching: new Map(), opening: new Map(), logs: new Map(), watchers: new Map(),
      ...(options.logger ? { logger: options.logger } : {}), ...(options.hookScript ? { hookScript: options.hookScript } : {}),
    };
  }

  profiles(): AgentProfile[] {
    return [{ id: 'default', name: 'Grok Build', isDefault: true, config: {} }];
  }

  validateProfileConfig(config: Record<string, unknown>): void {
    parseGrokProfile(config);
  }

  validateNativeSessionId(id: string): void {
    if (!UUID.test(id)) throw new Error('Grok Build session ids are UUIDs');
  }

  describeProfile(profile: AgentProfile) {
    const parsed = parseGrokProfile(profile.config);
    return { executable: parsed.executable, ...(parsed.apiEndpoint ? { apiEndpoint: parsed.apiEndpoint } : {}), ...(parsed.defaultModel ? { defaultModel: parsed.defaultModel } : {}), disableAutoUpdate: true };
  }

  continuationKey(): string {
    return grokContinuationKey();
  }

  capabilities(): AgentCapabilities {
    return {
      modes: [{ id: 'agent', label: 'Agent' }],
      permissions: PERMISSIONS,
      defaultMode: 'agent',
      defaultPermission: 'auto-review',
      interactionTransport: 'terminal',
      supportsResume: true,
      supportsInterrupt: true,
      supportsTargetedStop: false,
      supportsHistory: true,
      supportsModelSelection: true,
      supportsModeSelection: false,
      supportsPermissionSelection: true,
      supportsTerminal: true,
      requiresLiveTerminal: true,
      slashPolicy: { unknown: 'reject' },
      slashCommands: [],
      profileFields: { executablePlaceholder: 'grok', configDir: false, disableAutoUpdate: false },
    };
  }

  async available(host: AgentHost, profile: AgentProfile) {
    const parsed = parseGrokProfile(await grokLaunchConfig(host, profile));
    const resolution = resolveCliExecutable({ command: parsed.executable });
    if (!resolution.resolved) return { available: false, ...(isCliMissing(resolution) ? { cliMissing: true } : {}), reason: 'Grok Build CLI (grok) was not found' };
    const result = await runProcess(parsed.executable, ['--version'], { cwd: process.cwd(), timeoutMs: 5000, maxOutputBytes: 4096 }).catch(() => undefined);
    const version = parseVersion(result?.stdout)?.text;
    if (result?.code !== 0) return { available: false, reason: 'Grok Build CLI could not start' };
    if (isBuiltinProvider(parsed) && !(await hasAuth(grokHome(this.hub.stateDir, profile.id)))) {
      return { available: false, needsLogin: true, reason: 'Grok Build needs a custom provider with an endpoint and API key', ...(version ? { version } : {}) };
    }
    return { available: true, ...(version ? { version } : {}) };
  }

  async listModels(host: AgentHost, query: AgentModelQuery): Promise<ModelInfo[]> {
    const config = query.profile.config;
    const parsed = parseGrokProfile(config);
    const served = await host.modelSources.models(query.profile.id, parsed.apiProtocol);
    const saved = [...(parsed.enabledModels ?? []), query.session?.model, parsed.defaultModel].flatMap(value => (value ? [parseSelection(value).model] : []));
    const ids = [...new Set([...(served ?? []).map(model => model.value), ...saved])];
    const names = new Map((served ?? []).map(model => [model.value, model.name]));
    return ids.map(id => ({ value: id, name: names.get(id) ?? id, configOptions: [] }));
  }

  async loadedExtensions(_host: AgentHost, project: AgentProjectView, _profile: AgentProfile): Promise<Pick<LoadedExtensions, 'mcp' | 'skills'>> {
    const readTomlMcp = async (filePath: string): Promise<string[]> => {
      try {
        const text = await readFile(filePath, 'utf8');
        const servers = new Map<string, boolean>();
        let current: string | undefined;
        for (const rawLine of text.split(/\r?\n/)) {
          const line = rawLine.replace(/#.*$/, '').trim();
          if (!line) continue;
          const header = /^\[mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\]$/.exec(line);
          if (header) {
            current = (header[1] ?? header[2] ?? header[3] ?? '').trim();
            if (current && !servers.has(current)) servers.set(current, true);
            continue;
          }
          if (line.startsWith('[')) {
            current = undefined;
            continue;
          }
          if (current && (/^enabled\s*=\s*false\b/.test(line) || /^disabled\s*=\s*true\b/.test(line))) {
            servers.set(current, false);
          }
        }
        return [...servers.entries()].flatMap(([name, enabled]) => (enabled ? [name] : []));
      } catch {
        return [];
      }
    };
    const names = new Set<string>([
      ...(await readTomlMcp(join(homedir(), '.grok', 'config.toml'))),
      ...(await readTomlMcp(join(project.cwd, '.grok', 'config.toml'))),
    ]);
    return { mcp: [...names].map(name => ({ name })), skills: [] };
  }

  open(host: AgentHost, context: AgentContext): Promise<AgentOpenResult> {
    return open(this.hub, host, context);
  }

  send(host: AgentHost, request: AgentSendRequest) {
    return send(this.hub, host, request);
  }

  requestInterrupt(_host: AgentHost, sessionId: string): void {
    requestInterrupt(this.hub, sessionId);
  }

  interrupt(host: AgentHost, context: AgentContext, options?: AgentStopOptions): Promise<AgentInterruptOutcome> {
    return interrupt(this.hub, host, context, options);
  }

  canReleaseInput(host: AgentHost, context: AgentContext, run: AgentRunRef): Promise<boolean> {
    return checkInputRelease(this.hub, host, context, run, false);
  }

  canReleaseAfterLaterTurn(host: AgentHost, context: AgentContext, run: AgentRunRef): Promise<boolean> {
    return checkInputRelease(this.hub, host, context, run, true);
  }

  status(_host: AgentHost, context: AgentContext): NativeStatus {
    const id = context.session.id;
    const pending = this.hub.attaching.has(id) || this.hub.opening.has(id);
    return this.hub.runtimes.get(id)?.status ?? { phase: pending ? 'starting' : 'offline', connection: { state: 'disconnected' } };
  }

  dispatchHold(_host: AgentHost, context: AgentContext): AgentDispatchHold {
    const runtime = this.hub.runtimes.get(context.session.id);
    if (!runtime || runtime.stopped) return undefined;
    const { phase, connection } = runtime.status;
    if (phase === 'attention' || runtime.composerDraft) return 'attention';
    if (phase === 'busy' || phase === 'starting') return 'turn_running';
    return phase === 'idle' && connection?.state === 'connected' ? null : undefined;
  }

  configWait(_host: AgentHost, context: AgentContext) {
    if (!context.session.configPending) return undefined;
    const runtime = this.hub.runtimes.get(context.session.id);
    if (!runtime || runtime.stopped || runtime.status.phase === 'offline') return undefined;
    const { phase, requiredAction } = runtime.status;
    if (phase === 'starting') return { cause: 'starting', needsTerminal: false };
    if (phase === 'busy') return { cause: 'foreground_busy', needsTerminal: false };
    if (requiredAction?.reason === 'trust') return { cause: 'interaction', needsTerminal: true };
    const reading = runtime.lastSurface?.reading;
    if (reading?.keyboard === 'main_composer' && reading.draft === 'foreignDraft') {
      return { cause: 'composer_draft', needsTerminal: true };
    }
    if (reading?.escalationReady || requiredAction?.reason === 'terminal') {
      return { cause: 'surface_unknown', needsTerminal: true };
    }
    return { cause: 'foreground_busy', needsTerminal: false };
  }

  observe(host: AgentHost, context: AgentContext, report: AgentReport) {
    const id = context.session.id;
    const attached = attach(this.hub, host, id).catch(() => undefined);
    report({ type: 'status', status: this.status(host, context) });
    void attached.then(runtime => {
      if (!runtime) report({ type: 'status', status: this.status(host, context) });
    });
    return () => {};
  }

  transcriptSource(host: AgentHost, context: AgentContext) {
    const id = context.session.id;
    const outcomes: GrokTurnOutcomes = { outcome: (sid, promptId) => turnLog(this.hub, id).outcome(sid, promptId) };
    return new GrokTranscriptSource({
      nativeSessionId: () => host.view.session(id)?.nativeSessionId,
      sessionDir: () => {
        const native = host.view.session(id)?.nativeSessionId;
        return native ? join(sharedGrokData().sessions, native) : undefined;
      },
      outcomes,
    });
  }

  async readHistory(_host: AgentHost, context: AgentContext, options?: AgentHistoryOptions) {
    const native = context.session.nativeSessionId;
    const outcomes: GrokTurnOutcomes = { outcome: (sid, promptId) => turnLog(this.hub, context.session.id).outcome(sid, promptId) };
    return readGrokHistory({
      nativeSessionId: () => native,
      sessionDir: () => (native ? join(sharedGrokData().sessions, native) : undefined),
      outcomes,
    }, options);
  }

  detach(_host: AgentHost, id: string): void {
    detach(this.hub, id);
  }

  async stop(host: AgentHost, id: string): Promise<void> {
    const terminalId = host.view.session(id)?.terminalId;
    const runtime = this.hub.runtimes.get(id);
    if (terminalId) await host.terminals.stop(terminalId);
    // Core forced shutdown closes the pane before disposal. Finish the previous
    // launch's hook log even when its polling callback never saw the pane exit.
    if (runtime && runtime.launch.terminalId === terminalId) await exited(this.hub, runtime);
    else detach(this.hub, id);
    this.hub.logs.delete(id);
  }

  /** Never ends a pane: Grok keeps running while Riffet restarts. */
  close(): void {
    this.hub.closed = true;
    for (const id of [...this.hub.runtimes.keys()]) detach(this.hub, id);
    this.hub.logs.clear();
  }
}
