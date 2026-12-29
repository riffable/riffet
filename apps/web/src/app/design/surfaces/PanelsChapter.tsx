import { useEffect, useRef, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import { IconArrowLeft, IconEllipsis, IconFolder, IconGitCompare, IconPencilLine, IconPlus, IconRefreshCw, IconTerminal } from '@/components/icons';
import { Notice } from '@/components/ui/notice';
import { FILE_BUDGET } from '@contracts';
import { Button } from '@/components/ui/button';
import { Segmented, UnderlineTabs } from '@/components/ui/controls';
import { PANEL_DEFAULT, PANEL_HEIGHT_DEFAULT, PANEL_HEIGHT_MAX, PANEL_HEIGHT_MIN, PANEL_MAX, PANEL_MIN, SIDEBAR_DEFAULT, panelDockMinWidth } from '@/app/state/uiStore';
import { MediaPreview, mediaPreviewKind } from '@/components/MediaPreview';
import { startDownload } from '@/lib/files';
import { PanelHeader, PanelWindowControls } from '@/app/panels/PanelChrome';
import type { PanelPlacement } from '@/app/panels/panelTabs';
import { QuickAction } from '@/app/QuickAction';
import { INSET, MIN_H, MIN_W, SNAP } from '@/app/panels/FloatingPanelFrame';
import { cn } from '@/lib/utils';
import { Chapter, Frame, Matrix, Plate, Value } from '../specimen';
import { Legend, Line, Mark } from './wire';

const FLOAT = { minWidth: MIN_W, minHeight: MIN_H, snap: SNAP, inset: INSET } as const;

type Mode = 'docked' | 'bottom' | 'floating' | 'fullscreen';

/** A miniature of the workbench: sidebar, session, and the panel in one of its four forms. */
function Miniature({ mode }: { mode: Mode }) {
  return (
    <div className="relative flex h-44 overflow-hidden rounded-xl bg-sidebar shadow-[0_0_0_1px_var(--line)]">
      <div className="flex w-1/5 shrink-0 flex-col gap-2 p-2"><Line w="w-2/3" /><Line w="w-1/2" /><Line w="w-3/4" /></div>
      <div className="relative my-1.5 mr-1.5 flex-1 rounded-lg bg-bg shadow-[0_0_0_1px_var(--line)]">
        <div className="flex flex-col gap-2 p-3"><Line w="w-1/2" /><Line w="w-2/3" /><Line w="w-1/3" /></div>
      </div>
      {mode === 'docked' && <div className="absolute inset-y-1.5 right-1.5 w-[34%] rounded-lg bg-bg shadow-[0_0_0_1px_var(--line-strong)]"><div className="h-5 edge-b" /></div>}
      {mode === 'bottom' && <div className="absolute bottom-1.5 left-[20%] right-1.5 h-[38%] rounded-lg bg-bg shadow-[0_0_0_1px_var(--line-strong)]"><div className="h-5 edge-b" /></div>}
      {mode === 'floating' && <div className="absolute right-4 top-4 h-24 w-[38%] rounded-lg bg-bg shadow-pop"><div className="h-5 edge-b" /></div>}
      {mode === 'fullscreen' && <div className="absolute inset-y-1.5 left-[20%] right-1.5 rounded-lg bg-bg shadow-[0_0_0_1px_var(--line-strong)]"><div className="h-5 edge-b" /></div>}
    </div>
  );
}

function Forms() {
  const { t } = useLingui();
  const dock = panelDockMinWidth(SIDEBAR_DEFAULT, PANEL_DEFAULT);
  const dockCollapsed = panelDockMinWidth(undefined, PANEL_DEFAULT);
  return (
    <div className="flex flex-col gap-8">
      <Frame className="grid gap-6 p-6 md:grid-cols-4 max-md:p-4">
        {([['docked', t`停靠在右侧`], ['bottom', t`停靠在下方`], ['floating', t`悬浮`], ['fullscreen', t`全屏`]] as Array<[Mode, string]>).map(([mode, label]) => (
          <div key={mode} className="flex flex-col gap-2"><Miniature mode={mode} /><span className="text-sm text-fg">{label}</span></div>
        ))}
      </Frame>
      <Matrix
        columns={[t`取值`]}
        rows={[
          { label: t`默认位置`, cells: [<Value key="a">{t`横屏在右侧 · 竖屏或放不下右侧时在下方`}</Value>] },
          { label: t`停靠宽度`, cells: [<Value key="a">{PANEL_MIN}–{PANEL_MAX} · {t`默认`} {PANEL_DEFAULT}</Value>] },
          { label: t`下方高度`, cells: [<Value key="a">{PANEL_HEIGHT_MIN}–{PANEL_HEIGHT_MAX} · {t`默认`} {PANEL_HEIGHT_DEFAULT}</Value>] },
          { label: t`停靠阈值`, cells: [<Value key="a">≥ {dock} · {t`侧栏收起`} ≥ {dockCollapsed}</Value>] },
          { label: t`停靠外边距`, cells: [<Value key="a">8 · {t`圆角`} 12</Value>] },
          { label: t`悬浮下限`, cells: [<Value key="a">{FLOAT.minWidth} × {FLOAT.minHeight}</Value>] },
          { label: t`悬浮吸附`, cells: [<Value key="a">{t`距边缘 ≤`} {FLOAT.snap} · {t`内缩`} {FLOAT.inset}</Value>] },
          { label: t`手机`, cells: [<Value key="a">{t`全屏`}</Value>] },
        ]}
      />
    </div>
  );
}

function Header() {
  const { t } = useLingui();
  const [tabs, setTabs] = useState(['changes', 'shell', 'start']);
  const [tab, setTab] = useState('changes');
  const [placement, setPlacement] = useState<PanelPlacement>('float');
  const labels: Record<string, string> = { changes: t`变更`, shell: 'riffet', start: t`新标签页` };
  const icons: Record<string, React.ReactNode> = { changes: <IconGitCompare />, shell: <IconTerminal /> };
  const close = (key: string) => {
    const next = tabs.filter((item) => item !== key);
    const rest = next.length ? next : key === 'start' ? ['changes', 'shell', 'start'] : ['start'];
    setTabs(rest);
    if (tab === key || !rest.includes(tab)) setTab(rest[0]!);
  };
  return (
    <div className="flex flex-col gap-8">
      <Frame className="p-6 max-md:p-3">
        <div className="group/grip relative mx-auto flex w-full max-w-[420px] flex-col overflow-hidden rounded-xl bg-bg shadow-[0_0_0_1px_var(--line-strong)]">
          <PanelHeader chrome={{ placement }}>
            <Mark n={1} className="left-1 top-0.5" />
            <UnderlineTabs scrollable value={tab} onChange={setTab} onClose={close} closeLabel={(option) => t`关闭${labels[option.value] ?? ''}`} ariaLabel={t`面板页签`} className="min-w-0 shrink" options={tabs.map((key) => ({ value: key, label: labels[key], icon: icons[key] }))} />
            <div className="relative flex shrink-0 items-center"><Mark n={2} className="-top-1 left-0" /><Button size="icon-xs" variant="quiet" aria-label={t`新标签页`} onClick={() => { if (!tabs.includes('start')) setTabs([...tabs, 'start']); setTab('start'); }}><IconPlus /></Button></div>
            <div className="relative ml-auto flex shrink-0 items-center pr-1.5">
              <Mark n={3} className="-top-1 right-0" />
              <PanelWindowControls chrome={{ placement, canDockRight: true, onPlacement: setPlacement, fullscreen: false, onToggleFullscreen: () => undefined, onClose: () => undefined }} />
            </div>
          </PanelHeader>
          {tab === 'start' ? (
            <div className="grid grid-cols-2 gap-2 p-4">
              <QuickAction layout="stacked" icon={<IconGitCompare />} title={t`变更`} meta={<><span className="text-success">+86</span> <span className="text-danger">−23</span></>} onClick={() => setTab('changes')} />
              <QuickAction layout="stacked" icon={<IconFolder />} title={t`文件`} onClick={() => undefined} />
              <QuickAction layout="stacked" icon={<IconTerminal />} title={t`终端`} onClick={() => setTab('shell')} />
            </div>
          ) : (
            <div className="flex h-24 flex-col gap-3 p-4"><Line w="w-3/4" /><Line w="w-1/2" /><Line w="w-2/3" /></div>
          )}
        </div>
      </Frame>
      <Legend items={[
        { n: 1, name: t`页签`, value: t`打开了什么就有什么页签；关闭按钮在当前页签和悬停时出现，中键或 Delete 也关闭`, source: 'ContextPanel.tsx' },
        { n: 2, name: t`新标签页`, value: t`没有页签时也显示它；只剩它时关闭它就收起面板`, source: 'PanelStart.tsx' },
        { n: 3, name: t`操作`, value: t`位置 · 全屏 · 关闭，quiet icon-xs；桌面悬浮高 44，停靠和全屏高 48`, source: 'PanelChrome.tsx' },
      ]} />
      <Matrix
        columns={[t`页签`, t`来源`, t`出现条件`]}
        rows={[
          { label: 'changes', cells: [<Value key="a">{t`变更`}</Value>, <Value key="b">hostViews.ts</Value>, <Value key="c">{t`项目是 Git 仓库`}</Value>] },
          { label: 'files', cells: [<Value key="a">{t`文件`}</Value>, <Value key="b">hostViews.ts</Value>, <Value key="c">{t`常驻`}</Value>] },
          { label: '@terminal', cells: [<Value key="a">{t`终端`}</Value>, <Value key="b">TerminalPane.tsx</Value>, <Value key="c">{t`项目的每个 shell 一个`}</Value>] },
          { label: 'riffet.browser', cells: [<Value key="a">{t`浏览器`}</Value>, <Value key="b">{t`内置插件`}</Value>, <Value key="c">{t`在「技能与工具」中开启`}</Value>] },
          { label: 'plugin', cells: [<Value key="a">{t`插件视图`}</Value>, <Value key="b">catalog.ts</Value>, <Value key="c">{t`按视图的 when 条件`}</Value>] },
        ]}
      />
    </div>
  );
}

const ROWS: Array<[string, string, number, number, string, string]> = [
  ['Dialog.tsx', 'apps/web/src/components/ui', 12, 3, 'M', 'text-warning'],
  ['focus.ts', 'apps/web/src/lib', 4, 0, 'A', 'text-success'],
  ['legacy-focus.ts', 'apps/web/src/lib', 0, 18, 'D', 'text-danger'],
];

/** The Git panel as it reads: every visible string English, plurals right. Static, from `GitPanel.tsx`'s classes. */
function Git() {
  const [view, setView] = useState('changes');
  return (
    <div className="flex flex-col gap-8">
      <Frame className="p-6 max-md:p-3">
        <div className="mx-auto flex w-full max-w-[380px] flex-col overflow-hidden rounded-xl bg-bg shadow-[0_0_0_1px_var(--line-strong)]">
          {/* i18n-ignore: the Git panel is English in every language */}
          <div className="flex shrink-0 items-center gap-2 px-3 py-2">
            <Segmented size="xs" value={view} onChange={setView} ariaLabel="Git view" options={[{ value: 'changes', label: 'Changes' }, { value: 'history', label: 'History' }, { value: 'checkpoints', label: 'Checkpoints' }]} />
            <Button size="icon-xs" variant="quiet" className="ml-auto" aria-label="Refresh"><IconRefreshCw /></Button>
          </div>
          <div className="flex flex-wrap items-center gap-1 px-4 pb-1">
            <Segmented size="xs" value="working" onChange={() => undefined} ariaLabel="Compare with" options={[{ value: 'working', label: 'Uncommitted' }, { value: 'turn', label: 'This Turn' }]} />
            <Button size="xs" variant="ghost" className="ml-auto">Stage All</Button>
          </div>
          <div className="flex flex-col px-2 pb-2">
            {ROWS.map(([name, dir, added, removed, letter, tone]) => (
              <div key={name} className="flex h-8 items-center gap-2 rounded-md px-2 hover:bg-hover">
                <span className="flex min-w-0 flex-1 items-center gap-2 text-sm"><span className="min-w-0 shrink truncate text-fg">{name}</span><span className="min-w-0 flex-1 truncate text-xs text-fg-3">{dir}</span></span>
                <span className="flex shrink-0 items-center gap-1 text-2xs tabular-nums">{added > 0 && <span className="text-success">+{added}</span>}{removed > 0 && <span className="text-danger">−{removed}</span>}</span>
                <span className={cn('w-3 shrink-0 text-center font-mono text-xs font-semibold', tone)}>{letter}</span>
              </div>
            ))}
            <span className="px-2 py-2 text-xs text-fg-3">1 file staged · 2 files unstaged</span>
          </div>
        </div>
      </Frame>
    </div>
  );
}

/** Use a local clip so the specimen never needs a project or a network request. */
function MediaSample() {
  const { t } = useLingui();
  const picker = useRef<HTMLInputElement>(null);
  const [sample, setSample] = useState<{ url: string; title: string; kind: 'video' | 'audio' }>();
  useEffect(() => () => { if (sample) URL.revokeObjectURL(sample.url); }, [sample]);
  return (
    <Frame className="flex flex-col items-center gap-3 p-4">
      <input hidden ref={picker} type="file" accept="video/*,audio/*" onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (!file) return;
        const kind = mediaPreviewKind(file.name, file.type);
        if (kind) setSample({ url: URL.createObjectURL(file), title: file.name, kind });
      }} />
      <Button variant="secondary" onClick={() => picker.current?.click()}>{t`选择本地音视频`}</Button>
      {sample && (
        <div className="flex aspect-video w-full max-w-xl flex-col overflow-hidden rounded-card">
          <MediaPreview key={sample.url} {...sample} onDownload={() => startDownload(sample.url)} />
        </div>
      )}
    </Frame>
  );
}

