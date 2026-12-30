import { SPEECH_OUTPUT_BUDGET as limit } from '@contracts';
import type { ActivationScope, PluginService, SpeechProvider, SpeechProviderService } from '@riffet/plugin-api';
import { describe, type Voice } from './engine.js';

export interface Registered {
  id: string;
  provider: SpeechProvider;
  voices: Voice[];
  capabilities: Voice['capabilities'];
  available: boolean;
  lifetime: AbortController;
  preheat?: Promise<void>;
  busy: number;
}

/** Only the owner can withdraw its providers. A late disposer never removes a replacement. */
export class Catalog {
  readonly entries = new Map<string, Registered>();
  private disposing = new Set<Promise<void>>();
  constructor(private scope: ActivationScope, private changed: () => void, private registered: (entry: Registered) => void) {}

  service(): PluginService {
    const version = '1.1.0';
    return {
      version,
      forConsumer: (id, signal): SpeechProviderService => ({
        version, register: provider => this.register(id, signal, provider),
      }),
    };
  }

  private async register(owner: string, signal: AbortSignal, provider: SpeechProvider) {
    const voices = describe(owner, provider);
    const lifetime = new AbortController();
    const active = AbortSignal.any([this.scope.signal, signal]);
    const id = owner + '/' + provider.id;
    active.throwIfAborted();
    const available = await provider.ready();
    if (typeof available !== 'boolean') throw Error('Invalid speech readiness');
    active.throwIfAborted();
    if (this.entries.has(id) || this.entries.size >= limit.maxProviders
      || this.all().length + voices.length > limit.maxVoices) throw Error('Duplicate or excessive speech provider');
    const entry: Registered = { id, voices, capabilities: voices[0].capabilities, provider, available, busy: 0, lifetime };
    this.entries.set(id, entry);
    const remove = () => {
      active.removeEventListener('abort', remove);
      if (this.entries.get(id) !== entry) return;
      this.entries.delete(id);
      entry.lifetime.abort();
      this.changed();
      const done = Promise.resolve().then(() => provider.dispose?.()).catch(() => {}).finally(() => this.disposing.delete(done));
      this.disposing.add(done);
    };
    active.addEventListener('abort', remove, { once: true });
    this.registered(entry);
    return remove;
  }

  private all() { return [...this.entries.values()].flatMap(item => item.voices); }

  voices() { return [...this.entries.values()].flatMap(item => item.available ? item.voices : []); }

  get(voice: string) {
    const entry = this.entries.get(voice.slice(0, voice.lastIndexOf('/')));
    return entry?.available && entry.voices.some(item => item.id === voice) ? entry : undefined;
  }

  warm(entry: Registered) {
    if (entry.preheat || entry.busy || !entry.provider.warm) return;
    entry.preheat = Promise.resolve().then(() => entry.provider.warm!(entry.lifetime.signal))
      .catch(() => {}).finally(() => { entry.preheat = undefined; });
  }

  async close() {
    // The activation signal also belongs to every built-in registration.
    await Promise.allSettled(this.disposing);
  }
}
