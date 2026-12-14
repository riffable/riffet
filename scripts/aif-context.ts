/**
 * Pure context packing and budget truncation for `pnpm aif context` (docs/guide/aif.md §5.5).
 *
 * Guarantees under token pressure:
 * - Empty `## <section>` headings are never emitted.
 * - Bullet leads never slice inside a backtick span and preserve up to 2 key file/symbol anchors.
 * - Bullets referencing files in the active scope (`own`) are prioritized ahead of non-matching bullets.
 */
import { posix } from 'node:path';

export const CONTEXT_TOKENS = 2000;

const PRIORITY_SECTIONS = new Set(['入口', '不变量']);
const KEY_ANCHOR_RE = /`([^`\s]+#[A-Za-z_$][\w$]*|[\w.-]+(?:\/[\w.-]+)*(?:\.(?:ts|tsx|mts|mjs|swift|kt|json|md)|\/))`/g;

export interface ContextModule {
  id: string;
  dir: string;
  doc: string;
  body: string;
  verify: string[];
}

export interface TouchedModule {
  module: ContextModule;
  own: string[];
  recordingSummary?: string | null;
}

/** A rough token count: CJK characters count one each, the rest one per four characters. */
export function tokens(text: string): number {
  const cjk = text.match(/[　-鿿＀-￯]/g)?.length ?? 0;
  return cjk + Math.ceil((text.length - cjk) / 4);
}

/** Extracts deduplicated backticked `file#symbol` or file/dir path anchors in appearance order. */
export function extractKeyAnchors(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of text.matchAll(KEY_ANCHOR_RE)) {
    const ref = match[1]!;
    if (!seen.has(ref)) {
      seen.add(ref);
      out.push(ref);
    }
  }
  return out;
}

function resolveAnchorPath(ref: string, moduleDir: string): string {
  const [rawPath = ''] = ref.split('#');
  const repoRelative = /^(apps|packages|scripts|docs|plugins)\//.test(rawPath);
  const resolved = repoRelative ? rawPath : posix.normalize(posix.join(moduleDir, rawPath));
  return rawPath.endsWith('/') && !resolved.endsWith('/') ? `${resolved}/` : resolved;
}

function lineMatchesScope(line: string, moduleDir: string, ownFiles: ReadonlySet<string>): boolean {
  if (!ownFiles.size) return false;
  for (const ref of extractKeyAnchors(line)) {
    const target = resolveAnchorPath(ref, moduleDir);
    if (target.endsWith('/')) {
      for (const file of ownFiles) if (file.startsWith(target)) return true;
    } else if (ownFiles.has(target)) {
      return true;
    }
  }
  return false;
}

/** Finds all balanced backtick spans `[openIdx, closeIdx]` within `text`. */
function backtickSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let open = -1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '`') {
      if (open === -1) open = i;
      else { spans.push([open, i]); open = -1; }
    }
  }
  return spans;
}

/**
 * Compresses a bullet or prose line to a concise lead without breaking inside backticks,
 * preserving up to 2 key `file#symbol` / file-path anchors from the original line.
 */
