import { Fragment, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type Ref } from 'react';
import { Trans } from '@lingui/react/macro';
import { cn } from '@/lib/utils';
import { Markdown } from '../session/Markdown';
import { PrintRenderingContext } from '../session/printRendering';
import { findQuote, rangeAt } from '../session/textQuote';
import { NARROW_CODE_CHARS } from './shareExcerpt';
import type { ShareSource } from './ShareImage';
import type { Layout, Dimensions } from './shareLayout';
import { PAGE_SEPARATOR, type exportContent } from './shareContent';

const quoteTier = (length: number) => length <= 60 ? 'l' : length <= 160 ? 'm' : 's';
function Wordmark() {
  return (
    <svg viewBox="-1.6 0 67.2 22" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" aria-label="Riffet" role="img">
      <path d="M0 20V2h5a4.5 4.5 0 0 1 0 9H0M3.6 11l6.4 9" />
      <path d="M15.4 8v12" />
      <circle cx="15.4" cy="2.6" r="1.736" fill="currentColor" stroke="none" />
      <path d="M23 20V6a4 4 0 0 1 4-4M20.8 8h4.4" />
      <path d="M32.8 20V6a4 4 0 0 1 4-4M30.6 8h4.4" />
      <path d="M40.4 14h12a6 6 0 1 0-1.76 4.24" />
      <path d="M60 2v14a4 4 0 0 0 4 4M57.8 8h4.4" />
    </svg>
  );
}

/**
 * A passage cut from its answer as rendered: the blocks it runs across, each trimmed to the part
 * selected, or, when it is one paragraph and nothing more (`plain`), what is inside that paragraph. `wide` when it
 * holds a table or a long code line.
 */
export interface SharePassage { nodes: DocumentFragment; plain: boolean; wide: boolean; length: number }

function passageOf(range: Range, root: Element): SharePassage {
  let nodes = range.cloneContents();
  // A passage inside one block comes out as bare inline content; give it back the blocks it was in.
  const common = range.commonAncestorContainer;
  for (let element = common instanceof Element ? common : common.parentElement; element && element !== root && root.contains(element); element = element.parentElement) {
    const shell = element.cloneNode(false) as Element;
    shell.append(nodes);
    nodes = document.createDocumentFragment();
    nodes.append(shell);
  }
  // A list taken up part-way keeps its numbers.
  const starts: number[] = [];
  const first = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
  for (let element = first; element && element !== root; element = element.parentElement) {
    const list = element.parentElement;
    if (element.tagName === 'LI' && list?.tagName === 'OL') starts.unshift(Number(list.getAttribute('start') ?? 1) + [...list.children].indexOf(element));
  }
  for (let element = nodes.firstElementChild, index = 0; element && index < starts.length; element = element.firstElementChild) {
    if (element.tagName === 'OL') element.setAttribute('start', String(starts[index++]));
  }
  for (const element of nodes.querySelectorAll('[id]')) element.removeAttribute('id');
  const blocks = [...nodes.children];
  const plain = blocks.length === 1 && blocks[0]!.tagName === 'P' && !blocks[0]!.querySelector('p, pre, ul, ol, table, blockquote, h1, h2, h3, h4, h5, h6, img');
  const wide = Boolean(nodes.querySelector('table')) || [...nodes.querySelectorAll('pre')].some((pre) => (pre.textContent ?? '').split('\n').some((line) => line.length > NARROW_CODE_CHARS));
  const length = [...(nodes.textContent ?? '').trim()].length;
  if (plain) {
    // One paragraph is set as a quote: only what is inside it.
    const inline = document.createDocumentFragment();
    inline.append(...blocks[0]!.childNodes);
    nodes = inline;
  }
  return { nodes, plain, wide, length };
}

/**
 * The passage of [answer] with its Markdown, found again in a hidden rendering of the whole answer;
 * `undefined` while that renders or when the passage is not in it. `source` must be mounted for it to be found.
 */
export function useSharePassage(answer: ShareSource['answer']) {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [passage, setPassage] = useState<{ answer: ShareSource['answer']; value?: SharePassage }>();
  useEffect(() => {
    if (!host || !answer) { setPassage(undefined); return; }
    let timer: number | undefined;
    const extract = () => {
      timer = undefined;
      const root = host.querySelector('.md') ?? host;
      const at = findQuote(root.textContent ?? '', answer.quote);
      const range = at && rangeAt(root, at.start, at.end);
      setPassage({ answer, value: range ? passageOf(range, root) : undefined });
    };
    extract();
    // Highlighted code and math arrive after the first render.
    const observer = new MutationObserver(() => { window.clearTimeout(timer); timer = window.setTimeout(extract, 60); });
    observer.observe(host, { childList: true, subtree: true, characterData: true });
    return () => { observer.disconnect(); window.clearTimeout(timer); };
  }, [host, answer]);
  const source = answer ? (
    <div ref={setHost} hidden aria-hidden>
      <PrintRenderingContext.Provider value><Markdown text={answer.markdown} /></PrintRenderingContext.Provider>
    </div>
  ) : null;
  return { passage: passage?.answer === answer ? passage?.value : undefined, source };
}

