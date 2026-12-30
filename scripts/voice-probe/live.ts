import { isNativeBackendId } from '../../packages/contracts/src/agent-ids.js';
import { bootServer, probeDirs, sendAndWait, type ProbeServer } from '../probe-sync-e2e-lib.js';
import type { Feed } from './input.js';

const prompt = '只输出这两句话，不加解释，不使用工具。第一句是「最近一次构建失败。」第二句是「原因是缺少依赖。」';

/** This probe creates a fresh, single-turn session. It cannot read or steer an existing one. */
export function live(backendId: string, model?: string): Feed {
  if (!isNativeBackendId(backendId)) throw new Error('Unknown backend');
  return (push, signal) => new Promise<void>((resolve, reject) => {
    // A revision conflict must silence the player immediately. The isolated backend
    // continues to settle its own run independently of speech cancellation.
    trial(backendId, model, push, signal, reject).then(resolve, reject);
  });
}

async function trial(backendId: string, model: string | undefined, push: Parameters<Feed>[0],
  signal: AbortSignal, fail: (error: unknown) => void) {
  const dirs = await probeDirs('voice');
  let server: ProbeServer | undefined;
  try {
    server = await bootServer(dirs.stateDir);
    const { store, timeline, ingest } = server.services;
    const project = store.createProject(dirs.project, 'Voice probe');
    const { id } = await server.call<{ id: string }>('POST', '/api/sessions', {
      projectId: project.id, kind: 'native', title: 'Voice probe', backendId, model,
    });
    await timeline.ready(id, 'main');
    signal.throwIfAborted();
    const release = ingest.follow(id);
    const answers = new Set<string>();
    const unsubscribe = timeline.subscribe(id, 'main', change => {
      if (signal.aborted) return;
      try {
        // Opening a fresh lane can rebuild its empty timeline before any assistant row.
        if (change.type === 'reset' && answers.size) throw new Error('Timeline reset');
        if (change.type !== 'rows') return;
        if (change.deletes.some(key => answers.has(key))) throw new Error('Live answer removed');
        for (const row of change.upserts) if (row.kind === 'assistant') answers.add(row.key);
        push(change.upserts);
      } catch (error) {
        fail(error);
      }
    });
    try {
      const run = await sendAndWait(server, id, prompt, 60);
      if (run.state !== 'completed') throw new Error(`Backend run ${run.state}`);
      await ingest.read(id);
      await timeline.ready(id, 'main');
      const outline = timeline.outline(id, 'main');
      if (outline.turnCount !== 1 || outline.turns[0]?.status !== 'completed') throw new Error('Missing completed turn');
    } finally {
      unsubscribe();
      release();
    }
  } finally {
    try { await server?.close(); } finally { await dirs.remove(); }
  }
}
