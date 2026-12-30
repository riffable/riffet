import { Fragment, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import { isModelChatBackendId, isStandingMemberBackend, type AgentMember, type AgentMention, type NativeBackendCatalogEntry, type NativeBackendId } from '@contracts';
import { IconChevronDown } from '@/components/icons';
import { isAgentReference, isFileReference, isSessionReference, type AgentContextReference, type PromptContextReference } from '@/lib/api';
import { backendLabel } from '@/lib/backends';
import { cn, readStored, writeStored } from '@/lib/utils';
import { useAgentModelChoice, type AgentModelValue } from './agentModelChoice';
import { splitBareUrls } from './bareUrls';
import { InlineWebLink, renderBreakableText } from './InlineWebLink';
import { ModelPicker } from './ModelPicker';
import { isBareWebAutolink, splitBreakableToken, splitLongTokens } from './userLinkPresentation';

/*
 * The team members and Agents `@` offers (docs/AGENT-CALLS.md §6, docs/TEAM.md §4.3). A mention is written into
 * the message itself (`@ArchAgent 发版` or `@Claude`), drawn as a mark where it stands. Agent mentions open the
 * composer's model menu; team member mentions run on the member's own configured rules, memory, and model.
 */

/** One team member or Agent the `@` menu lists. */
export interface AgentMentionCandidate { backendId: NativeBackendId; label: string; member?: AgentMember }

/** What the composer needs to offer team members and Agents: the available backends, team members, and where. */
export interface AgentMentionSource {
  projectId: string;
  serverId?: string;
  backends: readonly NativeBackendCatalogEntry[];
  members?: readonly AgentMember[];
  currentMemberId?: string;
}

/** The team members (first) and Agents `@` can name, quick chat and current self left out. */
export function agentMentionCandidates(
  backends: readonly NativeBackendCatalogEntry[],
  members: readonly AgentMember[] = [],
  currentMemberId?: string,
): AgentMentionCandidate[] {
  const available = backends.filter(entry => !isModelChatBackendId(entry.backendId) && entry.available);
  const fallbackBackend: NativeBackendId = available.find(entry => isStandingMemberBackend(entry))?.backendId ?? available[0]?.backendId ?? 'claude';
  const memberItems: AgentMentionCandidate[] = members
    .filter(member => !member.archivedAt && member.id !== currentMemberId)
    .map(member => ({
      backendId: member.target?.backendId ?? fallbackBackend,
      label: member.name,
      member,
    }));
  const backendItems: AgentMentionCandidate[] = available.map(entry => ({ backendId: entry.backendId, label: backendLabel(entry.backendId) }));
  return [...memberItems, ...backendItems];
}

/** What a mention reads as in the message. */
export const mentionText = (label: string) => `@${label}`;

/**
 * 1em placeholder slot appended inside a raw `@Agent` mention in the composer draft so the model
 * picker chevron sits neatly inside the pill without shifting textarea caret alignment. Stripped on
 * submit (`stripAgentPickerSlots`).
 */
export const AGENT_PICKER_SLOT = '\u2003';

/** Removes composer-only picker slots before sending or comparing submitted text. */
export const stripAgentPickerSlots = (text: string) => text.replaceAll(AGENT_PICKER_SLOT, '');

/** A queued or rejected message comes back without the space reserved for each Agent's menu. */
export function restoreAgentPickerSlots(text: string, references: readonly PromptContextReference[]): string {
  let cursor = 0;
  let result = '';
  for (const { index, end } of inlineMentionRanges(text, references)) {
    const reference = references[index]!;
    if (!isAgentReference(reference) || reference.memberId || text[end - 1] === AGENT_PICKER_SLOT) continue;
    result += text.slice(cursor, end) + AGENT_PICKER_SLOT;
    cursor = end;
  }
  return result + text.slice(cursor);
}

/** Characters immediately before `@` that indicate an email or ASCII identifier rather than a mention. */
const BEFORE_MENTION_REJECT = /[A-Za-z0-9._%+-]/;
/** Characters immediately after an ASCII mention label that continue the same ASCII identifier or path. */
const AFTER_MENTION_REJECT = /[A-Za-z0-9_.-]/;

/** Every place one of `labels` is written as a mention, in text order; `index` names the label. */
export function mentionRanges(
  text: string,
  labels: readonly string[],
  options?: { allowAdjacentBefore?: boolean },
): Array<{ start: number; end: number; index: number }> {
  const candidates: Array<{ start: number; end: number; index: number; beforeBlocked: boolean }> = [];
  labels.forEach((label, index) => {
    if (!label) return;
    const token = mentionText(label);
    const endsWithAsciiIdent = AFTER_MENTION_REJECT.test(label[label.length - 1]!);
    for (let at = text.indexOf(token); at >= 0; at = text.indexOf(token, at + token.length)) {
      const before = at === 0 ? '' : text[at - 1]!;
      const after = text[at + token.length];
      if (endsWithAsciiIdent && after !== undefined && AFTER_MENTION_REJECT.test(after)) continue;
      const hasSlot = after === AGENT_PICKER_SLOT;
      const beforeBlocked = !options?.allowAdjacentBefore && Boolean(before && BEFORE_MENTION_REJECT.test(before));
      candidates.push({ start: at, end: at + token.length + (hasSlot ? 1 : 0), index, beforeBlocked });
    }
  });
  candidates.sort((a, b) => a.start - b.start || b.end - a.end);
  const ranges: Array<{ start: number; end: number; index: number }> = [];
  const acceptedEnds = new Set<number>();
  let cursor = 0;
  for (const item of candidates) {
    if (item.start < cursor) continue;
    // Adjacent mentions like `@Claude@Codex` are valid when immediately following an accepted mention.
    if (item.beforeBlocked && !acceptedEnds.has(item.start)) continue;
    ranges.push({ start: item.start, end: item.end, index: item.index });
    acceptedEnds.add(item.end);
    cursor = item.end;
  }
  return ranges;
}

/** The text with the mentions in it drawn as marks; `plain` renders what lies between them. */
export function withMentionMarks(text: string, labels: readonly string[], mark: (text: string, index: number, key: number) => ReactNode, plain: (text: string) => ReactNode = value => value): ReactNode[] {
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const range of mentionRanges(text, labels)) {
    if (range.start < cursor) continue;
    if (range.start > cursor) parts.push(<Fragment key={`t${cursor}`}>{plain(text.slice(cursor, range.start))}</Fragment>);
    parts.push(mark(text.slice(range.start, range.end), range.index, range.start));
    cursor = range.end;
  }
  if (cursor < text.length) parts.push(<Fragment key={`t${cursor}`}>{plain(text.slice(cursor))}</Fragment>);
  return parts;
}