/** Nodes React does not own, copied in afresh whenever they change. */
function Nodes({ nodes, className, as: Tag = 'div' }: { nodes: Node; className?: string; as?: 'div' | 'p' }) {
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => { ref.current?.replaceChildren(nodes.cloneNode(true)); }, [nodes]);
  return <Tag ref={ref as Ref<never>} className={className} />;
}

/** What a picture can say about where it came from; an item without a value is left out. */
export interface ShareMeta { title?: string; agent?: string; model?: string; project?: string; date?: string }


export function ShareCard({ source, passage, dims, layout, meta, prompt, note, ref, signature, messages, photo }: {
  photo: string;
  messages: ReturnType<typeof exportContent>['messages'];
  source: ShareSource; passage?: SharePassage; dims: Dimensions; layout: Layout; meta: ShareMeta;
  prompt?: string; note?: string; ref: Ref<HTMLDivElement>; signature: string;
}) {
  const sections = messages ?? [{ text: source.text, role: 'assistant', label: '' }];
  const span = source.kind === 'span';
  const quote = span ? source.text.trim() : '';
  const sub = [meta.agent, meta.model, meta.project, meta.date].filter(Boolean);
  const bare = !meta.title && sub.length === 0;
  const { theme, font, padding, margin, typeSize, leading, paragraph, radius, shadow, background, accent } = layout;
  const ink = theme === 'ink' || theme === 'terminal';
  const palette = theme === 'theme' || theme === 'ink' || theme === 'paper' ? undefined : ink ? 'share-ink' : 'share-paper';
  const style = {
    width: dims.width, padding: margin, background: photo ? 'center / cover no-repeat url("' + photo + '")' : background || undefined,
    '--share-type': typeSize + 'px', '--share-leading': leading, '--share-gap': paragraph + 'em',
    '--share-accent': accent || undefined,
  } as CSSProperties;
  return (
    <PrintRenderingContext.Provider value>
    <div ref={ref} style={style} data-page-numbers={layout.pageNumber || undefined} data-mark={span ? source.color : undefined} className={cn('share-card', palette, 'share-' + theme, dims.wide && 'share-wide', 'share-' + font,
      layout.language && 'share-language', layout.numbers && 'share-numbers', layout.indent && 'share-indent', layout.justify && 'share-justify', layout.striped && 'share-stripes')}>
      <div className="share-sheet" style={{ padding, borderRadius: radius, boxShadow: shadow ? undefined : 'none' }}>
        <div className="share-flow">
          {prompt && <div className="share-ask"><div className="share-label"><Trans>提问</Trans></div><p className="share-text">{prompt}</p></div>}
          {span ? (
            <>
              <div aria-hidden className="share-qmark">“</div>
              {passage?.plain
                ? <Nodes as="p" nodes={passage.nodes} className={cn('share-quote share-quote-rich share-text', `share-quote-${quoteTier(passage.length)}`)} />
                : passage
                  ? <Nodes nodes={passage.nodes} className="md share-md share-text" />
                  : <p className={cn('share-quote share-text', `share-quote-${quoteTier([...quote].length)}`)}>{quote}</p>}
            </>
          ) : sections.map(({ text, role, label }, index) => (
            <div key={index} className={label ? 'share-turn' : undefined} data-role={role}>
              {label && <div className="share-label">{label}</div>}
              {text.split(PAGE_SEPARATOR).filter(part => part.trim()).map((part, i) =>
                <div key={i} data-page-break={i || undefined}>
                  {role === 'user' ? <p className="share-text">{part}</p> : <Markdown text={part} className="share-md share-text" />}
                </div>)}
            </div>
          ))}
          {note && <div className="share-note"><div className="share-label"><Trans>批注</Trans></div><p className="share-text">{note}</p></div>}
        </div>
        <div className="share-spacer" />
        {(!bare || layout.logo || signature) && <footer className={cn('share-foot', bare && 'share-foot-bare')}>
          <div className="share-meta">
            {meta.title && <div className="share-title">{meta.title}</div>}
            {sub.length > 0 && <div className="share-sub">{sub.map((part, index) => <Fragment key={index}>{index > 0 && <i>·</i>}{part}</Fragment>)}</div>}
          </div>
          {signature && <span className="share-title">{signature}</span>}
          {layout.logo && <Wordmark />}
        </footer>}
      </div>
    </div>
    </PrintRenderingContext.Provider>
  );
}
