import { join, resolve } from 'node:path';
import { isWithinPath, samePathSync, waitFor } from '@riffet/plugin-api/kit';
import type { AgentHost } from '@riffet/plugin-api/experimental/agent';
import { BRIDGE_PLUGIN, bridgePluginDir, readJson } from './bridge.js';
import { editableComposer, eraseOwnedPaste, readyComposer, sha, wipeComposer } from './composer.js';
import type { PreparedAgySession } from './config.js';
import { AGY_ID, type AgyRecord } from './protocol.js';
import { matchesLaunchWorkspace, nativeStatus, owned, type Hub, type Runtime } from './runtime.js';
import { readAgySnapshot } from './storage.js';
import { mapAgySnapshot, mapLiveSnapshot } from './transcript.js';

export const mcpServerName = (sessionId: string) => `riffet_${sha(sessionId).slice(0, 16)}`;

/** Sessions from before native history keep their own data root under the session, with MCP in its config. */
const privateRoot = (paths: Pick<PreparedAgySession, 'root' | 'geminiDir'>) => samePathSync(paths.geminiDir, join(paths.root, 'native'));

/**
 * Where this launch's Riffet MCP server is declared: the session's own bridge plugin, so only this agy process
 * loads it; a private data root (layout 1) keeps it in that root's config as before.
 */
export const mcpConfigPath = (paths: Pick<PreparedAgySession, 'root' | 'geminiDir' | 'bridgeDir'>) =>
  privateRoot(paths) ? join(paths.geminiDir, 'config', 'mcp_config.json') : join(bridgePluginDir(paths), 'mcp_config.json');

type Control = Parameters<Parameters<AgentHost['terminals']['interact']>[1]>[0];

const MCP_VIEW_WAIT_MS = 2_000;
const MCP_LOAD_WAIT_MS = 3_000;
const MCP_CLOSE_SETTLE_MS = 100;
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

const until = async (check: () => Promise<boolean>, timeoutMs: number): Promise<boolean> =>
  Boolean(await waitFor(check, { timeoutMs, intervalMs: 150 }));

/**
 * agy (1.5.10) starts the MCP servers of an `--add-dir` plugin only when its MCP view opens or a message
 * arrives, and that message runs without them. Opening the view and closing it again starts them first.
 */
async function startPluginServers(runtime: Runtime, control: Control): Promise<void> {
  const { frame, reading } = await runtime.surface.read({ control });
  if (!frame || !readyComposer(reading)) {
    throw runtime.host.error('CLI_INTERACTION_REQUIRED', 'The Antigravity terminal has a draft or an open dialog', 409);
  }
  const capture = () => runtime.surface.read({ control, expectedEpoch: frame.epoch, expectedPane: frame, expectedOwnedText: '/mcp' });
  const read = async () => (await capture()).reading;
  const composerSlash = async () => {
    const { frame: current, reading } = await capture();
    if (!current || current.paneInMode || current.paneDead || current.truncated || current.grid.truncated || !reading.zones.composer) return false;
    if (reading.draftText !== undefined) return reading.draft !== 'placeholder' && reading.draftText.trim() === '/mcp';
    // When agy renders its slash-command dropdown below the composer, locateOverlay masks draftText
    // while keeping zones.composer; read the composer cells by column instead of UTF-16 slicing.
    const { input, continuationLeft } = reading.zones.composer;
    const lines: string[] = [];
    for (let y = input.top; y < input.bottom; y++) {
      let line = '';
      const left = y === input.top ? input.left : continuationLeft ?? input.left;
      for (let x = left; x < input.right; x++) {
        const cell = current.grid.cell(x, y);
        if (!cell || (x === left && cell.continuation) || (x === input.right - 1 && cell.width === 2)) return false;
        if (!cell.continuation) line += cell.char;
      }
      lines.push(line.trimEnd());
    }
    return lines.join('\n').trim() === '/mcp';
  };
  await control.paste('/mcp', false);
  if (!(await until(composerSlash, MCP_VIEW_WAIT_MS))) {
    await wipeComposer(control, read, undefined, eraseOwnedPaste('/mcp', false));
    throw runtime.host.error('AGY_INPUT_UNCONFIRMED', 'Antigravity has not confirmed the pasted input', 409);
  }
  await control.keys(['Enter']);
  const panelOpen = async () => {
    const { frame: current, reading } = await capture();
    return Boolean(current && !editableComposer(reading) && !current.paneInMode && !current.paneDead && !current.truncated
      && /\bMCP Servers\b/.test(current.grid.plainText()));
  };
  if (await until(panelOpen, MCP_VIEW_WAIT_MS)) await control.keys(['Escape']);
  if (!(await until(async () => readyComposer(await read()), MCP_VIEW_WAIT_MS))) {
    throw runtime.host.error('CLI_INTERACTION_REQUIRED', 'The Antigravity terminal has a draft or an open dialog', 409);
  }
}

