/**
 * Outbound allowlist-based terminal query stripper for legacy clients (`protocol <= 4`).
 *
 * Legacy terminal viewers (xterm.js / SwiftTerm / older clients) automatically synthesize replies
 * (DA1/2/3, DSR/CPR, DECRQM, OSC 4/10/11/12/52 color/clipboard reads, XTVERSION, Kitty queries,
 * etc.) when they receive terminal query escape sequences. Under `riffet-mux` (which already
 * answers queries locally at the PTY host), forwarding queries to legacy viewers would cause
 * duplicate replies to bounce back into the child's stdin.
 *
 * This stripper is a bounded, chunk-safe, UTF-8-safe state machine that removes ONLY the known
 * query sequences on the allowlist, splits mixed `OSC 4` / `OSC 10..12` payloads so colour
 * setters survive while `?` queries are stripped, and passes all other bytes through untouched.
 *
 * Clients on `protocol >= 5` disable emulator auto-replies themselves and bypass this stripper.
 */

const ESC = 0x1b;
const ENQ = 0x05;
const BEL = 0x07;
const BACKSLASH = 0x5c;
const LBRACKET = 0x5b; // '[' -> CSI
const RBRACKET = 0x5d; // ']' -> OSC
const UPPER_P = 0x50;  // 'P' -> DCS
const UPPER_Z = 0x5a;  // 'Z' -> DECID
const UNDERSCORE = 0x5f; // '_' -> APC

export const QUERY_STRIPPER_DEFAULT_MAX_BUFFER_BYTES = 4096;
export const QUERY_STRIPPER_DEFAULT_TIMEOUT_MS = 250;

const enum State {
  Ground = 0,
  Esc = 1,
  Csi = 2,
  Osc = 3,
  OscEsc = 4,
  Dcs = 5,
  DcsEsc = 6,
  Apc = 7,
  ApcEsc = 8,
}

export interface QueryStripperOptions {
  /** Maximum bytes buffered for an incomplete escape sequence before passing through verbatim. */
  maxBufferBytes?: number;
  /** Maximum milliseconds an incomplete sequence stays buffered before flushing verbatim. */
  pendingTimeoutMs?: number;
  /** Monotonic/epoch clock in milliseconds (injectable for tests). */
  now?: () => number;
}

const DA_BODY_RE = /^[?>=]?[0-9;]*$/;
const DSR_BODY_RE = /^(?:\??(?:5|6)|\?996)$/;
const DECRQM_BODY_RE = /^\??[0-9]+\$$/;
const DECREQTPARM_BODY_RE = /^[01]?$/;
const XTVERSION_BODY_RE = /^>0?$/;
const XTWINOPS_REPORT_BODY_RE = /^(?:11|13|14|15|16|18|19|20|21)(?:;[0-9]*)*$/;

function isCsiQuery(body: string, finalChar: string): boolean {
  switch (finalChar) {
    case 'c':
      return DA_BODY_RE.test(body);
    case 'n':
      return DSR_BODY_RE.test(body);
    case 'p':
      return DECRQM_BODY_RE.test(body);
    case 'x':
      return DECREQTPARM_BODY_RE.test(body);
    case 'q':
      return XTVERSION_BODY_RE.test(body);
    case 'u':
      return body === '?';
    case 't':
      return XTWINOPS_REPORT_BODY_RE.test(body);
    default:
      return false;
  }
}

function isDcsQuery(payload: string): boolean {
  return payload.startsWith('$q') || payload.startsWith('+q');
}

function isApcQuery(payload: string): boolean {
  if (!payload.startsWith('G')) return false;
  const semi = payload.indexOf(';');
  const control = semi === -1 ? payload.slice(1) : payload.slice(1, semi);
  if (!control) return false;
  for (const part of control.split(',')) {
    if (part === 'a=q') return true;
  }
  return false;
}

