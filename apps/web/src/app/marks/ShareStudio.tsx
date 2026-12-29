import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { IconChevronRight, IconCopy, IconDownload, IconMinus, IconPlus } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Select, Spinner, UnderlineTabs } from '@/components/ui/controls';
import { confirmDialog } from '@/lib/dialogs';
import { useLingering, WAIT_GRACE_MS } from '../session/sessionLayout';
import { Tip } from '@/components/ui/tooltip';
import { formatDate } from '@/lib/i18n/format';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import type { ShareSource } from './ShareImage';
import { ShareCard, useSharePassage, type ShareMeta } from './ShareCard';
import { useShareAnnotations } from './ShareAnnotations';
import { useShareContent } from './ShareContentEditor';
import { CanvasSettings, TypeSettings, Toggle } from './ShareSettings';
import { prefersWide } from './shareExcerpt';
import { clamp, dimensions, META, readLayout, saveLayout, type Layout, type Meta } from './shareLayout';
import { prepareBook, type ShareBook } from './sharePages';
import { encode, savePages, type Format } from './shareOutput';

interface PreviewLayout {
  dims: ReturnType<typeof dimensions>;
  content: object;
  transparent: boolean;
}

interface PreviewFrame {
  layout: PreviewLayout;
  book: ShareBook;
  page: number;
  base: HTMLCanvasElement;
}

/** Keep the last completed drawing on screen during a reflow. A frame owns both its
 * page geometry and its pixels. Only the requested frame can be annotated or shared. */
function usePreview(card: HTMLElement | null, layout: PreviewLayout, page: number, setPage: (page: number) => void) {
  const [frame, setFrame] = useState<PreviewFrame>();
  const [failure, setFailure] = useState<'size' | 'render'>();
  const [retry, setRetry] = useState(0);
  const current = frame?.layout === layout;
  const ready = current && frame.page === page;
  const book = current ? frame.book : undefined;
  useLayoutEffect(() => {
    setFailure(undefined);
    if (!card || ready) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function draw(node: HTMLElement) {
      const next = book ?? await prepareBook(node, layout.dims, signal);
      signal.throwIfAborted();
      const index = Math.min(page, next.count - 1);
      const base = await next.render(index);
      if (signal.aborted) return;
      if (index !== page) setPage(index);
      setFrame({ layout, page: index, book: next, base });
    }
    void draw(card).catch(error => {
      if (!signal.aborted) setFailure(error instanceof RangeError ? 'size' : 'render');
    });
    return () => controller.abort();
  }, [card, layout, page, ready, book, retry, setPage]);
  const waiting = useLingering(!ready && !failure, WAIT_GRACE_MS);
  return { frame, ready, waiting, failure, retry: () => setRetry(n => n + 1) };
}

type Tab = 'canvas' | 'type' | 'content';
type Job = 'copy' | 'save' | 'all';