export function compressLead(line: string, maxChars = 60): string {
  const trimmed = line.trimEnd();
  const bullet = /^(\s*-\s+)/.exec(trimmed)?.[1] ?? '';
  const content = trimmed.slice(bullet.length);
  if (content.length <= maxChars) return trimmed;

  const spans = backtickSpans(content);
  const spanAt = (idx: number) => spans.find(([s, e]) => idx >= s && idx <= e);

  // Prefer cutting at a natural clause boundary outside backticks within maxChars.
  let cut = -1;
  for (let i = 0; i < Math.min(content.length, maxChars); i++) {
    const ch = content[i]!;
    if ((ch === '：' || ch === ':' || ch === '。') && !spanAt(i)) {
      const before = content.slice(0, i).trim();
      // If a colon immediately follows only backticked anchor(s) (e.g. "`foo.ts#bar`：说明…"),
      // continue past the colon so the lead keeps a short description instead of only the anchor.
      if ((ch === '：' || ch === ':') && before.replace(/`[^`]*`/g, '').replace(/[\s、,/]+/g, '') === '') {
        continue;
      }
      cut = i;
      break;
    }
  }

  if (cut === -1) {
    cut = maxChars;
    const inside = spanAt(cut - 1);
    if (inside && cut <= inside[1]) {
      // Never split inside a backtick span: include reasonable spans whole, or back out before opening backtick.
      cut = inside[1] - inside[0] <= 100 ? inside[1] + 1 : inside[0];
    }
  }

  // Final safety check: guarantee balanced backticks even on malformed input.
  let head = content.slice(0, cut);
  if ((head.match(/`/g)?.length ?? 0) % 2 === 1) {
    head = head.slice(0, head.lastIndexOf('`'));
  }

  if (cut >= content.length) return trimmed;

  const cleanedHead = head.trimEnd().replace(/[，,、；;：:]+$/, '');
  let result = `${bullet}${cleanedHead}…`;

  const anchors = extractKeyAnchors(trimmed);
  if (anchors.length) {
    const present = anchors.filter((ref) => result.includes(`\`${ref}\``));
    const needed = Math.max(0, Math.min(2, anchors.length) - present.length);
    if (needed > 0) {
      const missing = anchors.filter((ref) => !result.includes(`\`${ref}\``)).slice(0, needed);
      if (missing.length) result += `（${missing.map((ref) => `\`${ref}\``).join('、')}）`;
    }
  }
  return result;
}

interface ParsedItem {
  line: string;
  matched: boolean;
  index: number;
}

interface ParsedSection {
  heading: string;
  headingLine: string;
  items: ParsedItem[];
}

function parseModuleSections(module: ContextModule, own: readonly string[]): ParsedSection[] {
  const ownSet = new Set(own);
  const sections: ParsedSection[] = [];
  let current: ParsedSection | null = null;
  for (const rawLine of module.body.split('\n')) {
    const headingMatch = /^##\s+(.+?)\s*$/.exec(rawLine);
    if (headingMatch) {
      current = { heading: headingMatch[1]!, headingLine: `## ${headingMatch[1]!}`, items: [] };
      sections.push(current);
      continue;
    }
    if (!current || !rawLine.trim()) continue;
    current.items.push({
      line: rawLine.trimEnd(),
      matched: lineMatchesScope(rawLine, module.dir, ownSet),
      index: current.items.length,
    });
  }
  return sections;
}

function moduleFrame(entry: TouchedModule): { header: string; footer: string[] } {
  const header = `# ${entry.module.id}（${entry.module.doc}，范围内 ${entry.own.length} 个文件）`;
  const footer = [
    entry.recordingSummary ?? null,
    entry.module.verify.length ? `验证：${entry.module.verify.join('；')}` : null,
  ].filter((part): part is string => Boolean(part));
  return { header, footer };
}

function renderModule(
  entry: TouchedModule,
  sections: ReadonlyArray<ParsedSection>,
  keep: (section: string, matched: boolean) => 'full' | 'lead' | 'drop',
  prioritizeMatched: boolean,
  compactJoin: boolean,
): string {
  const { header, footer } = moduleFrame(entry);
  const bodyBlocks: string[] = [];

  for (const section of sections) {
    const ordered = prioritizeMatched
      ? [...section.items].sort((a, b) => Number(b.matched) - Number(a.matched) || a.index - b.index)
      : section.items;
    const keptLines: string[] = [];
    for (const item of ordered) {
      const mode = keep(section.heading, item.matched);
      if (mode === 'drop') continue;
      keptLines.push(mode === 'full' ? item.line : compressLead(item.line));
    }
    // Never emit an empty `## <section>` heading.
    if (!keptLines.length) continue;
    bodyBlocks.push(compactJoin ? [section.headingLine, ...keptLines].join('\n') : `${section.headingLine}\n\n${keptLines.join('\n')}`);
  }

  return compactJoin
    ? [header, ...bodyBlocks, ...footer].join('\n')
    : [header, ...bodyBlocks, ...footer].join('\n\n');
}

/**
 * Packs touched modules into `budget` tokens, shrinking progressively while omitting empty
 * sections, preserving anchors in leads, and prioritizing scope-matching bullets.
 */
