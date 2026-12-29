import type { ServerResponse } from 'node:http';
import type WebSocket from 'ws';
import { constants as zlibConstants, createGzip, type Gzip } from 'node:zlib';
import { SYNC_BUDGET, type SyncFrame } from '../../../../packages/contracts/src/sync.js';
import type { TimelineSnapshot } from '../timeline/service.js';
import { sessionReferenceRowsForClient } from '../native/client-features.js';

/*
 * One sync v3 stream (docs/SYNC-V3.md, 传输). The cursor (<generation>:<seq>) marks where a client
 * holds the lane, on rows frames and on a snapshot's final part.
 *
 * Two queues share the connection. A control frame (status, runs, outline, …) is written the moment it
 * arrives. Transcript frames (rows, reset, snapshot parts) are written one per turn of the event loop,
 * and only while what the socket still holds is under about one frame, so a control frame is never
 * queued behind more than one of them. A snapshot is read a part at a time as it goes out.
 *
 * A reader that cannot keep up is let go: over `slowBacklog` at two heartbeats running, or over
 * `maxBacklog` at any moment, counting what the socket, the encoder and the transcript queue hold.
 */

export interface SyncConnectionOptions {
  pingMs?: number;
  slowBacklog?: number;
  maxBacklog?: number;
  sessionReferences?: boolean;
}

type RowsFrame = Extract<SyncFrame, { type: 'rows' }>;
type SnapshotParts = ReturnType<TimelineSnapshot['parts']>;
type Queued = { kind: 'frame'; text: string; bytes: number } | { kind: 'snapshot'; snapshot: TimelineSnapshot; parts: SnapshotParts };

const MB = 1024 * 1024;
/** What the socket may hold before the next transcript frame waits for it to drain. */
const HIGH_WATER = SYNC_BUDGET.frameBytes;
const DRAIN_POLL_MS = 100;
/** How long a reader that was let go has to take what was already written before the socket closes. */
const CLOSE_GRACE_MS = 3_000;

type WireFrame = SyncFrame | { type: 'ping' };

interface SyncWire {
  readonly ended: boolean;
  readonly backlog: number;
  onClose(listener: () => void): void;
  /** Optional signal for SSE; a WebSocket's buffered amount is checked on the same drain poll. */
  watchDrain?(listener: () => void): () => void;
  format(frame: WireFrame, id?: string): string;
  write(frames: readonly string[]): void;
  end(): void;
  destroy(): void;
}

function sseWire(raw: ServerResponse, gzip: boolean): SyncWire {
  const encoder = gzip ? createGzip() : undefined;
  raw.writeHead(200, {
    'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    ...(encoder ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}),
  });
  if (encoder) {
    // Forwarded by hand so closing the response and encoder cannot write after the response ends.
    encoder.on('data', (chunk: Buffer) => { if (!raw.destroyed && !raw.writableEnded) raw.write(chunk); });
    encoder.on('end', () => { if (!raw.destroyed && !raw.writableEnded) raw.end(); });
    encoder.on('error', () => raw.destroy());
    raw.once('close', () => encoder.destroy());
  }
  const wire: SyncWire = {
    get ended() { return raw.destroyed || raw.writableEnded || encoder?.writableEnded === true; },
    get backlog() { return raw.writableLength + (encoder?.writableLength ?? 0); },
    onClose(listener) { if (raw.destroyed || raw.closed) listener(); else raw.once('close', listener); },
    watchDrain(listener) { raw.once('drain', listener); return () => raw.off('drain', listener); },
    format: (frame, id) => `event: ${frame.type}\n${id ? `id: ${id}\n` : ''}data: ${frame.type === 'ping' ? '{}' : JSON.stringify(frame)}\n\n`,
    write(frames) {
      const text = frames.join('');
      if (!encoder) { raw.write(text); return; }
      encoder.write(text);
      encoder.flush(zlibConstants.Z_SYNC_FLUSH);
    },
    end() { if (encoder) encoder.end(); else raw.end(); },
    destroy() { encoder?.destroy(); raw.destroy(); },
  };
  wire.write(['retry: 1000\n: connected\n\n']);
  return wire;
}

function socketWire(socket: WebSocket): SyncWire {
  socket.on('error', () => socket.terminate());
  socket.on('message', () => socket.close(1008, 'The sync stream is read-only'));
  return {
    get ended() { return socket.readyState !== socket.OPEN; },
    get backlog() { return socket.bufferedAmount; },
    onClose(listener) { if (socket.readyState === socket.CLOSED) listener(); else socket.once('close', listener); },
    format: (frame, id) => JSON.stringify({ frame, id }),
    write(frames) {
      for (const frame of frames) {
        if (socket.readyState !== socket.OPEN) return;
        socket.send(frame);
      }
    },
    end: () => socket.close(1013, 'Sync stream interrupted'),
    destroy: () => socket.terminate(),
  };
}

export class SyncConnection {
  private readonly queue: Queued[] = [];
  private queuedBytes = 0;
  private scheduled = false;
  private cancelDrain: (() => void) | undefined;
  private lagging = false;
  private readonly heartbeat: ReturnType<typeof setInterval>;
  private closeTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly slowBacklog: number;
  private readonly maxBacklog: number;
  private readonly sessionReferences: boolean;

  /** Takes over the response hijacked by the caller. A gzip context lives for the whole stream. */
  static sse(response: ServerResponse, options: SyncConnectionOptions & { gzip: boolean }): SyncConnection {
    return new SyncConnection(sseWire(response, options.gzip), options);
  }

  static webSocket(socket: WebSocket, options: SyncConnectionOptions): SyncConnection {
    return new SyncConnection(socketWire(socket), options);
  }

