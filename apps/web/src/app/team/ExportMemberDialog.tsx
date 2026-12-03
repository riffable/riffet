import { useEffect, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { plural } from '@lingui/core/macro';
import type { AgentMember, AssistantMemoryEntry } from '@contracts';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Spinner } from '@/components/ui/controls';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { api, exportTeamMember } from '@/lib/api';
import { relativeTime } from '@/lib/i18n/format';
import { toast } from '@/lib/toast';
import { errorMessage } from '@/lib/utils';

/** Exports a member as a `.riffet-member` file (docs/MEMBER-PACKAGES.md §2): memory goes only file by file, unchecked by default. */
export function ExportMemberDialog({ member, onClose }: { member: AgentMember | undefined; onClose: () => void }) {
  const { t } = useLingui();
  const [entries, setEntries] = useState<AssistantMemoryEntry[]>();
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!member) return;
    let live = true;
    setEntries(undefined);
    setChosen(new Set());
    api.teamMemberMemory(member.id)
      .then((memory) => { if (live) setEntries(memory.entries); })
      .catch(() => { if (live) setEntries([]); });
    return () => { live = false; };
  }, [member]);

  const toggle = (name: string) => setChosen((current) => {
    const next = new Set(current);
    if (next.has(name)) next.delete(name); else next.add(name);
    return next;
  });

  const submit = async () => {
    if (!member) return;
    setBusy(true);
    try {
      const { redactions } = await exportTeamMember(member.id, [...chosen]);
      if (redactions > 0) toast.info(plural(redactions, { other: '记忆里有 # 处凭据已脱敏' }));
      onClose();
    } catch (caught) {
      toast.error(errorMessage(caught, t`无法导出成员`));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={Boolean(member)} onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle><Trans>导出「{member?.name ?? ''}」</Trans></DialogTitle>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3">
          <p className="text-sm text-fg-3"><Trans>密钥换成占位，会话和运行记录不导出。</Trans></p>
          {!entries ? (
            <div className="grid min-h-20 place-items-center"><Spinner /></div>
          ) : entries.length > 0 && (
            <fieldset className="flex flex-col gap-1">
              <legend className="mb-1.5 text-sm font-medium text-fg"><Trans>带上的记忆</Trans></legend>
              <div className="flex max-h-64 flex-col overflow-y-auto rounded-lg p-1 shadow-[inset_0_0_0_1px_var(--line)]">
                {entries.map((entry) => (
                  <label key={entry.name} className="flex min-h-8 cursor-pointer items-center gap-2.5 rounded-md px-2 text-sm text-fg hover:bg-hover">
                    <Checkbox checked={chosen.has(entry.name)} onCheckedChange={() => toggle(entry.name)} />
                    <span className="min-w-0 flex-1 truncate font-mono text-xs">{entry.name}</span>
                    <span className="shrink-0 text-2xs tabular-nums text-fg-4">{relativeTime(entry.modifiedAt)}</span>
                  </label>
                ))}
              </div>
              <p className="text-xs text-fg-3"><Trans>勾选的记忆脱敏后带上。</Trans></p>
            </fieldset>
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={onClose}><Trans>取消</Trans></Button>
          <Button variant="primary" busy={busy} disabled={!entries} onClick={() => void submit()}><Trans>导出</Trans></Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