/** The label an Agent or team member mention is written by. */
export const mentionLabel = (mention: Pick<AgentMention, 'backendId' | 'memberId' | 'label'>) => mention.memberId ? (mention.label || mention.memberId) : backendLabel(mention.backendId);

/**
 * The label an Agent or team member reference is written by. A draft's reference keeps the label it
 * was written with: an Agent's current name comes from whichever server last listed it, and can
 * change under a draft (another server's list, a plugin's localized title) while the text cannot.
 */
export const referenceLabel = (reference: AgentContextReference) => reference.label || mentionLabel(reference);

/** The inline `@label` a reference is written by in the draft, or `undefined` if it cannot be inline (e.g. file with line number). */
export function inlineReferenceLabel(reference: PromptContextReference): string | undefined {
  if (isAgentReference(reference)) return referenceLabel(reference);
  if (isSessionReference(reference)) return reference.title || reference.sessionId;
  return reference.line === undefined ? reference.path : undefined;
}

/** Highlight and hide the same mentions. Match the whole set once so overlapping labels
 * are resolved together, even for drafts with many file chips. */
export function composerMentions(text: string, references: readonly PromptContextReference[]) {
  const ranges = inlineMentionRanges(text, references);
  const written = new Set<PromptContextReference>();
  for (const range of ranges) written.add(references[range.index]!);
  let hiddenMask = '';
  let chipCount = 0;
  for (const item of references) {
    const hidden = isInlineOwnedReference(item) || written.has(item);
    hiddenMask += hidden ? '1' : '0';
    if (!hidden) chipCount += 1;
  }
  return { ranges, hiddenMask, chipCount };
}