  private constructor(private readonly wire: SyncWire, options: SyncConnectionOptions) {
    this.slowBacklog = options.slowBacklog ?? 8 * MB;
    this.maxBacklog = options.maxBacklog ?? 32 * MB;
    this.sessionReferences = options.sessionReferences ?? true;
    this.heartbeat = setInterval(() => this.beat(), options.pingMs ?? SYNC_BUDGET.pingMs);
    wire.onClose(() => this.dispose());
  }

  get ended(): boolean { return this.wire.ended; }

  /** Bytes written but not yet sent, and the transcript frames queued behind them. */
  get backlog(): number { return this.wire.backlog + this.queuedBytes; }

  /** Runs `listener` once the stream has closed; at once if it has. */
  onClose(listener: () => void): void { this.wire.onClose(listener); }

  control(frame: SyncFrame): void {
    if (this.ended) return;
    this.wire.write([this.wire.format(frame)]);
    this.limit();
  }

  /** Writes a related batch of control frames (e.g. run + status + control) in a single write and gzip flush. */
  controls(frames: readonly SyncFrame[]): void {
    if (this.ended || !frames.length) return;
    this.wire.write(frames.map(frame => this.wire.format(frame)));
    this.limit();
  }

  rows(frame: RowsFrame): void {
    this.enqueue(this.wire.format({ ...frame, upserts: sessionReferenceRowsForClient(frame.upserts, this.sessionReferences) }, `${frame.generation}:${frame.to}`));
  }

  snapshot(snapshot: TimelineSnapshot): void {
    if (this.ended) return;
    this.queue.push({ kind: 'snapshot', snapshot, parts: snapshot.parts() });
    this.pump();
  }

  /** The lane started over: nothing queued for the old generation goes out; the reset and then `snapshot` do. */
  reset(frame: Extract<SyncFrame, { type: 'reset' }>, snapshot: TimelineSnapshot): void {
    this.queue.length = 0;
    this.queuedBytes = 0;
    this.enqueue(this.wire.format(frame));
    this.snapshot(snapshot);
  }

  /** Ends the stream at once (a revoked credential, a reader too far behind). */
  destroy(): void {
    this.queue.length = 0;
    this.queuedBytes = 0;
    this.wire.destroy();
  }

  // ---- writing -----------------------------------------------------------------------------

  private enqueue(text: string): void {
    if (this.ended) return;
    const bytes = Buffer.byteLength(text);
    this.queue.push({ kind: 'frame', text, bytes });
    this.queuedBytes += bytes;
    if (this.limit()) this.pump();
  }

  private pump(): void {
    if (this.scheduled || this.cancelDrain || !this.queue.length || this.ended) return;
    this.scheduled = true;
    setImmediate(() => { this.scheduled = false; this.step(); });
  }

  /** Writes the next transcript frame, once the socket has taken what came before. */
  private step(): void {
    if (this.ended) return;
    if (this.wire.backlog > HIGH_WATER) { this.waitForDrain(); return; }
    const head = this.queue[0];
    if (!head) return;
    if (head.kind === 'frame') {
      this.queue.shift();
      this.queuedBytes -= head.bytes;
      this.wire.write([head.text]);
    } else {
      let next: ReturnType<SnapshotParts['next']>;
      try { next = head.parts.next(); }
      catch (error) {
        // The rows could not be read: the client reconnects and is sent a snapshot again.
        console.warn('[sync] reading a snapshot failed:', error);
        this.end();
        return;
      }
      if (next.done || next.value.final) this.queue.shift();
      if (!next.done) {
        const { generation, asOfSeq, hasBefore } = head.snapshot;
        const { part, final, rows } = next.value;
        this.wire.write([this.wire.format({ type: 'snapshot', generation, asOfSeq, part, final, rows: sessionReferenceRowsForClient(rows, this.sessionReferences), hasBefore }, final ? `${generation}:${asOfSeq}` : undefined)]);
      }
    }
    this.pump();
  }

  private waitForDrain(): void {
    if (this.cancelDrain) return;
    const resume = () => {
      this.cancelDrain?.();
      this.cancelDrain = undefined;
      this.pump();
    };
    // The gzip encoder and WebSocket may free space without an SSE socket's drain event.
    const stop = this.wire.watchDrain?.(resume);
    const timer = setTimeout(resume, DRAIN_POLL_MS);
    this.cancelDrain = () => { clearTimeout(timer); stop?.(); };
  }

  /** False, and the stream is gone, when the backlog is past the ceiling. */
  private limit(): boolean {
    if (this.backlog <= this.maxBacklog) return true;
    this.destroy();
    return false;
  }

  private beat(): void {
    if (this.ended) return;
    // A reader is slow only when it is still over the limit a full heartbeat later.
    const behind = this.backlog > this.slowBacklog;
    if (behind && this.lagging) { this.end(); return; }
    this.lagging = behind;
    // A named event rather than a comment: the browser only sees events, and uses this one to spot a dead stream.
    this.wire.write([this.wire.format({ type: 'ping' })]);
  }

  /** Ends the stream after what was written; the socket goes if the reader does not take it in time. */
  private end(): void {
    if (this.ended) return;
    this.queue.length = 0;
    this.queuedBytes = 0;
    this.wire.end();
    this.closeTimer = setTimeout(() => this.wire.destroy(), CLOSE_GRACE_MS);
    this.closeTimer.unref();
  }

  private dispose(): void {
    clearInterval(this.heartbeat);
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.queue.length = 0;
    this.queuedBytes = 0;
    this.cancelDrain?.();
    this.cancelDrain = undefined;
  }
}