/** Riffet's MCP tools must be loaded in agy before input is pasted, or the turn starts without them. */
export async function mcpReady(runtime: Runtime, control: Control): Promise<void> {
  const name = mcpServerName(runtime.context.session.id);
  const mcpPath = mcpConfigPath(runtime.launch);
  const mcpRoot = isWithinPath(resolve(runtime.launch.root), resolve(mcpPath)) ? runtime.launch.root : runtime.launch.bridgeDir;
  const config = await readJson(mcpPath, mcpRoot);
  if (!config?.mcpServers?.[name] || config.mcpServers[name].disabled === true) return;
  const served = privateRoot(runtime.launch) ? name : `${BRIDGE_PLUGIN}_${name}`;
  const states = async () => {
    const inventory = await runtime.rpc!.call('GetMcpServerStates', {});
    const server = Array.isArray(inventory.states) ? inventory.states.find((state: AgyRecord) => state.spec?.serverName === served) : undefined;
    return { inventory, server };
  };
  let { inventory, server } = await states();
  if (!server && inventory.isLoading !== true && !privateRoot(runtime.launch)) {
    await startPluginServers(runtime, control);
    await pause(MCP_CLOSE_SETTLE_MS);
    await until(async () => {
      ({ inventory, server } = await states());
      return server?.status === 'MCP_SERVER_STATUS_READY' || server?.status === 'MCP_SERVER_STATUS_ERROR';
    }, MCP_LOAD_WAIT_MS);
  }
  // Waiting does not fix a server agy failed to start (its shim moved, say): say so instead of holding the message.
  if (server?.status === 'MCP_SERVER_STATUS_ERROR') {
    const reason = typeof server.error === 'string' && server.error ? `: ${server.error.slice(0, 200)}` : '';
    throw runtime.host.error('AGY_MCP_UNAVAILABLE', `Antigravity could not start its Riffet tools${reason}`, 409);
  }
  if (
    inventory.isLoading === true ||
    server?.status !== 'MCP_SERVER_STATUS_READY' ||
    !Array.isArray(server.tools) ||
    server.tools.length === 0 ||
    !server.tools.some((tool: AgyRecord) => tool.name === 'read_context')
  ) {
    throw runtime.host.error('CLI_BUSY', 'Antigravity is loading its Riffet tools', 409);
  }
}

const MAX_CHILD_DEPTH = 8;

/** Accepts a Riffet MCP call only when its metadata proves it comes from this session's verified conversation. */
export async function validateMcp(hub: Hub, runtime: Runtime, metadata: Record<string, unknown>): Promise<void> {
  if (runtime.stopped || runtime.conflict || hub.closed) throw new Error('Antigravity binding is offline');
  await owned(runtime);
  const status = await nativeStatus(runtime);
  const id = runtime.host.view.session(runtime.context.session.id)?.nativeSessionId;
  if (!id || status?.conversation_id !== id || metadata['antigravity.google/root_conversation_id'] !== id) {
    throw new Error('Antigravity tool scope changed');
  }
  const current = metadata['antigravity.google/conversation_id'];
  if (typeof current !== 'string' || !AGY_ID.test(current)) throw new Error('Antigravity tool conversation is unavailable');
  if (current !== id) {
    let cursor = current;
    let directChildId: string | undefined;
    const visited = new Set<string>([current]);
    for (let depth = 0; depth < MAX_CHILD_DEPTH; depth++) {
      const snap = readAgySnapshot(runtime.launch.geminiDir, cursor);
      const parentId = snap?.metadata?.parentConversationId;
      if (snap?.metadata?.rootConversationId !== id || typeof parentId !== 'string' || !AGY_ID.test(parentId)) {
        throw new Error('Antigravity child lineage is unavailable');
      }
      if (depth === 0 && metadata['antigravity.google/parent_conversation_id'] !== parentId) {
        throw new Error('Antigravity child lineage is unavailable');
      }
      if (parentId === id) {
        directChildId = cursor;
        break;
      }
      if (visited.has(parentId)) throw new Error('Antigravity child lineage is unavailable');
      visited.add(parentId);
      cursor = parentId;
    }
    if (!directChildId) {
      throw new Error('Antigravity child lineage is unavailable');
    }
    const inLive =
      runtime.snapshot?.conversationId === id &&
      mapLiveSnapshot(runtime.snapshot, runtime.context.session.id).children.some(entry => entry.agentId === directChildId);
    if (!inLive) {
      const parent = await runtime.rpc!.snapshot(id);
      if (!mapAgySnapshot(parent).children.some(entry => entry.agentId === directChildId)) {
        throw new Error('Antigravity child is not active in this parent');
      }
    }
  } else if (metadata['antigravity.google/parent_conversation_id']) {
    throw new Error('Antigravity parent scope is inconsistent');
  }
  const hook = await readJson(join(runtime.launch.root, 'bridge', `${id}.json`), runtime.launch.root);
  if (
    hook?.nonce !== runtime.launch.nonce ||
    hook.at < runtime.launch.startedAt ||
    hook.payload?.conversationId !== id ||
    !(await matchesLaunchWorkspace(runtime, hook.payload))
  ) {
    throw new Error('Antigravity workspace identity is unavailable');
  }
  const artifact = typeof metadata['antigravity.google/artifacts_dir'] === 'string' ? metadata['antigravity.google/artifacts_dir'] : '';
  if (!artifact || !samePathSync(artifact, join(runtime.launch.geminiDir, 'antigravity-cli', 'brain', current))) {
    throw new Error('Antigravity tool artifacts are outside the session');
  }
}