/** Whether a reference should be dropped if its inline `@label` is edited out of `text`. */
export function isInlineOwnedReference(reference: PromptContextReference): boolean {
  return isAgentReference(reference) || (isSessionReference(reference) || isFileReference(reference)) && reference.inline === true;
}

/** Keep only references that are either non-inline chips or still written in `text` (using longest-first non-overlapping ranges). */
export function keepWrittenReferences(text: string, references: readonly PromptContextReference[]): PromptContextReference[] {
  const matched = new Set(inlineMentionRanges(text, references).map(range => range.index));
  return references.filter((reference, index) => !isInlineOwnedReference(reference) || matched.has(index));
}

/** Whether any inline-owned reference was edited out of `text`. */
export function droppedMentions(text: string, references: readonly PromptContextReference[]): boolean {
  return keepWrittenReferences(text, references).length !== references.length;
}

/** Paint vertically only. A horizontal ring would cover the space between two mentions. */
const MARK = 'box-decoration-clone rounded-piece bg-accent-soft py-0.5';
/** Quiet inline mention inside a sent user bubble, aligned with Riffet's borderless neutral style. */
const BUBBLE_MENTION = 'box-decoration-clone rounded-piece bg-fg/[0.06] px-1 py-0.5 font-medium text-fg';

function renderPlainWithLongTokens(text: string): ReactNode {
  const pieces = splitLongTokens(text);
  if (pieces.length === 1 && !pieces[0]!.breakable) return text;
  return pieces.map((piece, index) => (
    piece.breakable
      ? <span key={index} className="[overflow-wrap:anywhere]">{renderBreakableText(splitBreakableToken(piece.text))}</span>
      : <Fragment key={index}>{piece.text}</Fragment>
  ));
}

function renderBareLinks(text: string): ReactNode {
  const parts = splitBareUrls(text);
  if (parts.length === 1 && !parts[0]!.href) return renderPlainWithLongTokens(text);
  return parts.map((part, index) => (
    part.href
      ? <InlineWebLink key={index} href={part.href} rawText={part.text} resolveTitle={isBareWebAutolink(part.href, part.text)} />
      : <Fragment key={index}>{renderPlainWithLongTokens(part.text)}</Fragment>
  ));
}

/** A sent message's inline mentions (`@member`, `@Agent`, `@file`, `@session`) drawn where they were written; bare web links stay clickable while other formatting stays plain text. */
export function MessageWithMentions({ text, agents, files, sessions }: {
  text: string;
  agents?: readonly AgentMention[];
  files?: readonly { path: string; line?: number }[];
  sessions?: readonly { title?: string; sessionId: string }[];
}) {
  const labels = [
    ...(agents?.map(agent => mentionLabel(agent)) ?? []),
    ...(files?.flatMap(file => file.line === undefined ? [file.path] : []) ?? []),
    ...(sessions?.map(session => session.title || session.sessionId) ?? []),
  ];
  if (!labels.length) return <>{renderBareLinks(text)}</>;
  return <>{withMentionMarks(text, labels, (value, _index, key) => <mark key={key} className={BUBBLE_MENTION}>{value}</mark>, renderBareLinks)}</>;
}

/** The Agents a message mentioned that its text does not name; older messages carried them beside the text. */
export function unwrittenMentions(text: string, agents?: readonly AgentMention[]): AgentMention[] {
  if (!agents?.length) return [];
  const matched = new Set(mentionRanges(text, agents.map(mentionLabel)).map(range => range.index));
  return agents.filter((_agent, index) => !matched.has(index));
}

