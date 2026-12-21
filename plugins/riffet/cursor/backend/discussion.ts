import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { AgentDiscussionRequest } from '@riffet/plugin-api/experimental/agent';
import { discussionPrompt, redactSensitiveText, sessionIdEnv } from '@riffet/plugin-api/kit';
import { cursorCanReuseAccountLogin, cursorUsesAccountLogin, runCursor, withCursorConfigDir, type CursorLaunchProfile } from '../cli-driver.js';
import { MODEL_ID } from '../native/model-list.js';

// A private cli-config keeps the provider, default model and privacy settings. The owner’s
// permissions, extensions, rules and chat store do not belong to a text-only discussion.
const PROFILE_FIELDS = [
  'version', 'channel', 'network', 'bedrock', 'awsAuthRefresh', 'authInfo', 'privacyCache', 'serverConfigCache', 'model',
  'selectedModel', 'modelParameters', 'hasChangedDefaultModel', 'maxMode', 'maxModeAutoEnabled',
] as const;

async function readIfPresent(path: string): Promise<Buffer | undefined> {
  try { return await readFile(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

async function copyProviderConfig(owner: string, directory: string, allowAccountState: boolean): Promise<void> {
  const text = await readIfPresent(join(owner, 'cli-config.json'));
  if (!text) return;
  const config = JSON.parse(text.toString('utf8')) as Record<string, unknown>;
  if (!allowAccountState) {
    delete config.authInfo;
    delete config.privacyCache;
    delete config.serverConfigCache;
  }
  const settings = Object.fromEntries(PROFILE_FIELDS.filter(key => config[key] !== undefined).map(key => [key, config[key]]));
  await writeFile(join(directory, 'cli-config.json'), JSON.stringify(settings), { mode: 0o600 });
}

/** Cursor looks up account credentials through the OS, separately from CURSOR_CONFIG_DIR.
 * macOS needs the login keychain entry in the private home. Cleanup unlinks the entry.
 * File-store credentials are copied so CLI refreshes stay in the private home and Windows
 * needs no symbolic-link privileges. */
async function mountCursorLogin(home: string): Promise<void> {
  const ownerHome = homedir();
  if (process.platform === 'darwin') {
    const relative = join('Library', 'Keychains', 'login.keychain-db');
    const source = join(ownerHome, relative);
    const target = join(home, relative);
    const present = await access(source).then(() => true, error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    });
    if (present) {
      await mkdir(dirname(target), { recursive: true });
      await symlink(source, target, 'file');
    }
  }
  const source = process.platform === 'darwin' ? join(ownerHome, '.cursor', 'auth.json')
    : process.platform === 'win32' ? join(process.env.APPDATA || join(ownerHome, 'AppData', 'Roaming'), 'Cursor', 'auth.json')
    : join(process.env.XDG_CONFIG_HOME || join(ownerHome, '.config'), 'cursor', 'auth.json');
  const target = process.platform === 'darwin' ? join(home, '.cursor', 'auth.json')
    : process.platform === 'win32' ? join(home, 'AppData', 'Roaming', 'Cursor', 'auth.json')
    : join(home, '.config', 'cursor', 'auth.json');
  const auth = await readIfPresent(source);
  if (!auth) return;
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, auth, { mode: 0o600 });
}

/** Partial-output format: timestamped assistant chunks carry text. The model-call and final
 * flushes repeat the block. On a retry the CLI can repeat it without a model_call_id.
 * https://cursor.com/docs/cli/reference/output-format */
function cursorReply(onDelta: AgentDiscussionRequest['onDelta']) {
  let sent = '', block = '', possibleRepeat = '';
  let complete = false;
  const emit = (text: string) => {
    if (!text) return;
    onDelta(text);
    sent += text;
    block += text;
  };
  return {
    completed: () => complete,
    emitted: () => sent.length > 0,
    line(line: string) {
      if (!line.trim()) return;
      const event = JSON.parse(line);
      if (event.type === 'tool_call' || event.type === 'interaction_query') throw new Error('Cursor requested a tool during a text-only discussion');
      if (event.type === 'assistant') {
        const text = event.message.content.filter((part: { type: string }) => part.type === 'text').map((part: { text: string }) => part.text).join('');
        if (event.timestamp_ms === undefined || event.model_call_id !== undefined) {
          if (possibleRepeat && text === block + possibleRepeat) emit(possibleRepeat);
          possibleRepeat = '';
        } else {
          // Identical consecutive deltas are valid. Keep an ambiguous repeat until the next
          // delta or checkpoint identifies it, while forwarding other text immediately.
          emit(possibleRepeat);
          possibleRepeat = text === block ? text : '';
          if (!possibleRepeat) emit(text);
        }
      } else if (event.type === 'usage' || event.type === 'retry') {
        possibleRepeat = block = '';
      } else if (event.type === 'result') {
        if (event.is_error || event.subtype !== 'success') throw new Error('Cursor failed to answer the side chat');
        if (typeof event.result !== 'string' || !event.result.startsWith(sent)) throw new Error('Cursor returned inconsistent side chat output');
        emit(event.result.slice(sent.length));
        complete = true;
      }
    },
  };
}

function formatCursorError(stderr: string): string {
  // Redact the whole header value before the generic key/value redactor sees the auth scheme.
  const withoutAuthHeaders = stripVTControlCharacters(stderr).trim()
    .replace(/(\bAuthorization["']?[ \t]*[:=][ \t]*)(?:Bearer|Basic)[ \t]+[^\s,;]+/gi, '$1REDACTED');
  const clean = redactSensitiveText(withoutAuthHeaders);
  if (!clean) return 'Cursor side chat failed';
  if (clean.length <= 1000) return clean;
  // Single-line CLI errors put the reason first (e.g. `Cannot use this model: ... Available models: ...`);
  // keep both ends so neither the error headline nor a trailing cause is lost.
  return `${clean.slice(0, 600)}…${clean.slice(-350)}`;
}

function rejectedModel(stderr: string, model: string): boolean {
  const headline = `Cannot use this model: ${model}. Available models:`;
  return stripVTControlCharacters(stderr).split(/\r?\n/).some(line => line.trimStart().startsWith(headline));
}

export interface CursorDiscussionOptions {
  /** Flat model id to retry with if the CLI rejects a bracketed selector before emitting output. */
  fallbackModel?: string;
}

export async function streamCursorDiscussion(owner: CursorLaunchProfile, request: AgentDiscussionRequest, options?: CursorDiscussionOptions): Promise<void> {
  request.signal.throwIfAborted();
  const { model } = request;
  if (model && !MODEL_ID.test(model)) throw new Error('The selected Cursor model id is invalid');
  const fallbackModel = model?.includes('[') && options?.fallbackModel && !/[\[\]]/.test(options.fallbackModel) && MODEL_ID.test(options.fallbackModel)
    ? options.fallbackModel
    : undefined;
  const root = await mkdtemp(join(tmpdir(), 'riffet-cursor-discussion-'));
  try {
    const cwd = join(root, 'workspace');
    const home = join(root, 'home');
    const config = join(home, '.cursor');
    await Promise.all([mkdir(join(cwd, '.cursor'), { recursive: true }), mkdir(config, { recursive: true })]);
    const usesAccountLogin = cursorUsesAccountLogin(owner);
    const allowAccountState = !usesAccountLogin || cursorCanReuseAccountLogin(owner);
    if (usesAccountLogin && allowAccountState) await mountCursorLogin(home);
    await copyProviderConfig(owner.configDir, config, allowAccountState);
    // Even a custom gateway that ignores the CLI’s empty model tool list meets the local
    // preToolUse deny hook. Workspace hooks also cover launch wrappers with their own config dir.
    const hooks = JSON.stringify({ version: 1, hooks: { preToolUse: [{ command: 'exit 2', failClosed: true }] } });
    await Promise.all([writeFile(join(config, 'hooks.json'), hooks), writeFile(join(cwd, '.cursor/hooks.json'), hooks)]);
    const input = Buffer.from(request.system + '\n\n' + discussionPrompt(request.messages));
    const launch = withCursorConfigDir(owner, config, { followApiFront: false });
    const run = async (model: string | undefined) => {
      request.signal.throwIfAborted();
      const reply = cursorReply(request.onDelta);
      const result = await runCursor(launch, [
        '--print', '--mode', 'ask', '--output-format', 'stream-json', '--stream-partial-output',
        '--allowed-tools=', '--disable-indexing', '--trust', '--workspace', cwd,
        ...(model ? ['--model', model] : []),
      ], {
        cwd, isolatedHome: home, signal: request.signal, timeoutMs: null,
        env: { CURSOR_DATA_DIR: config, ...sessionIdEnv(request.sourceSessionId), ...(!allowAccountState ? { AGENT_CLI_CREDENTIAL_STORE: 'memory' } : {}) },
        input, onStdoutLine: reply.line,
      });
      return { reply, result };
    };
    let attempt = await run(model);
    request.signal.throwIfAborted();
    const { code, stderr, truncated } = attempt.result;
    if (model && fallbackModel && code !== null && code !== 0 && !truncated && !attempt.reply.emitted() && !attempt.reply.completed()
      && rejectedModel(stderr, model)) {
      attempt = await run(fallbackModel);
    }
    request.signal.throwIfAborted();
    if (attempt.result.truncated) throw new Error('Cursor side chat exceeded the output limit');
    if (attempt.result.code !== 0) throw new Error(formatCursorError(attempt.result.stderr));
    if (!attempt.reply.completed()) throw new Error('Cursor exited before finishing the side chat');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
