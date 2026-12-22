import { TERMINAL_BINARY_PROTOCOL, type TerminalServerMessage } from '../../../../packages/contracts/src/index.js';
import { stripTerminalSequences } from '../../../../packages/plugin-api/src/kit/terminal-text.js';
import {
  MAX_UNACKED_CHARS, OutputTail, type TerminalObservation, type TerminalObserver,
  type TerminalRuntime, type TerminalSeed, type Viewer,
} from './shared.js';

/**
 * Splits a UTF-8 byte buffer so `complete` never ends mid-character.
 * Inspects at most the last 3 bytes in O(1) with zero allocation in the common complete case.
 */
export function splitCompleteUtf8(buf: Buffer): { complete: Buffer; carry: Buffer | undefined } {
  const len = buf.length;
  if (len === 0 || buf[len - 1]! < 0x80) return { complete: buf, carry: undefined };
  const min = Math.max(0, len - 3);
  let leadIndex = -1;
  for (let i = len - 1; i >= min; i -= 1) {
    const b = buf[i]!;
    if ((b & 0xc0) !== 0x80) {
      leadIndex = i;
      break;
    }
  }
  if (leadIndex < 0) return { complete: buf, carry: undefined };
  const lead = buf[leadIndex]!;
  let expectedLen: number;
  if (lead < 0x80) expectedLen = 1;
  else if (lead >= 0xc2 && lead <= 0xdf) expectedLen = 2;
  else if (lead >= 0xe0 && lead <= 0xef) expectedLen = 3;
  else if (lead >= 0xf0 && lead <= 0xf4) expectedLen = 4;
  else return { complete: buf, carry: undefined };
  if (len - leadIndex >= expectedLen) return { complete: buf, carry: undefined };
  return {
    complete: buf.subarray(0, leadIndex),
    carry: Buffer.from(buf.subarray(leadIndex)),
  };
}

/** Counts UTF-16 code units represented by a UTF-8 byte buffer in a single allocation-free pass. */
export function utf8ToUtf16Length(bytes: Uint8Array): number {
  let units = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    if (b < 0x80) units += 1;
    else if (b >= 0xc0) units += b >= 0xf0 ? 2 : 1;
  }
  return units;
}

function concatRawChunks(carry: Buffer | undefined, chunks: readonly { seq: number; data: Buffer }[]): Buffer {
  if (!carry?.length) {
    if (chunks.length === 0) return Buffer.alloc(0);
    if (chunks.length === 1) return chunks[0]!.data;
    return Buffer.concat(chunks.map(chunk => chunk.data));
  }
  if (chunks.length === 0) return carry;
  return Buffer.concat([carry, ...chunks.map(chunk => chunk.data)]);
}

/** The seed replaces everything this viewer shows, so it also replaces its debt of unacked output. */
export function sendSnapshot(
  viewer: Viewer,
  source: Pick<TerminalRuntime, 'sequence' | 'streamId'>,
  seed: TerminalSeed,
  seedMuxSeq?: number,
  rawSeedBytes?: Uint8Array,
): void {
  viewer.seeding = false;
  viewer.seedInFlight = false;
  viewer.minMuxSeq = seedMuxSeq;
  if (viewer.protocol >= TERMINAL_BINARY_PROTOCOL && !viewer.stripper && viewer.sendBinarySnapshot && rawSeedBytes) {
    viewer.unacked = viewer.seedChars = utf8ToUtf16Length(rawSeedBytes);
    try {
      viewer.sendBinarySnapshot(source.sequence, seed.cols, seed.rows, source.streamId, rawSeedBytes);
    } catch { /* A disconnected browser does not own the terminal process. */ }
    return;
  }
  let data = seed.data;
  if (viewer.stripper) {
    viewer.stripper.reset();
    data = viewer.stripper.feed(data);
  }
  viewer.unacked = viewer.seedChars = data.length;
  try { viewer.send({ type: 'snapshot', data, cols: seed.cols, rows: seed.rows, sequence: source.sequence, streamId: source.streamId }); } catch { /* A disconnected browser does not own the terminal process. */ }
}