export interface RememberedAgentMentionModel {
  backendProfileId?: string;
  model?: string;
}

const REMEMBERED_AGENT_MENTION_KEY = 'riffet.agentMentionModel.v1';
const REMEMBERED_AGENT_MENTION_CAP = 32;

function rememberedMentionKey(serverId: string | undefined, backendId: NativeBackendId): string {
  return `${serverId ?? 'local'}:${backendId}`;
}

function readRememberedMap(): Record<string, RememberedAgentMentionModel> {
  const raw = readStored(REMEMBERED_AGENT_MENTION_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, RememberedAgentMentionModel>
      : {};
  } catch {
    return {};
  }
}

/** Reads the last provider & model selection picked on an `@Agent` mention for `(serverId, backendId)`. */
export function readRememberedAgentMentionModel(
  serverId: string | undefined,
  backendId: NativeBackendId,
  backends?: readonly NativeBackendCatalogEntry[],
): RememberedAgentMentionModel | undefined {
  const saved = readRememberedMap()[rememberedMentionKey(serverId, backendId)];
  if (!saved || (!saved.backendProfileId && !saved.model)) return undefined;
  const entry = backends?.find(item => item.backendId === backendId);
  const validProfile = saved.backendProfileId
    && (!entry || entry.profiles.some(profile => profile.id === saved.backendProfileId))
    ? saved.backendProfileId
    : undefined;
  // Drop a model tied to a profile that no longer exists so the mention falls back cleanly.
  if (saved.backendProfileId && !validProfile) return undefined;
  const model = typeof saved.model === 'string' && saved.model.trim() ? saved.model.trim() : undefined;
  if (!validProfile && !model) return undefined;
  return {
    ...(validProfile ? { backendProfileId: validProfile } : {}),
    ...(model ? { model } : {}),
  };
}

/** Persists the provider & model selection picked on an `@Agent` mention so future mentions reuse it. */
export function rememberAgentMentionModel(
  serverId: string | undefined,
  backendId: NativeBackendId,
  choice: RememberedAgentMentionModel,
): void {
  const key = rememberedMentionKey(serverId, backendId);
  const next = readRememberedMap();
  delete next[key];
  const backendProfileId = choice.backendProfileId?.trim() || undefined;
  const model = choice.model?.trim() || undefined;
  if (backendProfileId || model) {
    next[key] = { ...(backendProfileId ? { backendProfileId } : {}), ...(model ? { model } : {}) };
  }
  const keys = Object.keys(next);
  while (keys.length > REMEMBERED_AGENT_MENTION_CAP) {
    const oldest = keys.shift();
    if (oldest) delete next[oldest];
  }
  writeStored(REMEMBERED_AGENT_MENTION_KEY, JSON.stringify(next));
}

