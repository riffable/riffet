import type { IDisposable, Terminal } from '@xterm/xterm';

/** A finger must travel this far, mostly vertically, before it scrolls rather than taps. */
const SWIPE_SLOP_PX = 8;
/** Momentum keeps this share of its speed per millisecond: a fling coasts for roughly half a second. */
const FLING_FRICTION_PER_MS = 0.996;
/** Below this speed (px/ms) a fling stops, and a release this slow does not start one. */
const FLING_MIN_SPEED = 0.03;
/** Release speed is measured over the last part of the swipe. */
const FLING_SAMPLE_MS = 80;
/** Alt+wheel scrolls this many times faster, as xterm's own `fastScrollSensitivity` does. */
const FAST_SCROLL = 5;

type XtermCore = {
  buffer?: { lines: { get(line: number): object | undefined } };
  coreService?: { onUserInput(listener: () => void): IDisposable };
  coreMouseService?: { onProtocolChange(listener: () => void): IDisposable };
  _renderService?: {
    dimensions: { css: { cell: { height: number; width: number } } };
    onRender(listener: (event: { start: number; end: number }) => void): IDisposable;
  };
  _themeService?: { colors: { foreground: { css: string }; background: { css: string }; ansi: readonly { css: string }[] } };
};

/** Draw just the part of the next buffer line exposed below xterm's whole-row renderers. */
function drawEdgeRow(edge: HTMLElement, term: Terminal, core: XtermCore | undefined, lineIndex: number, cellHeight: number, cellWidth: number) {
  const buffer = term.buffer.active;
  const line = buffer.getLine(lineIndex);
  if (!line) { edge.replaceChildren(); return; }
  const doc = edge.ownerDocument;
  const fragment = doc.createDocumentFragment();
  const cell = buffer.getNullCell();
  const options = term.options;
  const colors = core?._themeService?.colors;
  const foreground = colors?.foreground.css ?? options.theme?.foreground ?? 'inherit';
  const background = colors?.background.css ?? options.theme?.background ?? 'transparent';
  const rgb = (color: number) => `#${color.toString(16).padStart(6, '0')}`;

  edge.style.fontFamily = options.fontFamily ?? '';
  edge.style.fontSize = `${options.fontSize}px`;
  edge.style.lineHeight = `${cellHeight}px`;
  edge.style.backgroundColor = background;

  edge.style.color = foreground;
  edge.style.fontWeight = String(options.fontWeight ?? 'normal');
  let run: { start: number; width: number; text: string; style: string; joinable: boolean; paintsSpaces: boolean } | undefined;
  const appendRun = () => {
    if (!run) return;
    const text = run.paintsSpaces ? run.text : run.text.trimEnd();
    if (text) {
      const span = doc.createElement('span');
      span.style.cssText = `position:absolute;top:0;${run.style}`;
      span.style.left = `${run.start * cellWidth}px`;
      span.style.width = `${run.width * cellWidth}px`;
      span.textContent = text;
      fragment.appendChild(span);
    }
    run = undefined;
  };

  for (let col = 0; col < Math.min(term.cols, line.length); col += 1) {
    if (!line.getCell(col, cell)) continue;
    const width = cell.getWidth();
    if (!width) continue;
    const chars = cell.isInvisible() ? ' ' : cell.getChars() || ' ';
    let style = '';
    let paintsSpaces = false;
    if (!cell.isAttributeDefault()) {
      const bold = Boolean(cell.isBold());
      const fgColor = cell.getFgColor();
      const bgColor = cell.getBgColor();
      const fgIndex = bold && options.drawBoldTextInBrightColors && fgColor < 8 ? fgColor + 8 : fgColor;
      let fg = cell.isFgRGB() ? rgb(fgColor) : cell.isFgPalette() ? colors?.ansi[fgIndex]?.css ?? foreground : foreground;
      let bg = cell.isBgRGB() ? rgb(bgColor) : cell.isBgPalette() ? colors?.ansi[bgColor]?.css ?? background : background;
      if (cell.isInverse()) [fg, bg] = [bg, fg];
      const decoration = [cell.isUnderline() && 'underline', cell.isStrikethrough() && 'line-through', cell.isOverline() && 'overline'].filter(Boolean).join(' ');
      const color = cell.isDim() ? `color-mix(in srgb, ${fg} 50%, ${bg})` : fg;
      const weight = bold ? options.fontWeightBold : options.fontWeight;
      const fontStyle = cell.isItalic() ? 'italic' : 'normal';
      style = `color:${color};background-color:${bg};font-weight:${weight};font-style:${fontStyle};text-decoration-line:${decoration || 'none'};`;
      paintsSpaces = bg !== background || Boolean(decoration);
    }
    // Fixed columns for wide glyphs and fallback fonts. Runs of ASCII can use monospace advance.
    const joinable = width === 1 && chars.length === 1 && chars.charCodeAt(0) >= 0x20 && chars.charCodeAt(0) <= 0x7e;
    if (run?.joinable && joinable && run.style === style && run.start + run.width === col) {
      run.text += chars;
      run.width += width;
    } else {
      appendRun();
      run = { start: col, width, text: chars, style, joinable, paintsSpaces };
    }
  }
  appendRun();
  edge.replaceChildren(fragment);
}

