import { WorkflowCanvas } from '../../automations/workflows/WorkflowCanvas';
import { ensurePositions } from '../../automations/workflows/graphOps';
import { useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { AgentCall, OutputRate, Run, RunMetrics, RunStatus } from '@contracts';
import { IconFilePenLine, IconFileText, IconGitBranch, IconSearch, IconSquareTerminal } from '@/components/icons';
import { Kbd, Spinner } from '@/components/ui/controls';
import { Button } from '@/components/ui/button';
import { MIN_CONTENT_WIDTH, MAX_CONTENT_WIDTH, DEFAULT_CONTENT_WIDTH } from '@/lib/content-width';
import { QueueDock } from '@/app/session/ComposerDock';
import { COLUMN_GUTTER_TOTAL, WIDTH_HANDLE_GAP, WIDTH_HANDLE_WIDTH } from '@/app/session/ContentWidthHandle';
import { Markdown } from '@/app/session/Markdown';
import { SESSION_ASIDE_MIN_WIDTH } from '@/app/session/sessionLayout';
import { MessageCommandBlock } from '@/app/session/messageCommands';
import { joinQuotes } from '@/app/session/quotes';
import { AssistantMessage, BackgroundWorkIndicator, CodeBlock, DiffView, Disclosure, FileDiffView, MessageFooter, StatusRow, ThoughtRow, ToolMetaSlot, ToolTargetSlot, ToolVerbLabel, UserMessage, WorkingIndicator } from '@/app/session/Timeline';
import type { ToolRowPresentation } from '@/app/session/toolView';
import { AgentCallCard } from '@/app/session/agentCalls';
import { TurnProcess } from '@/app/session/TurnProcess';
import { cn } from '@/lib/utils';
import type { FileDiff } from '../../../../../../packages/timeline/src/lineDiff';
import { Chapter, Frame, Matrix, PaintRevision, Plate, Specimen, useRootValue, Value } from '../specimen';
import { AttachmentChip, ComposerCard, CustomPermissionMenu, ModelPill, SplitPermissionMenu, TriggerMenu } from './ComposerFigure';
import { DictationBar } from '@/app/session/DictationBar';
import { HoldBubble, HoldToTalkBar } from '@/app/session/HoldToTalk';
import type { DictationView } from '@/app/session/useDictation';
import { standingAt } from '@/app/session/standingSamples';
import { Dim, Legend, Line, Mark } from './wire';

/** The reading column's text measure: the cap less the padding at 768 and up (`md:px-12` on both sides). */
const COLUMN_PADDING = 48;

/** A value read from the painted page once it has settled, for figures whose content mounts in effects. */
function useMeasured<T>(read: (root: HTMLElement) => T): [RefObject<HTMLDivElement | null>, T | undefined] {
  const ref = useRef<HTMLDivElement | null>(null);
  const revision = useContext(PaintRevision);
  const [value, setValue] = useState<T>();
  useEffect(() => {
    const timer = window.setTimeout(() => { if (ref.current) setValue(read(ref.current)); }, 400);
    return () => window.clearTimeout(timer);
  }, [revision]);
  return [ref, value];
}

function Structure() {
  const { t } = useLingui();
  const width = useRootValue('--content-width');
  const turn = useRootValue('--timeline-gap-turn');
  const answer = useRootValue('--timeline-gap-answer');
  const block = useRootValue('--timeline-gap-block');
  const tight = useRootValue('--timeline-gap-tight');
  const px = (value: string) => parseFloat(value) || 0;
  const reading = 89;
  return (
    <div className="flex flex-col gap-8">
      <Frame className="p-4 max-md:p-2">
        <div className="relative flex h-[27rem] flex-col overflow-hidden rounded-card bg-bg shadow-[0_0_0_1px_var(--line)]">
          <div className="relative flex h-9 shrink-0 items-center gap-3 px-4">
            <Mark n={1} className="left-1 top-1" />
            <Line w="w-24" className="bg-fg-4" />
            <Line w="w-12" />
            <span className="ml-auto flex gap-2"><Line w="w-8" /><Line w="w-8" /></span>
          </div>
          <div className="flex min-h-0 flex-1">
            <div className="relative flex min-w-0 flex-1 flex-col">
              <div className="relative min-h-0 flex-1 overflow-hidden">
                <div className="relative mx-auto flex h-full flex-col gap-5 px-[5.2%] pt-6 outline-dashed outline-1 outline-line-strong" style={{ width: `${reading}%` }}>
                  <Mark n={2} className="-top-0.5 left-1" />
                  <Mark n={3} className="left-[1%] top-1/2" />
                  <Mark n={5} className="-right-2 top-12" />
                  <span aria-hidden className="absolute -left-4 top-1/3 h-16 w-1 rounded-full bg-line-strong" />
                  <Mark n={4} className="-left-8 top-1/3" />
                  <div className="flex justify-end"><span className="h-8 w-2/5 rounded-bubble bg-bubble" /></div>
                  <div className="flex flex-col gap-2"><Line /><Line w="w-5/6" /><Line w="w-2/3" /></div>
                  <div className="flex flex-col gap-1.5">
                    <span className="flex items-center gap-2"><span className="size-3 rounded-small bg-line-strong" /><Line w="w-1/3" /></span>
                    <span className="flex items-center gap-2"><span className="size-3 rounded-small bg-line-strong" /><Line w="w-1/2" /></span>
                  </div>
                  <div className="flex flex-col gap-2"><Line /><Line w="w-3/4" /></div>
                </div>
              </div>
              <div className="relative mx-auto w-full pb-4" style={{ width: `${reading}%` }}>
                <Mark n={6} className="-left-2 -top-2" />
                <div className="mx-[5.2%] h-16 rounded-floating bg-elevated shadow-composer" />
              </div>
            </div>
            <div className="relative hidden w-[19%] shrink-0 flex-col gap-3 edge-l p-3 md:flex">
              <Mark n={7} className="left-1 top-1" />
              <Line w="w-2/3" className="mt-4" /><Line w="w-1/2" /><Line w="w-3/4" />
            </div>
          </div>
        </div>
      </Frame>
      <Legend items={[
        { n: 1, name: t`页头`, value: t`桌面 52，手机 48`, source: 'Header.tsx' },
        { n: 2, name: t`阅读列`, value: `${Number.parseFloat(width) || DEFAULT_CONTENT_WIDTH} · ${MIN_CONTENT_WIDTH}–${MAX_CONTENT_WIDTH}` + t`，含内边距`, source: '--content-width' },
        { n: 3, name: t`列内边距`, value: t`左右 12 · 16 · 48，顶 24 · 32，底 16`, source: 'TranscriptView.tsx' },
        { n: 4, name: t`宽度手柄`, value: t`宽 ${WIDTH_HANDLE_WIDTH}，距列 ${WIDTH_HANDLE_GAP}，向外拖动一像素列宽增加两像素`, source: 'ContentWidthHandle.tsx' },
        { n: 5, name: t`行距`, value: `${px(turn)} · ${px(answer)} · ${px(block)} · ${px(tight)}`, source: '--timeline-gap-*' },
        { n: 6, name: t`输入框列`, value: t`与阅读列同宽同轴，底 20（手机 12）`, source: 'ContentColumn' },
        { n: 7, name: t`侧列`, value: t`248，会话宽度 ≥ ${SESSION_ASIDE_MIN_WIDTH} 时出现`, source: 'sessionLayout.tsx' },
      ]} />
      <Matrix
        columns={[t`侧列`, t`轮次导航`, t`待办与目标`]}
        rows={[
          { label: `< ${SESSION_ASIDE_MIN_WIDTH}`, cells: [<Value key="a">none</Value>, <Value key="b">{t`贴在列边缘的导轨`}</Value>, <Value key="c">{t`输入框上方`}</Value>] },
          { label: `≥ ${SESSION_ASIDE_MIN_WIDTH}`, cells: [<Value key="a">column</Value>, <Value key="b">{t`侧列里的大纲`}</Value>, <Value key="c">{t`侧列`}</Value>] },
        ]}
      />
      <Dim>{t`会话宽度只决定这三项，不随内容变化`}</Dim>
    </div>
  );
}

// i18n-ignore: a sample document; mixed Han and Latin text is what the figure shows
const PROSE = `# 修复设置页的焦点顺序

焦点在弹窗关闭后回到了页面顶部。改为回到打开弹窗的按钮，并补上 Esc 的处理，参见 [WAI-ARIA 实践](https://www.w3.org/WAI/ARIA/apg/)。

## 做了什么

下面三项都在 \`apps/web\` 里完成，用 pnpm 运行 **Vitest** 后通过。

- 打开弹窗前记录触发元素
  - 关闭时把焦点还给它
  - 触发元素已被移除时回到页面标题
- 给 \`Dialog\` 补上 Esc 的处理
- 更新 3 个用例

### 结果对比

| 指标 | 修改前 | 修改后 |
|---|---|---|
| 焦点丢失 | 12 次 | 0 次 |
| 用例 | 41 | 44 |

> 弹窗里再开弹窗时，焦点按栈依次返回。

#### 命令

\`\`\`ts
const trigger = document.activeElement;
dialog.onClose(() => trigger?.focus());
\`\`\`

---

最后一行是普通段落，English 与中文混排，数字 1,234 与单位 ms 之间留半角空格。`;

interface ProseRow { name: string; size: string; line: string; weight: string; top: string; bottom: string }

const PROSE_PARTS: Array<[string, string]> = [
  ['h1', 'h1'], ['h2', 'h2'], ['h3', 'h3'], ['h4', 'h4'], ['p', 'p'], ['li', 'li'], ['code', 'p > code'],
  ['table', '.md-table'], ['blockquote', 'blockquote'], ['pre', '.md-code pre'], ['hr', 'hr'],
];

const round = (value: string) => String(Math.round(parseFloat(value) * 10) / 10);

function readProse(root: HTMLElement): { rows: ProseRow[]; codeFill: string; codeRadius: string } {
  const rows: ProseRow[] = [];
  for (const [name, selector] of PROSE_PARTS) {
    const node = root.querySelector(selector);
    if (!node) continue;
    const style = getComputedStyle(node);
    rows.push({ name, size: round(style.fontSize), line: style.lineHeight === 'normal' ? '–' : round(style.lineHeight), weight: style.fontWeight, top: round(style.marginTop), bottom: round(style.marginBottom) });
  }
  const code = root.querySelector('p > code');
  const style = code ? getComputedStyle(code) : undefined;
  return { rows, codeFill: style?.backgroundColor ?? '', codeRadius: style ? round(style.borderTopLeftRadius) : '' };
}

function Prose() {
  const { t } = useLingui();
  const [ref, measured] = useMeasured(readProse);
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-8 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
      <Frame className="p-8 max-md:p-5">
        <div ref={ref} className="mx-auto" style={{ maxWidth: DEFAULT_CONTENT_WIDTH - COLUMN_PADDING * 2 }}>
          <Markdown text={PROSE} />
        </div>
      </Frame>
      <div className="flex min-w-0 flex-col gap-6">
        <Matrix
          columns={[t`字号 / 行高`, t`字重`, t`上 / 下外距`]}
          rows={(measured?.rows ?? []).map((row) => ({
            label: row.name,
            cells: [<Value key="s">{row.size} / {row.line}</Value>, <Value key="w">{row.weight}</Value>, <Value key="m">{row.top} / {row.bottom}</Value>],
          }))}
        />
        <Dim>{t`px，随「文字大小」整体缩放`}</Dim>
      </div>
    </div>
  );
}