/** The model menu of one mention, opened from where the mention is written. */
export function AgentMentionPicker({ reference, source, open, onOpenChange, onChange, visible }: {
  visible?: boolean;
  reference: AgentContextReference;
  source: AgentMentionSource;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChange: (next: AgentContextReference) => void;
}) {
  const { t } = useLingui();
  const choice: AgentModelValue = {
    backendId: reference.backendId,
    ...(reference.backendProfileId ? { profileId: reference.backendProfileId } : {}),
    ...(reference.model ? { model: reference.model } : {}),
  };
  const { picker, pick, params, withParam } = useAgentModelChoice({ projectId: source.projectId, serverId: source.serverId, backends: source.backends, choice });
  const profiles = source.backends.find(entry => entry.backendId === reference.backendId)?.profiles ?? [];
  const profileId = reference.backendProfileId ?? profiles.find(profile => profile.isDefault)?.id ?? profiles[0]?.id;
  const apply = (next: AgentModelValue | undefined) => {
    if (!next) return;
    rememberAgentMentionModel(source.serverId, next.backendId, {
      ...(next.profileId ? { backendProfileId: next.profileId } : {}),
      ...(next.model ? { model: next.model } : {}),
    });
    onChange({
      kind: 'agent', backendId: next.backendId,
      ...(next.profileId ? { backendProfileId: next.profileId } : {}), ...(next.model ? { model: next.model } : {}),
      ...(reference.label ? { label: reference.label } : {}),
    });
  };
  return (
    <ModelPicker
      side="bottom"
      align="start"
      placeholder={t`自动`}
      {...picker}
      params={reference.model ? params : []}
      leading={null}
      open={open}
      onOpenChange={onOpenChange}
      // Inline mentions supply their own trigger. The participants menu uses the visible one.
      className={visible ? 'max-w-36 truncate' : 'pointer-events-none size-full p-0 opacity-0'}
      onChange={id => apply(pick(id))}
      onParamChange={(id, value) => apply(withParam(id, value))}
      usageTarget={{ serverId: source.serverId, backendId: reference.backendId, profileId }}
    />
  );
}

interface PickerPosition {
  start: number;
  index: number;
  top: number;
  left: number;
  width: number;
  height: number;
  hasSlot: boolean;
}

interface Box { top: number; left: number; width: number; height: number; style: Record<string, string> }

const MIRROR_STYLE_PROPS = ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'tabSize', 'textIndent'] as const;

/** The textarea's box and the type that lays out its text, which the layer beneath it copies. */
function measure(textarea: HTMLTextAreaElement): Box {
  const computed = getComputedStyle(textarea);
  const style: Record<string, string> = {};
  for (const name of MIRROR_STYLE_PROPS) style[name] = computed[name];
  return { top: textarea.offsetTop, left: textarea.offsetLeft, width: textarea.clientWidth, height: textarea.clientHeight, style };
}

function sameBox(a: Box | undefined, b: Box): boolean {
  if (!a || a.top !== b.top || a.left !== b.left || a.width !== b.width || a.height !== b.height) return false;
  for (const name of MIRROR_STYLE_PROPS) if (a.style[name] !== b.style[name]) return false;
  return true;
}

/**
 * The layer under the composer's textarea that marks inline `@` references (`@member`, `@Agent`,
 * `@file`, `@session`) and invoked `/command` / `/skill` tokens, plus the model menu a raw Agent
 * mention opens. The textarea keeps the text, caret, selection, undo and input methods; this only
 * copies its layout, so each mark lies exactly under its words.
 */
