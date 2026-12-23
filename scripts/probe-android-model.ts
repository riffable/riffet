import { CodexAppServer } from '../apps/server/src/backends/shared/codex-app-server.js';
import { readConfiguredMcpNames } from '../apps/server/src/backends/codex/extensions.js';
import { PROCESS_KIT_BUDGET, SERVER_BUDGET } from '../packages/contracts/src/budgets.js';

export interface VisionOptions {
  model: string;
  cwd: string;
  instructions: string;
  outputSchema: object;
  effort?: string;
}

export interface VisionSession {
  decide(path: string | null, prompt: string, signal: AbortSignal): Promise<string>;
  close(): Promise<void>;
}

/** One private model session per probe. Nothing in it can send a device action. */
export async function openVisionModel(options: VisionOptions): Promise<VisionSession> {
  const { model, cwd } = options;
  if (model.startsWith('claude:')) {
    const alias = model.slice('claude:'.length);
    if (!alias) throw Error('Missing Claude model');
    const { openClaudeVisionModel } = await import('./probe-android-claude.js');
    return openClaudeVisionModel({ ...options, model: alias });
  }
  let threadId: string | undefined;
  let active: {
    id?: string;
    text: string;
    finish: (value: string) => void;
    fail: (error: Error) => void;
  } | undefined;
  const transport = await CodexAppServer.start({
    executable: process.env.CODEX_CLI ?? 'codex', cwd,
    args: ['-c', 'check_for_update_on_startup=false'],
    onExit: error => active?.fail(error),
    onServerRequest: async () => { throw Error('Vision probe cannot approve tool requests'); },
    onNotification(method, event) {
      if (!active || event.threadId !== threadId) return;
      const turn = event.turn as { id: string; status: string } | undefined;
      const id = event.turnId ?? turn?.id;
      if (typeof id !== 'string') return;
      // A previous turn can finish late while the next turn/start is awaiting its reply.
      if (method === 'turn/started') active.id ??= id;
      if (active.id !== id) return;
      if (method === 'item/agentMessage/delta' && typeof event.delta === 'string') {
        if (active.text.length + event.delta.length > PROCESS_KIT_BUDGET.defaultOutputBytes) {
          active.fail(Error('Vision response too large'));
          return;
        }
        active.text += event.delta;
      }
      if (method === 'turn/completed') {
        if (turn?.status === 'completed') active.finish(active.text.trim());
        else active.fail(Error('Vision turn ' + turn?.status));
      }
    },
  });
  try {
    const names = await readConfiguredMcpNames(transport, cwd);
    if ([...names].some(name => !/^[\w-]+$/.test(name))) throw Error('Cannot isolate configured MCP servers');
    const { thread } = await transport.request<{ thread: { id: string } }>('thread/start', {
      cwd, model, approvalPolicy: 'never', sandbox: 'read-only', ephemeral: true,
      baseInstructions: options.instructions, developerInstructions: '',
      config: {
        project_doc_max_bytes: 0, 'features.apps': false, 'features.plugins': false, 'skills.bundled.enabled': false,
        'features.hooks': false, 'features.memories': false, 'features.shell_tool': false, web_search: 'disabled',
        ...Object.fromEntries([...names].map(name => ['mcp_servers.' + name + '.enabled', false])),
      },
    });
    threadId = thread.id;
    let previous = Promise.resolve();
    async function run(path: string | null, prompt: string, signal: AbortSignal) {
      signal.throwIfAborted();
      const done = new Promise<string>((finish, fail) => { active = { text: '', finish, fail }; });
      void done.catch(() => {}); // A notification may arrive before turn/start resolves.
      let acknowledged: string | undefined;
      let interrupting = false;
      let timer: NodeJS.Timeout | undefined;
      const cancel = () => {
        if (!active || !acknowledged || interrupting) return;
        interrupting = true;
        const pending = active;
        timer = setTimeout(() => pending.fail(Error('Interrupt unconfirmed')), SERVER_BUDGET.nativeStopDriverConfirmMs);
        void transport.request('turn/interrupt', { threadId, turnId: acknowledged }).catch(pending.fail);
      };
      signal.addEventListener('abort', cancel);
      try {
        const started = await transport.request<{ turn: { id: string } }>('turn/start', {
          threadId, model, outputSchema: options.outputSchema, effort: options.effort ?? 'low', sandboxPolicy: { type: 'readOnly', networkAccess: false },
          input: [{ type: 'text', text: prompt, text_elements: [] }, ...(path === null ? [] : [{ type: 'localImage', path }])],
        });
        acknowledged = started.turn.id;
        if (!acknowledged || !active || (active.id && active.id !== acknowledged)) {
          throw Error('Vision turn identity mismatch');
        }
        active.id = acknowledged;
        if (signal.aborted) cancel();
        const answer = await done;
        signal.throwIfAborted();
        return answer;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        active = undefined;
      }
    }
    return {
      decide(path: string | null, prompt: string, signal: AbortSignal) {
        const task = previous.then(() => run(path, prompt, signal));
        previous = task.then(() => {}, () => {});
        return task;
      },
      close: () => transport.dispose(),
    };
  } catch (error) {
    await transport.dispose();
    throw error;
  }
}
