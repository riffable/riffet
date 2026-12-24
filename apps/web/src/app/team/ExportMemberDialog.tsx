import { Fragment, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { plural } from '@lingui/core/macro';
import { TEAM_BUDGET, type AgentMember, type MemberExportItem, type MemberExportPreview } from '@contracts';
import { IconChevronRight } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Collapse } from '@/components/ui/collapse';
import { Spinner } from '@/components/ui/controls';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ListRow, listRowClass } from '@/components/ui/list-row';
import { Tip } from '@/components/ui/tooltip';
import { api, exportTeamMember } from '@/lib/api';
import { useBackendLabel } from '@/lib/backends';
import { relativeTime } from '@/lib/i18n/format';
import { toast } from '@/lib/toast';
import { useListWindow } from '@/lib/use-list-window';
import { cn, errorMessage, formatBytes } from '@/lib/utils';

function totals(items: MemberExportItem[], preview?: MemberExportPreview) {
  // A package always starts with manifest.json and AGENTS.md. A group only counts its own files.
  let files = preview ? 2 : 0;
  let bytes = preview ? preview.manifestBytes + preview.instructionsBytes : 0;
  for (const item of items) {
    files += item.files;
    bytes += item.bytes;
  }
  return { files, bytes, over: files > TEAM_BUDGET.packageFiles || bytes > TEAM_BUDGET.packageBytes };
}

function IncludedFiles({ preview }: { preview: MemberExportPreview }) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const backendLabel = useBackendLabel();
  const { member, requires } = preview.manifest;
  const { capabilities, target } = member;
  const permissions = [
    capabilities.workspace && t`读写代码目录`,
    capabilities.orchestrate && t`调度`,
    capabilities.delegations && t`后台委托`,
    capabilities.workbenchAdmin && t`工作台管理`,
  ].filter(Boolean);
  const scope = { personal: t`个人事务`, project: t`绑定项目`, global: t`跨项目通用` };
  const settings = [
    [t`名称`, [member.avatar?.kind === 'emoji' && member.avatar.value, member.name].filter(Boolean).join(' ')],
    [t`描述`, member.description],
    [t`作用范围`, scope[member.scope.kind]],
    [t`Agent 与模型`, [target?.backendId && backendLabel(target.backendId), target?.model].filter(Boolean).join(' · ')],
    [t`权限申请`, permissions.join(' · ') || t`无`],
    [t`工具组`, member.toolGroups?.join(' · ')],
    [t`所需插件`, requires.plugins.join(' · ')],
    [t`记忆整理`, member.memory.consolidation ? t`已启用` : t`已停用`],
    [t`每日运行上限`, member.budget.dailyRuns],
  ] as const;

  return (
    <section className="shrink-0">
      <ListRow
        className="no-hover:[&>span:first-child]:w-11"
        aria-expanded={open}
        aria-controls={detailsId}
        onClick={() => setOpen(value => !value)}
        leading={<IconChevronRight aria-hidden className={cn('size-4 transition-transform duration-[var(--duration-fast)]', open && 'rotate-90')} />}
        meta={<><Trans>始终包含</Trans><span className="inline-block w-16 text-right max-md:hidden">{formatBytes(preview.manifestBytes + preview.instructionsBytes)}</span></>}
      >
        <Trans>成员设置与职责</Trans>
      </ListRow>
      <Collapse open={open} id={detailsId}>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 py-2 pl-8.5 pr-2.5 text-xs text-fg-3 no-hover:pl-15.5">
          <dt><Trans>成员设置</Trans></dt>
          <dd className="flex flex-wrap justify-between gap-x-2"><code>manifest.json</code><span className="tabular-nums">{formatBytes(preview.manifestBytes)}</span></dd>
          <dt><Trans>职责</Trans></dt>
          <dd className="flex flex-wrap justify-between gap-x-2"><code>AGENTS.md</code><span className="tabular-nums">{formatBytes(preview.instructionsBytes)}</span></dd>
          {settings.map(([label, value]) => value !== undefined && value !== '' && (
            <Fragment key={label}>
              <dt>{label}</dt>
              <dd className="select-text whitespace-pre-wrap wrap-anywhere text-fg-2">{value}</dd>
            </Fragment>
          ))}
        </dl>
      </Collapse>
    </section>
  );
}

const rowKind = () => 'item';
const rowHeight = () => 32;