const ISO = '2026-11-14T09:41:00';

function SteerDelivery() {
  const { t } = useLingui();
  const prompt = t`把设置页的焦点顺序修一下`;
  const sample = (id: string, status: RunStatus, native: Partial<NonNullable<Run['native']>>, state: Run['state'] = 'queued', fellBack = false): Run => ({
    id, sessionId: 'design', commandId: id, prompt, state, createdAt: ISO, updatedAt: ISO,
    native: {
      input: { text: prompt, attachmentIds: [], context: [] }, config: { mode: 'agent' },
      fingerprint: 'design', delivery: 'preparing', intent: 'steer', attempt: 1, configRevision: 0, ...native, // older fields: removed with the contract fields
      standing: standingAt(status, fellBack ? 'message' : 'steer', fellBack ? { sentOn: true } : {}),
    },
  });
  const fallback = sample('steer-fallback', 'queued', { intent: undefined, delivery: 'queued', stage: 'steer_fallback' }, 'queued', true);
  const messages = [
    sample('steer-preparing', 'sending', { stage: 'steer_preparing' }),
    sample('steer-boundary', 'waiting_boundary', { stage: 'steer_waiting_boundary' }),
    sample('steer-confirmation', 'awaiting_receipt', { delivery: 'input_sent', stage: 'steer_confirmation', timings: { providerAcceptedAt: 1 } }),
    sample('steer-observed', 'received', { delivery: 'observed', nativeMessageId: 'receipt' }, 'running'),
    sample('steer-rejected', 'send_failed', { delivery: 'failed', stage: 'steer_rejected' }, 'failed'),
    sample('steer-fallback-sent', 'running', { intent: undefined, delivery: 'observed', timings: { fallbackAt: 1 } }, 'running', true),
  ];
  return (
    <Specimen name={t`补充到当前任务`} prop="UserMessage · QueueDock">
      <div className="flex w-full flex-col gap-4">
        {messages.map((run) => <UserMessage key={run.id} text={run.prompt} attachments={[]} time={ISO} run={run} footerPinned onCancelNativeRun={() => {}} />)}
        <QueueDock runs={[fallback]} running onSteer={() => {}} onEdit={() => {}} onRemove={() => {}} />
      </div>
    </Specimen>
  );
}