export default function ShareStudio({ source: original }: { source: ShareSource }) {
  const { t } = useLingui();
  const { source, turn, editor, signature, messages, agent } = useShareContent(original);
  const [layout, setLayout] = useState(() => readLayout());
  const [tab, setTab] = useState<Tab>('canvas');
  const settings = useRef<HTMLDivElement>(null);
  const [photo, setPhoto] = useState('');
  const [ask, setAsk] = useState(false);
  const [note, setNote] = useState(false);
  const [card, setCard] = useState<HTMLDivElement | null>(null);
  const [page, setPage] = useState(0);
  const [format, setFormat] = useState<Format>('png');
  const [busy, setBusy] = useState<Job>();
  const [progress, setProgress] = useState(0);
  const annotations = useShareAnnotations(page);
  const { passage, source: passageSource } = useSharePassage(source.answer);
  const at = new Date(source.at);
  const values: ShareMeta = {
    title: source.title,
    agent,
    model: turn?.model, project: source.projectName,
    date: Number.isNaN(at.getTime()) ? undefined : formatDate(at, { year: 'numeric', month: 'long', day: 'numeric' }),
  };
  const metaLabels: Record<Meta, string> = { title: t({ message: '会话标题', context: 'share-image-meta' }), agent: 'Agent', model: t`模型`, project: t`项目`, date: t`日期` };
  const meta: ShareMeta = Object.fromEntries(META.filter(key => layout.meta[key] && values[key]).map(key => [key, values[key]]));
  const prompt = source.kind === 'message' ? turn?.prompt : undefined;
  const dims = useMemo(() => dimensions(layout, source.kind === 'message' ? prefersWide(source.text) : Boolean(passage?.wide)), [layout, source.text, source.kind, passage?.wide]);
  const visibleFields = META.filter(key => layout.meta[key]).join(',');
  const content = useMemo(() => ({ source, ask, note, signature, agent: values.agent, visibleFields }),
    [source, ask, note, signature, values.agent, visibleFields]);
  // Once marks exist even a late renderer update must leave the original page geometry alone.
  const locked = annotations.dirty || Boolean(busy);
  const transparent = layout.theme === 'transparent' && !photo && !layout.background;
  const liveLayout = useMemo(() => ({ dims, content, transparent }), [dims, content, transparent, passage, photo]);
  const frozen = useRef(liveLayout);
  useLayoutEffect(() => { if (!locked) frozen.current = liveLayout; }, [locked, liveLayout]);
  const shown = locked ? frozen.current : liveLayout;
  const preview = usePreview(card, shown, page, setPage);
  const { frame, ready, waiting, failure } = preview;
  const { book, base, page: visiblePage = 0 } = frame ?? {};
  const { resetHistory } = annotations;
  useLayoutEffect(() => { resetHistory(); }, [shown, resetHistory]);
  const update = (patch: Partial<Layout>) => {
    if (patch.background) setPhoto('');
    const next = { ...layout, ...patch };
    setLayout(next);
    saveLayout(next);
  };

  const [zoom, setZoom] = useState(1);
  const stage = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const element = stage.current!;
    const observer = new ResizeObserver(([entry]) => setViewport(entry.contentRect));
    observer.observe(element);
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      setZoom(value => clamp(value + (event.deltaY < 0 ? 0.1 : -0.1), 0.25, 5));
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => { observer.disconnect(); element.removeEventListener('wheel', wheel); };
  }, []);
  useLayoutEffect(() => { stage.current?.scrollTo(0, 0); }, [visiblePage]);
  const drag = useRef<{ x: number; y: number } | null>(null);
  // Fit a fixed canvas in both directions. Long images scroll at reading width.
  const fit = frame && Math.min(viewport.width, frame.layout.dims.width,
    frame.layout.dims.fixed ? viewport.height * frame.base.width / frame.base.height : Infinity);
  const size = base && annotations.size(visiblePage, base);
  const scaleBy = (amount: number) => setZoom(value => clamp(value + amount, 0.25, 5));

  const run = async (job: Job) => {
    if (!ready || !base || !book || busy) return;
    setBusy(job);
    const getPage = async (index: number) => annotations.flatten(index, index === page ? base : await book.render(index));
    try {
      if (job === 'copy') {
        if (!window.isSecureContext || !navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
          toast.error(t`当前连接不支持复制图片，请改用保存`); return;
        }
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': getPage(page).then(canvas => encode(canvas, 'png')) })]);
        toast.success(t`已复制图片`);
      } else {
        await savePages(book.count, page, job === 'all', format, getPage, setProgress);
      }
    } catch (error) {
      toast.error(error instanceof RangeError ? t`图片总大小超出限制，请逐页保存` : job === 'copy' ? t`无法复制图片` : t`无法生成图片`);
    } finally { setBusy(undefined); }
  };
  const many = Boolean(book && book.count > 1);
  const ok = Boolean(ready && source.text.trim() && !failure);
  const actionClass = cn('flex-1', frame && !failure && !waiting && !ready && 'disabled:opacity-100');
  const controls = (
    <div className="inline-flex shrink-0 items-center gap-0.5 tabular-nums">
      {many && book && <>
        <Button size="icon-sm" variant="ghost" aria-label={t`上一页`} disabled={!page} onClick={() => setPage(page - 1)}><IconChevronRight className="rotate-180" /></Button>
        <Select appearance="inline" label={t`页码`} value={String(visiblePage)} triggerLabel={(visiblePage + 1) + ' / ' + book.count}
          onChange={v => setPage(Number(v))} options={Array.from({ length: book.count }, (_, i) => ({ value: String(i), label: String(i + 1) }))} />
        <Button size="icon-sm" variant="ghost" aria-label={t`下一页`} disabled={page >= book.count - 1} onClick={() => setPage(page + 1)}><IconChevronRight /></Button>
        <div className="mx-2 h-4 w-px bg-line" />
      </>}
      <Button variant="ghost" size="icon-sm" aria-label={t`缩小`} disabled={zoom <= 0.25} onClick={() => scaleBy(-0.25)}><IconMinus /></Button>
      <Tip label={t`重置缩放`}><Button variant="ghost" size="xs" className="w-14" aria-label={t`重置缩放`} onClick={() => setZoom(1)}>{Math.round(100 * zoom)}%</Button></Tip>
      <Button variant="ghost" size="icon-sm" aria-label={t`放大`} disabled={zoom >= 5} onClick={() => scaleBy(0.25)}><IconPlus /></Button>
    </div>
  );
  return <div className="flex min-h-0 flex-1 flex-col md:flex-row">
    <div className="pointer-events-none absolute top-0 left-0 size-0 overflow-hidden" inert aria-hidden>
      {passageSource}
      <ShareCard ref={setCard} photo={photo} messages={messages} source={source} passage={passage} dims={dims} layout={layout} meta={meta}
        prompt={ask ? prompt : undefined} note={note ? source.note : undefined} signature={signature} />
    </div>
    <div className="@container/stage flex min-h-0 min-w-0 flex-1 flex-col" inert={Boolean(busy)}>
      <div className="shrink-0 border-b border-line" inert={!ready}>{annotations.toolbar(controls)}</div>
      <div ref={stage} aria-busy={!ready && !failure} className={cn('share-stage flex min-h-0 flex-1 overflow-auto bg-muted p-4 md:p-6', !annotations.active && 'cursor-grab active:cursor-grabbing')}
        onPointerDown={event => {
          if (annotations.active || event.pointerType !== 'mouse' || event.button !== 0 || !base) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { x: event.clientX + event.currentTarget.scrollLeft, y: event.clientY + event.currentTarget.scrollTop };
        }}
        onPointerMove={event => {
          if (drag.current) event.currentTarget.scrollTo(drag.current.x - event.clientX, drag.current.y - event.clientY);
        }}
        onLostPointerCapture={() => { drag.current = null; }}>
        {failure ? <div className="m-auto flex flex-col items-center justify-center gap-3 text-sm text-fg-2" role="alert">
          {failure === 'size' ? t`画布容不下正文，请调整尺寸或边距` : t`无法生成图片`}
          {failure === 'render' && <Button onClick={preview.retry}>{t`重试`}</Button>}
        </div> : frame ? <div inert={!ready} className={cn('relative m-auto shrink-0 shadow-pop', frame.layout.transparent && 'share-checker', frame.layout.content !== shown.content && 'invisible')}
          style={{ width: (fit ?? 0) * zoom, aspectRatio: frame.base.width + ' / ' + frame.base.height }}>
          {annotations.overlay(visiblePage, frame.base)}
        </div> : null}
      </div>
      <div inert={!ready} className="flex shrink-0 justify-center border-t border-line py-1 @2xl/stage:hidden">{controls}</div>
    </div>
    <aside className="flex max-h-[45dvh] w-full shrink-0 flex-col border-t border-line md:max-h-none md:w-80 md:border-l md:border-t-0">
      {annotations.dirty ? <div className="flex items-center justify-between gap-2 px-4 py-3 text-sm text-fg-2">
        {t`标注已锁定排版`}
        <Button size="sm" disabled={Boolean(busy)} onClick={async () => {
          if (await confirmDialog({ title: t`清除所有页面的标注和裁剪？`, confirmLabel: t`清除并解锁`, destructive: true })) annotations.clear();
        }}>{t`清除并解锁`}</Button>
      </div> : <UnderlineTabs<Tab> className="h-12 shrink-0 justify-between border-b border-line px-5 [&_button]:flex-1 [&_button]:justify-center" ariaLabel={t`导出图片`} value={tab} onChange={next => {
          if (annotations.active) annotations.stop();
          if (next !== tab) settings.current?.scrollTo(0, 0);
          setTab(next);
        }}
        options={[{ value: 'canvas', label: t`画布` }, { value: 'type', label: t`排版` }, { value: 'content', label: t`内容` }]} />}
      <div ref={settings} className={cn('min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4', annotations.dirty && 'hidden md:block md:opacity-50', annotations.active && 'max-md:hidden')} inert={locked}>
        {tab === 'canvas' && <div className="flex flex-col gap-4"><CanvasSettings photo={photo} setPhoto={setPhoto} layout={layout} update={update} /></div>}
        {tab === 'type' && <div className="flex flex-col gap-4"><TypeSettings card={card} layout={layout} update={update} /></div>}
        <div className={cn('flex flex-col gap-3', tab !== 'content' && 'hidden')}>
          {editor}
          {prompt && <Toggle label={t`提问`} checked={ask} onChange={setAsk} />}
          {source.note && <Toggle label={t`批注`} checked={note} onChange={setNote} />}
          {META.filter(key => values[key]).map(key => <Toggle key={key} label={metaLabels[key]} checked={layout.meta[key]}
            onChange={value => update({ meta: { ...layout.meta, [key]: value } })} />)}
        </div>
      </div>
      <div className="flex shrink-0 flex-col gap-2 border-t border-line px-4 py-3">
        <div className="flex items-center gap-2 text-xs tabular-nums text-fg-3">
          <span className="mr-auto flex items-center gap-2">{size && !failure && size.width + ' × ' + size.height + ' px'}{waiting && <Spinner />}</span>
          <Select appearance="inline" disabled={Boolean(busy)} label={t`格式`} value={format} onChange={setFormat}
            options={[{ value: 'png', label: 'PNG' }, { value: 'jpeg', label: 'JPEG' }, { value: 'webp', label: 'WebP' }]} />
          {many && <Button variant="ghost" size="xs" className={cn(!ready && !waiting && !failure && 'disabled:opacity-100')} disabled={!ok || Boolean(busy)} onClick={() => void run('all')}>
            {busy === 'all' ? (progress + 1) + ' / ' + book?.count : t`保存全部`}</Button>}
        </div>
        <div className="flex gap-2">
          <Button className={actionClass} disabled={!ok || Boolean(busy && busy !== 'save')} busy={busy === 'save'} onClick={() => void run('save')}><IconDownload />{many ? t`保存本页` : t`保存图片`}</Button>
          <Button variant="primary" className={actionClass} disabled={!ok || Boolean(busy && busy !== 'copy')} busy={busy === 'copy'} onClick={() => void run('copy')}><IconCopy /><Trans>复制图片</Trans></Button>
        </div>
      </div>
    </aside>
  </div>;
}
