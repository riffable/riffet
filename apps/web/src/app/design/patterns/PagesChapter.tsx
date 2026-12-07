import { useState, type ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { NativeBackendCatalogEntry, NativeBackendId, WorkItem } from '@contracts';
import { Segmented } from '@/components/ui/controls';
import { IconPanelLeft, IconPlus, IconSearch } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { DEFAULT_CONTENT_WIDTH, MAX_CONTENT_WIDTH, MIN_CONTENT_WIDTH } from '@/lib/content-width';
import { cn } from '@/lib/utils';
import { COLUMN_GUTTER_TOTAL } from '../../session/ContentWidthHandle';
import { PANEL_DEFAULT, panelDockMinWidth, SIDEBAR_DEFAULT } from '../../state/uiStore';
import { AgentChoicePage, AgentMissingPage, AppearancePage, LayoutPage, OnboardingFrame, PhonePage, ProjectPage, WelcomePage } from '../../onboarding/Onboarding';
import { WorkItemCard } from '../../work-items/WorkItemCard';
import { WorkItemOverview } from '../../work-items/WorkItemOverview';
import { viewWorkItems } from '../../work-items/model';
import { StatusIcon, useStatusLabel } from '../../work-items/parts';
import { Bar, Mark, Sketch, SketchHeader } from './parts';
import { Chapter, Frame, Plate, Scrubber } from '../specimen';

/** The widest window the figure draws, and the height every window is drawn at. */
const WIDEST = 1920;
const HEIGHT = 900;
/** Below this the workbench takes its phone layout (`MOBILE_LAYOUT_QUERY`). */
const PHONE_BELOW = 768;
const MAIN_INSET = 8;
const PANEL_GUTTER = 8;
const PHONE_PADDING = 32;

/** The workbench's regions at one window width, by the rules the shell uses. */
function regions(width: number) {
  const phone = width < PHONE_BELOW;
  const sidebar = phone ? 0 : Math.min(SIDEBAR_DEFAULT, Math.round(width * 0.4));
  const main = phone ? width : width - sidebar - MAIN_INSET;
  const docked = !phone && width >= panelDockMinWidth(SIDEBAR_DEFAULT, PANEL_DEFAULT);
  const session = docked ? main - PANEL_DEFAULT - PANEL_GUTTER : main;
  const column = phone ? width - PHONE_PADDING : Math.min(DEFAULT_CONTENT_WIDTH, session - COLUMN_GUTTER_TOTAL);
  return { phone, sidebar, main, docked, session, column };
}

const pct = (value: number, of: number) => `${(value / of) * 100}%`;

/** The workbench drawn to scale for a window width the reader sets. */
function Workbench() {
  const { t } = useLingui();
  const [width, setWidth] = useState(1440);
  const { phone, sidebar, main, docked, session, column } = regions(width);
  const dockAt = panelDockMinWidth(SIDEBAR_DEFAULT, PANEL_DEFAULT);
  const header = phone ? 48 : 52;
  const bar = 'h-1.5 rounded-full bg-fg/[0.1]';
  const readout: Array<[string, string]> = [
    [t`布局`, phone ? t`手机` : t`桌面`],
    [t`侧栏`, phone ? t`抽屉` : `${sidebar}`],
    [t`会话区`, `${session}`],
    [t`内容列`, `${column}`],
    [t`面板`, phone ? t`全屏` : docked ? `${PANEL_DEFAULT}` : t({ message: '悬浮', context: 'design-panel-state' })],
  ];
  return (
    <Frame className="flex flex-col gap-8 p-8 max-md:p-4">
      <div className="relative w-full" style={{ aspectRatio: `${WIDEST} / ${HEIGHT}` }}>
        <div className="absolute left-0 top-0 h-full overflow-hidden rounded-lg bg-canvas shadow-[0_0_0_1px_var(--line-strong)]" style={{ width: pct(width, WIDEST) }}>
          {!phone && (
            <div className="absolute inset-y-0 left-0 flex flex-col gap-[6%] bg-sidebar px-[2%] pt-[4%]" style={{ width: pct(sidebar, width) }}>
              {[70, 55, 62, 48, 58].map((length, index) => <span key={index} className={bar} style={{ width: `${length}%` }} />)}
            </div>
          )}
          <div
            className={cn('absolute flex overflow-hidden bg-bg', !phone && 'rounded-md shadow-[0_0_0_1px_var(--line)]')}
            style={phone ? { inset: 0 } : { left: pct(sidebar, width), right: pct(MAIN_INSET, width), top: pct(MAIN_INSET, HEIGHT), bottom: pct(MAIN_INSET, HEIGHT) }}
          >
            <div className="relative flex min-w-0 flex-col" style={{ width: pct(session, main) }}>
              <div className="flex shrink-0 items-center px-[3%] edge-b" style={{ height: pct(header, HEIGHT) }}><span className={cn(bar, 'w-1/4')} /></div>
              <div className="relative flex-1">
                <div className="absolute inset-y-[8%] left-1/2 flex -translate-x-1/2 flex-col gap-[5%] rounded-sm bg-fg/[0.04] p-[3%] shadow-[inset_0_0_0_1px_var(--line-strong)]" style={{ width: pct(column, session) }}>
                  {[90, 70, 84, 40].map((length, index) => <span key={index} className={bar} style={{ width: `${length}%` }} />)}
                </div>
              </div>
            </div>
            {docked && <div className="flex-1 bg-subtle edge-l" />}
          </div>
          {!phone && !docked && <div className="absolute rounded-md bg-elevated shadow-pop" style={{ right: pct(24, width), top: pct(96, HEIGHT), width: pct(PANEL_DEFAULT, width), height: '58%' }} />}
        </div>
      </div>
      <div className="grid grid-cols-5 gap-4 max-md:grid-cols-3">
        {readout.map(([label, value]) => (
          <div key={label} className="flex flex-col gap-1">
            <span className="text-xs text-fg-3">{label}</span>
            <span className="font-mono text-sm tabular-nums text-fg">{value}</span>
          </div>
        ))}
      </div>
      <Scrubber label={t`窗口宽度`} value={width} min={360} max={WIDEST} step={8} unit="px" marks={[PHONE_BELOW, dockAt]} onChange={setWidth} />
    </Frame>
  );
}

/** The three column widths on one ruler. */
function Columns() {
  const { t } = useLingui();
  const tiers: Array<{ name: string; width: number; use: string; range?: [number, number] }> = [
    { name: t({ message: '阅读', context: 'content-column' }), width: DEFAULT_CONTENT_WIDTH, use: t`对话、终端、输入框`, range: [MIN_CONTENT_WIDTH, MAX_CONTENT_WIDTH] },
    { name: t`文档`, width: 768, use: t`列表、表单、项目主页` },
    { name: t`看板`, width: 1200, use: t`统计、设计规范` },
  ];
  return (
    <Frame className="flex flex-col gap-6 p-8 max-md:p-4">
      {tiers.map((tier) => (
        <div key={tier.name} className="flex flex-col gap-2">
          <div className="flex items-baseline justify-between gap-4 text-sm">
            <span className="text-fg">{tier.name}<span className="ml-3 text-fg-3">{tier.use}</span></span>
            <span className="font-mono text-xs tabular-nums text-fg-2">{tier.width}{tier.range && <span className="text-fg-4">{`  ${tier.range[0]}–${tier.range[1]}`}</span>}</span>
          </div>
          <div className="relative h-3 rounded-full bg-fg/[0.05]">
            {tier.range && <span className="absolute inset-y-0 rounded-full bg-fg/[0.08]" style={{ left: pct(tier.range[0], MAX_CONTENT_WIDTH), width: pct(tier.range[1] - tier.range[0], MAX_CONTENT_WIDTH) }} />}
            <span className="absolute inset-y-0 left-0 rounded-full bg-fg" style={{ width: pct(tier.width, MAX_CONTENT_WIDTH) }} />
          </div>
        </div>
      ))}
    </Frame>
  );
}

/** A page header with its measurements. */
function PageHeader() {
  const { t } = useLingui();
  const label = 'font-mono text-2xs text-fg-3';
  return (
    <Frame className="flex flex-col gap-3 p-8 max-md:p-4">
      <div className="flex justify-between"><span className={label}>{t`左内边距 16 · 手机 12`}</span><span className={label}>{t`高 52 · 手机 48`}</span></div>
      <div className="flex h-13 items-center gap-2 rounded-lg bg-bg pl-4 pr-3 shadow-[0_0_0_1px_var(--line)]">
        <Button size="icon-sm" variant="quiet" tabIndex={-1} aria-hidden><IconPanelLeft /></Button>
        <span className="text-sm font-medium text-fg">{t`自动化`}</span>
        <span className="ml-auto flex items-center gap-1">
          <Button size="icon-sm" variant="quiet" tabIndex={-1} aria-hidden><IconSearch /></Button>
          <Button size="sm" variant="primary" tabIndex={-1}><IconPlus />{t`新建`}</Button>
        </span>
      </div>
      <div className="flex justify-between"><span className={label}>{t`侧栏按钮 · 标题`}</span><span className={label}>{t`图标按钮 · 主操作`}</span></div>
    </Frame>
  );
}

/** One page type: its wireframe at the proportions of a 1440 window, then what it is built from. */
function PageType({ name, scaffold, uses, children }: { name: string; scaffold: string; uses: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <Sketch>{children}</Sketch>
      <div className="flex flex-col gap-0.5">
        <span className="text-sm font-medium text-fg">{name}</span>
        <span className="font-mono text-2xs text-fg-3">{scaffold}</span>
        <span className="text-xs text-fg-3">{uses}</span>
      </div>
    </div>
  );
}

/** A column of rows, as the lists in a document page draw. */
function Rows({ count = 5 }: { count?: number }) {
  return <>{Array.from({ length: count }, (_, index) => <span key={index} className="flex h-[9%] items-center gap-[3%] rounded-sm bg-fg/[0.04] px-[3%]"><span className="size-2 rounded-sm bg-fg/[0.12]" /><Bar w={[55, 40, 62, 35, 48][index % 5]} /></span>)}</>;
}

const MAIN = 1176;
const share = (width: number) => `${(width / MAIN) * 100}%`;

/** The page types of the workbench, each drawn at its real column. */
function PageTypes() {
  const { t } = useLingui();
  const body = 'mx-auto flex flex-1 flex-col gap-[3%] pt-[5%]';
  return (
    <Frame className="grid grid-cols-3 gap-x-6 gap-y-8 p-8 max-md:grid-cols-1 max-md:p-4">
      <PageType name={t`会话页`} scaffold="Workbench · --content-width" uses={t`对话与它的面板`}>
        <SketchHeader />
        <div className={cn(body, 'justify-between pb-[3%]')} style={{ width: share(DEFAULT_CONTENT_WIDTH) }}>
          <div className="flex flex-col gap-[4%]"><span className="ml-auto h-3 w-1/3 rounded-lg bg-fg/[0.08]" /><Bar w={90} /><Bar w={70} /><Bar w={82} /></div>
          <span className="h-[18%] rounded-lg bg-fg/[0.06] shadow-[inset_0_0_0_1px_var(--line-strong)]" />
        </div>
      </PageType>
      <PageType name={t`文档页`} scaffold={'PageScaffold column="document"'} uses={t`自动化`}>
        <SketchHeader title={14} />
        <div className={body} style={{ width: share(768) }}><Rows /></div>
      </PageType>
      <PageType name={t`看板页`} scaffold={'PageScaffold column="board"'} uses={t`统计`}>
        <SketchHeader title={14} />
        <div className={cn(body, 'grid grid-cols-3 content-start gap-[2%] px-[2%]')} style={{ width: share(1176) }}>
          {Array.from({ length: 3 }, (_, index) => <span key={index} className="h-[18%] rounded-md bg-fg/[0.06]" />)}
          <span className="col-span-2 h-[34%] rounded-md bg-fg/[0.06]" /><span className="h-[34%] rounded-md bg-fg/[0.06]" />
        </div>
      </PageType>
      <PageType name={t`目录加正文`} scaffold={'PageScaffold aside={…}'} uses={t`设计规范、插件、收藏；扩展管理用 PageHeader 自建`}>
        <SketchHeader title={14} />
        <div className="flex min-h-0 flex-1">
          <div className="flex flex-col gap-[6%] bg-sidebar px-[1.5%] pt-[4%] edge-r" style={{ width: share(224) }}>{[70, 50, 62, 44].map((w, index) => <Bar key={index} w={w} />)}</div>
          <div className={cn(body, 'min-w-0')} style={{ width: share(1176 - 224) }}><div className="mx-auto flex w-[80%] flex-col gap-[5%]"><Bar w={40} /><Bar w={90} /><Bar w={76} /><Bar w={84} /></div></div>
        </div>
      </PageType>
      <PageType name={t`项目主页`} scaffold="NewSession" uses={t`新会话的起始页，输入框居中`}>
        <SketchHeader title={18} />
        <div className="flex flex-1 items-center justify-center"><span className="h-[22%] rounded-lg bg-fg/[0.06] shadow-[inset_0_0_0_1px_var(--line-strong)]" style={{ width: share(DEFAULT_CONTENT_WIDTH) }} /></div>
      </PageType>
      <div className="flex flex-col justify-end gap-2 text-xs text-fg-3 max-md:hidden">
        <Mark>{t`页头 52 · 内容列居中`}</Mark>
        <Mark>{t`图中宽度按 1440 窗口的主区 ${MAIN} 折算`}</Mark>
      </div>
    </Frame>
  );
}

/** The settings surface on a desktop window (modal dialog by default, or swapped-sidebar page) and on a phone. */
function SettingsSketch() {
  const { t } = useLingui();
  return (
    <Frame className="flex items-end justify-center gap-8 p-8 max-md:flex-col max-md:items-stretch max-md:p-4">
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="relative flex aspect-[1440/900] w-full items-center justify-center overflow-hidden rounded-xl bg-canvas p-[4%] shadow-[0_0_0_1px_var(--line-strong)]">
          <div className="flex h-[88%] w-[80%] overflow-hidden rounded-lg bg-elevated shadow-pop">
            <div className="flex flex-col gap-[5%] bg-subtle px-[3%] pt-[5%] edge-r" style={{ width: `${(224 / 1080) * 100}%` }}>
              <Bar w={52} />
              <span className="h-2.5 rounded-sm border border-line bg-bg" />
              {[62, 48, 56, 40, 52].map((w, index) => <Bar key={index} w={w} className={index === 1 ? 'bg-fg/[0.3]' : undefined} />)}
            </div>
            <div className="flex min-w-0 flex-1 flex-col">
              <div className="flex h-[11%] items-center px-[5%] edge-b"><Bar w={22} /></div>
              <div className="flex flex-1 flex-col gap-[6%] px-[5%] pt-[5%]">
                {[0, 1].map((group) => <div key={group} className="flex flex-col gap-[8%]"><Bar w={18} />{[0, 1].map((row) => <span key={row} className="flex h-2.5 items-center justify-between rounded-sm bg-fg/[0.04] px-[3%]"><Bar w={32} /><span className="h-1.5 w-3.5 rounded-full bg-fg/[0.2]" /></span>)}</div>)}
              </div>
            </div>
          </div>
        </div>
        <Mark>{t`桌面（默认弹窗）：工作区弹窗 1080，保留底层会话`}</Mark>
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex aspect-[1440/900] w-full gap-[1%] overflow-hidden rounded-xl bg-canvas p-[1.2%] shadow-[0_0_0_1px_var(--line-strong)]">
          <div className="flex flex-col gap-[3.5%] px-[1.5%] pt-[3%]" style={{ width: `${(280 / 1440) * 100}%` }}>
            <Bar w={45} />
            <span className="h-3 rounded-md border border-line bg-bg" />
            {[60, 48, 55, 40, 52, 44].map((w, index) => <Bar key={index} w={w} className={index === 1 ? 'bg-fg/[0.3]' : undefined} />)}
          </div>
          <div className="flex min-w-0 flex-1 flex-col rounded-lg bg-card shadow-[0_0_0_1px_var(--line)]">
            <div className="flex items-center px-[4%]" style={{ height: `${(52 / 900) * 100}%` }}><Bar w={18} /></div>
            <div className="mx-auto flex w-[88%] flex-1 flex-col gap-[4%] pt-[4%]">
              {[0, 1].map((group) => <div key={group} className="flex flex-col gap-[6%]"><Bar w={16} />{[0, 1, 2].map((row) => <span key={row} className="flex h-3 items-center justify-between rounded-sm bg-fg/[0.04] px-[2%]"><Bar w={30} /><span className="h-1.5 w-4 rounded-full bg-fg/[0.2]" /></span>)}</div>)}
            </div>
          </div>
        </div>
        <Mark>{t`桌面（整页）：主侧栏切为设置导航，主区取看板档（1200）`}</Mark>
      </div>
      <div className="flex w-24 shrink-0 flex-col gap-2 max-md:w-20">
        <div className="flex aspect-[390/844] w-full flex-col gap-[6%] rounded-lg bg-elevated p-[10%] shadow-[0_0_0_1px_var(--line-strong)]">{[60, 48, 55, 40, 52].map((w, index) => <Bar key={index} w={w} />)}</div>
        <Mark>{t`手机：先分类，再全屏`}</Mark>
      </div>
    </Frame>
  );
}

const sampleAgent = (backendId: NativeBackendId, label: string, available: boolean, extra: Partial<NativeBackendCatalogEntry> = {}) =>
  ({ backendId, label, available, profiles: [], models: [], capabilities: {}, ...extra }) as unknown as NativeBackendCatalogEntry;

type GuidePage = 'welcome' | 'appearance' | 'agents' | 'missing' | 'project' | 'layout' | 'phone';

/** The first-run guide's pages, drawn with the guide's own components and sample data. */
function FirstRun() {
  const { t } = useLingui();
  const [page, setPage] = useState<GuidePage>('agents');
  const [agent, setAgent] = useState<NativeBackendId>('claude');
  const agents = [
    sampleAgent('claude', 'Claude Code', true),
    sampleAgent('codex', 'Codex', true),
    sampleAgent('cursor', 'Cursor', false, { needsLogin: true }),
  ];
  const missing = [sampleAgent('claude', 'Claude Code', false), sampleAgent('codex', 'Codex', false)];
  const index = ({ welcome: 0, appearance: 1, agents: 2, missing: 2, project: 3, layout: 4, phone: 5 } satisfies Record<GuidePage, number>)[page];
  const none = () => undefined;
  return (
    <div className="flex flex-col gap-3">
      <Segmented ariaLabel={t`页`} size="xs" value={page} onChange={setPage} className="self-start" options={[
        { value: 'welcome', label: t`欢迎` },
        { value: 'appearance', label: t`外观` },
        { value: 'agents', label: 'Agent' },
        { value: 'missing', label: t`没有 Agent` },
        { value: 'project', label: t`项目` },
        { value: 'layout', label: t`布局` },
        { value: 'phone', label: t`手机` },
      ]} />
      <Frame>
        <OnboardingFrame className="h-160" segments={5} index={index} onBack={index > 1 ? none : undefined} onSkip={none}>
          {page === 'welcome' && <WelcomePage key="welcome" onStart={none} />}
          {page === 'agents' && <AgentChoicePage agents={agents} value={agent} onChange={setAgent} onContinue={none} />}
          {page === 'missing' && <AgentMissingPage agents={missing} rechecking={false} onRecheck={none} />}
          {page === 'appearance' && <AppearancePage onContinue={none} />}
          {page === 'layout' && <LayoutPage onContinue={none} />}
          {page === 'project' && <ProjectPage path="~/code/kiln" opening={false} onChoose={none} onSkip={none} onContinue={none} />}
          {page === 'phone' && <PhonePage pairing={undefined} paired={undefined} onLater={none} onDone={none} />}
        </OnboardingFrame>
      </Frame>
    </div>
  );
}

const overviewSpecimen = {
  total: 140,
  statuses: { todo: 4, doing: 30, watching: 6, review: 10, done: 82, cancelled: 8 },
  inbox: 13,
  running: 5,
  conversations: 158,
  days: [3, 1, 6, 4, 2, 4, 7, 6, 4, 10, 8, 3, 7, 5].map((created, index) => ({
    date: new Date(2026, 10, 7 + index).getTime(),
    created,
    done: [0, 2, 4, 2, 2, 3, 4, 7, 5, 8, 5, 6, 8, 3][index]!,
  })),
};

function TaskCards() {
  const { t } = useLingui();
  const statusLabel = useStatusLabel();
  const [selected, setSelected] = useState<string | undefined>('125');
  const statuses = ['doing', 'review', 'done'] as const;
  const titles = [t`检查文件预览在窄窗口里的布局`, t`核对导出结果`, t`整理变更记录`];
  const now = new Date().toISOString();
  const items: WorkItem[] = statuses.map((status, index) => ({
    id: String(124 + index), number: 124 + index, title: titles[index]!, status,
    assignee: { kind: 'agent', backendId: index === 1 ? 'claude' : 'codex' },
    labels: [], source: 'board', createdAt: now, updatedAt: now, statusAt: now,
  }));
  const none = () => undefined;
  return (
    <div className="grid gap-4 sm:grid-cols-3">
      {viewWorkItems(items, []).map((entry) => (
        <section key={entry.item.id} className="flex min-w-0 flex-col gap-1">
          <div className="flex h-9 items-center gap-2 px-2 text-sm font-medium text-fg">
            <StatusIcon status={entry.item.status} />{statusLabel(entry.item.status)}
          </div>
          <WorkItemCard
            entry={entry}
            projectName="Riffet"
            selected={selected === entry.item.id}
            onOpen={() => setSelected((current) => current === entry.item.id ? undefined : entry.item.id)}
            onDragStart={none}
            onDragEnd={none}
            onOpenSession={none}
            onWatch={none}
            onDone={none}
            onDismiss={none}
          />
        </section>
      ))}
    </div>
  );
}

export function PagesChapter() {
  const { t } = useLingui();
  return (
    <Chapter title={t`页面`} lede={t`工作台分为侧栏、主区、面板与终端四块；页面由页头和一条居中的内容列组成，内容列取三档宽度之一。页面共有五种类型。`} source="docs/design/system/patterns.md">
      <Plate number={1} title={t`工作台`} note={t`宽度小于 768 时进入手机布局；达到 ${panelDockMinWidth(SIDEBAR_DEFAULT, PANEL_DEFAULT)} 时面板停靠，窄于它时悬浮。图中数值由工作台的同一组常量算出。`}>
        <Workbench />
      </Plate>
      <Plate number={2} title={t`内容列`} note={t`阅读列的宽度由读者拖动调整；文档列和看板列固定。`}>
        <Columns />
      </Plate>
      <Plate number={3} title={t`页头`} note={t`页面只有一个滚动容器，页头固定在它上方。`}>
        <PageHeader />
      </Plate>
      <Plate number={4} title={t`页面类型`} note={t`类型决定骨架与内容列；同一类型的页面不另起布局。`}>
        <PageTypes />
      </Plate>
      <Plate number={5} title={t`设置`} note={t`桌面端支持弹窗（默认，1080 工作区弹窗）与整页（侧栏切为设置导航、1200 看板档）两种形式，可在通用设置或右上角切换。`}>
        <SettingsSketch />
      </Plate>
      <Plate number={6} title={t`首次引导`} note={t`铺满窗口，一页一个决定；内容列 440，主按钮高 40、回车前进。只在需要决定时出现的页不计入进度。`}>
        <FirstRun />
      </Plate>
      <Plate number={7} title={t`看板概览`}>
        <WorkItemOverview data={overviewSpecimen} />
      </Plate>
      <Plate number={8} title={t`看板任务卡`}>
        <TaskCards />
      </Plate>
    </Chapter>
  );
}
