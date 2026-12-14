import { Trans, useLingui } from '@lingui/react/macro';
import { IconSquareTerminal } from '@/components/icons';
import { type DisplaySettings, type TerminalCursorStyle, type TerminalMobileKeyId } from '@/lib/display-settings';
import { type terminalTheme } from '@/lib/terminal-theme';
import { cn } from '@/lib/utils';

/** Live cursor indicator matching block / underline / bar and blink state. */
function TerminalCursorSample({ style, blink, color }: { style: TerminalCursorStyle; blink: boolean; color: string }) {
  // motion-loop: preview terminal cursor blink when blink preference is enabled
  const blinkClass = blink ? 'animate-pulse motion-reduce:animate-none' : '';
  if (style === 'underline') {
    return <span aria-hidden className={cn('inline-block h-[1em] w-[0.6ch] border-b-2 align-text-bottom', blinkClass)} style={{ borderColor: color }} />;
  }
  if (style === 'bar') {
    return <span aria-hidden className={cn('inline-block h-[1.05em] w-0.5 align-text-bottom', blinkClass)} style={{ backgroundColor: color }} />;
  }
  return <span aria-hidden className={cn('inline-block h-[1.05em] w-[0.65ch] align-text-bottom', blinkClass)} style={{ backgroundColor: color }} />;
}