function Messages() {
  const { t } = useLingui();
  const resuming: Run = {
    id: 'resume-example', sessionId: 'design', commandId: 'resume-example',
    prompt: t`把设置页的焦点顺序修一下`, state: 'queued', createdAt: ISO, updatedAt: ISO,
    native: { input: { text: '', attachmentIds: [], context: [] }, config: { mode: 'agent' },
      fingerprint: 'design', delivery: 'preparing', stage: 'resuming', attempt: 1, configRevision: 0, // older fields: removed with the contract fields
      standing: standingAt('resuming') },
  };
  const failed: Run = {
    ...resuming, id: 'send-failed', commandId: 'send-failed', state: 'failed',
    errorRef: { code: 'AGY_UPDATE_REQUIRED', params: { versionKnown: 'yes', currentVersion: '1.5.22', minimumVersion: '1.5.25' } },
    native: {
      ...resuming.native!, delivery: 'failed', stage: 'prepare',
      diagnostic: { code: 'AGY_UPDATE_REQUIRED', message: 'Antigravity CLI 1.5.22 can take over another running conversation. Update agy to 1.5.25 or later to run more than one at a time.', stage: 'runtime', at: ISO },
      standing: standingAt('send_failed', 'message', { input: 'unwritten', actions: ['restore'] }),
    },
  };
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-8 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
      <Frame className="flex flex-col gap-[var(--timeline-gap-turn)] p-8 max-md:p-5">
        <UserMessage text={t`把设置页的焦点顺序修一下`} attachments={[]} time={ISO} footerPinned />
        <AssistantMessage
          text={t`焦点在弹窗关闭后回到了页面顶部。已改为回到打开弹窗的按钮，并补上 Esc 的处理。`}
          showActions={false}
          time={ISO}
          footerPinned
          metrics={{ outputTokens: 2300, durationMs: 41000, tokens: 'provider', window: 'stream', steps: 3 }}
        />
        <UserMessage text={joinQuotes([t`已改为回到打开弹窗的按钮，并补上 Esc 的处理。`], t`按 Esc 关闭时也回到这个按钮吗`)} attachments={[]} time={ISO} footerPinned />
        <MessageCommandBlock icon="languages" title={t`译文`} text="Focus went back to the top of the page after the dialog closed. It now returns to the button that opened the dialog, and Esc is handled too." onClose={() => {}} />
        <MessageCommandBlock icon="languages" title={t`翻译`} onClose={() => {}} />
        <MessageCommandBlock icon="languages" title={t`翻译`} error={t`还没有选择要用的模型`} action={{ label: t`选择模型`, onClick: () => {} }} onRetry={() => {}} onClose={() => {}} />
        <UserMessage text={resuming.prompt} attachments={[]} time={ISO} run={resuming} footerPinned onCancelNativeRun={() => {}} />
        <UserMessage from="coordinator" text={t`Kotlin 字段已经补上，按原来的要求继续做 Mac 部分`} attachments={[]} time={ISO} />
      </Frame>
      <Matrix rows={[
        { label: t`用户消息`, cells: [<Value key="a">rounded-bubble · px 16 · py 10 · bg-bubble</Value>, <Value key="b">max-w min(82%, 560px)</Value>] },
        { label: t`用户元信息`, cells: [<Value key="a">text-2xs · text-fg-3 · {t`右对齐`}</Value>] },
        { label: t`回答`, cells: [<Value key="a">{t`无气泡，占满阅读列`}</Value>] },
        { label: t`回答脚注`, cells: [<Value key="a">h 28 · text-2xs · {t`时间 · tok/s`}</Value>, <Value key="b">{t`估算值前缀 ~，字色 fg-4`}</Value>] },
        { label: t`到下一回合`, cells: [<Value key="a">28 + timeline-gap-block</Value>] },
        { label: t`显示时机`, cells: [<Value key="a">{t`指针停留 150 ms，触屏常显`}</Value>, <Value key="b">{t`悬停区宽 ≥ 352，接到下一回合`}</Value>] },
        { label: t`插件结果`, cells: [<Value key="a">rounded-card · bg-subtle · px 16 · py 12</Value>, <Value key="b">{t`回答页脚下方；运行中图标换为转圈`}</Value>] },
      ]} />
      <Specimen name={t`发送失败`} prop="UserMessage · send_failed">
        <div className="w-full"><UserMessage text={failed.prompt} attachments={[]} time={ISO} run={failed} failureNavigation={{ settings: () => {} }} onRestoreNativeRun={() => {}} /></div>
      </Specimen>
      <div className="lg:col-span-2"><SteerDelivery /></div>
    </div>
  );
}

