import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { GitHead, GitRefs } from '@contracts';
import { usePluginHost, type MenuEntry } from '@riffet/plugin-web';
import type { CodeApi } from './data';
import type { Messages } from './messages';
import type { Vcs } from './useVcs';

const REMOTES_LISTED = 20;

/**
 * The branch in the page header, as the IDE's main toolbar shows it: the branch (or the short hash of a
 * detached HEAD) with the commits to push and to pull. Its menu holds the Git commands, then the local and
 * remote branches (read when it opens): choosing a local one checks it out, a remote one checks out a local
 * branch tracking it.
 */
export function BranchWidget({ api, head, vcs, messages: m, keys, onCommit, onPush, onShowLog, onSwitched }: {
  api: CodeApi;
  head: GitHead;
  vcs: Vcs;
  messages: Messages;
  keys: { commit: string; push: string };
  onCommit(): void;
  onPush(): void;
  onShowLog(): void;
  onSwitched(): void;
}) {
  const { ui, notify } = usePluginHost();
  const [refs, setRefs] = useState<{ list?: GitRefs; error?: string }>();
  const [switching, setSwitching] = useState(false);
  useEffect(() => setRefs(undefined), [api]);
  // The project's own: an answer for the project left behind is dropped.
  const current = useRef(api);
  current.current = api;
  const readRefs = (open: boolean) => {
    if (!open) return;
    const asked = api;
    api.refs().then(
      (list) => { if (current.current === asked) setRefs({ list }); },
      (error: unknown) => { if (current.current === asked) setRefs({ error: notify.errorText(error, m.loadFailed) }); },
    );
  };
  const switchBranch = (branch: string) => {
    if (switching || branch === head.branch) return;
    setSwitching(true);
    api.switchBranch(branch).then((list) => { setRefs({ list }); onSwitched(); }, (error: unknown) => notify.error(error, m.branches.switchFailed)).finally(() => setSwitching(false));
  };

  const icon = (name: Parameters<typeof ui.icon>[0]): ReactNode => { const Icon = ui.icon(name); return <Icon />; };
  const Branch = ui.icon('git-branch');
  const ChevronDown = ui.icon('chevron-down');
  const ahead = vcs.branch?.ahead ?? 0, behind = vcs.branch?.behind ?? 0;
  const busy = Boolean(vcs.busy) || switching;
  const trigger = (
    <ui.Button size="xs" variant="quiet" title={head.head} className="min-w-0 max-w-64 text-fg-2">
      {busy ? <ui.Spinner className="size-3" /> : <Branch />}
      <span className="truncate">{head.branch ?? head.short}</span>
      {ahead > 0 && <span aria-label={m.vcs.ahead(ahead)} className="tabular-nums">↑{ahead}</span>}
      {behind > 0 && <span aria-label={m.vcs.behind(behind)} className="tabular-nums">↓{behind}</span>}
      <ChevronDown className="text-fg-4" />
    </ui.Button>
  );
  if (!ui.Menu) return null;
  const commands: MenuEntry[] = [
    { kind: 'item', label: m.vcs.update, icon: icon('arrow-down'), disabled: busy || !vcs.branch?.upstream, onSelect: () => { void vcs.pull(); } },
    { kind: 'item', label: m.vcs.commit, icon: icon('check'), shortcut: keys.commit, onSelect: onCommit },
    { kind: 'item', label: m.vcs.push, icon: icon('arrow-up'), shortcut: keys.push, disabled: busy, onSelect: onPush },
    { kind: 'item', label: m.vcs.fetch, icon: icon('download'), disabled: busy, onSelect: () => { void vcs.fetchAll(); } },
    { kind: 'separator' },
    { kind: 'item', label: m.vcs.newBranch, icon: icon('plus'), disabled: busy, onSelect: () => { void vcs.newBranch(); } },
    { kind: 'item', label: m.changes.showLog, icon: icon('history'), onSelect: onShowLog },
  ];
  const branches: MenuEntry[] = !refs ? [{ kind: 'label', label: m.branches.loading }]
    : refs.error ? [{ kind: 'label', label: refs.error }]
      : refs.list?.branches.length ? refs.list.branches.map((branch) => ({
        kind: 'radio' as const, icon: icon('git-branch'), checked: branch.name === head.branch, disabled: busy || (branch.elsewhere && branch.name !== head.branch),
        label: branch.elsewhere ? `${branch.name} · ${m.branches.elsewhere}` : branch.name, onSelect: () => switchBranch(branch.name),
      })) : [{ kind: 'label', label: m.branches.none }];
  const remotes: MenuEntry[] = refs?.list?.remotes.length ? [
    { kind: 'separator' },
    { kind: 'label', label: m.vcs.remoteBranches },
    ...refs.list.remotes.slice(0, REMOTES_LISTED).map((remote) => ({ kind: 'item' as const, icon: icon('git-branch'), label: remote.name, disabled: busy, onSelect: () => { void vcs.checkout({ remote: remote.name }); } })),
    ...(refs.list.remoteCount > REMOTES_LISTED ? [{ kind: 'label' as const, label: m.vcs.moreRemotes(refs.list.remoteCount - REMOTES_LISTED) }] : []),
  ] : [];
  const copies: MenuEntry[] = [
    ...(head.branch ? [{ kind: 'item' as const, label: m.menu.copyBranch, icon: icon('copy'), onSelect: () => { void ui.copy(head.branch!); } }] : []),
    { kind: 'item', label: m.menu.copyRevision, icon: icon('copy'), onSelect: () => { void ui.copy(head.head); } },
  ];
  return (
    <ui.Menu
      tip={m.branches.local} trigger={trigger} onOpenChange={readRefs}
      entries={[...commands, { kind: 'separator' }, { kind: 'label', label: m.branches.local }, ...branches, ...remotes, { kind: 'separator' }, ...copies]}
    />
  );
}
