/**
 * Streaming detector for OAuth device-authorization codes printed by CLIs
 * (`gh auth login/refresh`, `az login`, `gcloud`, ...). We only surface a code
 * when it sits next to explicit device-flow wording or a verification URL, so
 * ordinary `XXXX-XXXX` tokens in logs do not become cards.
 *
 * The scanner is deliberately dependency-free and fed decoded text chunks; it
 * keeps a rolling window so a code split across writes is still recovered.
 * Codes are ephemeral and must never be logged or persisted.
 */

export interface DeviceAuthCandidate {
  /** Uppercase normalized code, e.g. `3A09-3929`. */
  code: string;
  /** Verification page extracted from the surrounding text, when known. */
  verificationUri?: string;
  /** Best-effort provider key for the client, when recognizable. */
  provider?: 'github' | 'microsoft' | 'google' | 'generic';
}

const CODE_RE = /(?<![A-Z0-9])([A-Z0-9]{4}-[A-Z0-9]{4})(?![A-Z0-9])/gi;

// Strong device-flow wording in English and Chinese. A code needs one of these
// (or a verification URL) within the nearby window to be considered.
const CONTEXT_RE =
  /one[ -]?time code|one time code|device code|device verification|verification code|verify (?:your|the) device|enter (?:the )?(?:device )?code|copy (?:your|the) code|user code|一次性(?:密码|代码|验证码)|设备码|设备验证|验证码|授权码|请输入.{0,12}(?:码|代码)/i;

const URL_RE = /https?:\/\/[^\s"'<>()\[\]]+/gi;
const BARE_HOST_RE = /\b(github\.com|microsoft\.com|microsoftonline\.com|accounts\.google\.com)\b\/[^\s"'<>()\[\]]*/gi;

const WINDOW_BEFORE = 240;
const WINDOW_AFTER = 200;
const BUFFER_LIMIT = 8000;
const MAX_SEEN = 16;

/** Remove ANSI/OSC sequences so styling and our own handoff OSC do not interfere. */
export function stripAnsiForDetection(input: string): string {
  return input
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()][AB012]/g, '')
    .replace(/\x1b[=>]/g, '');
}

function normalizeCode(raw: string): string {
  return raw.toUpperCase();
}

function detectProvider(text: string, uri?: string): DeviceAuthCandidate['provider'] {
  const haystack = `${text}\n${uri ?? ''}`.toLowerCase();
  if (haystack.includes('github')) return 'github';
  if (haystack.includes('microsoft') || haystack.includes('microsoftonline') || haystack.includes('devicelogin')) return 'microsoft';
  if (haystack.includes('google')) return 'google';
  // gh's wording "one-time code" is GitHub-specific; the host line often arrives
  // in a later chunk than the code, so map it without waiting for the host.
  if (/one[ -]?time code/.test(haystack)) return 'github';
  return 'generic';
}

function pickVerificationUri(window: string, provider: DeviceAuthCandidate['provider']): string | undefined {
  const urls = window.match(URL_RE) ?? [];
  const deviceUrl = urls.find(u => /\/device|devicecode|verif|oauth\/(?:authorize|device)|user_code/i.test(u));
  if (deviceUrl) return deviceUrl.replace(/[.,;:]+$/, '');
  const anyUrl = urls[0];
  if (anyUrl) return anyUrl.replace(/[.,;:]+$/, '');
  // gh prints "open github.com in your browser" without the /login/device path.
  const bare = window.match(BARE_HOST_RE)?.[0];
  if (bare) {
    if (/^github\.com/i.test(bare)) return 'https://github.com/login/device';
    if (/microsoft|microsoftonline/i.test(bare)) return 'https://microsoft.com/devicelogin';
    return `https://${bare.replace(/^\/\//, '')}`;
  }
  if (provider === 'github') return 'https://github.com/login/device';
  if (provider === 'microsoft') return 'https://microsoft.com/devicelogin';
  return undefined;
}

/**
 * Scan one text window for a device code. Pure and exported for tests; the
 * streaming `DeviceCodeScanner` handles chunk boundaries and dedup.
 */
export function detectDeviceAuthInText(text: string): DeviceAuthCandidate[] {
  const clean = stripAnsiForDetection(text);
  const results: DeviceAuthCandidate[] = [];
  const seen = new Set<string>();
  CODE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CODE_RE.exec(clean)) !== null) {
    const code = normalizeCode(match[1]);
    if (seen.has(code)) continue;
    const start = Math.max(0, match.index - WINDOW_BEFORE);
    const end = Math.min(clean.length, match.index + match[0].length + WINDOW_AFTER);
    const window = clean.slice(start, end);
    const hasContext = CONTEXT_RE.test(window);
    const hasDeviceUrl = /\/device|devicecode|verif|user_code/i.test(window);
    if (!hasContext && !hasDeviceUrl) continue;
    seen.add(code);
    const provider = detectProvider(window);
    const verificationUri = pickVerificationUri(window, provider);
    results.push({ code, ...(verificationUri ? { verificationUri } : {}), provider });
  }
  return results;
}

/** Stateful, chunk-safe detector. One instance per terminal runtime. */
export class DeviceCodeScanner {
  private buffer = '';
  private readonly emitted = new Set<string>();

  feed(text: string): DeviceAuthCandidate[] {
    if (!text) return [];
    this.buffer = (this.buffer + text).slice(-BUFFER_LIMIT);
    const found = detectDeviceAuthInText(this.buffer);
    const fresh: DeviceAuthCandidate[] = [];
    for (const candidate of found) {
      if (this.emitted.has(candidate.code)) continue;
      this.emitted.add(candidate.code);
      fresh.push(candidate);
    }
    // Keep the dedup set bounded across long-lived sessions with rotating codes.
    if (this.emitted.size > MAX_SEEN) {
      const overflow = this.emitted.size - MAX_SEEN;
      let dropped = 0;
      for (const code of this.emitted) {
        this.emitted.delete(code);
        if (++dropped >= overflow) break;
      }
    }
    return fresh;
  }
}