function Row({ open: initial = false, ...props }: Omit<Parameters<typeof Disclosure>[0], 'open' | 'onToggle'> & { open?: boolean }) {
  const [open, setOpen] = useState(initial);
  return <Disclosure {...props} open={open} onToggle={() => setOpen(!open)} />;
}

// i18n-ignore: these strings are sample conversation content, not interface labels.
const CALL_PROMPT = `核对 Agent 调用的状态与导航，并补齐检查。\n\n运行中和已回复时保留对方标志。完整请求与回复可以单独展开，点击调用行进入对应会话。`;
const CALLEE: AgentCall = {
  id: 'call-design', callerSessionId: 'design', backendId: 'codex', model: 'gpt-5.6[effort=high]', mode: 'consult',
  title: CALL_PROMPT.split('\n')[0]!, state: 'working',
  // i18n-ignore: sample conversation content.
  latest: '正在核对调用行与展开区域',
  turns: [{ runId: 'call-run-design', prompt: CALL_PROMPT, state: 'working', createdAt: ISO }], createdAt: ISO, updatedAt: ISO,
};

function AgentCalls() {
  return (
    <div className="flex flex-col gap-6">
      <Specimen name="AgentCallRow" prop="working">
        <div className="w-full"><AgentCallCard itemKey="call-design-working" kind="call" call={CALLEE} input={{ agent: 'codex', prompt: CALL_PROMPT }} status="in_progress" rowActive projectId="design" onStop={() => {}} open={() => {}} /></div>
      </Specimen>
      <Specimen name="AgentCallRow" prop="input-required">
        <div className="w-full"><AgentCallCard itemKey="call-design-waiting" kind="call" call={{ ...CALLEE, state: 'input-required', latest: undefined }} input={{ agent: 'codex', prompt: CALL_PROMPT }} status="in_progress" rowActive projectId="design" onStop={() => {}} open={() => {}} /></div>
      </Specimen>
      <Specimen name="AgentCallRow" prop="replied">
        <div className="w-full"><AgentCallCard itemKey="call-design-replied" kind="wait" call={CALLEE} output={{ call: CALLEE.id, agent: 'Codex', state: 'completed',
          // i18n-ignore: sample conversation content.
          answer: '状态与导航已对齐，请求和回复都可以单独展开。' }} status="completed" rowActive={false} projectId="design" open={() => {}} /></div>
      </Specimen>
    </div>
  );
}