function ExportGroup({ title, items, chosen, select, preview, busy }: {
  title: string;
  items: MemberExportItem[];
  chosen: ReadonlySet<string>;
  select: (items: MemberExportItem[], checked: boolean) => void;
  preview: MemberExportPreview;
  busy: boolean;
}) {
  const { t } = useLingui();
  const scroller = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const { from, to, padTop, padBottom, measure } = useListWindow({ count: items.length, scroller, list, kindOf: rowKind, estimate: rowHeight });
  const { files, bytes } = totals(items);
  const reason = (item: MemberExportItem) => {
    if (item.kind === 'memory' && item.bytes > preview.memoryFileLimit) return t`单条上限 ${formatBytes(preview.memoryFileLimit)}`;
    const total = totals([item], preview);
    if (total.files > TEAM_BUDGET.packageFiles) return t`文件过多`;
    if (total.bytes > TEAM_BUDGET.packageBytes) return t`文件过大`;
    return '';
  };
  const available = items.filter(item => !reason(item));
  const checked = available.filter(item => chosen.has(item.path)).length;
  return (
    <fieldset className="min-w-0 shrink-0">
      <legend className="sr-only">{title}</legend>
      <label className={cn(listRowClass, 'cursor-pointer font-semibold')}>
        <Checkbox disabled={busy || !available.length} checked={checked > 0 && (checked === available.length || 'indeterminate')}
          onCheckedChange={on => select(available, on === true)} />
        <span className="min-w-0 flex-1">{title}<span className="ml-2 text-xs font-normal tabular-nums text-fg-3">{checked} / {items.length}</span></span>
        <span className="shrink-0 text-xs font-normal tabular-nums text-fg-3">
          {files !== items.length && plural(files, { other: '# 个文件' })}
          <span className="inline-block w-16 text-right">{formatBytes(bytes)}</span>
        </span>
      </label>
      <div ref={scroller} className="max-h-56 overflow-y-auto">
        <div ref={list} style={{ paddingTop: padTop, paddingBottom: padBottom }}>
          {items.slice(from, to).map((item, index) => {
            const blocked = reason(item);
            const name = item.kind === 'config' ? item.path : item.path.split('/').at(-1);
            return (
              <label key={item.path} ref={measure(from + index)} className={cn(listRowClass, blocked ? 'text-fg-3' : 'cursor-pointer text-fg')}>
                <Checkbox disabled={busy || Boolean(blocked)} checked={chosen.has(item.path)} onCheckedChange={on => select([item], on === true)} />
                <Tip label={item.path}><span className="min-w-0 flex-1 truncate font-mono text-xs">{name}</span></Tip>
                <span className={cn('shrink-0 text-right text-xs tabular-nums', blocked ? 'text-danger' : 'text-fg-3')}>
                  {blocked && <span className="mr-2 max-md:mr-0 max-md:block">{blocked}</span>}
                  {item.modifiedAt && !blocked && <span className="max-md:hidden">{relativeTime(item.modifiedAt)}</span>}
                  {item.files > 1 && plural(item.files, { other: '# 个文件' })}
                  <span className="inline-block w-16 text-right">{formatBytes(item.bytes)}</span>
                </span>
              </label>
            );
          })}
        </div>
      </div>
    </fieldset>
  );
}

export function ExportMemberDialog({ member, onClose }: { member: AgentMember | undefined; onClose: () => void }) {
  const { t } = useLingui();
  const [preview, setPreview] = useState<MemberExportPreview>();
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const id = member?.id;
  useEffect(() => {
    setPreview(undefined);
    setChosen(new Set());
    if (!id) return;
    const controller = new AbortController();
    api.previewMemberExport(id, controller.signal)
      .then(result => { if (!controller.signal.aborted) setPreview(result); })
      .catch(caught => {
        if (controller.signal.aborted) return;
        toast.error(errorMessage(caught, t`无法读取成员文件`));
        onClose();
      });
    return () => controller.abort();
  }, [id]);

  const groups = useMemo(() => {
    if (!preview) return [];
    const labels = { config: t`附加配置`, skill: t`技能`, pack: t`能力包`, memory: t`记忆` };
    return (['config', 'skill', 'pack', 'memory'] as const).flatMap(kind => {
      const items = preview.items.filter(item => item.kind === kind || (kind === 'config' && item.kind === 'avatar'));
      if (!items.length) return [];
      if (kind !== 'memory') items.sort((a, b) => b.bytes - a.bytes);
      return [{ kind, title: labels[kind], items }];
    });
  }, [preview, t]);

  const select = (items: MemberExportItem[], checked: boolean) => setChosen(current => {
    const next = new Set(current);
    for (const { path } of items) {
      if (checked) next.add(path); else next.delete(path);
    }
    return next;
  });

  const selected = preview?.items.filter(item => chosen.has(item.path)) ?? [];
  const { files, bytes, over } = totals(selected, preview);

  const submit = async () => {
    if (!member || !preview || over) return;
    setBusy(true);
    try {
      const include = selected.filter(item => item.kind !== 'memory').map(item => item.path);
      const memory = selected.filter(item => item.kind === 'memory').map(item => item.path.slice('memory/'.length));
      const { redactions } = await exportTeamMember(member.id, { include, memory });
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
      <DialogContent size="content" mobileFullscreen>
        <DialogHeader>
          <DialogTitle><Trans>导出「{member?.name ?? ''}」</Trans></DialogTitle>
          <DialogDescription><Trans>会话、运行记录和产出不导出。</Trans></DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3 max-md:flex-1">
          {!preview ? (
            <div className="grid min-h-20 place-items-center"><Spinner /></div>
          ) : (
            <>
              <IncludedFiles preview={preview} />
              {groups.map(group => <ExportGroup key={group.kind} {...group} preview={preview} chosen={chosen} select={select} busy={busy} />)}
            </>
          )}
        </DialogBody>
        <DialogFooter>
          {preview && <p className="w-full text-xs text-fg-3"><Trans>配置和记忆中的已识别凭据会脱敏，职责和技能文件原样保留。</Trans></p>}
          {preview && (
            <div aria-live="polite" className={cn('mr-auto text-xs tabular-nums max-md:w-full', over ? 'text-danger' : 'text-fg-3')}>
              {over && <span className="mr-2 font-medium"><Trans>超出上限</Trans></span>}
              <Trans>{files} / {TEAM_BUDGET.packageFiles} 个文件 · 预计解压后 {formatBytes(bytes)} / {formatBytes(TEAM_BUDGET.packageBytes)}</Trans>
            </div>
          )}
          <Button variant="ghost" disabled={busy} onClick={onClose}><Trans>取消</Trans></Button>
          <Button variant="primary" busy={busy} disabled={!preview || over} onClick={() => void submit()}><Trans>导出</Trans></Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
