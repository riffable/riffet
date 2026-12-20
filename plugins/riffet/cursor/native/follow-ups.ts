/** Legacy summary used by ordinary send, stop and configuration. */
export interface FollowUps {
  /** Visible message text, joined, including any ellipsis or steering badge. */
  text: string;
  /** What the next Enter on an empty prompt bar does to the first available item. */
  next?: 'steer' | 'interrupt' | 'send';
}

const TOP = /^\s*┌─ follow-ups\b/;
const BOTTOM = /^\s*└/;
const TRAY_BOTTOM = /^\s*└─+┘\s*$/;
const ITEM = /^[○›] /;
const HIDDEN = /^\+([1-9]\d*) more lines? · /;
const LEGACY_HINT = /^(?:enter (steer|interrupt and send|send now)\b|↑ to edit|editing · enter done)/;
const STEERING = / · steering$/;

function boxLabel(line: string): string {
  return line.replace(/^\s*│/, '').replace(/│\s*$/, '').trim();
}

export function summarizeCursorFollowUps(lines: readonly string[]): FollowUps | undefined {
  const top = lines.findLastIndex(line => TOP.test(line));
  if (top < 0) return undefined;
  const bottom = lines.findIndex((line, index) => index > top && BOTTOM.test(line));
  if (bottom < 0 || lines.length - bottom > 5) return undefined;
  const inner = lines.slice(top + 1, bottom).map(boxLabel);
  const hint = inner.find(line => LEGACY_HINT.test(line));
  const action = hint?.match(LEGACY_HINT)?.[1];
  const text = inner.filter(line => line !== hint).join(' ').replace(/^[○›]\s*/, '').trim();
  return { text, ...(action ? { next: action === 'steer' ? 'steer' : action === 'send now' ? 'send' : 'interrupt' } : {}) };
}

export interface CursorFollowUpItem {
  /** Visible physical rows, without the prefix, padding or steering badge. */
  readonly lines: readonly string[];
  readonly text: string;
  readonly completeness: 'complete' | 'truncated' | 'unknown';
  readonly focused: boolean;
  readonly steering: boolean;
}

export type CursorFollowUpAction = 'steer' | 'steering' | 'interrupt' | 'send' | 'edit' | 'edit-only' | 'unknown';

export type CursorFollowUpTray =
  | { readonly kind: 'absent' | 'unknown' }
  | { readonly kind: 'present'; readonly items: readonly CursorFollowUpItem[];
      readonly action: CursorFollowUpAction; readonly hiddenLines: number; readonly focusedIndex?: number };

const ACTIONS: ReadonlyMap<string, CursorFollowUpAction> = new Map([
  ['enter steer · ↑ select/edit · esc cancel', 'steer'],
  ['enter interrupt and send · ↑ select/edit · esc cancel', 'interrupt'],
  ['enter send now · ↑ select/edit · esc cancel', 'send'],
  ['editing · enter done · esc close', 'edit'],
  ['↑ to edit', 'edit-only'],
]);

/** Read the queue next to the composer. Unknown chrome or clipping never establishes an empty tray. */
export function readCursorFollowUpTray(
  lines: readonly string[],
  rowYs: readonly number[],
  promptInputTop: number,
): CursorFollowUpTray {
  const top = lines.findLastIndex(line => TOP.test(line));
  if (top < 0) {
    // tailRows omits blanks. Preserve ambiguity right beside the prompt, even
    // when the action row is clipped. Beyond the tray area, transcript panels
    // such as /summarize share the borders but lack queue controls, and
    // markdown tables draw column junctions (┴) on their bottom border.
    const bottom = lines.findLastIndex(line => TRAY_BOTTOM.test(line));
    if (bottom < 0 || lines.length - bottom > 5) return { kind: 'absent' };
    const bottomY = rowYs[bottom];
    const distanceToPrompt = bottomY === undefined ? 0 : promptInputTop - bottomY;
    for (let i = bottom - 1; i >= 0 && /^\s*│/.test(lines[i]!); i--) {
      const label = boxLabel(lines[i]!);
      if (distanceToPrompt <= 5 || ITEM.test(label) || HIDDEN.test(label) || LEGACY_HINT.test(label)) return { kind: 'unknown' };
    }
    return { kind: 'absent' };
  }
  const bottom = lines.findIndex((line, index) => index > top && BOTTOM.test(line));
  if (bottom < 0 || lines.length - bottom > 5 || !/^\s*┌─ follow-ups ─*┐\s*$/.test(lines[top]!)
    || !TRAY_BOTTOM.test(lines[bottom]!)) return { kind: 'unknown' };

  const boxContent = (line: string) => /^\s*│ (.*) │\s*$/.exec(line)?.[1]?.trimEnd();
  const footer = boxContent(lines[bottom - 1]!);
  const inner = lines.slice(top + 1, bottom - 1);
  if (footer === undefined || inner.length === 0) return { kind: 'unknown' };
  const hidden = HIDDEN.exec(footer);
  const hiddenLines = hidden ? Number(hidden[1]) : 0;
  const hint = ACTIONS.get(footer.slice(hidden?.[0].length ?? 0)) ?? 'unknown';
  const rows: { lines: string[]; focused: boolean }[] = [];
  for (const raw of inner) {
    const line = boxContent(raw);
    const previous = rows.at(-1);
    if (line === undefined) {
      // Cursor's text input can wrap the editor without drawing the vertical border.
      if (hint !== 'edit' || !previous?.focused || !/^\s{5}\S/.test(raw)) return { kind: 'unknown' };
      previous.lines.push(raw.trim());
    } else if (ITEM.test(line)) {
      rows.push({ lines: [line.slice(2)], focused: line.startsWith('›') });
    } else if (line.startsWith('  ') && previous) {
      previous.lines.push(line.slice(2));
    } else {
      return { kind: 'unknown' };
    }
  }

  const items: CursorFollowUpItem[] = rows.map(({ lines, focused }) => {
    const last = lines.at(-1)!;
    const steering = STEERING.test(last);
    if (steering) lines[lines.length - 1] = last.replace(STEERING, '');
    const completeness = lines.some(line => /(?:…|\.\.\.)$/.test(line)) ? 'truncated'
      : hiddenLines || focused || lines.some(line => !line) ? 'unknown' : 'complete';
    return { lines, text: lines.join(' '), completeness, focused, steering };
  });
  const focusedIndex = items.findIndex(item => item.focused);
  if (focusedIndex >= 0 && items.findLastIndex(item => item.focused) !== focusedIndex) return { kind: 'unknown' };
  return { kind: 'present', items, hiddenLines, ...(focusedIndex >= 0 ? { focusedIndex } : {}),
    action: hint === 'steer' && items.some(item => item.steering) ? 'steering' : hint };
}
