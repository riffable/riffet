import { useEffect, useState } from 'react';
import type { GitLog } from '@contracts';
import { usePluginHost } from '@riffet/plugin-web';
import type { CodeApi } from './data';
import type { Messages } from './messages';
import type { Vcs } from './useVcs';

const OUTGOING_LISTED = 100;

/**
 * What a push would send, as the IDE's Push dialog lists it: the branch and where it goes (its upstream, or
 * a new branch of the same name on the remote), the commits not there yet, and Push. Never forced.
 */
export function PushPanel({ api, vcs, messages: m, onPushed }: { api: CodeApi; vcs: Vcs; messages: Messages; onPushed(): void }) {
  const { ui, notify } = usePluginHost();
  const [log, setLog] = useState<{ value?: GitLog; error?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    api.log({ outgoing: true, limit: OUTGOING_LISTED }, controller.signal).then((value) => setLog({ value }), (error: unknown) => { if (!controller.signal.aborted) setLog({ error: notify.errorText(error, m.loadFailed) }); });
    return () => controller.abort();
  }, [api]); // eslint-disable-line react-hooks/exhaustive-deps
  const branch = vcs.branch;
  const remote = branch?.remotes.includes('origin') ? 'origin' : branch?.remotes[0];
  const target = branch?.upstream ?? (remote && branch ? m.push.newTarget(remote, branch.branch) : '');
  const commits = log?.value?.commits ?? [];
  return (
    <div className="grid gap-2">
      <div className="flex min-w-0 items-center gap-2 px-3 pt-3 text-xs">
        <span className="min-w-0 truncate font-medium text-fg">{branch ? m.push.title(branch.branch, target) : m.push.loading}</span>
        <span className="flex-1" />
        {log?.value && <span className="shrink-0 tabular-nums text-fg-3">{log.value.more ? `${OUTGOING_LISTED}+` : m.push.commits(commits.length)}</span>}
      </div>
      <ul aria-label={m.push.commits(commits.length)} className="max-h-72 min-h-10 overflow-auto px-1.5">
        {!log && <li className="flex justify-center py-3"><ui.Spinner /></li>}
        {log?.error && <li className="px-1.5 py-2 text-xs text-danger" role="alert">{log.error}</li>}
        {log?.value && !commits.length && <li className="px-1.5 py-2 text-xs text-fg-3">{m.push.nothing}</li>}
        {commits.map((commit) => (
          <li key={commit.hash} title={commit.subject} className="flex h-6 min-w-0 items-center gap-2 rounded px-1.5 text-xs">
            <span className="min-w-0 flex-1 truncate text-fg-2">{commit.subject}</span>
            <span className="max-w-24 shrink-0 truncate text-fg-4">{commit.author}</span>
            <span className="shrink-0 font-mono text-2xs text-fg-4">{commit.hash.slice(0, 7)}</span>
          </li>
        ))}
      </ul>
      <div className="flex justify-end edge-t px-3 py-2">
        <ui.Button
          size="sm" variant="primary" busy={vcs.busy === 'push'} disabled={!commits.length || (Boolean(vcs.busy) && vcs.busy !== 'push')}
          onClick={() => { void vcs.push().then((pushed) => { if (pushed) onPushed(); }); }}
        >
          {m.push.push}
        </ui.Button>
      </div>
    </div>
  );
}
