import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SPEECH_OUTPUT_BUDGET as limit } from '@contracts';
import type { ActivationScope, Contributions, PluginLinksHost, PluginQueryContext } from '@riffet/plugin-api';
import { online, pairing, peerVoices, Timings, validTarget, type Target, type Voice } from './engine.js';
import { Catalog } from './catalog.js';
import { Playbacks } from './playback.js';
import { forward, localSource, peerSource } from './synthesis.js';
import { modelPage } from './page.js';

interface Settings { selected?: Target; allowed: string[] }

async function load(file: string): Promise<Settings> {
  try {
    const value = JSON.parse(await readFile(file, 'utf8'));
    if (Array.isArray(value?.allowed) && value.allowed.every((id: unknown) => typeof id === 'string') &&
        (value.selected === undefined || validTarget(value.selected))) return { allowed: value.allowed, selected: value.selected };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  return { allowed: [] };
}

export async function providers(root: string, scope: ActivationScope, links?: PluginLinksHost): Promise<Contributions> {
  const file = join(root, 'voices.json');
  let settings = await load(file);
  const streams = new Playbacks();
  const catalog = new Catalog(scope, changed, entry => {
    for (const voice of entry.voices) performance.delete('|' + voice.id);
    const target = settings.selected;
    if (target && !target.peer && entry.voices.some(v => v.id === target.voice)) preheat();
  });
  const peers = () => links?.list().filter(it => it.state !== 'removed') ?? [];
  const outbound = (key: string) => peers().find(it => pairing(it) === key && online(it));
  const inbound = (server: string) => peers().find(it => it.serverId === server && it.inbound && it.state === 'online'
    && settings.allowed.includes(pairing(it)));
  const found = new Map<string, Voice[]>();
  const performance = new Map<string, Timings>();
  function timings(target: Target) {
    const key = (target.peer ?? '') + '|' + target.voice;
    let meter = performance.get(key);
    if (!meter) {
      if (performance.size >= limit.maxVoices) performance.delete(performance.keys().next().value!);
      performance.set(key, meter = new Timings());
    }
    return meter;
  }
  function changed() {
    for (const pair of found.keys()) if (!outbound(pair)) found.delete(pair);
    streams.revoke();
  }
  if (links) scope.onDispose(links.onChange(changed));

  function preheat() {
    const target = settings.selected;
    if (target && !target.peer) {
      const entry = catalog.get(target.voice);
      if (entry && entry.capabilities.processing === target.processing) catalog.warm(entry);
    }
  }

  async function save(next: Settings) {
    await writeFile(file + '.tmp', JSON.stringify(next), { mode: 0o600 });
    scope.signal.throwIfAborted();
    await rename(file + '.tmp', file);
    settings = next;
    changed();
  }

  // An incoming peer may address only a local provider. Never transitively share a hosted API.
  async function query(context: PluginQueryContext) {
    scope.signal.throwIfAborted();
    const { linkedServerId: server, params } = context;
    if (params.op !== 'open' && params.op !== 'list') return streams.request(context);
    const origin = server ? inbound(server) : undefined;
    if (server && !origin) throw Error('Speech sharing is off');
    if (params.op === 'list') return catalog.voices().filter(it => !server || it.capabilities.processing === 'local');
    const reply = params.mode === 'reply';
    const selected = settings.selected;
    if (!server && !selected) return { engine: 'device' };
    if (!server && selected?.peer) {
      const key = selected.peer;
      const link = outbound(key);
      if (!links || !link) throw Error('Speech server unavailable');
      return streams.open(context, () => !scope.signal.aborted && selected === settings.selected && !!outbound(key),
        timings(selected), signal => peerSource(links, link.serverId, selected, signal, reply));
    }
    const voice = server ? params.voice : selected?.voice;
    const entry = typeof voice === 'string' ? catalog.get(voice) : undefined;
    const preset = entry?.voices.find(it => it.id === voice);
    if (!entry || !preset || preset.capabilities.processing !== (server ? 'local' : selected?.processing)) {
      throw Error('Speech provider unavailable');
    }
    const target: Target = { voice: preset.id, title: preset.title, processing: preset.capabilities.processing };
    const valid = () => {
      if (scope.signal.aborted || catalog.get(target.voice) !== entry) return false;
      if (!server || !origin) return selected === settings.selected;
      const link = inbound(server);
      return !!link && pairing(link) === pairing(origin);
    };
    return streams.open(context, valid, timings(target), async signal => {
      if (!await entry.provider.ready()) throw Error('Speech provider unavailable');
      signal.throwIfAborted();
      return localSource(entry, target, reply);
    });
  }

  let task: { model: string; startedAt: number; controller: AbortController; done: Promise<void> } | undefined;
  let failed: string | undefined;
  let changes = Promise.resolve();
  async function action(name: string, item: string, zh: boolean) {
    scope.signal.throwIfAborted();
    const unavailable = () => Error(zh ? '模型不可用，请检查部署和共享权限' : 'Check model availability and sharing permissions');
    const allowed = peers().map(pairing).filter(key => settings.allowed.includes(key));
    if (name === 'device') return save({ allowed });
    if (name === 'allow' || name === 'revoke') {
      const grant = name === 'allow';
      if (grant && !peers().some(it => pairing(it) === item && it.inbound)) throw unavailable();
      return save({ ...settings, allowed: grant ? [...new Set([...allowed, item])] : allowed.filter(key => key !== item) });
    }
    if (name === 'find' || name === 'select') {
      const [key, voice, processing] = item.split('|');
      let choices = catalog.voices();
      if (key) {
        const link = outbound(key);
        if (!links || !link) throw unavailable();
        found.delete(key);
        const list = await forward<unknown>(links, link.serverId, { op: 'list' }, scope.signal).catch(() => undefined);
        if (!Array.isArray(list) || !outbound(key)) throw unavailable();
        choices = peerVoices(list);
        found.set(key, choices);
      }
      if (name === 'find') return;
      const choice = choices.find(it => it.id === voice && it.capabilities.processing === processing);
      if (!choice) throw unavailable();
      await save({ selected: { voice: choice.id, title: choice.title, processing: choice.capabilities.processing,
        ...(key ? { peer: key } : {}) }, allowed });
      preheat();
      return;
    }
    const entry = catalog.entries.get(item);
    const runtime = entry?.provider.runtime;
    if (!entry || !runtime) throw unavailable();
    if (name === 'cancel' && task?.model === item) { task.controller.abort(); return; }
    if (task) throw unavailable();
    if (name === 'install' && !entry.available) {
      const controller = new AbortController();
      failed = undefined;
      const signal = AbortSignal.any([entry.lifetime.signal, controller.signal, AbortSignal.timeout(limit.installTimeoutMs)]);
      const done = runtime.install(signal).then(async () => {
        if (!await entry.provider.ready()) throw unavailable();
        if (!entry.lifetime.signal.aborted) entry.available = true;
      }).catch(error => {
        if (!controller.signal.aborted && !entry.lifetime.signal.aborted) {
          failed = item;
          console.error('[speech-output] model install failed:', item, error instanceof Error ? error.message : String(error));
        }
      })
        .finally(() => { task = undefined; });
      task = { model: item, startedAt: Date.now(), controller, done };
    } else if (name === 'remove' && entry.available) {
      const target = settings.selected;
      if (target && !target.peer && catalog.get(target.voice) === entry) await save({ allowed });
      entry.available = false;
      streams.revoke();
      try { await runtime.remove(); }
      catch (error) { entry.available = await entry.provider.ready(); throw error; }
    } else throw unavailable();
  }

  scope.onDispose(async () => {
    streams.revoke(true);
    await changes;
    await catalog.close();
    await task?.done;
  });

  async function openDirect(options: { voice?: string; reply?: boolean; signal: AbortSignal }) {
    scope.signal.throwIfAborted();
    options.signal.throwIfAborted();
    const signal = AbortSignal.any([scope.signal, options.signal]);
    const requestReply = Boolean(options.reply);
    const requestedVoice = typeof options.voice === 'string' && options.voice.trim() ? options.voice.trim() : undefined;
    const selected = settings.selected;
    if (!requestedVoice && !selected) return { engine: 'device' as const };
    if (!requestedVoice && selected?.peer) {
      const key = selected.peer;
      const link = outbound(key);
      if (!links || !link) throw Error('Speech server unavailable');
      const source = await peerSource(links, link.serverId, selected, signal, requestReply);
      const onDispose = () => source.close?.();
      scope.signal.addEventListener('abort', onDispose, { once: true });
      return {
        engine: 'server' as const,
        reply: source.reply,
        capabilities: source.capabilities,
        stream: (text: string | AsyncIterable<string>, streamSignal: AbortSignal) =>
          source.stream(text, AbortSignal.any([streamSignal, scope.signal])),
        close: () => {
          scope.signal.removeEventListener('abort', onDispose);
          source.close?.();
        },
      };
    }
    const voice = requestedVoice ?? selected?.voice;
    const entry = typeof voice === 'string' ? catalog.get(voice) : undefined;
    const preset = entry?.voices.find(it => it.id === voice);
    if (!entry || !preset || (!requestedVoice && preset.capabilities.processing !== selected?.processing)) {
      throw Error('Speech provider unavailable');
    }
    if (!await entry.provider.ready()) throw Error('Speech provider unavailable');
    signal.throwIfAborted();
    const target: Target = { voice: preset.id, title: preset.title, processing: preset.capabilities.processing };
    const source = localSource(entry, target, requestReply);
    return {
      engine: 'server' as const,
      reply: source.reply,
      capabilities: source.capabilities,
      stream: (text: string | AsyncIterable<string>, streamSignal: AbortSignal) =>
        source.stream(text, AbortSignal.any([streamSignal, scope.signal, entry.lifetime.signal])),
      close: () => source.close?.(),
    };
  }

  return {
    services: {
      providers: catalog.service(),
      direct: { version: '1.0.0', openStream: openDirect },
    },
    queries: { 'riffet.speech-output/synthesize': { run: query } },
    page: {
      read({ locale, canManageServer, path }) {
        return modelPage({
          zh: locale.toLowerCase().startsWith('zh'), admin: !!canManageServer, path,
          catalog, installing: task, failed, ...settings, peers: peers(), found,
        });
      },
      run({ locale, canManageServer }, name, item) {
        if (!canManageServer) throw Error('Administrator access required');
        const next = changes.then(() => action(name, item ?? '', locale.toLowerCase().startsWith('zh')));
        changes = next.catch(() => {});
        return next;
      },
    },
  };
}