function Tools() {
  const { t } = useLingui();
  const [started] = useState(() => Date.now() - 12_000);
  const cell = (node: ReactNode) => <div className="w-full min-w-0 max-w-xl">{node}</div>;
  const readPres: ToolRowPresentation = { icon: 'read', verb: 'Read', primary: 'apps/web/src/app/session/Timeline.tsx', primaryKind: 'path', lineRange: 'L155–194' };
  const searchPres: ToolRowPresentation = { icon: 'search', verb: 'Search', primary: 'additive|latest…', primaryKind: 'code', secondary: 'gen-contracts.ts', extraCommands: 2 };
  const gitPres: ToolRowPresentation = { icon: 'git', verb: 'Git', primary: 'merge', primaryKind: 'code', secondary: 'main' };
  const runPres: ToolRowPresentation = { icon: 'execute', verb: 'Run', primary: 'pnpm vitest run', primaryKind: 'code', secondary: 'settings' };
  const buildPres: ToolRowPresentation = { icon: 'execute', verb: 'Run', primary: 'pnpm build', primaryKind: 'code' };
  const editPres: ToolRowPresentation = { icon: 'edit', verb: 'Edit', primary: 'apps/web/src/components/ui/Dialog.tsx', primaryKind: 'path' };
  const mergedPres: ToolRowPresentation = { icon: 'execute', verb: 'Run', primary: 'gh api', primaryKind: 'code', secondary: 'actions/runs/…/jobs' };
  const failPres: ToolRowPresentation = { icon: 'git', verb: 'Git', primary: 'diff', primaryKind: 'code', secondary: 'HEAD == main', extraCommands: 2 };
  const danglingPres: ToolRowPresentation = { icon: 'execute', verb: 'Run', primary: 'pnpm test', primaryKind: 'code' };
  const inner = (
    <>
      <Row touchCompact icon={<IconFileText />} title={<ToolVerbLabel verb={readPres.verb} />} detail={<ToolTargetSlot presentation={readPres} />} inline={<ToolMetaSlot presentation={readPres} />} />
      <div className="timeline-gap-prose-line"><ThoughtRow channel="narration" text={t`先看关闭弹窗时焦点去了哪里。`} /></div>
      <div className="timeline-gap-prose-line"><Row touchCompact icon={<IconSearch />} title={<ToolVerbLabel verb={searchPres.verb} />} detail={<ToolTargetSlot presentation={searchPres} />} inline={<ToolMetaSlot presentation={searchPres} />} /></div>
      <Row touchCompact icon={<IconGitBranch />} title={<ToolVerbLabel verb={gitPres.verb} />} detail={<ToolTargetSlot presentation={gitPres} />} inline={<ToolMetaSlot presentation={gitPres} stats={{ added: 450, removed: 293, files: 10 }} />} />
      <Row touchCompact icon={<IconSquareTerminal />} title={<ToolVerbLabel verb={runPres.verb} />} detail={<ToolTargetSlot presentation={runPres} />}>{null}</Row>
    </>
  );
  return (
    <div className="flex flex-col gap-10">
      <Frame className="p-8 max-md:p-5">
        <Matrix rows={[
          { label: t`读取`, cells: [cell(<Row touchCompact icon={<IconFileText />} title={<ToolVerbLabel verb={readPres.verb} />} detail={<ToolTargetSlot presentation={readPres} />} inline={<ToolMetaSlot presentation={readPres} />} />)] },
          { label: t`搜索`, cells: [cell(<Row touchCompact icon={<IconSearch />} title={<ToolVerbLabel verb={searchPres.verb} />} detail={<ToolTargetSlot presentation={searchPres} />} inline={<ToolMetaSlot presentation={searchPres} />} />)] },
          { label: t`展开`, cells: [cell(<Row open touchCompact icon={<IconSquareTerminal />} title={<ToolVerbLabel verb={runPres.verb} />} detail={<ToolTargetSlot presentation={runPres} />}><CodeBlock className="text-fg" copy="pnpm vitest run settings"><span className="select-none text-fg-4">$ </span>pnpm vitest run settings</CodeBlock><CodeBlock copy="12 passed">{'✓ settings/focus.test.ts (12)\nTest Files  1 passed'}</CodeBlock></Row>)] },
          { label: t`进行中`, cells: [cell(<Row touchCompact icon={<Spinner className="size-3.5" />} title={<ToolVerbLabel verb={buildPres.verb} />} detail={<ToolTargetSlot presentation={buildPres} />} expandable={false} />)] },
          { label: t`带改动统计`, cells: [cell(<Row touchCompact icon={<IconFilePenLine />} title={<ToolVerbLabel verb={editPres.verb} />} detail={<ToolTargetSlot presentation={editPres} />} inline={<ToolMetaSlot presentation={editPres} stats={{ added: 12, removed: 3, files: 1 }} />} />)] },
          { label: t`连续合并`, cells: [cell(<>
            <Row touchCompact icon={<Spinner />} title={<ToolVerbLabel verb={editPres.verb} />} detail={<ToolTargetSlot presentation={editPres} merged />} inline={<ToolMetaSlot presentation={editPres} mergedCount={3} />} />
            <Row touchCompact icon={<IconSquareTerminal />} title={<ToolVerbLabel verb={mergedPres.verb} />} detail={<ToolTargetSlot presentation={mergedPres} merged />} inline={<ToolMetaSlot presentation={mergedPres} mergedCount={2} />} />
          </>)] },
          { label: t`失败`, cells: [cell(<Row touchCompact icon={<IconGitBranch className="text-danger" />} title={<ToolVerbLabel verb={failPres.verb} />} detail={<ToolTargetSlot presentation={failPres} />} inline={<ToolMetaSlot presentation={failPres} failed />} />)] },
          { label: t`未完成`, cells: [cell(<Row touchCompact icon={<IconSquareTerminal />} title={<ToolVerbLabel verb={danglingPres.verb} />} detail={<ToolTargetSlot presentation={danglingPres} />} inline={<ToolMetaSlot presentation={danglingPres} dangling />} />)] },
          { label: t`思考`, cells: [cell(<ThoughtRow channel="thinking" text={t`先确认焦点是在关闭时丢失，还是在打开时没有记录触发元素。`} />)] },
          { label: t`旁白`, cells: [cell(<ThoughtRow channel="narration" text={t`先看关闭弹窗时焦点去了哪里。`} />)] },
        ]} />
      </Frame>
      <div className="grid gap-6 md:grid-cols-2">
        <Specimen name={t`进行中`} prop="TurnProcess running · 3 × 3">
          <div className="w-full"><TurnProcess running issueCount={0} interrupted={false} startedAt={started}>{inner}</TurnProcess></div>
        </Specimen>
        <Specimen name={t`已结束`} prop="TurnProcess · 3 × 3">
          <div className="w-full"><TurnProcess running={false} issueCount={0} interrupted={false} choice={false} startedAt={Date.now() - 101_000} endedAt={Date.now()} footerTime={ISO} footerPinned>{inner}</TurnProcess></div>
        </Specimen>
      </div>
      <AgentCalls />
    </div>
  );
}