export function ComposerMentionLayer({ textarea, text, references, ranges, slashRanges = [], source, openStart, onOpenStart, onChangeReference }: {
  /**
   * The textarea once it is attached. An element rather than a ref: the layer comes before the
   * textarea, so its layout effects run before the textarea's ref is set, and a draft that has marks
   * from its first frame (a conversation switched back to) would never be measured.
   */
  textarea: HTMLTextAreaElement | null;
  text: string;
  references: readonly PromptContextReference[];
  ranges: readonly InlineMentionRange[];
  slashRanges?: readonly { start: number; end: number }[];
  source?: AgentMentionSource;
  /** The start of the occurrence opening the menu. Repeated mentions share one reference. */
  openStart: number | undefined;
  onOpenStart: (start: number | undefined) => void;
  onChangeReference: (index: number, next: PromptContextReference) => void;
}) {
  const marks = useMemo(() => {
    const items: Array<{ start: number; end: number; mentionIndex?: number }> = [];
    for (const range of ranges) {
      items.push({ start: range.start, end: range.end, mentionIndex: range.index });
    }
    for (const range of slashRanges) {
      items.push({ start: range.start, end: range.end });
    }
    items.sort((a, b) => a.start - b.start || b.end - a.end);
    const merged: typeof items = [];
    let cursor = 0;
    for (const item of items) {
      if (item.start < cursor) continue;
      merged.push(item);
      cursor = item.end;
    }
    return merged;
  }, [ranges, slashRanges]);
  const { t } = useLingui();
  const [box, setBox] = useState<Box>();
  const [fontVersion, setFontVersion] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const [layer, setLayer] = useState<HTMLDivElement | null>(null);
  const [positions, setPositions] = useState<PickerPosition[]>([]);
  const hasMarks = marks.length > 0;
  useLayoutEffect(() => {
    if (!textarea || !hasMarks) { setBox(undefined); return; }
    const update = () => {
      const next = measure(textarea);
      setBox(prev => (sameBox(prev, next) ? prev : next));
    };
    const scrolled = () => setScrollTop(textarea.scrollTop);
    update(); scrolled();
    const observer = new ResizeObserver(update);
    observer.observe(textarea);
    // Display text-scale and appearance font overrides (`--text-scale`, `--font-sans` on root) can
    // alter text metrics without changing a min-height-clamped single-line textarea's box height.
    const root = textarea.ownerDocument.documentElement;
    const styleObserver = new MutationObserver(update);
    styleObserver.observe(root, { attributes: true, attributeFilter: ['style', 'class'] });
    const fonts = textarea.ownerDocument.fonts;
    let disposed = false;
    const onFonts = () => { if (!disposed) { update(); setFontVersion(version => version + 1); } };
    void fonts?.ready.then(onFonts);
    fonts?.addEventListener('loadingdone', onFonts);
    fonts?.addEventListener('loadingerror', onFonts);
    textarea.addEventListener('scroll', scrolled, { passive: true });
    return () => {
      disposed = true;
      observer.disconnect();
      styleObserver.disconnect();
      fonts?.removeEventListener('loadingdone', onFonts);
      fonts?.removeEventListener('loadingerror', onFonts);
      textarea.removeEventListener('scroll', scrolled);
    };
  }, [textarea, hasMarks]);
  // Scrolled with the textarea, so a mark stays under its words.
  useLayoutEffect(() => { if (layer) layer.scrollTop = scrollTop; }, [layer, scrollTop, text, box]);
  // A wrapped mark's bounding box spans multiple lines. Measure the actual last character instead.
  useLayoutEffect(() => {
    const next: PickerPosition[] = [];
    if (layer && box && source) {
      layer.querySelectorAll<HTMLElement>('[data-mention]').forEach((mark) => {
        const index = Number(mark.dataset.mention);
        const ref = references[index];
        if (!ref || !isAgentReference(ref) || ref.memberId) return;
        const slot = mark.querySelector('span');
        const target = slot ?? mark;
        const top = box.top + target.offsetTop - scrollTop;
        if (top + target.offsetHeight <= box.top || top >= box.top + box.height) return;
        next.push({
          start: Number(mark.dataset.start), index, hasSlot: Boolean(slot),
          top, left: box.left + target.offsetLeft, width: target.offsetWidth, height: target.offsetHeight,
        });
      });
    }
    setPositions(prev => (
      prev.length === next.length && prev.every((item, i) => {
        const other = next[i]!;
        return item.start === other.start && item.index === other.index && item.hasSlot === other.hasSlot
          && item.top === other.top && item.left === other.left && item.width === other.width && item.height === other.height;
      }) ? prev : next
    ));
  }, [layer, box, scrollTop, marks, fontVersion, references, source]);
  const anchor = positions.find(position => position.start === openStart);
  const openAgent = anchor && references[anchor.index];
  if (!box || !hasMarks) return null;
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const item of marks) {
    if (item.start > cursor) parts.push(<Fragment key={`t${cursor}`}>{text.slice(cursor, item.start)}</Fragment>);
    const value = text.slice(item.start, item.end);
    const picker = value.endsWith(AGENT_PICKER_SLOT);
    // Leave the end of the 1em picker slot unpainted. Each margin is balanced so the
    // mirror advances exactly as far as the textarea, even when there is no typed space.
    parts.push(
      <mark key={`m${item.start}`} data-mention={item.mentionIndex} data-start={item.start}
        className={cn(MARK, 'text-transparent', picker && '-ms-0.5 ps-0.5 me-1')}>
        {picker ? <>{value.slice(0, -1)}<span className="-me-1">{AGENT_PICKER_SLOT}</span></> : value}
      </mark>,
    );
    cursor = item.end;
  }
  if (cursor < text.length) parts.push(<Fragment key={`t${cursor}`}>{text.slice(cursor)}</Fragment>);
  return (
    <>
      <div
        ref={setLayer}
        aria-hidden
        className="pointer-events-none absolute overflow-hidden whitespace-pre-wrap break-words text-transparent"
        style={{ top: box.top, left: box.left, width: box.width, height: box.height, ...box.style }}
      >
        {parts}
        {/* A trailing newline still takes its line, as it does in the textarea. */}
        {'\u200b'}
      </div>
      {source && positions.map(badge => {
        const ref = references[badge.index];
        if (!badge.hasSlot || !ref || !isAgentReference(ref) || ref.memberId) return null;
        const isOpen = openStart === badge.start;
        return (
          <button
            key={`b${badge.start}`}
            type="button"
            tabIndex={-1}
            aria-label={t`选择模型与参数`}
            onMouseDown={event => event.preventDefault()}
            onClick={event => {
              event.stopPropagation();
              onOpenStart(isOpen ? undefined : badge.start);
            }}
            style={{ top: badge.top, left: badge.left, height: badge.height }}
            className={cn(
              'absolute z-10 inline-flex w-3.5 items-center justify-center rounded-piece transition-colors',
              isOpen ? 'text-accent' : (ref.model || ref.backendProfileId) ? 'text-fg-3 hover:text-fg' : 'text-fg-4 hover:text-fg-2',
            )}
          >
            <IconChevronDown aria-hidden className="size-3 -translate-x-0.5 rotate-180" />
          </button>
        );
      })}
      {source && anchor && openAgent && isAgentReference(openAgent) && !openAgent.memberId && (
        <div className="pointer-events-none absolute" style={{ top: anchor.top, left: anchor.left, width: anchor.width, height: anchor.height }}>
          <AgentMentionPicker
            reference={openAgent}
            source={source}
            open
            onOpenChange={next => { if (!next) { onOpenStart(undefined); requestAnimationFrame(() => textarea?.focus({ preventScroll: true })); } }}
            onChange={next => onChangeReference(anchor.index, next)}
          />
        </div>
      )}
    </>
  );
}