export function packModuleContext(
  touched: ReadonlyArray<TouchedModule>,
  budget: number = CONTEXT_TOKENS,
): { text: string; truncated: boolean } {
  if (!touched.length) return { text: '', truncated: false };
  const parsed = touched.map((entry) => ({
    entry,
    sections: parseModuleSections(entry.module, entry.own),
  }));

  const fullText = parsed
    .map(({ entry, sections }) => renderModule(entry, sections, () => 'full', false, false))
    .join('\n\n');
  if (tokens(fullText) <= budget) return { text: fullText, truncated: false };

  const levels: Array<(section: string, matched: boolean) => 'full' | 'lead' | 'drop'> = [
    (section) => (PRIORITY_SECTIONS.has(section) ? 'full' : 'lead'),
    () => 'lead',
    (section, matched) => (PRIORITY_SECTIONS.has(section) || matched ? 'lead' : 'drop'),
  ];

  for (const keep of levels) {
    const candidate = parsed
      .map(({ entry, sections }) => renderModule(entry, sections, keep, true, true))
      .join('\n\n');
    if (tokens(candidate) <= budget) return { text: candidate, truncated: true };
  }

  // Budget-aware greedy fill: prioritize scope-matching bullets (tiers 0–1) ahead of non-matching
  // bullets (tiers 2–3), emitting section headings only for sections that receive at least one item.
  interface CandidateItem {
    modIdx: number;
    secIdx: number;
    itemIdx: number;
    matched: boolean;
    tier: number;
    lead: string;
  }
  const allItems: CandidateItem[] = [];
  parsed.forEach(({ sections }, modIdx) => {
    sections.forEach((section, secIdx) => {
      const isPriority = PRIORITY_SECTIONS.has(section.heading);
      section.items.forEach((item, itemIdx) => {
        const tier = item.matched ? (isPriority ? 0 : 1) : (isPriority ? 2 : 3);
        allItems.push({ modIdx, secIdx, itemIdx, matched: item.matched, tier, lead: compressLead(item.line) });
      });
    });
  });
  allItems.sort((a, b) => a.tier - b.tier || a.modIdx - b.modIdx || a.secIdx - b.secIdx || a.itemIdx - b.itemIdx);

  const selected = new Set<CandidateItem>();
  const renderSelected = () =>
    parsed
      .map(({ entry, sections }, modIdx) => {
        const { header, footer } = moduleFrame(entry);
        const blocks: string[] = [];
        sections.forEach((section, secIdx) => {
          const picked = allItems
            .filter((item) => item.modIdx === modIdx && item.secIdx === secIdx && selected.has(item))
            .sort((a, b) => Number(b.matched) - Number(a.matched) || a.itemIdx - b.itemIdx)
            .map((item) => item.lead);
          if (picked.length) blocks.push([section.headingLine, ...picked].join('\n'));
        });
        return [header, ...blocks, ...footer].join('\n');
      })
      .join('\n\n');

  let best = renderSelected();
  for (const item of allItems) {
    selected.add(item);
    const next = renderSelected();
    if (tokens(next) <= budget) {
      best = next;
    } else {
      selected.delete(item);
    }
  }
  return { text: best, truncated: true };
}

/** Formats the complete `aif context` output under the total token budget. */
export function formatContext(input: {
  touched: ReadonlyArray<TouchedModule>;
  note?: string;
  guides?: ReadonlyArray<string>;
  tail?: ReadonlyArray<string>;
  budget?: number;
}): string {
  const totalBudget = input.budget ?? CONTEXT_TOKENS;
  const out: string[] = [];
  if (input.note) out.push(`> ${input.note}`, '');
  if (input.guides?.length) out.push(`目录规则与上级模块（开工前读）：${input.guides.join('、')}`, '');
  const tail = input.tail ?? [];
  const truncNotice = `（模块说明超过 ${totalBudget} token，已缩短；全文见模块文档。）`;
  const fixedCost = tokens([...out, ...tail].join('\n'));
  const fullBudget = Math.max(0, totalBudget - fixedCost);
  const packed = packModuleContext(input.touched, fullBudget);
  let bodyText = packed.text;
  if (packed.truncated) {
    const shrunkBudget = Math.max(0, totalBudget - tokens([...out, truncNotice, ...tail].join('\n')));
    if (tokens(bodyText) > shrunkBudget) {
      bodyText = packModuleContext(input.touched, shrunkBudget).text;
    }
  }
  if (bodyText) out.push(bodyText);
  if (packed.truncated) out.push('', truncNotice);
  if (tail.length) out.push('', ...tail);
  return out.join('\n').trim();
}
