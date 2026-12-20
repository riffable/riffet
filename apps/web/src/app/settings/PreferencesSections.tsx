import { useEffect, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { AGENT_PROCESS_BUDGET, type AppSettings } from '@contracts';
import { IconFolderOpen, IconLogOut, IconSave } from '@/components/icons';
import { IconQrCode } from '@/components/icons-base';
import { Button } from '@/components/ui/button';
import { Input, Segmented, Switch } from '@/components/ui/controls';
import { api } from '@/lib/api';
import { setDisplaySettings, useDisplaySettings, type SettingsPresentation } from '@/lib/display-settings';
import { localeOptions, setLocale, useLocale, type CatalogLocale } from '@/lib/i18n';
import { errorMessage } from '@/lib/utils';
import { textOf } from '@/lib/errors';
import { notificationBlocker, saveNotifications } from './notifications';
import { isApplePlatform } from '@/lib/platform';
import { primaryEnterHint, readEnterKeyBehavior, type EnterKeyBehavior } from '../session/composerKeyboard';
import { readComposerRunningBehavior, type ComposerRunningBehavior } from '../session/composerRunning';
import { SettingsGroup as Group, SettingsLinkRow, SettingsRow as Row } from './SettingsLayout';
import { DirectoryPicker } from '../DirectoryPicker';
import { useLists } from '../state/stores';
import { ConnectServerDialog, PairDeviceDialog } from './PairingDialogs';
import { PairingQrScanner } from '@/components/PairingQrScanner';
import { MOBILE_LAYOUT_QUERY, useMediaQuery } from '@/lib/use-media-query';
import { FileHistorySettingsGroup, useFileHistorySettings } from './FileHistorySettings';
import { UpdateSection } from './UpdateSection';

// Appearance and terminal sections live in their own files; re-exported so callers keep one entry.
export { AppIconSection, ThemeSection, TypographySection } from './AppearanceSections';
export { TerminalSettingsSection } from './TerminalSettingsSection';

export interface ServerSettingsProps {
  settings: AppSettings;
  onSaved: (settings: AppSettings, patch: Partial<AppSettings>) => void;
  onError: (message: string) => void;
}

/** 通用设置: the language this browser shows. */
export function GeneralSection() {
  const { t } = useLingui();
  const locale = useLocale();
  const { settingsPresentation } = useDisplaySettings();
  const desktop = !useMediaQuery(MOBILE_LAYOUT_QUERY);
  return <Group note={t`仅保存在这个浏览器。`}>
    <Row title={t`语言`}>
      <Segmented<CatalogLocale> size="xs" value={locale} onChange={setLocale} ariaLabel={t`语言`} options={localeOptions} />
    </Row>
    {desktop && <Row title={t`设置界面`}>
      <Segmented<SettingsPresentation>
        size="xs"
        value={settingsPresentation}
        onChange={(next) => setDisplaySettings({ settingsPresentation: next })}
        ariaLabel={t`设置界面`}
        options={[
          { value: 'modal', label: t({ message: '弹窗', context: 'settings-presentation' }) },
          { value: 'page', label: t({ message: '整页', context: 'settings-presentation' }) },
        ]}
      />
    </Row>}
  </Group>;
}

/** 通知: the server's session notifications, and this browser's permission to show them. */
export function NotificationsSection({ settings, onSaved, onError }: ServerSettingsProps) {
  const { t } = useLingui();
  const [busy, setBusy] = useState(false);
  const [, refreshPermission] = useState(0);
  useEffect(() => {
    const refresh = () => refreshPermission((value) => value + 1);
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, []);
  const blocker = notificationBlocker();
  const permission = 'Notification' in window ? Notification.permission : 'unsupported';
  const toggle = async (enabled: boolean) => {
    if (busy) return;
    setBusy(true);
    try {
      const saved = await saveNotifications(enabled);
      onSaved(saved.settings, saved.patch);
    } catch (error) { onError(errorMessage(error, t`无法保存通知设置`)); }
    finally { refreshPermission((value) => value + 1); setBusy(false); }
  };
  return <Group>
    <Row title={t`会话提醒`} description={t`保存在服务器；每个浏览器需单独允许通知。页面打开并连接服务器时才会通知；关闭标签页或断开后不推送。`}>
      <Switch aria-label={t`会话提醒`} checked={settings.notifications === true} disabled={busy || (Boolean(blocker) && settings.notifications !== true)} onCheckedChange={(value) => void toggle(value)} />
    </Row>
    {/* Granted is the normal state and needs no row. */}
    {permission !== 'granted' && <Row title={t`浏览器通知权限`} description={blocker}>
      <span className="text-xs text-fg-3">{permission === 'denied' ? t`已拒绝` : permission === 'unsupported' ? t`不支持` : t`尚未授权`}</span>
    </Row>}
  </Group>;
}

export function InteractionSection({ settings, onSaved, onError }: ServerSettingsProps) {
  const { t } = useLingui();
  const [busy, setBusy] = useState(false);
  const behavior = readEnterKeyBehavior(settings.composerEnterBehavior);
  const runningBehavior = readComposerRunningBehavior(settings.composerRunningBehavior);
  const persist = async (patch: Pick<AppSettings, 'composerEnterBehavior' | 'composerRunningBehavior'>) => {
    if (busy) return;
    setBusy(true);
    try { onSaved(await api.updateSettings(patch), patch); }
    catch (error) { onError(errorMessage(error, t`无法保存消息输入设置`)); }
    finally { setBusy(false); }
  };
  const newlineKey = isApplePlatform ? '⇧↵' : 'Shift+↵';
  const sendKey = primaryEnterHint('newline');
  return <Group note={t`保存在服务器，所有设备生效。`}>
    <Row
      title={t`Enter 键`}
      description={behavior === 'send'
        ? t`${newlineKey} 换行；仅影响物理键盘，手机软键盘始终换行。`
        : t`${sendKey} 发送；仅影响物理键盘，手机软键盘始终换行。`}
    >
      <div className={busy ? 'pointer-events-none opacity-50' : ''} aria-busy={busy}>
        <Segmented<EnterKeyBehavior> size="xs" value={behavior} onChange={(next) => { if (next !== behavior) void persist({ composerEnterBehavior: next }); }} ariaLabel={t`Enter 键`} options={[{ value: 'send', label: t`发送`, disabled: busy }, { value: 'newline', label: t`换行`, disabled: busy }]} />
      </div>
    </Row>
    <Row title={t`运行中发送的消息`}>
      <div className={busy ? 'pointer-events-none opacity-50' : ''} aria-busy={busy}>
        <Segmented<ComposerRunningBehavior> size="xs" value={runningBehavior} onChange={(next) => { if (next !== runningBehavior) void persist({ composerRunningBehavior: next }); }} ariaLabel={t`运行中发送的消息`} options={[{ value: 'queue', label: t({ message: '排队', context: 'settings-composer-queue' }), disabled: busy }, { value: 'steer', label: t`补充到当前任务`, disabled: busy }]} />
      </div>
    </Row>
  </Group>;
}

const IDLE_RECLAIM_PRESETS = [0, 60, 360, 1440];
const MEMORY_LIMIT_PRESETS_MB = [0, 2048, 4096, 8192, 16384];
/** The presets, plus a value set elsewhere (another client, the API) so the control still shows it. */
const withCurrent = (presets: number[], current: number) => presets.includes(current) ? presets : [...presets, current].sort((a, b) => a - b);

/** When the server stops the CLIs of conversations nobody uses; the next message resumes them. */
export function ReclaimSection({ settings, onSaved, onError }: ServerSettingsProps) {
  const { t } = useLingui();
  const idleLabel = (minutes: number) => minutes === 0 ? t({ message: '关闭', context: 'option-off' }) : minutes % 60 === 0 ? t`${minutes / 60} 小时` : t`${minutes} 分钟`;
  const [busy, setBusy] = useState(false);
  const idle = settings.idleReclaimMinutes ?? AGENT_PROCESS_BUDGET.idleMinutes;
  const memoryMb = settings.maxAgentMemoryMb ?? AGENT_PROCESS_BUDGET.memoryBytes / (1024 * 1024);
  const persist = async (patch: Pick<AppSettings, 'idleReclaimMinutes' | 'maxAgentMemoryMb'>) => {
    if (busy) return;
    setBusy(true);
    try { onSaved(await api.updateSettings(patch), patch); }
    catch (error) { onError(errorMessage(error, t`无法保存资源回收设置`)); }
    finally { setBusy(false); }
  };
  return <Group title={t`资源回收`}>
    <Row title={t`空闲后停止 CLI`} description={t`停止后发消息会接着原对话继续；CLI 里的后台任务会一起结束。`}>
      <div className={busy ? 'pointer-events-none opacity-50' : ''} aria-busy={busy}>
        <Segmented<string> size="xs" value={String(idle)} onChange={(next) => { if (Number(next) !== idle) void persist({ idleReclaimMinutes: Number(next) }); }} ariaLabel={t`空闲后停止 CLI`} options={withCurrent(IDLE_RECLAIM_PRESETS, idle).map((value) => ({ value: String(value), label: idleLabel(value), disabled: busy }))} />
      </div>
    </Row>
    <Row title={t`CLI 内存上限`}>
      <div className={busy ? 'pointer-events-none opacity-50' : ''} aria-busy={busy}>
        <Segmented<string> size="xs" value={String(memoryMb)} onChange={(next) => { if (Number(next) !== memoryMb) void persist({ maxAgentMemoryMb: Number(next) }); }} ariaLabel={t`CLI 内存上限`} options={withCurrent(MEMORY_LIMIT_PRESETS_MB, memoryMb).map((value) => ({ value: String(value), label: value === 0 ? t`不限` : value % 1024 === 0 ? `${value / 1024} GB` : `${value} MB`, disabled: busy }))} />
      </div>
    </Row>
  </Group>;
}

export function FilesSettingsSection({ settings, onSaved, onError, onDirtyChange, onBusyChange }: ServerSettingsProps & { onDirtyChange: (dirty: boolean) => void; onBusyChange: (busy: boolean) => void }) {
  const { t } = useLingui();
  const projectlessTasks = useLists((state) => state.projectlessTasks);
  const [root, setRoot] = useState(settings.taskWorkspaceRoot ?? '');
  const rootBaseline = useRef(settings.taskWorkspaceRoot ?? '');
  const [location, setLocation] = useState<Awaited<ReturnType<typeof api.taskWorkspaceLocation>>>();
  const [pickerOpen, setPickerOpen] = useState(false);
  useEffect(() => {
    const saved = settings.taskWorkspaceRoot ?? '';
    const previousRoot = rootBaseline.current;
    setRoot((current) => current === previousRoot ? saved : current);
    rootBaseline.current = saved;
    if (!projectlessTasks) return;
    let active = true;
    void api.taskWorkspaceLocation().then((value) => { if (active) setLocation(value); }).catch((error) => { if (active) onError(errorMessage(error, t`无法读取无项目会话的目录`)); });
    return () => { active = false; };
  }, [settings.taskWorkspaceRoot, projectlessTasks, onError, t]);
  const [editor, setEditor] = useState(settings.editorCommand ?? '');
  const baseline = useRef(settings.editorCommand ?? '');
  const [saving, setSaving] = useState<'history' | 'editor' | 'outside'>();
  const busy = saving !== undefined;
  const fileHistory = useFileHistorySettings();
  const editorDirty = editor !== (settings.editorCommand ?? '') || root !== (settings.taskWorkspaceRoot ?? '');
  const dirty = editorDirty || fileHistory.dirty;
  useEffect(() => {
    const saved = settings.editorCommand ?? '';
    const previous = baseline.current;
    setEditor((current) => current === previous ? saved : current);
    baseline.current = saved;
  }, [settings.editorCommand]);
  useEffect(() => { onDirtyChange(dirty); return () => onDirtyChange(false); }, [dirty, onDirtyChange]);
  useEffect(() => { onBusyChange(busy); return () => onBusyChange(false); }, [busy, onBusyChange]);
  const saveHistory = async () => {
    if (busy || !fileHistory.dirty || fileHistory.blocked) return;
    setSaving('history');
    try { await fileHistory.save(); }
    catch (error) { onError(errorMessage(error, t`无法保存文件历史设置`)); }
    finally { setSaving(undefined); }
  };
  const saveEditor = async () => {
    if (busy || !editorDirty) return;
    setSaving('editor');
    try {
      const patch = { editorCommand: editor, ...(projectlessTasks ? { taskWorkspaceRoot: root.trim() } : {}) };
      const saved = await api.updateSettings(patch);
      onSaved(saved, patch);
      setEditor(saved.editorCommand ?? '');
      setRoot(saved.taskWorkspaceRoot ?? '');
    } catch (error) { onError(errorMessage(error, t`无法保存编辑器设置`)); }
    finally { setSaving(undefined); }
  };
  const outside = async (enabled: boolean) => {
    if (busy) return;
    setSaving('outside');
    const patch = { allowOutsideRead: enabled };
    try { onSaved(await api.updateSettings(patch), patch); }
    catch (error) { onError(errorMessage(error, t`无法保存文件访问设置`)); }
    finally { setSaving(undefined); }
  };
  return <div className="flex flex-col gap-6">
    <p className="text-xs text-fg-3"><Trans>保存在服务器，所有设备生效。</Trans></p>
    {projectlessTasks && <Group>
      <Row title={t`无项目会话的目录`} description={t`服务器目录，仅影响新建的会话。`}>
        <div className="flex w-80 min-w-0 items-center gap-1.5 max-md:w-full">
          <Input aria-label={t`无项目会话的目录`} disabled={busy} className="h-8 min-w-0 flex-1 font-mono max-md:h-11" value={root} placeholder={location?.path} onChange={(event) => setRoot(event.target.value)} />
          <Button size="icon-sm" variant="quiet" aria-label={t`浏览…`} disabled={busy} onClick={() => setPickerOpen(true)}><IconFolderOpen /></Button>
          {root && <Button size="xs" variant="ghost" disabled={busy} onClick={() => setRoot('')}><Trans>默认</Trans></Button>}
        </div>
      </Row>
      {location && root.trim() && root.trim() !== location.path && <p className="break-all pb-2 font-mono text-xs text-fg-3">{location.path}</p>}
      {location?.error && <p role="status" className="pb-2 text-xs text-warning">{textOf({ code: location.error }) ?? t`无法读取无项目会话的目录`}</p>}
    </Group>}
    <DirectoryPicker open={pickerOpen} onOpenChange={setPickerOpen} initialPath={root.trim() || location?.path} onPick={setRoot} onError={onError} />
    <Group title={t`文件访问`}>
      <Row title={t`允许预览项目外的文件`} description={t`可只读浏览项目外目录，搜索和编辑仅限项目内。`}>
        <Switch aria-label={t`允许预览项目外的文件`} checked={settings.allowOutsideRead !== false} disabled={busy} onCheckedChange={(value) => void outside(value)} />
      </Row>
    </Group>
    <Group title={t`编辑器`}>
      <Row title={t`编辑器命令`} description={t`在服务器电脑上运行。`}>
        <Input aria-label={t`编辑器命令`} disabled={busy} className="h-8 w-56 max-md:h-11 max-md:w-full" value={editor} placeholder="code" onChange={(event) => setEditor(event.target.value)} />
      </Row>
    </Group>
    {editorDirty && <div className="flex justify-end">
      <Button size="sm" variant="primary" className="max-md:h-11" busy={saving === 'editor'} disabled={busy && saving !== 'editor'}
        onClick={() => void saveEditor()}><IconSave /><Trans>保存</Trans></Button>
    </div>}
    <FileHistorySettingsGroup history={fileHistory} busy={busy} />
    {fileHistory.dirty && <div className="flex justify-end">
      <Button size="sm" variant="primary" className="max-md:h-11" busy={saving === 'history'} disabled={saving !== 'history' && (busy || fileHistory.blocked)}
        onClick={() => void saveHistory()}><IconSave /><Trans>保存文件历史设置</Trans></Button>
    </div>}
  </div>;
}

/** 连接与访问: the server this browser is signed in to, and the shares that reach it from outside. */
export function ConnectionSection({ onLogout, onOpenShares }: { onLogout?: () => void; onOpenShares: () => void }) {
  const { t } = useLingui();
  const [connectOpen, setConnectOpen] = useState(false);
  const [pairOpen, setPairOpen] = useState(false);
  const [scannerOpen, setScannerOpen] = useState(false);
  // A phone or tablet scans another device's code directly, as the apps do; a desktop types it.
  const touch = useMediaQuery('(pointer: coarse)');
  return <div className="flex flex-col gap-6">
    <Group title={t`当前服务器`}>
      <Row title={t`地址`}><span className="break-all font-mono text-xs text-fg-2">{window.location.origin}</span></Row>
    </Group>
    <Group>
      <Row title={t`配对新设备`}><Button size="sm" variant="secondary" onClick={() => setPairOpen(true)}><IconQrCode className="size-4" /><Trans>生成配对码</Trans></Button></Row>
      <Row title={t`连接其他服务器`}><div className="flex gap-2">
        {touch && <Button size="sm" variant="secondary" className="max-md:h-11" onClick={() => setScannerOpen(true)}><IconQrCode className="size-4" /><Trans>扫码</Trans></Button>}
        <Button size="sm" variant="secondary" className="max-md:h-11" onClick={() => setConnectOpen(true)}>{t({ message: '连接', context: 'settings-connect-action' })}</Button>
      </div></Row>
    </Group>
    {onLogout && <Group title={t`访问`}>
      <Row title={t`退出登录`} description={t`只退出这个浏览器。`}><Button size="sm" variant="danger-ghost" onClick={onLogout}><IconLogOut /><Trans>退出</Trans></Button></Row>
    </Group>}
    <Group>
      <SettingsLinkRow title={t`会话分享`} onClick={onOpenShares} />
    </Group>
    <PairDeviceDialog open={pairOpen} onOpenChange={setPairOpen} />
    <ConnectServerDialog open={connectOpen} onOpenChange={setConnectOpen} />
    <PairingQrScanner open={scannerOpen} onOpenChange={setScannerOpen} />
  </div>;
}

export function AboutSection() {
  return <UpdateSection />;
}