/** The preview header of the files view: read, edited with changes unsaved, and in conflict with the disk. */
function Files() {
  const { t } = useLingui();
  const states: Array<{ label: string; editing: boolean; dirty: boolean; conflict: boolean }> = [
    { label: t`只读`, editing: false, dirty: false, conflict: false },
    { label: t`编辑中，有未保存的修改`, editing: true, dirty: true, conflict: false },
    { label: t`冲突`, editing: true, dirty: true, conflict: true },
  ];
  return (
    <div className="flex flex-col gap-8">
      <Frame className="grid gap-6 p-6 md:grid-cols-3 max-md:p-3">
        {states.map((state) => (
          <div key={state.label} className="flex flex-col gap-2">
            <div className="flex flex-col overflow-hidden rounded-xl bg-bg shadow-[0_0_0_1px_var(--line-strong)]">
              <div className="flex h-9 shrink-0 items-center gap-1 edge-b px-2">
                <Button size="icon-xs" variant="quiet" aria-label={t`返回`}><IconArrowLeft /></Button>
                <span className="min-w-0 flex-1 truncate font-mono text-xs text-fg-2">src/app.ts</span>
                {state.dirty && <Button size="xs" variant="primary" className="mx-1">{state.conflict ? t`覆盖保存` : t`保存`}</Button>}
                <Button size="icon-xs" variant="quiet" className={cn(state.editing && 'bg-active text-fg')} aria-label={t`编辑`} aria-pressed={state.editing}><IconPencilLine /></Button>
                <Button size="icon-xs" variant="quiet" aria-label={t`更多操作`}><IconEllipsis /></Button>
              </div>
              {state.conflict && (
                <Notice tone="warning" className="m-2"><p>{t`这个文件在你编辑时被改过`}</p><div className="mt-2 flex flex-wrap gap-1"><Button size="xs" variant="secondary">{t`比较`}</Button><Button size="xs" variant="ghost">{t`用磁盘上的版本`}</Button></div></Notice>
              )}
              <div className="flex h-20 flex-col gap-3 p-4"><Line w="w-3/4" /><Line w="w-1/2" /><Line w="w-2/3" /></div>
            </div>
            <span className="text-sm text-fg">{state.label}</span>
          </div>
        ))}
      </Frame>
      <Matrix
        columns={[t`取值`]}
        rows={[
          { label: t`可编辑`, cells: [<Value key="a">UTF-8 · ≤ {FILE_BUDGET.previewTextBytes / 1024} KB · file-write-v1</Value>] },
          { label: t`未保存的文件`, cells: [<Value key="a">≤ {FILE_BUDGET.draftsKept}</Value>] },
          { label: t`删除后可撤销`, cells: [<Value key="a">{FILE_BUDGET.trashRetentionMs / 3_600_000} h · ≤ {FILE_BUDGET.trashItemBytes / 1024 / 1024} MB</Value>] },
        ]}
      />
    </div>
  );
}

export function PanelsChapter() {
  const { t } = useLingui();
  return (
    <Chapter title={t`侧边面板`} lede={t`会话旁的上下文：变更、文件、终端、浏览器和插件视图。可以停靠在右侧或下方、悬浮或全屏，整块一起变。`} tone="canvas" source="apps/web/src/app/WorkbenchPanels.tsx">
      <Plate number={1} title={t`形态与尺寸`} note={t`位置按横屏、竖屏各记一份；打开的页签按项目记住。`}><Forms /></Plate>
      <Plate number={2} title={t`标题栏与页签`}><Header /></Plate>
      <Plate number={3} title="Git" note={t`面板内的文案整块用英文，与界面语言无关。`}><Git /></Plate>
      <Plate number={4} title={t`文件`}><Files /></Plate>
      <Plate number={5} title="MediaPreview"><MediaSample /></Plate>
    </Chapter>
  );
}