/** One file a command changed in three places, the last left out of the row's preview. */
const MULTI_HUNK_FILE: FileDiff = {
  path: 'apps/server/src/native/dispatch.test.ts', status: 'modified', binary: false,
  hunks: [
    { lineOffset: 286, before: '  const run = accept(session.id);\n  store.transitionNativeRun(run.id, [\'queued\'], { delivery: \'input_sent\' });\n  return run;', after: '  const run = accept(session.id);\n  seedNativeRun(store, run.id, [\'queued\'], { delivery: \'input_sent\' });\n  return run;' },
    { lineOffset: 563, before: '    const owner = accept(session.id);\n    store.transitionNativeRun(owner.id, [\'queued\'], {});\n    store.recoverInterruptedRuns();', after: '    const owner = accept(session.id);\n    seedNativeRun(store, owner.id, [\'queued\'], {});\n    store.recoverInterruptedRuns();' },
  ],
  omitted: { hunks: 19, added: 19, removed: 19 },
};

const SWATCHES: Array<[string, string, string]> = [
  ['--diff-add', 'bg-[var(--diff-add)]', 'bg-[var(--diff-del)]'],
  ['--diff-add-gutter', 'bg-[var(--diff-add-gutter)]', 'bg-[var(--diff-del-gutter)]'],
  ['--diff-add-marker', 'bg-[var(--diff-add-marker)]', 'bg-[var(--diff-del-marker)]'],
  ['--diff-add-strong', 'bg-[var(--diff-add-strong)]', 'bg-[var(--diff-del-strong)]'],
];

function Code() {
  const { t } = useLingui();
  return (
    <div className="flex flex-col gap-10">
      <div className="grid gap-6 md:grid-cols-2">
        <Specimen name="CodeBlock" prop={t`工具输出`}>
          <div className="w-full">
            <CodeBlock copy="pnpm vitest run" maxHeight="max-h-40"><span className="select-none text-fg-4">$ </span>{'pnpm vitest run\n✓ settings/focus.test.ts (12)\n✓ dialog/escape.test.ts (3)\nTest Files  2 passed'}</CodeBlock>
          </div>
        </Specimen>
        <Specimen name=".md-code" prop={t`回答里的围栏`}>
          <div className="w-full"><Markdown text={'```ts\nconst trigger = document.activeElement;\ndialog.onClose(() => trigger?.focus());\n```'} /></div>
        </Specimen>
      </div>
      <Frame className="p-8 max-md:p-5">
        <div className="mx-auto max-w-2xl">
          <DiffView path="apps/web/src/lib/focus.ts" before={'export function restore(el) {\n  window.scrollTo(0, 0);\n}\n'} after={'export function restore(el) {\n  el?.focus();\n}\n'} />
        </div>
      </Frame>
      <Frame className="p-8 max-md:p-5">
        <div className="mx-auto max-w-2xl">
          <FileDiffView file={MULTI_HUNK_FILE} />
        </div>
      </Frame>
      <Matrix
        columns={[t`添加`, t`删除`]}
        rows={SWATCHES.map(([token, add, del]) => ({
          label: token.replace('add', '*'),
          cells: [
            <span key="a" className="flex items-center gap-3"><span className={cn('size-6 rounded-small shadow-[0_0_0_1px_var(--line)]', add)} /><Value>{token}</Value></span>,
            <span key="d" className="flex items-center gap-3"><span className={cn('size-6 rounded-small shadow-[0_0_0_1px_var(--line)]', del)} /><Value>{token.replace('add', 'del')}</Value></span>,
          ],
        }))}
      />
    </div>
  );
}

function ApprovalCard({ long = false }: { long?: boolean }) {
  const { t } = useLingui();
  const command = long
    ? `rm -rf ${Array.from({ length: 14 }, (_, index) => `/Users/dev/workspace/riffet/apps/web/dist/assets/chunk-${index}.js`).join(' \\\n  ')}` // privacy: allow placeholder path in a specimen command
    : 'pnpm vitest run settings';
  return (
    <article className="rounded-card bg-subtle/45 px-3 py-2.5">
      <header className="flex min-w-0 items-center gap-2">
        <h3 className="min-w-0 flex-1 truncate text-sm font-medium text-fg">{t`运行命令`}</h3>
        <span className="shrink-0 text-xs text-fg-3">Esc {t`拒绝`}</span>
      </header>
      <div className="mt-2 flex flex-col gap-2">
        <div className="flex max-h-72 flex-col gap-2 overflow-y-auto overscroll-contain rounded-container bg-bg px-2 py-1.5 font-mono text-xs leading-5 text-fg-2 whitespace-pre-wrap break-words">
          <p>{command}</p>
        </div>
      </div>
      <div className="mt-2 flex flex-col gap-1.5">
        {[t`允许一次`, t`本会话内允许此类命令`, t`拒绝`].map((label, index) => (
          <Button key={label} size="sm" variant={index === 0 ? 'primary' : index === 2 ? 'danger' : 'secondary'} className="h-auto min-h-9 w-full justify-start whitespace-normal px-3 py-2 text-left text-sm break-words">
            <span className="min-w-0 flex-1">{label}</span>
            <Kbd className="bg-transparent text-current opacity-60">{index + 1}</Kbd>
          </Button>
        ))}
      </div>
    </article>
  );
}