/**
 * Pixel-precise scrolling through the emulator's scrollback.
 *
 * xterm 6 positions its viewport in whole rows (`Viewport._handleScroll` rounds the scroll offset
 * to a row), so a trackpad or a finger moves the text in row-sized jumps that lag behind the hand.
 * Here the position is kept in pixels: xterm scrolls to the whole row, and the screen is shifted
 * once xterm has drawn that row. A single DOM row supplies the exposed bottom edge for either
 * renderer. Keeping the fraction after wheel or touch motion ends preserves the reading position.
 *
 * The wheel and swipes stay xterm's whenever they belong to the program: a program that reads the
 * mouse gets them as mouse events, and the alternate screen gets them as arrow keys.
 */
export function attachSmoothScroll(term: Terminal, host: HTMLElement, getSensitivity?: () => number): IDisposable {
  const screen = term.element?.querySelector<HTMLElement>('.xterm-screen');
  if (!screen) return { dispose() {} };
  // xterm 6 exposes buffer cells publicly. The pinned core also supplies actual render dimensions,
  // colors after OSC palette changes, and synchronous user-input and mouse-protocol events.
  const core = (term as unknown as { _core?: XtermCore })._core;
  /** Pixels past the top of logical row `row`, in [0, row height). */
  let offset = 0;
  let row = term.buffer.active.viewportY;
  /** Top buffer row currently painted on the terminal canvas/DOM. */
  let renderedRow = row;
  let topLine = core?.buffer?.lines.get(row);
  let edge: HTMLElement | undefined;
  let edgeIndex: number | undefined;
  let scrolling = false;
  const ownsScroll = () => term.buffer.active.type === 'normal' && term.modes.mouseTrackingMode === 'none';
  const cellHeight = () => core?._renderService?.dimensions.css.cell.height || screen.offsetHeight / term.rows;
  const clearPaint = () => {
    screen.style.transform = '';
    if (edge) edge.style.display = 'none';
    edgeIndex = undefined;
  };
  const paint = () => {
    // Keep the previous complete frame until xterm paints the new whole-row position.
    if (row !== renderedRow) return;
    const cell = cellHeight();
    const ratio = screen.ownerDocument.defaultView?.devicePixelRatio || 1;
    const shift = Math.min(cell, Math.round(offset * ratio) / ratio);
    if (!shift) { clearPaint(); return; }
    if (!edge) {
      edge = screen.ownerDocument.createElement('div');
      edge.setAttribute('aria-hidden', 'true');
      edge.style.cssText = 'position:absolute;bottom:0;left:0;overflow:hidden;pointer-events:none;user-select:none;white-space:pre;font-kerning:none;';
      // As a sibling, the edge stays inside the original scrollable box even before transforms.
      screen.after(edge);
    }
    const index = row + term.rows;
    if (index !== edgeIndex) {
      const width = core?._renderService?.dimensions.css.cell.width || screen.offsetWidth / term.cols;
      edge.style.width = screen.style.width;
      edge.style.letterSpacing = `calc(${width}px - 1ch)`;
      drawEdgeRow(edge, term, core, index, cell, width);
      edgeIndex = index;
    }
    edge.style.display = 'block';
    edge.style.height = `${shift}px`;
    screen.style.transform = `translateY(${-shift}px)`;
  };

  let fling: number | undefined;
  const stopFling = () => {
    if (fling !== undefined) { cancelAnimationFrame(fling); fling = undefined; }
  };

  /** Moves by `dy` pixels (positive toward newer output); false at either end. */
  const scrollBy = (dy: number) => {
    const cell = cellHeight();
    if (!cell) return false;
    const buffer = term.buffer.active;
    const current = buffer.viewportY * cell + offset;
    const end = buffer.baseY * cell;
    const next = Math.min(Math.max(current + dy, 0), end);
    if (next === current) return false;
    const target = next === end ? buffer.baseY : Math.floor(next / cell);
    offset = next - target * cell;
    if (target !== buffer.viewportY) {
      scrolling = true;
      try { term.scrollToLine(target); }
      finally { scrolling = false; }
    }
    row = buffer.viewportY;
    if (row !== target) offset = row >= buffer.baseY ? 0 : Math.min(Math.max(next - row * cell, 0), cell);
    topLine = core?.buffer?.lines.get(row);
    paint();
    return next > 0 && next < end;
  };
  // Anything else that moves the viewport (new output while following, typing, the scrollbar,
  // back to live, a resize) lands on a whole row.
  const reset = () => {
    stopFling();
    row = term.buffer.active.viewportY;
    topLine = core?.buffer?.lines.get(row);
    offset = 0;
    clearPaint();
  };
  const onRender = (event: { start: number; end: number }) => {
    if (event.start === 0 && event.end >= term.rows - 1) renderedRow = term.buffer.active.viewportY;
    edgeIndex = undefined;
    paint();
  };
  const subscriptions = [
    term.onScroll(() => {
      if (scrolling) return;
      const buffer = term.buffer.active;
      if (!ownsScroll() || buffer.viewportY >= buffer.baseY) { reset(); return; }
      if (row === buffer.viewportY) return;
      // While reading, xterm may trim scrollback and reindex the same top line.
      if (topLine && topLine === core?.buffer?.lines.get(buffer.viewportY)) {
        renderedRow += buffer.viewportY - row;
        row = buffer.viewportY;
        return;
      }
      reset();
    }),
    core?._renderService?.onRender(onRender) ?? term.onRender(onRender),
    term.onResize(reset),
    term.buffer.onBufferChange(reset),
    core?.coreMouseService?.onProtocolChange(reset),
    core?.coreService?.onUserInput(stopFling),
  ];

  const startFling = (speed: number) => {
    let last = performance.now();
    const step = (now: number) => {
      fling = undefined;
      if (!ownsScroll()) { reset(); return; }
      const elapsed = Math.min(now - last, 50);
      last = now;
      speed *= FLING_FRICTION_PER_MS ** elapsed;
      if (Math.abs(speed) >= FLING_MIN_SPEED && scrollBy(speed * elapsed)) {
        fling = requestAnimationFrame(step);
      }
    };
    fling = requestAnimationFrame(step);
  };

  // Capture on the host, ahead of xterm's viewport listener, which would snap back to a whole row.
  const onWheel = (event: WheelEvent) => {
    if (event.ctrlKey || !ownsScroll() || event.deltaY === 0 || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    const cell = cellHeight();
    const lines = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? cell : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? cell * term.rows : 1;
    const sensitivity = getSensitivity?.() ?? 1;
    stopFling();
    scrollBy(event.deltaY * lines * sensitivity * (event.altKey ? FAST_SCROLL : 1));
    event.preventDefault();
    event.stopPropagation();
  };

  let swipe: { x: number; y: number; mode: 'pending' | 'vertical' | 'ignore'; samples: { y: number; t: number }[] } | undefined;
  const onTouchStart = (event: TouchEvent) => {
    stopFling();
    const touch = event.touches[0];
    swipe = event.touches.length === 1 && touch ? { x: touch.clientX, y: touch.clientY, mode: 'pending', samples: [] } : undefined;
  };
  const onTouchMove = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (!swipe || swipe.mode === 'ignore' || !touch) return;
    const dy = touch.clientY - swipe.y;
    if (swipe.mode === 'pending') {
      if (Math.abs(dy) < SWIPE_SLOP_PX && Math.abs(touch.clientX - swipe.x) < SWIPE_SLOP_PX) return;
      if (Math.abs(touch.clientX - swipe.x) > Math.abs(dy)) { swipe.mode = 'ignore'; return; }
      swipe.mode = 'vertical';
    }
    if (ownsScroll()) {
      // A finger moving down brings older lines into view, as the wheel does scrolling up.
      scrollBy(-dy);
      swipe.y = touch.clientY;
      const now = performance.now();
      swipe.samples.push({ y: touch.clientY, t: now });
      while (swipe.samples.length > 2 && now - swipe.samples[0]!.t > FLING_SAMPLE_MS) swipe.samples.shift();
      return;
    }
    // The program reads the mouse or sits on the alternate screen: one wheel step per row of travel,
    // which xterm encodes the way the program asked for.
    const cell = cellHeight();
    const steps = cell ? Math.trunc(dy / cell) : 0;
    if (!steps) return;
    swipe.y += steps * cell;
    for (let index = 0; index < Math.abs(steps); index += 1) {
      term.element?.dispatchEvent(new WheelEvent('wheel', { deltaY: steps > 0 ? -1 : 1, deltaMode: WheelEvent.DOM_DELTA_LINE, clientX: touch.clientX, clientY: touch.clientY, bubbles: true, cancelable: true }));
    }
  };
  const onTouchEnd = () => {
    const samples = swipe?.mode === 'vertical' ? swipe.samples : [];
    swipe = undefined;
    const first = samples[0];
    const last = samples[samples.length - 1];
    const speed = first && last && last.t > first.t && performance.now() - last.t <= FLING_SAMPLE_MS && ownsScroll()
      ? (first.y - last.y) / (last.t - first.t) : 0;
    if (Math.abs(speed) >= FLING_MIN_SPEED) startFling(speed);
  };
  const onTouchCancel = () => { swipe = undefined; stopFling(); };

  // xterm clamps mouse coordinates to its last complete row. Bring the exposed
  // line into that grid before it handles a click or starts a selection there.
  const onPointerDown = (event: PointerEvent) => {
    stopFling();
    if (!offset || !edge || event.pointerType === 'touch' || !ownsScroll()) return;
    const rect = edge.getBoundingClientRect();
    if (event.clientY >= rect.top && event.clientY < rect.bottom && event.clientX >= rect.left && event.clientX < rect.right) {
      term.scrollToLine(row + 1);
    }
  };
  host.addEventListener('wheel', onWheel, { capture: true, passive: false });
  host.addEventListener('pointerdown', onPointerDown, true);
  host.addEventListener('touchstart', onTouchStart, { passive: true });
  host.addEventListener('touchmove', onTouchMove, { passive: true });
  host.addEventListener('touchend', onTouchEnd, { passive: true });
  host.addEventListener('touchcancel', onTouchCancel, { passive: true });
  return {
    dispose() {
      stopFling();
      subscriptions.forEach((subscription) => subscription?.dispose());
      host.removeEventListener('wheel', onWheel, true);
      host.removeEventListener('pointerdown', onPointerDown, true);
      host.removeEventListener('touchstart', onTouchStart);
      host.removeEventListener('touchmove', onTouchMove);
      host.removeEventListener('touchend', onTouchEnd);
      host.removeEventListener('touchcancel', onTouchCancel);
      screen.style.transform = '';
      edge?.remove();
    },
  };
}
