import { useEffect, useMemo, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { AgentMember, AssistantMemory, AssistantMemoryEntry } from '@contracts';
import { IconBrain, IconChevronRight, IconTrash2 } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { EmptyState } from '@/components/ui/controls';
import { api } from '@/lib/api';
import { confirmDialog } from '@/lib/dialogs';
import { timeAgo } from '@/lib/i18n/format';
import { toast } from '@/lib/toast';
import { cn, errorMessage } from '@/lib/utils';
import { Markdown } from '../session/Markdown';
import { SettingsGroup } from '../settings/SettingsLayout';

/** A memory file's own words: without the title and comment Riffet seeds it with, which the section heading already says. */
function written(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, '').trim().replace(/^# .*\n?/, '').trim();
}

/** A topic file's front matter names it and says what it holds; without one its first heading does, else the file name. */
function describe(entry: AssistantMemoryEntry): { title: string; note: string; body: string } {
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(entry.text);
  const field = (name: string) => match ? new RegExp(`^${name}:\\s*(.+)$`, 'm').exec(match[1]!)?.[1]?.trim().replace(/^["']|["']$/g, '') ?? '' : '';
  const text = (match ? entry.text.slice(match[0].length) : entry.text).trim();
  // Its own first heading is its title too, and is not repeated under the row.
  const heading = /^# (.+)\n?/.exec(text);
  return { title: field('name') || heading?.[1]?.trim() || entry.name.replace(/\.md$/, ''), note: field('description'), body: heading ? text.slice(heading[0].length).trim() : text };
}

/**
 * What a member remembers, read-only (docs/ASSISTANT.md §3.2): the owner's profile, then one row per thing it wrote
 * down, each of which can be forgotten. Read each time it is shown: the member writes its memory while it works.
 * `note` goes under the last group.
 */
export function MemberMemory({ member, note }: { member: AgentMember; note?: string }) {
  const { t } = useLingui();
  const [memory, setMemory] = useState<AssistantMemory>();
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState<string>();
  useEffect(() => {
    let live = true;
    setMemory(undefined);
    setFailed(false);
    api.teamMemberMemory(member.id).then((value) => { if (live) setMemory(value); }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [member.id]);
  const forget = async (name: string, title: string) => {
    if (!await confirmDialog({ title: t`忘掉「${title}」？`, confirmLabel: t`忘掉`, destructive: true })) return;
    try {
      await api.forgetTeamMemberMemory(member.id, name);
      setMemory((current) => current && { ...current, entries: current.entries.filter((entry) => entry.name !== name) });
    }
    catch (error) { toast.error(errorMessage(error, t`无法删除`)); }
  };
  const profile = useMemo(() => written(memory?.profile ?? ''), [memory?.profile]);
  const entries = useMemo(() => (memory?.entries ?? []).map((entry) => ({ entry, ...describe(entry) })), [memory?.entries]);
  // With no topic files yet, what it remembers is the lines of its index.
  const index = useMemo(() => entries.length ? '' : written(memory?.index ?? ''), [entries.length, memory?.index]);
  const notes = entries.length > 0 || Boolean(index);

  if (!memory || (!profile && !notes)) {
    return (
      <SettingsGroup title={t`记下的事`} note={note} loading={!memory && !failed}>
        <EmptyState icon={<IconBrain />} title={failed ? t`无法读取记忆` : t`还没有记忆`} />
      </SettingsGroup>
    );
  }
  return <>
    {profile && <SettingsGroup title={t`关于你`} note={notes ? undefined : note}>
      <div className="py-3"><Markdown text={profile} /></div>
    </SettingsGroup>}
    {notes && <SettingsGroup title={t`记下的事`} note={note}>
      {index && <div className="py-3"><Markdown text={index} /></div>}
      {entries.map(({ entry, title, note: about, body }) => {
        const shown = expanded === entry.name;
        return (
          <div key={entry.name}>
            <div className="-mx-4 flex items-center max-md:-mx-3">
              <button type="button" aria-expanded={shown} onClick={() => setExpanded(shown ? undefined : entry.name)} className="card-row flex min-h-12 min-w-0 flex-1 items-center gap-2 pl-4 pr-2 text-left outline-none max-md:pl-3">
                <IconChevronRight className={cn('size-3.5 shrink-0 text-fg-4 transition-transform duration-[var(--duration-fast)]', shown && 'rotate-90')} />
                <span className="min-w-0 truncate text-sm text-fg">{title}</span>
                {about && <span className="min-w-0 flex-1 truncate text-xs text-fg-3">{about}</span>}
                <span className="ml-auto shrink-0 text-xs tabular-nums text-fg-4">{timeAgo(entry.modifiedAt)}</span>
              </button>
              <Button variant="ghost" size="icon-xs" className="mr-3 shrink-0 max-md:mr-1 max-md:size-11" aria-label={t`忘掉「${title}」`} onClick={() => void forget(entry.name, title)}><IconTrash2 /></Button>
            </div>
            <Collapse open={shown}><div className="pb-3 pl-5.5 pt-1"><Markdown text={body} /></div></Collapse>
          </div>
        );
      })}
    </SettingsGroup>}
  </>;
}