/** One non-overlapping inline `@` reference range in the draft, with its index in `references`. */
export interface InlineMentionRange { index: number; start: number; end: number }

/** Every non-overlapping inline `@` reference (`@member`, `@Agent`, `@file`, `@session`) in text order. */
export function inlineMentionRanges(text: string, references: readonly PromptContextReference[]): InlineMentionRange[] {
  if (!references.length || !text.includes('@')) return [];
  const inlineRefs = references.flatMap((reference, index) => {
    const label = inlineReferenceLabel(reference);
    return label ? [{ index, label }] : [];
  });
  if (!inlineRefs.length) return [];
  const merged: InlineMentionRange[] = [];
  let cursor = 0;
  for (const range of mentionRanges(text, inlineRefs.map(entry => entry.label), { allowAdjacentBefore: true })) {
    if (range.start < cursor) continue;
    merged.push({ index: inlineRefs[range.index]!.index, start: range.start, end: range.end });
    cursor = range.end;
  }
  return merged;
}

/** The inline reference range (`@member`, `@Agent`, `@file`, `@session`) a caret position stands in. */
export function inlineMentionRangeAt(text: string, references: readonly PromptContextReference[], position: number): InlineMentionRange | undefined {
  return inlineMentionRanges(text, references).find(range => position >= range.start && position < range.end);
}

