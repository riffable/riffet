import { useEffect, useId, useMemo, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import { CHANGES_BUDGET, FILE_HISTORY_OPTIONS, type FileHistorySettings } from '@contracts';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Select } from '@/components/ui/controls';
import { Notice } from '@/components/ui/notice';
import { api, HttpError } from '@/lib/api';
import { serverOfObject } from '@/lib/server-routing';
import { errorMessage, formatBytes } from '@/lib/utils';
import { useLists } from '../state/stores';
import { FileHistoryProjectPicker } from './FileHistoryProjectPicker';
import { SettingsGroup as Group, SettingsRow as Row } from './SettingsLayout';

type Patch = Partial<Omit<FileHistorySettings, 'revision' | 'available'>>;
type Load = 'loading' | 'ready' | 'forbidden' | { error: unknown };

function sameProjects(saved: string[], edited: string[]) {
  if (saved === edited) return true;
  const selected = new Set(edited);
  return saved.length === selected.size && saved.every(id => selected.has(id));
}

export function useFileHistorySettings() {
  const [saved, setSaved] = useState<FileHistorySettings>();
  const [edits, setEdits] = useState<Patch>();
  const [load, setLoad] = useState<Load>('loading');
  const [attempt, setAttempt] = useState(0);
  const [conflict, setConflict] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void api.fileHistorySettings(controller.signal).then(next => {
      if (controller.signal.aborted) return;
      setSaved(next);
      setEdits(undefined);
      setConflict(false);
      setLoad('ready');
    }, error => {
      if (controller.signal.aborted) return;
      if (error instanceof HttpError && error.status === 403) {
        setEdits(undefined);
        setLoad('forbidden');
      } else {
        setLoad({ error });
      }
    });
    return () => controller.abort();
  }, [attempt]);

  const value = saved && (edits ? { ...saved, ...edits } : saved);
  const dirty = !!(saved && value && (value.enabled !== saved.enabled || value.scope !== saved.scope ||
    value.retentionDays !== saved.retentionDays || value.storageBytes !== saved.storageBytes ||
    !sameProjects(saved.includedProjectIds, value.includedProjectIds) || !sameProjects(saved.excludedProjectIds, value.excludedProjectIds)));
  const needsProjects = !!(saved && value?.enabled && value.scope === 'selected' && value.includedProjectIds.length === 0 &&
    (!saved.enabled || saved.scope !== 'selected' || saved.includedProjectIds.length > 0));
  const blocked = conflict || needsProjects || load !== 'ready';

  return {
    saved, value, load, dirty, blocked, needsProjects, conflict,
    edit: (patch: Patch) => setEdits(previous => ({ ...previous, ...patch })),
    reload: () => { setLoad('loading'); setAttempt(n => n + 1); },
    save: async () => {
      if (!value || blocked) return;
      try {
        setSaved(await api.updateFileHistorySettings(value));
        setEdits(undefined);
      } catch (error) {
        if (!(error instanceof HttpError) || error.code !== 'FILE_HISTORY_CHANGED') throw error;
        setConflict(true);
      }
    },
  };
}

export function FileHistorySettingsGroup({ history, busy }: { history: ReturnType<typeof useFileHistorySettings>; busy: boolean }) {
  const { t } = useLingui();
  const { value, saved, load, conflict, needsProjects, edit, reload } = history;
  const recordingId = useId();
  const projects = useLists(state => state.projects);
  const eligible = useMemo(() => projects.filter(project => !project.system && !project.archivedAt && serverOfObject(project.id) === undefined), [projects]);
  const title = t`文件历史`;
  if (load === 'forbidden') return null;
  if (load === 'loading') return <Group title={title} loading>{null}</Group>;
  if (typeof load === 'object') return <Group title={title}>
    <Notice tone="danger" action={<Button size="xs" variant="quiet" className="no-hover:h-11" onClick={reload}>{t`重试`}</Button>}>
      {errorMessage(load.error, t`无法读取文件历史设置`)}
    </Notice>
  </Group>;
  if (!value || !saved) return null;

  const all = value.scope === 'all';
  const chosen = all ? value.excludedProjectIds : value.includedProjectIds;
  const projectLabel = all ? t`排除项目` : t`记录的项目`;
  const scopeVisible = value.enabled && value.available;
  const chosenIds = new Set(chosen);
  const recordingCount = eligible.reduce((count, project) => count + Number(chosenIds.has(project.id) !== all), 0);
  const prioritizesRecent = scopeVisible && recordingCount > CHANGES_BUDGET.maxWatches;
  const cleaningEarlier = value.retentionDays < saved.retentionDays || value.storageBytes < saved.storageBytes;
  const disabled = busy || conflict || !value.available;
  return <Group title={title} note={value.available ? t`保留时间和存储上限也适用于手动保存的版本。` : t`此服务器目前无法保存新版本。`}>
    <Row title={<label htmlFor={recordingId}>{t`自动记录`}</label>} description={prioritizesRecent ? t`优先记录最近使用的项目。` : undefined}>
      <Checkbox id={recordingId} checked={value.enabled}
        disabled={busy || conflict || (!value.available && !saved.enabled)} onCheckedChange={checked => edit({ enabled: checked === true })} />
    </Row>
    {scopeVisible && <>
      <Row title={t`记录范围`} description={all ? t`包括以后新建的项目。` : undefined}>
        <Select className="w-44 max-md:w-full" label={t`记录范围`} value={value.scope} disabled={disabled} onChange={scope => edit({ scope })}
          options={[{ value: 'all', label: t`全部项目` }, { value: 'selected', label: t`指定项目` }]} />
      </Row>
      <Row title={projectLabel} description={needsProjects ? t`至少选择一个项目。` : undefined}>
        <FileHistoryProjectPicker key={value.scope} label={projectLabel} projects={eligible} disabled={disabled} selected={chosen}
          onChange={ids => edit(all ? { excludedProjectIds: ids } : { includedProjectIds: ids })} />
      </Row>
    </>}
    <Row title={t`保留时间`}>
      <Select className="w-44 max-md:w-full" label={t`保留时间`} disabled={disabled} value={String(value.retentionDays)}
        onChange={days => edit({ retentionDays: Number(days) })}
        options={FILE_HISTORY_OPTIONS.retentionDays.map(days => ({ value: String(days), label: t`${days} 天` }))} />
    </Row>
    <Row title={t`存储上限`}>
      <Select className="w-44 max-md:w-full" label={t`存储上限`} disabled={disabled} value={String(value.storageBytes)}
        onChange={bytes => edit({ storageBytes: Number(bytes) })}
        options={FILE_HISTORY_OPTIONS.storageBytes.map(bytes => ({ value: String(bytes), label: formatBytes(bytes) }))} />
    </Row>
    {conflict ? <Notice tone="warning" action={<Button size="xs" variant="quiet" className="no-hover:h-11" onClick={reload}>{t`重新加载`}</Button>}>
      {t`文件历史设置已在别处修改，重新加载会丢弃这组未保存的改动。`}
    </Notice> : cleaningEarlier && <Notice tone="warning">{t`保存后，部分旧版本可能会提前清理。`}</Notice>}
  </Group>;
}