/** Shared typography and real theme palette preview for the desktop terminal surface. */
export function TerminalDesktopPreviewCard({
  display,
  palette,
  fontFamily,
}: {
  display: DisplaySettings;
  palette: ReturnType<typeof terminalTheme>;
  fontFamily: string;
}) {
  const { t } = useLingui();
  const fg = palette.foreground ?? 'var(--fg)';
  const bg = palette.background ?? 'var(--bg)';
  const green = palette.green ?? 'var(--accent)';
  const cyan = palette.cyan ?? 'var(--accent)';
  const yellow = palette.yellow ?? 'var(--fg-2)';
  const blue = palette.blue ?? 'var(--accent)';
  const brightBlack = palette.brightBlack ?? 'var(--fg-3)';
  const cursor = palette.cursor ?? fg;

  return (
    <div className="flex flex-col">
      <div className="mb-1 flex h-7 items-center justify-between">
        <span className="text-xs font-medium text-fg-3"><Trans>实时预览</Trans></span>
        <span className="font-mono text-2xs text-fg-4">
          {display.terminalRenderer === 'dom' ? 'DOM' : 'WebGL'} · {display.terminalFontSize.toFixed(1)}px
        </span>
      </div>
      <div className="overflow-hidden rounded-xl border border-line bg-canvas shadow-sm">
        <div className="flex items-center justify-between border-b border-line bg-elevated px-3 py-2 text-2xs text-fg-3">
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1" aria-hidden>
              <span className="size-2 rounded-full bg-line" />
              <span className="size-2 rounded-full bg-line" />
              <span className="size-2 rounded-full bg-line" />
            </span>
            <span className="inline-flex items-center gap-1.5 font-mono text-fg-2">
              <IconSquareTerminal className="size-3.5 shrink-0 text-fg-3" />
              <span>zsh · ~/riffet</span>
            </span>
          </div>
          <span className="font-mono text-fg-4">{display.terminalPaddingHorizontal}×{display.terminalPaddingVertical}</span>
        </div>
        <div
          className="min-h-52 overflow-hidden"
          style={{
            backgroundColor: bg,
            color: fg,
            padding: `${display.terminalPaddingVertical}px ${display.terminalPaddingHorizontal}px`,
            fontFamily,
            fontSize: `${display.terminalFontSize}px`,
            lineHeight: display.terminalLineHeight,
            letterSpacing: `${display.terminalLetterSpacing}px`,
            fontWeight: Number(display.terminalFontWeight),
            fontVariantLigatures: display.terminalLigatures ? 'contextual common-ligatures' : 'none',
            fontFeatureSettings: display.terminalLigatures ? '"liga" 1, "calt" 1' : '"liga" 0, "calt" 0',
          }}
        >
          <div className="flex flex-col whitespace-pre">
            <div className="truncate">
              <span style={{ color: green }}>~/riffet</span>{' '}
              <span style={{ color: cyan }}>main</span>{' '}
              <span style={{ fontWeight: Number(display.terminalFontWeightBold) }}>pnpm test</span>
            </div>
            <div className="truncate">
              <span style={{ color: green }}>✓</span>{' '}
              <span style={{ fontWeight: Number(display.terminalFontWeightBold) }}>terminal/wire.test.ts</span>{' '}
              <span style={{ color: brightBlack }}>(2)</span>{' '}
              <span style={{ color: yellow }}>14ms</span>
            </div>
            <div className="truncate">
              <span style={{ color: green }}>✓</span>{' '}
              <span style={{ fontWeight: Number(display.terminalFontWeightBold) }}>terminal/history.test.ts</span>{' '}
              <span style={{ color: brightBlack }}>(10)</span>{' '}
              <span style={{ color: yellow }}>28ms</span>
            </div>
            <div className="truncate" style={{ color: blue }}>
              {t`字体 · 字距 · 行高 · 字重`}
            </div>
            <div className="truncate" style={{ color: brightBlack }}>
              0123456789 != == =&gt; -&gt;
            </div>
            <div className="flex items-center gap-1 truncate">
              <span style={{ color: green }}>❯</span>
              <span>git status</span>
              <TerminalCursorSample style={display.terminalCursorStyle} blink={display.terminalCursorBlink} color={cursor} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** True portrait phone mockup (1:2 aspect ratio) previewing the mobile terminal and quick-key bar. */
export function TerminalMobilePortraitPreview({
  display,
  palette,
  fontFamily,
  mobileKeyLabels,
}: {
  display: DisplaySettings;
  palette: ReturnType<typeof terminalTheme>;
  fontFamily: string;
  mobileKeyLabels: Record<TerminalMobileKeyId, string>;
}) {
  const fg = palette.foreground ?? 'var(--fg)';
  const bg = palette.background ?? 'var(--bg)';
  const green = palette.green ?? 'var(--accent)';
  const cyan = palette.cyan ?? 'var(--accent)';
  const yellow = palette.yellow ?? 'var(--fg-2)';
  const brightBlack = palette.brightBlack ?? 'var(--fg-3)';
  const cursor = palette.cursor ?? fg;
  const mobileFontSize = Math.max(9, Math.min(12, display.terminalFontSize * 0.78));

  return (
    <div className="mx-auto flex h-96 w-48 shrink-0 flex-col overflow-hidden rounded-3xl border-2 border-line bg-canvas p-1.5 shadow-sm">
      <div className="flex h-full flex-col overflow-hidden rounded-2xl border border-line bg-elevated">
        <div className="flex items-center justify-between px-3 pt-1.5 pb-1 text-2xs text-fg-4">
          <span className="font-medium tabular-nums">9:41</span>
          <span className="h-2.5 w-11 rounded-full bg-fg" aria-hidden />
          <span className="h-2 w-4 rounded-sm border border-fg-4" aria-hidden />
        </div>
        <div className="flex items-center justify-between border-b border-line px-2.5 py-1 text-2xs text-fg-3">
          <span className="truncate font-mono">zsh · ~/riffet</span>
          <span className="size-1.5 shrink-0 rounded-full bg-accent" />
        </div>
        <div
          className="flex flex-1 flex-col justify-between overflow-hidden px-2.5 py-2"
          style={{
            backgroundColor: bg,
            color: fg,
            fontFamily,
            fontSize: `${mobileFontSize}px`,
            lineHeight: display.terminalLineHeight,
            letterSpacing: `${display.terminalLetterSpacing}px`,
            fontWeight: Number(display.terminalFontWeight),
            fontVariantLigatures: display.terminalLigatures ? 'contextual common-ligatures' : 'none',
            fontFeatureSettings: display.terminalLigatures ? '"liga" 1, "calt" 1' : '"liga" 0, "calt" 0',
          }}
        >
          <div className="flex flex-col whitespace-pre">
            <div className="truncate">
              <span style={{ color: green }}>~/riffet</span>{' '}
              <span style={{ color: cyan }}>main</span>
            </div>
            <div className="truncate" style={{ fontWeight: Number(display.terminalFontWeightBold) }}>
              $ pnpm dev
            </div>
            <div className="truncate" style={{ color: brightBlack }}>
              ready in <span style={{ color: yellow }}>182ms</span>
            </div>
            <div className="truncate" style={{ color: brightBlack }}>
              http://localhost:5173
            </div>
            <div className="truncate pt-1">
              <span style={{ color: green }}>✓</span> connected
            </div>
          </div>
          <div className="flex items-center gap-1 truncate">
            <span style={{ color: green }}>❯</span>
            <span>git diff</span>
            <TerminalCursorSample style={display.terminalCursorStyle} blink={display.terminalCursorBlink} color={cursor} />
          </div>
        </div>
        <div className="flex items-center gap-1 overflow-x-auto border-t border-line bg-elevated px-1.5 py-1.5">
          {display.terminalMobileKeys.map((id) => (
            <span
              key={id}
              className={cn(
                'inline-flex h-6 shrink-0 items-center justify-center rounded border px-1.5 font-mono text-2xs',
                id === 'enter'
                  ? 'border-primary bg-primary text-primary-fg'
                  : 'border-line bg-subtle text-fg',
              )}
            >
              {mobileKeyLabels[id]}
            </span>
          ))}
        </div>
        <div className="flex justify-center bg-elevated pt-0.5 pb-1.5">
          <span className="h-1 w-14 rounded-full bg-line" aria-hidden />
        </div>
      </div>
    </div>
  );
}
