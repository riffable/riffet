import { SPEECH_OUTPUT_BUDGET as limit } from '@contracts';
import type { LinkInfo, SpeechCapabilities, SpeechMeter, SpeechProvider } from '@riffet/plugin-api';

export const pairing = (link: LinkInfo) => link.serverId + '@' + link.createdAt;
export const online = (link: LinkInfo) => link.outbound && link.state === 'online';

export interface Voice {
  /** owner/provider/voice. Local display names may collide across packages. */
  id: string;
  title: string;
  languages: readonly string[];
  capabilities: SpeechCapabilities;
}

export interface Target {
  voice: string;
  title: string;
  processing: SpeechCapabilities['processing'];
  /** Identifies a specific pairing, not just a machine. */
  peer?: string;
}

const name = (s: unknown): s is string => typeof s === 'string' && !!s.trim() && s.length <= 160;
const part = (s: unknown): s is string => name(s) && s.length <= 64 && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(s);

export function validTarget(target: Target) {
  return typeof target?.voice === 'string' && target.voice.split('/').length === 3 && target.voice.split('/').every(part)
    && name(target.title) && (target.processing === 'local' || target.processing === 'external')
    && (target.peer === undefined || (name(target.peer) && target.processing === 'local'));
}

function validVoice(voice: Voice) {
  return !!voice?.capabilities && validCapabilities(voice.capabilities)
    && validTarget({ voice: voice.id, title: voice.title, processing: voice.capabilities.processing })
    && Array.isArray(voice.languages) && voice.languages.every(name);
}

export function validCapabilities(caps: SpeechCapabilities) {
  return !!caps && ['local', 'external'].includes(caps.processing)
    && ['segment', 'incremental'].includes(caps.input) && ['batch', 'stream'].includes(caps.output)
    && ['cooperative', 'restart', 'discard'].includes(caps.cancellation)
    && Number.isSafeInteger(caps.maxSegmentChars) && caps.maxSegmentChars >= 2
    && caps.maxSegmentChars <= limit.maxSegmentChars
    && Number.isSafeInteger(caps.concurrency) && caps.concurrency > 0;
}

export function peerVoices(list: unknown): Voice[] {
  if (!Array.isArray(list) || list.length > limit.maxVoices
    || !list.every(item => validVoice(item) && item.capabilities.processing === 'local')
    || new Set(list.map(item => item.id)).size !== list.length) throw Error('Invalid speech catalog');
  return list;
}

export function describe(owner: string, provider: SpeechProvider): Voice[] {
  if (!part(owner) || !part(provider.id) || !name(provider.title) || !Array.isArray(provider.voices) || !provider.voices.length
    || provider.voices.length > limit.maxVoices || typeof provider.createSession !== 'function'
    || typeof provider.ready !== 'function') throw Error('Invalid speech provider');
  if (provider.runtime && (provider.capabilities.processing !== 'local' || !Number.isSafeInteger(provider.runtime.downloadBytes)
    || provider.runtime.downloadBytes < 0 || typeof provider.runtime.install !== 'function'
    || typeof provider.runtime.remove !== 'function')) throw Error('Invalid speech runtime');
  if (!Number.isSafeInteger(provider.capabilities.maxSegmentChars)
    || !provider.voices.every(v => part(v.id) && name(v.title) && Array.isArray(v.languages)
      && v.languages.length <= limit.maxVoices && v.languages.every(name))) throw Error('Invalid speech voices');
  const capabilities = Object.freeze({
    ...provider.capabilities,
    maxSegmentChars: Math.min(limit.maxSegmentChars, provider.capabilities.maxSegmentChars),
  });
  const list = provider.voices.map(voice => ({
    id: [owner, provider.id, voice.id].join('/'),
    title: voice.title && voice.title !== 'default' ? provider.title + ' · ' + voice.title : provider.title,
    languages: [...voice.languages], capabilities,
  }));
  if (!list.every(validVoice) || new Set(list.map(item => item.id)).size !== list.length) throw Error('Invalid speech voices');
  return list;
}

/** Completed segments only. No text, audio, or per-client data survives playback. */
export class Timings {
  private history: ReturnType<SpeechMeter['finish']>[] = [];

  record(metrics: ReturnType<SpeechMeter['finish']>) {
    this.history.push(metrics);
    if (this.history.length > limit.statsWindow) this.history.shift();
  }

  snapshot() {
    const samples = this.history.length;
    if (!samples) return;
    const median = (field: 'firstAudioMs' | 'rtf' | 'bufferMs') =>
      this.history.map(it => it[field]).sort((a, b) => a - b)[Math.floor(samples / 2)];
    return { firstAudioMs: median('firstAudioMs'), rtf: median('rtf'), bufferMs: median('bufferMs'), samples };
  }
}