/**
 * Evaluates a complete OSC sequence (`ESC ] <payload> <terminator>`).
 * Returns:
 *   - `null` -> pass the original buffered bytes through unchanged;
 *   - `Uint8Array` (possibly length 0) -> replace the sequence with these bytes.
 */
function filterOsc(payload: string, terminator: readonly number[]): Uint8Array | null {
  const firstSemi = payload.indexOf(';');
  if (firstSemi === -1) return null;
  const cmd = payload.slice(0, firstSemi);
  const rest = payload.slice(firstSemi + 1);

  if (cmd === '4') {
    const parts = rest.split(';');
    while (parts.length > 0 && parts[parts.length - 1] === '') {
      parts.pop();
    }
    if (parts.length === 0) return null;
    let hasQuery = false;
    const kept: string[] = [];
    const pairLimit = parts.length - (parts.length % 2);
    for (let i = 0; i < pairLimit; i += 2) {
      const idx = parts[i]!;
      const spec = parts[i + 1]!;
      if (spec === '?' || idx === '?') {
        hasQuery = true;
      } else if (idx !== '' && spec !== '') {
        kept.push(idx, spec);
      }
    }
    if (parts.length % 2 === 1 && parts[parts.length - 1] === '?') {
      hasQuery = true;
    }
    if (!hasQuery) return null;
    if (!kept.length) return new Uint8Array(0);
    return buildOscBytes('4', kept.join(';'), terminator);
  }

  if (cmd === '10' || cmd === '11' || cmd === '12') {
    const parts = rest.split(';');
    let hasQuery = false;
    for (const part of parts) {
      if (part === '?') {
        hasQuery = true;
        break;
      }
    }
    if (!hasQuery) return null;
    const base = Number(cmd);
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]!;
      if (part === '?') continue;
      const chunk = buildOscBytes(String(base + i), part, terminator);
      chunks.push(chunk);
      total += chunk.length;
    }
    if (!chunks.length) return new Uint8Array(0);
    if (chunks.length === 1) return chunks[0]!;
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    return merged;
  }

  if (cmd === '52') {
    const secondSemi = rest.indexOf(';');
    if (secondSemi === -1) return null;
    const data = rest.slice(secondSemi + 1);
    if (data === '?') return new Uint8Array(0);
    return null;
  }

  return null;
}

function buildOscBytes(cmd: string, rest: string, terminator: readonly number[]): Uint8Array {
  const body = Buffer.from(`${cmd};${rest}`, 'utf8');
  const out = new Uint8Array(2 + body.length + terminator.length);
  out[0] = ESC;
  out[1] = RBRACKET;
  out.set(body, 2);
  for (let i = 0; i < terminator.length; i += 1) {
    out[2 + body.length + i] = terminator[i]!;
  }
  return out;
}

export class QueryStripper {
  private readonly maxBufferBytes: number;
  private readonly pendingTimeoutMs: number;
  private readonly now: () => number;

  private state: State = State.Ground;
  private pending: number[] = [];
  private pendingSince = 0;
  private textDecoder = new TextDecoder('utf-8');

  constructor(options?: QueryStripperOptions) {
    this.maxBufferBytes = options?.maxBufferBytes ?? QUERY_STRIPPER_DEFAULT_MAX_BUFFER_BYTES;
    this.pendingTimeoutMs = options?.pendingTimeoutMs ?? QUERY_STRIPPER_DEFAULT_TIMEOUT_MS;
    this.now = options?.now ?? Date.now;
  }

  /** Resets all buffered state. Must be called whenever a fresh snapshot replaces the stream. */
  reset(): void {
    this.state = State.Ground;
    this.pending.length = 0;
    this.pendingSince = 0;
    this.textDecoder = new TextDecoder('utf-8');
  }

  /** Number of bytes currently buffered waiting for sequence termination. */
  get bufferedBytes(): number {
    return this.pending.length;
  }