/** Forward one Mux output batch, respecting each viewer's seed boundary and byte protocol. */
export function flushMuxOutput(
  id: string,
  runtime: TerminalRuntime,
  chunks: readonly { seq: number; data: Buffer }[],
  flushCarry: boolean,
  viewers: ReadonlySet<Viewer> | undefined,
  observers: ReadonlyMap<string, Set<TerminalObserver>>,
  reseed: (viewer: Viewer) => void,
): void {
  const combined = concatRawChunks(runtime.muxUtf8Carry, chunks);
  let complete: Buffer;
  if (flushCarry) {
    runtime.muxUtf8Carry = undefined;
    complete = combined;
  } else {
    const split = splitCompleteUtf8(combined);
    runtime.muxUtf8Carry = split.carry;
    complete = split.complete;
  }

  let minBatchSeq: number | undefined;
  let maxBatchSeq: number | undefined;
  if (chunks.length === 1) {
    minBatchSeq = maxBatchSeq = chunks[0]!.seq;
  } else if (chunks.length > 1) {
    minBatchSeq = maxBatchSeq = chunks[0]!.seq;
    for (let i = 1; i < chunks.length; i += 1) {
      const s = chunks[i]!.seq;
      if (s < minBatchSeq) minBatchSeq = s;
      if (s > maxBatchSeq) maxBatchSeq = s;
    }
  } else {
    minBatchSeq = maxBatchSeq = runtime.muxLastSeq;
  }

  if (complete.length > 0) {
    runtime.lastOutputAt = Date.now();
    runtime.sequence += 1;
    const seq = runtime.sequence;
    const streamId = runtime.streamId;

    let fullCharCount: number | undefined;
    const legacyViewers: Viewer[] = [];
    const filteredLegacyViewers: Array<{ viewer: Viewer; data: Buffer }> = [];

    for (const viewer of [...(viewers ?? [])]) {
      if (viewer.seeding || viewer.closed) continue;
      const minMuxSeq = viewer.minMuxSeq;
      const needsFilter = minMuxSeq !== undefined && minBatchSeq !== undefined && minBatchSeq <= minMuxSeq;
      if (needsFilter) {
        if (maxBatchSeq !== undefined && maxBatchSeq <= minMuxSeq) continue;
        const matching = chunks.filter(chunk => chunk.seq > minMuxSeq);
        if (!matching.length) continue;
        const filteredRaw = concatRawChunks(undefined, matching);
        const filteredBytes = flushCarry ? filteredRaw : splitCompleteUtf8(filteredRaw).complete;
        if (!filteredBytes.length) continue;
        if (viewer.protocol >= TERMINAL_BINARY_PROTOCOL && !viewer.stripper && viewer.sendBinaryOutput) {
          const chars = utf8ToUtf16Length(filteredBytes);
          if ((viewer.unacked += chars) > MAX_UNACKED_CHARS + viewer.seedChars) {
            reseed(viewer);
            continue;
          }
          try { viewer.sendBinaryOutput(seq, streamId, filteredBytes); } catch { /* Disconnected browsers do not own the terminal process. */ }
          continue;
        }
        filteredLegacyViewers.push({ viewer, data: filteredBytes });
        continue;
      }

      if (viewer.protocol >= TERMINAL_BINARY_PROTOCOL && !viewer.stripper && viewer.sendBinaryOutput) {
        fullCharCount ??= utf8ToUtf16Length(complete);
        if ((viewer.unacked += fullCharCount) > MAX_UNACKED_CHARS + viewer.seedChars) {
          reseed(viewer);
          continue;
        }
        try { viewer.sendBinaryOutput(seq, streamId, complete); } catch { /* Disconnected browsers do not own the terminal process. */ }
        continue;
      }
      legacyViewers.push(viewer);
    }

    const sendLegacy = (viewer: Viewer, text: string) => {
      if (viewer.seeding || viewer.closed || !text) return;
      let outgoingText = text;
      if (viewer.stripper) {
        const filtered = viewer.stripper.feed(text);
        if (!filtered) return;
        outgoingText = filtered;
      }
      if (viewer.protocol >= 3 && (viewer.unacked += outgoingText.length) > MAX_UNACKED_CHARS + viewer.seedChars) {
        reseed(viewer);
        return;
      }
      try { viewer.send({ type: 'output', data: outgoingText, sequence: seq, streamId }); } catch { /* Disconnected browsers do not own the terminal process. */ }
    };

    for (const item of filteredLegacyViewers) {
      sendLegacy(item.viewer, new TextDecoder('utf-8').decode(item.data));
    }

    const hasObservers = Boolean(observers.get(id)?.size);
    const needsBehaviour = Boolean(runtime.behaviour && (!runtime.agentReady || runtime.behaviour.startupError));
    if (legacyViewers.length > 0 || hasObservers || needsBehaviour) {
      const data = (runtime.muxDecoder ??= new TextDecoder('utf-8')).decode(complete, { stream: !flushCarry });
      if (data) {
        runtime.output.append(data);
        if (runtime.behaviour?.ready && !runtime.agentReady) {
          runtime.agentReady = runtime.behaviour.ready(stripTerminalSequences(runtime.output.tail(16 * 1024)));
        }
        for (const viewer of legacyViewers) {
          sendLegacy(viewer, data);
        }
        if (hasObservers) {
          deliver(observers.get(id), { type: 'output', terminalId: id, data, sequence: seq });
        }
      }
    } else {
      // Pure zero-copy path: avoid keeping a stale OutputTail or partial decoder state if an observer attaches later.
      if (runtime.output.length) runtime.output = new OutputTail();
      runtime.muxDecoder = undefined;
    }
  }
}

export function emitViewers(viewers: ReadonlySet<Viewer> | undefined, message: TerminalServerMessage, muxSeq: number | undefined, reseed: (viewer: Viewer) => void): void {
  for (const viewer of [...viewers ?? []]) {
    if (viewer.closed) continue;
    if (message.type === 'output') {
      if (viewer.seeding) continue;
      if (viewer.minMuxSeq !== undefined && muxSeq !== undefined && muxSeq <= viewer.minMuxSeq) continue;
      let outgoing = message;
      if (viewer.stripper) {
        const filtered = viewer.stripper.feed(message.data);
        if (!filtered) continue;
        if (filtered !== message.data) outgoing = { ...message, data: filtered };
      }
      if (viewer.protocol >= 3 && (viewer.unacked += outgoing.data.length) > MAX_UNACKED_CHARS + viewer.seedChars) {
        reseed(viewer);
        continue;
      }
      try { viewer.send(outgoing); } catch { /* Disconnected browsers do not own the terminal process. */ }
      continue;
    }
    if (message.type === 'commandBlock' || message.type === 'clipboard' || message.type === 'urlHandoff' || message.type === 'deviceAuth') {
      if (viewer.seeding) continue;
      try { viewer.send(message); } catch { /* Disconnected browsers do not own the terminal process. */ }
      continue;
    }
    try { viewer.send(message); } catch { /* Disconnected browsers do not own the terminal process. */ }
  }
}

export function deliver(group: ReadonlySet<TerminalObserver> | undefined, observation: TerminalObservation): void {
  if (!group || group.size === 0) return;
  for (const callback of [...group]) {
    try { callback(observation); } catch { /* Observers are best-effort hints; they must not interrupt terminal handling. */ }
  }
}
