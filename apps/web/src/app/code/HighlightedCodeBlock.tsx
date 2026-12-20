import { useEffect, useMemo, useState } from 'react';
import { codeLanguage } from '@/lib/code-tokens';
import { cachedHighlight, highlightCode, languageForFence, languageForPath } from '@/lib/highlight';
import { useInView } from '@/lib/use-in-view';
import { cn } from '@/lib/utils';

export interface HighlightedCodeBlockProps {
  code: string;
  language?: string;
  path?: string;
  lineNumbers?: boolean;
  startLine?: number;
  highlightLine?: number;
  wrap?: boolean;
  className?: string;
  codeClassName?: string;
}

function resolveLanguage(language?: string, path?: string): string | undefined {
  if (language) {
    const fromFence = languageForFence(language);
    if (fromFence) return fromFence;
  }
  if (path) {
    const fromPath = languageForPath(path);
    if (fromPath) return fromPath;
    const fromCode = codeLanguage(path);
    if (fromCode) return fromCode;
  }
  return undefined;
}

/**
 * Lightweight read-only code block backed by Shiki with viewport-lazy highlighting.
 * Synchronous cache hits paint immediately without a plain-text frame.
 */
export function HighlightedCodeBlock({
  code,
  language,
  path,
  lineNumbers = false,
  startLine = 1,
  highlightLine,
  wrap = false,
  className,
  codeClassName,
}: HighlightedCodeBlockProps) {
  const [frameRef, inView] = useInView<HTMLDivElement>();
  const resolvedLang = useMemo(() => resolveLanguage(language, path), [language, path]);
  const cached = useMemo(
    () => (code && resolvedLang ? cachedHighlight(code, resolvedLang) : undefined),
    [code, resolvedLang],
  );
  const [rendered, setRendered] = useState<{ code: string; language: string; html: string }>();

  useEffect(() => {
    if (!inView || !code || !resolvedLang || cached !== undefined) return;
    let cancelled = false;
    void highlightCode(code, resolvedLang).then((html) => {
      if (!cancelled && html !== undefined) {
        setRendered({ code, language: resolvedLang, html });
      }
    });
    return () => { cancelled = true; };
  }, [inView, code, resolvedLang, cached]);

  const html = cached ?? (rendered && rendered.code === code && rendered.language === resolvedLang ? rendered.html : undefined);

  const plainLines = useMemo(() => (lineNumbers ? code.split('\n') : []), [code, lineNumbers]);
  const htmlLines = useMemo(() => (lineNumbers && html !== undefined ? html.split('\n') : undefined), [html, lineNumbers]);

  if (!lineNumbers) {
    return (
      <div ref={frameRef} className={cn('overflow-x-auto bg-subtle', className)}>
        <pre
          className={cn(
            'm-0 px-3 py-2.5 font-mono text-xs leading-5 text-fg-2',
            wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre',
            codeClassName,
          )}
        >
          {html !== undefined
            ? <code dangerouslySetInnerHTML={{ __html: html }} />
            : <code>{code}</code>}
        </pre>
      </div>
    );
  }

  return (
    <div ref={frameRef} className={cn('overflow-x-auto bg-subtle', className)}>
      <div className={cn('w-max min-w-full py-2 font-mono text-xs leading-5 text-fg-2', codeClassName)}>
        {plainLines.map((line, index) => {
          const lineNo = startLine + index;
          const active = highlightLine !== undefined && lineNo === highlightLine;
          const tokenLine = htmlLines?.[index];
          return (
            <div key={lineNo} className={cn('flex', active && 'bg-accent-soft')}>
              <span className="w-12 shrink-0 select-none border-r border-line/60 pr-2.5 text-right tabular-nums text-fg-4">
                {lineNo}
              </span>
              {tokenLine !== undefined ? (
                <span
                  className={cn('pl-3 pr-4', wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre')}
                  dangerouslySetInnerHTML={{ __html: tokenLine || ' ' }}
                />
              ) : (
                <span className={cn('pl-3 pr-4', wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre')}>
                  {line || ' '}
                </span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