function Approvals() {
  const { t } = useLingui();
  return (
    <div className="flex flex-col gap-8">
      <div className="grid gap-6 md:grid-cols-2">
        <Specimen name={t`摘要`} prop="NativeInteractionCard"><div className="w-full max-w-md"><ApprovalCard /></div></Specimen>
        <Specimen name={t`长内容`} prop="max-h-72"><div className="w-full max-w-md"><ApprovalCard long /></div></Specimen>
      </div>
      <Matrix rows={[
        { label: t`标题`, cells: [<Value key="a">truncate · text-sm · 500</Value>] },
        { label: t`正文`, cells: [<Value key="a">max-h-72 · overflow-y-auto · font-mono text-xs / 20</Value>] },
        { label: t`选项`, cells: [<Value key="a">Button sm · min-h 36 · {t`原文换行，不截断`}</Value>] },
        { label: t`快捷键`, cells: [<Value key="a">{t`数字键 1–9，卡片获得焦点时显示；Esc 拒绝`}</Value>] },
      ]} />
    </div>
  );
}

const LIVE_OUTPUT_RATE: OutputRate = { state: 'live', windowSeconds: 180, outputTokens: 80, tokensPerSecond: 11, tokens: 'estimated' };
const LIVE_TURN_METRICS: RunMetrics = { outputTokens: 23_600, durationMs: 120_000, tokens: 'provider', window: 'stream', steps: 12 };

function States() {
  const { t } = useLingui();
  const [started] = useState(() => Date.now() - 83_000);
  return (
    <div className="grid gap-6 md:grid-cols-2">
      <Specimen name={t`处理中`} prop="WorkingIndicator">
        <div className="w-full"><WorkingIndicator startedAt={started} outputRate={LIVE_OUTPUT_RATE} metrics={LIVE_TURN_METRICS} /></div>
      </Specimen>
      <Specimen name={t`等待本轮结束`} prop="awaiting_turn_end">
        <div className="w-full"><WorkingIndicator startedAt={started} outputRate={LIVE_OUTPUT_RATE} agentLabel="Codex" progress={{ kind: 'awaiting_turn_end', since: ISO }} /></div>
      </Specimen>
      <Specimen name={t`正在重试`} prop="retrying">
        <div className="w-full"><WorkingIndicator startedAt={started} outputRate={LIVE_OUTPUT_RATE} progress={{ kind: 'retrying', since: ISO, detail: 'idle timeout waiting for websocket' }} /></div>
      </Specimen>
      <Specimen name={t`后台运行中`} prop="BackgroundWorkIndicator">
        <div className="w-full"><BackgroundWorkIndicator agents={3} onOpen={() => {}} /></div>
      </Specimen>
      <Specimen name={t`已停止`} prop="stopped">
        <div className="flex w-full flex-col">
          <TurnProcess running={false} issueCount={0} interrupted stopped choice={false} startedAt={Date.now() - 101_000} endedAt={Date.now()}>{null}</TurnProcess>
          <MessageFooter showActions={false} time={ISO} stopped footerPinned />
        </div>
      </Specimen>
      <Specimen name={t`失败`} prop="StatusRow danger">
        <div className="w-full"><StatusRow tone="danger" text="workspace routing discovery failed" onRetry={() => undefined} /></div>
      </Specimen>
    </div>
  );
}

const DICTATION_LEVELS_SAMPLE = [0.02, 0.05, 0.12, 0.2, 0.08, 0.15, 0.22, 0.1, 0.04, 0.18, 0.12, 0.06, 0.2, 0.14, 0.09, 0.03];
/** The recording bar's states, drawn by the real component. */
const DICTATION_STATES: Array<{ prop: string; view: (text: { live: string }) => DictationView }> = [
  { prop: 'recording', view: ({ live }) => ({ phase: 'recording', elapsedMs: 7_000, levels: DICTATION_LEVELS_SAMPLE, live, written: '' }) },
  { prop: 'finishing', view: () => ({ phase: 'finishing', elapsedMs: 12_000, levels: DICTATION_LEVELS_SAMPLE, live: '', written: '' }) },
  { prop: 'failed', view: () => ({ phase: 'failed', elapsedMs: 0, levels: [], live: '', written: '', failure: { kind: 'server', problem: { code: 'DICTATION_DISCONNECTED', message: '', retryable: true } } }) },
];