  /**
   * Flushes any incomplete buffered bytes verbatim if they have exceeded `pendingTimeoutMs`
   * (or unconditionally when `force` is true).
   */
  flushExpired(force = false): Uint8Array {
    if (!this.pending.length) return new Uint8Array(0);
    if (!force && this.pendingTimeoutMs > 0 && this.now() - this.pendingSince < this.pendingTimeoutMs) {
      return new Uint8Array(0);
    }
    const out = Uint8Array.from(this.pending);
    this.pending.length = 0;
    this.pendingSince = 0;
    this.state = State.Ground;
    return out;
  }

  /** Processes a UTF-8 string chunk and returns the filtered string chunk. */
  feed(text: string): string {
    if (!text) {
      const expired = this.flushExpired(false);
      return expired.length ? this.textDecoder.decode(expired, { stream: true }) : '';
    }
    const bytes = this.feedBytes(Buffer.from(text, 'utf8'));
    if (!bytes.length) return '';
    return this.textDecoder.decode(bytes, { stream: true });
  }

  /** Processes a raw byte chunk, safe across arbitrary chunk and UTF-8 boundaries. */
  feedBytes(chunk: Uint8Array): Uint8Array {
    const out: number[] = [];

    if (
      this.pending.length > 0 &&
      this.pendingTimeoutMs > 0 &&
      this.now() - this.pendingSince >= this.pendingTimeoutMs
    ) {
      this.emitPending(out);
      this.state = State.Ground;
    }

    for (let i = 0; i < chunk.length; i += 1) {
      const b = chunk[i]!;
      this.step(b, out);
    }

    return Uint8Array.from(out);
  }

  private startPending(b: number, nextState: State): void {
    this.pending.length = 0;
    this.pending.push(b);
    this.pendingSince = this.now();
    this.state = nextState;
  }

  private appendPending(b: number, out: number[]): boolean {
    if (this.pending.length + 1 > this.maxBufferBytes) {
      this.emitPending(out);
      out.push(b);
      this.state = State.Ground;
      return false;
    }
    this.pending.push(b);
    return true;
  }

  private emitPending(out: number[]): void {
    for (let i = 0; i < this.pending.length; i += 1) {
      out.push(this.pending[i]!);
    }
    this.pending.length = 0;
    this.pendingSince = 0;
  }

  private discardPending(): void {
    this.pending.length = 0;
    this.pendingSince = 0;
    this.state = State.Ground;
  }