/** The inline reference a caret position stands in, by its index in `references`. */
export function mentionAt(text: string, references: readonly PromptContextReference[], position: number): number | undefined {
  return inlineMentionRangeAt(text, references, position)?.index;
}

/**
 * Keeps a textarea selection strictly outside the interior of atomic `@` mentions:
 * - A collapsed caret inside `(start, end)` snaps to `start` or `end` (by travel direction or nearest edge).
 * - A non-collapsed selection that starts or ends inside a mention expands to encompass the full mention.
 */
export function snapAtomicSelection(
  text: string,
  references: readonly PromptContextReference[],
  start: number,
  end: number,
  bias: 'left' | 'right' | 'nearest' = 'nearest',
): { start: number; end: number } {
  const ranges = inlineMentionRanges(text, references);
  if (!ranges.length) return { start, end };
  if (start === end) {
    const inside = ranges.find(range => start > range.start && start < range.end);
    if (!inside) return { start, end };
    const edge = bias === 'left'
      ? inside.start
      : bias === 'right'
        ? inside.end
        : (start - inside.start) <= (inside.end - start) ? inside.start : inside.end;
    return { start: edge, end: edge };
  }
  let nextStart = start;
  let nextEnd = end;
  for (const range of ranges) {
    if (nextStart > range.start && nextStart < range.end) nextStart = range.start;
    if (nextEnd > range.start && nextEnd < range.end) nextEnd = range.end;
  }
  return { start: nextStart, end: nextEnd };
}

/**
 * Computes the next selection when pressing ArrowLeft / ArrowRight across an atomic `@` mention.
 * Returns `undefined` when the browser's default caret movement stays outside every mention.
 */
export function stepAtomicArrow(
  text: string,
  references: readonly PromptContextReference[],
  start: number,
  end: number,
  direction: 'forward' | 'backward' | 'none' | null,
  key: 'ArrowLeft' | 'ArrowRight',
  shift: boolean,
): { start: number; end: number; direction?: 'forward' | 'backward' | 'none' } | undefined {
  const ranges = inlineMentionRanges(text, references);
  if (!ranges.length) return undefined;
  if (!shift) {
    if (start !== end) return undefined;
    if (key === 'ArrowLeft') {
      const hit = ranges.find(range => start > range.start && start <= range.end);
      return hit ? { start: hit.start, end: hit.start } : undefined;
    }
    const hit = ranges.find(range => start >= range.start && start < range.end);
    return hit ? { start: hit.end, end: hit.end } : undefined;
  }
  const anchor = start === end ? start : (direction === 'backward' ? end : start);
  const focus = start === end ? start : (direction === 'backward' ? start : end);
  let nextFocus: number | undefined;
  if (key === 'ArrowLeft') {
    const hit = ranges.find(range => focus > range.start && focus <= range.end);
    if (hit) nextFocus = hit.start;
  } else {
    const hit = ranges.find(range => focus >= range.start && focus < range.end);
    if (hit) nextFocus = hit.end;
  }
  if (nextFocus === undefined) return undefined;
  return {
    start: Math.min(anchor, nextFocus),
    end: Math.max(anchor, nextFocus),
    direction: nextFocus < anchor ? 'backward' : 'forward',
  };
}

/**
 * Returns the exact `[start, end]` span to delete when pressing Backspace / Delete against an atomic
 * `@` mention (either collapsed at its edge/interior, or a selection that partially intersects a mention).
 */
export function atomicDeleteRange(
  text: string,
  references: readonly PromptContextReference[],
  start: number,
  end: number,
  key: 'Backspace' | 'Delete',
): { start: number; end: number } | undefined {
  if (start === end) {
    const probe = key === 'Backspace' ? start - 1 : start;
    if (probe < 0) return undefined;
    const hit = inlineMentionRangeAt(text, references, probe);
    return hit ? { start: hit.start, end: hit.end } : undefined;
  }
  const snapped = snapAtomicSelection(text, references, start, end);
  if (snapped.start !== start || snapped.end !== end) return snapped;
  return undefined;
}