function Composer() {
  const { t } = useLingui();
  const [selected, setSelected] = useState('review');
  return (
    <div className="flex flex-col gap-10">
      <Frame className="flex flex-col gap-8 p-8 max-md:p-5">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-3">
          <TriggerMenu kind="slash" heading={t`命令与 Skills`} rows={[{ name: '/review', hint: t`审查当前改动`, active: true }, { name: '/compact', hint: t`压缩上下文` }, { name: '/init', hint: t`生成 AGENTS.md` }]} className="w-72" />
          <ComposerCard
            placeholder={t`输入消息…`}
            draft={t`把设置页的焦点顺序再核对一遍`}
            rail={<div className="flex flex-wrap gap-1.5 px-3 pt-3"><AttachmentChip name="focus-trace.png" /><AttachmentChip name="settings.log" state="uploading" /></div>}
          />
        </div>
      </Frame>
      <Matrix
        columns={['dock', 'hero', 'embedded', 'compact']}
        rows={[
          { label: t`文本区下限`, cells: [<Value key="a">52</Value>, <Value key="b">76</Value>, <Value key="c">52</Value>, <Value key="d">44</Value>] },
          { label: t`自动增高上限`, cells: [<Value key="a">240</Value>, <Value key="b">320</Value>, <Value key="c">120</Value>, <Value key="d">–</Value>] },
          { label: t`表面`, cells: [<Value key="a">shadow-composer</Value>, <Value key="b">shadow-composer</Value>, <Value key="c">border-line</Value>, <Value key="d">{t`手机，未聚焦`}</Value>] },
        ]}
      />
      <div className="grid gap-6 md:grid-cols-2">
        <Specimen name="dock" prop="rounded-floating"><div className="w-full"><ComposerCard placeholder={t`输入消息…`} /></div></Specimen>
        <Specimen name="hero" prop="min-h 76"><div className="w-full"><ComposerCard shape="hero" placeholder={t`描述任务…`} /></div></Specimen>
        <Specimen name="embedded" prop="rounded-card"><div className="w-full"><ComposerCard shape="embedded" placeholder={t`输入消息…`} /></div></Specimen>
        <Specimen name="compact" prop="running"><div className="w-full"><ComposerCard shape="compact" placeholder={t`输入消息…`} running /></div></Specimen>
        <Specimen name={t`Agent 协作`} prop="WorkflowCanvas" wide className="p-0 max-md:p-0">
          <div className="h-96 w-full overflow-hidden rounded-card border border-line"><WorkflowCanvas selection={{ nodes: [selected], edges: [] }} onVisit={setSelected} plan={ensurePositions({ name: t`Agent 协作`, steps: [
            { id: 'review', title: t`审查`, prompt: '', agent: 'codex' },
            { id: 'test', title: t`测试`, prompt: '', agent: 'claude' },
            { id: 'summary', title: t`汇总`, prompt: '', agent: '@current', dependsOn: ['review', 'test'] },
          ] })} /></div>
        </Specimen>
        <Specimen name="ApprovalPicker" prop="modes"><SplitPermissionMenu /></Specimen>
        <Specimen name="ApprovalPicker" prop="modeFallback"><SplitPermissionMenu fallback /></Specimen>
        <Specimen name="ApprovalPicker" prop="custom"><CustomPermissionMenu /></Specimen>
        <Specimen name={t`模型降级`} prop="ModelPicker · warning"><ModelPill label="Opus 5" warning /></Specimen>
      </div>
      <div className="flex flex-col gap-6">
        {DICTATION_STATES.map(({ prop, view }) => (
          <Specimen key={prop} name={t`语音输入`} prop={prop}>
            <div className="w-full rounded-floating bg-elevated shadow-composer">
              <div className="min-h-[52px] px-4 pb-1 pt-3.5 text-base leading-6 text-fg">{t`把设置页的焦点顺序`}</div>
              <DictationBar view={view({ live: t`再核对一遍` })} onFinish={() => undefined} onCancel={() => undefined} onRetry={() => undefined} />
            </div>
          </Specimen>
        ))}
        {/* Touch: the hold bar, and the bubble the overlay shows over the dimmed page (normal and in the cancel zone). */}
        <Specimen name={t`按住 说话`} prop="HoldToTalkBar · HoldBubble">
          <div className="flex w-full flex-col gap-3">
            {[false, true].map((cancelling) => (
              <HoldBubble key={String(cancelling)} cancelling={cancelling}
                view={{ phase: 'recording', elapsedMs: 7_000, levels: DICTATION_LEVELS_SAMPLE, written: t`把设置页的焦点顺序`, live: t`再核对一遍` }} />
            ))}
            <div className="flex gap-3">
              <HoldToTalkBar pressed={false} onPress={() => undefined} onZone={() => undefined} onEnd={() => undefined} />
              <HoldToTalkBar pressed onPress={() => undefined} onZone={() => undefined} onEnd={() => undefined} />
            </div>
          </div>
        </Specimen>
      </div>
      <Matrix rows={[
        { label: t`卡片`, cells: [<Value key="a">bg-elevated · rounded-floating · shadow-composer / -focus</Value>] },
        { label: t`文本区`, cells: [<Value key="a">px 16 · text-base / leading-6</Value>] },
        { label: t`工具行`, cells: [<Value key="a">px 8 · pt 4 · pb 8 · gap 4</Value>] },
        { label: t`左侧按钮`, cells: [<Value key="a">28 · {t`图标`} 18</Value>] },
        { label: t`模型`, cells: [<Value key="a">h 28 · rounded-full · text-sm · fg-3</Value>] },
        { label: t`发送`, cells: [<Value key="a">32 · rounded-full · primary</Value>, <Value key="b">{t`禁用 8% 墨色`}</Value>] },
        { label: t`录音栏`, cells: [<Value key="a">{t`取代工具行`} · gap 8</Value>, <Value key="b">{t`完成`} 32 · primary</Value>] },
      ]} />
    </div>
  );
}

export function SessionChapter() {
  const { t } = useLingui();
  return (
    <Chapter title={t`会话`} lede={t`一条纵向的阅读列，输入框在它下方。回答是正文，过程可折叠，结果独立于过程。`} tone="canvas" source="apps/web/src/app/session/">
      <Plate number={1} title={t`结构`} note={t`阅读列、输入框和侧列共用一个宽度上限与一条轴线。`}><Structure /></Plate>
      <Plate number={2} title={t`正文排版`} note={t`回答用 .md 排版；数值取自此刻渲染的页面。`}><Prose /></Plate>
      <Plate number={3} title={t`消息`}><Messages /></Plate>
      <Plate number={4} title={t`工具调用与过程`} note={t`一行一个动作；过程组在回合结束后折叠。`}><Tools /></Plate>
      <Plate number={5} title={t`代码与 diff`}><Code /></Plate>
      <Plate number={6} title={t`审批与交互`}><Approvals /></Plate>
      <Plate number={7} title={t`回合状态`}><States /></Plate>
      <Plate number={8} title={t`输入框`} note={t`实底卡片，与转录同宽同轴；悬浮玻璃只用于移动端。`}><Composer /></Plate>
    </Chapter>
  );
}