  private step(b: number, out: number[]): void {
    switch (this.state) {
      case State.Ground: {
        if (b === ENQ) return;
        if (b === ESC) {
          this.startPending(b, State.Esc);
          return;
        }
        out.push(b);
        return;
      }

      case State.Esc: {
        if (b === LBRACKET) {
          if (this.appendPending(b, out)) this.state = State.Csi;
          return;
        }
        if (b === RBRACKET) {
          if (this.appendPending(b, out)) this.state = State.Osc;
          return;
        }
        if (b === UPPER_P) {
          if (this.appendPending(b, out)) this.state = State.Dcs;
          return;
        }
        if (b === UNDERSCORE) {
          if (this.appendPending(b, out)) this.state = State.Apc;
          return;
        }
        if (b === UPPER_Z) {
          this.discardPending();
          return;
        }
        if (b === ESC) {
          this.emitPending(out);
          this.startPending(b, State.Esc);
          return;
        }
        if (b === ENQ) {
          this.emitPending(out);
          this.state = State.Ground;
          return;
        }
        this.emitPending(out);
        out.push(b);
        this.state = State.Ground;
        return;
      }

      case State.Csi: {
        // Parameter bytes (0x30..0x3F) or intermediate bytes (0x20..0x2F).
        if ((b >= 0x30 && b <= 0x3f) || (b >= 0x20 && b <= 0x2f)) {
          this.appendPending(b, out);
          return;
        }
        // Final byte (0x40..0x7E) completes CSI.
        if (b >= 0x40 && b <= 0x7e) {
          if (!this.appendPending(b, out)) return;
          const body = Buffer.from(this.pending.slice(2, -1)).toString('latin1');
          const finalChar = String.fromCharCode(b);
          if (isCsiQuery(body, finalChar)) {
            this.discardPending();
          } else {
            this.emitPending(out);
            this.state = State.Ground;
          }
          return;
        }
        if (b === ESC) {
          this.emitPending(out);
          this.startPending(b, State.Esc);
          return;
        }
        if (b === ENQ) {
          this.emitPending(out);
          this.state = State.Ground;
          return;
        }
        this.emitPending(out);
        out.push(b);
        this.state = State.Ground;
        return;
      }

      case State.Osc: {
        if (b === BEL) {
          if (!this.appendPending(b, out)) return;
          const payload = Buffer.from(this.pending.slice(2, -1)).toString('utf8');
          const replacement = filterOsc(payload, [BEL]);
          if (replacement === null) {
            this.emitPending(out);
          } else {
            for (let i = 0; i < replacement.length; i += 1) out.push(replacement[i]!);
            this.pending.length = 0;
            this.pendingSince = 0;
          }
          this.state = State.Ground;
          return;
        }
        if (b === ESC) {
          if (this.appendPending(b, out)) this.state = State.OscEsc;
          return;
        }
        this.appendPending(b, out);
        return;
      }

      case State.OscEsc: {
        if (b === BACKSLASH) {
          if (!this.appendPending(b, out)) return;
          const payload = Buffer.from(this.pending.slice(2, -2)).toString('utf8');
          const replacement = filterOsc(payload, [ESC, BACKSLASH]);
          if (replacement === null) {
            this.emitPending(out);
          } else {
            for (let i = 0; i < replacement.length; i += 1) out.push(replacement[i]!);
            this.pending.length = 0;
            this.pendingSince = 0;
          }
          this.state = State.Ground;
          return;
        }
        this.handleInterruptedStringEsc(b, out);
        return;
      }

      case State.Dcs: {
        if (b === ESC) {
          if (this.appendPending(b, out)) this.state = State.DcsEsc;
          return;
        }
        this.appendPending(b, out);
        return;
      }

      case State.DcsEsc: {
        if (b === BACKSLASH) {
          if (!this.appendPending(b, out)) return;
          const payload = Buffer.from(this.pending.slice(2, -2)).toString('latin1');
          if (isDcsQuery(payload)) {
            this.discardPending();
          } else {
            this.emitPending(out);
            this.state = State.Ground;
          }
          return;
        }
        this.handleInterruptedStringEsc(b, out);
        return;
      }

      case State.Apc: {
        if (b === ESC) {
          if (this.appendPending(b, out)) this.state = State.ApcEsc;
          return;
        }
        this.appendPending(b, out);
        return;
      }

      case State.ApcEsc: {
        if (b === BACKSLASH) {
          if (!this.appendPending(b, out)) return;
          const payload = Buffer.from(this.pending.slice(2, -2)).toString('latin1');
          if (isApcQuery(payload)) {
            this.discardPending();
          } else {
            this.emitPending(out);
            this.state = State.Ground;
          }
          return;
        }
        this.handleInterruptedStringEsc(b, out);
        return;
      }
    }
  }

  /**
   * An `ESC` appeared inside an OSC/DCS/APC string, followed by a byte other than `\`.
   * Flush the unterminated string up to (excluding) that `ESC`, then re-interpret `ESC + b`.
   */
  private handleInterruptedStringEsc(b: number, out: number[]): void {
    // Last byte in `this.pending` is the ESC that triggered `*Esc`.
    const escIndex = this.pending.length - 1;
    for (let i = 0; i < escIndex; i += 1) {
      out.push(this.pending[i]!);
    }
    this.startPending(ESC, State.Esc);
    this.step(b, out);
  }
}
