import type {
  NativeContextCommandCategory,
  NativeContextCommandItem,
  NativeContextCommandResult,
  NativeContextCommandSection,
  NativeContextCommandSuggestion,
} from '../../../../../packages/contracts/src/index.js';
import { ACTIVITY_BLOB_LIMIT, clipDetail } from '../../journal/activity.js';

const MAX_CATEGORIES = 32;
const MAX_SECTIONS = 16;
const MAX_SECTION_ITEMS = 100;
const MAX_SUGGESTIONS = 16;

const GRID_PREFIX = /^[⛁⛀⛶⛝⛂⛃■□▪▫●○◉](?: [⛁⛀⛶⛝⛂⛃■□▪▫●○◉])*(?:\s{2,}|\s*$)/;
const TOKEN_SUMMARY = /^([\d.,]+\s*[kKmMbB]?)\s*\/\s*([\d.,]+\s*[kKmMbB]?)(?:\s+tokens)?(?:\s*\(\s*([\d.]+)%\s*\))?$/i;
const CATEGORY_LINE = /^(?:([⛁⛀⛶⛝⛂⛃■□▪▫●○◉])\s+)?([^:]+?):\s*([\d.,]+\s*[kKmMbB]?)(?:\s+tokens)?(?:\s*\(\s*([\d.]+)%\s*\))?$/i;
const AUTO_COMPACT_LINE = /^Auto-compact(?:\s+(?:window|at))?:?\s*([\d.,]+\s*[kKmMbB]?)(?:\s+tokens)?(?:\s*\((.+)\))?$/i;
const SECTION_HEADER = /^([^·\n]+?)\s*·\s*\/([a-z0-9:_-]+)$/i;
const TREE_ITEM = /^[├└│]\s*(.+?):\s*([~<≤>≥]?\s*[\d.,]+\s*[kKmMbB]?)(?:\s+tokens)?$/i;
const SUGGESTION_LINE = /^([ℹ⚠!])\s*(.+)$/;
const SAVINGS_SPLIT = /^(.*?)\s*(?:→|->)\s*(save\s+.+)$/i;

const KNOWN_CATEGORY_IDS: Record<string, string> = {
  'system prompt': 'system_prompt',
  'system tools': 'system_tools',
  'mcp tools': 'mcp_tools',
  'mcp server instructions': 'mcp_server_instructions',
  'memory files': 'memory_files',
  'rules': 'rules',
  'skills': 'skills',
  'subagents': 'subagents',
  'custom agents': 'custom_agents',
  'messages': 'messages',
  'user messages': 'user_messages',
  'agent responses': 'agent_responses',
  'tool calls': 'tool_calls',
  'system messages': 'system_messages',
  'free space': 'free_space',
  'autocompact buffer': 'autocompact_buffer',
  'auto-compact buffer': 'autocompact_buffer',
};

function slugify(value: string): string {
  return value.toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'other';
}

function categoryId(label: string): string {
  const normalized = label.toLowerCase().trim();
  return KNOWN_CATEGORY_IDS[normalized] ?? slugify(label);
}

function categoryRole(glyph: string | undefined, id: string, label: string): 'used' | 'buffer' | 'free' {
  const lower = label.toLowerCase();
  if (glyph === '⛶' || glyph === '□' || id === 'free_space' || lower.includes('free space')) return 'free';
  if (glyph === '⛝' || id.includes('buffer') || lower.includes('buffer') || lower.includes('reserved')) return 'buffer';
  return 'used';
}

/** Parses `222.8k`, `922k`, `1.2M`, `1,234`, `121` into an integer token count. */
export function parseTokenCount(raw: string): number | undefined {
  const match = /^\s*([\d,]+(?:\.\d+)?)\s*([kKmMbB])?\s*$/.exec(raw);
  if (!match) return undefined;
  const base = Number(match[1]!.replace(/,/g, ''));
  if (!Number.isFinite(base) || base < 0) return undefined;
  const suffix = match[2]?.toLowerCase();
  const multiplier = suffix === 'k' ? 1_000 : suffix === 'm' ? 1_000_000 : suffix === 'b' ? 1_000_000_000 : 1;
  return Math.round(base * multiplier);
}

function parseItemTokens(raw: string): { tokens?: number; tokensText?: string } {
  const trimmed = raw.trim();
  const approx = /^([~<≤>≥])\s*(.+)$/.exec(trimmed);
  if (approx) {
    const sign = approx[1]!;
    const numeric = parseTokenCount(approx[2]!);
    // Preserve bounded/approximate labels verbatim; avoid inflating sums with upper-bound `< N` items.
    const formatted = sign === '~' ? `~${approx[2]!.trim()}` : `${sign} ${approx[2]!.trim()}`;
    return { ...(sign === '~' && numeric !== undefined ? { tokens: numeric } : {}), tokensText: formatted };
  }
  const numeric = parseTokenCount(trimmed);
  return numeric !== undefined ? { tokens: numeric } : { tokensText: trimmed };
}

function parsePercent(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

function stripGridColumn(line: string): string {
  const stripped = line.replace(GRID_PREFIX, '');
  return stripped.trim();
}

function finalizeSection(
  section: { id: string; title: string; command?: string; allItems: NativeContextCommandItem[] },
): NativeContextCommandSection {
  let sum = 0;
  let hasTokens = false;
  for (const item of section.allItems) {
    if (item.tokens !== undefined) {
      sum += item.tokens;
      hasTokens = true;
    }
  }
  const items = section.allItems.slice(0, MAX_SECTION_ITEMS);
  return {
    id: section.id,
    title: section.title,
    ...(section.command ? { command: section.command } : {}),
    totalItems: section.allItems.length,
    ...(hasTokens ? { totalTokens: sum } : {}),
    items,
  };
}

function parseTuiContextOutput(plain: string): NativeContextCommandResult | undefined {
  const lines = plain.replace(/\r\n?/g, '\n').split('\n');
  const headerIndex = lines.findIndex(line => /^\s*Context Usage\s*$/i.test(line));
  if (headerIndex < 0) return undefined;

  let model: string | undefined;
  let used: number | undefined;
  let size: number | undefined;
  let percent: number | undefined;
  let estimated: boolean | undefined;
  let autoCompact: { tokens?: number; note?: string } | undefined;
  const categories: NativeContextCommandCategory[] = [];
  const rawSections: Array<{ id: string; title: string; command?: string; allItems: NativeContextCommandItem[] }> = [];
  const suggestions: NativeContextCommandSuggestion[] = [];

  type Phase = 'header' | 'categories' | 'sections' | 'suggestions';
  let phase: Phase = 'header';
  let currentSection: { id: string; title: string; command?: string; allItems: NativeContextCommandItem[] } | undefined;
  let currentGroup: string | undefined;

  for (let i = headerIndex + 1; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();

    if (phase === 'header' || phase === 'categories') {
      const right = stripGridColumn(rawLine);
      if (!right) {
        if (phase === 'categories' && categories.length > 0 && !trimmed) {
          phase = 'sections';
        }
        continue;
      }

      if (phase === 'header') {
        const summary = TOKEN_SUMMARY.exec(right);
        if (summary) {
          used = parseTokenCount(summary[1]!);
          size = parseTokenCount(summary[2]!);
          percent = parsePercent(summary[3]);
          continue;
        }
        if (/^(?:Estimated|Token)\s+usage\s+by\s+category$/i.test(right)) {
          if (/^Estimated/i.test(right)) estimated = true;
          phase = 'categories';
          continue;
        }
        const cat = CATEGORY_LINE.exec(right);
        if (cat && used !== undefined) {
          phase = 'categories';
          const label = cat[2]!.trim();
          const tokens = parseTokenCount(cat[3]!);
          if (tokens !== undefined && categories.length < MAX_CATEGORIES) {
            const id = categoryId(label);
            categories.push({
              id,
              label,
              tokens,
              ...(parsePercent(cat[4]) !== undefined ? { percent: parsePercent(cat[4]) } : {}),
              role: categoryRole(cat[1], id, label),
            });
          }
          continue;
        }
        if (!model && used === undefined && !/^Auto-compact/i.test(right)) {
          model = right;
          continue;
        }
      }

      if (phase === 'categories') {
        const compact = AUTO_COMPACT_LINE.exec(right);
        if (compact) {
          const tokens = parseTokenCount(compact[1]!);
          const note = compact[2]?.trim();
          autoCompact = { ...(tokens !== undefined ? { tokens } : {}), ...(note ? { note } : {}) };
          phase = 'sections';
          continue;
        }
        const cat = CATEGORY_LINE.exec(right);
        if (cat) {
          const label = cat[2]!.trim();
          const tokens = parseTokenCount(cat[3]!);
          if (tokens !== undefined && categories.length < MAX_CATEGORIES) {
            const id = categoryId(label);
            const pct = parsePercent(cat[4]);
            categories.push({
              id,
              label,
              tokens,
              ...(pct !== undefined ? { percent: pct } : {}),
              role: categoryRole(cat[1], id, label),
            });
          }
          continue;
        }
        // Unmatched non-empty line ends the category table and falls through to sections/suggestions.
        phase = 'sections';
      }
    }

    if (phase === 'sections') {
      if (!trimmed) continue;

      if (/^Suggestions$/i.test(trimmed)) {
        phase = 'suggestions';
        currentSection = undefined;
        currentGroup = undefined;
        continue;
      }

      const compact = AUTO_COMPACT_LINE.exec(trimmed);
      if (compact) {
        const tokens = parseTokenCount(compact[1]!);
        const note = compact[2]?.trim();
        autoCompact = { ...(tokens !== undefined ? { tokens } : {}), ...(note ? { note } : {}) };
        continue;
      }

      const sec = SECTION_HEADER.exec(trimmed);
      if (sec) {
        if (rawSections.length < MAX_SECTIONS) {
          const title = sec[1]!.trim();
          currentSection = { id: slugify(title), title, command: sec[2]!.trim(), allItems: [] };
          rawSections.push(currentSection);
        } else {
          currentSection = undefined;
        }
        currentGroup = undefined;
        continue;
      }

      if (currentSection) {
        const item = TREE_ITEM.exec(trimmed);
        if (item) {
          const parsedTokens = parseItemTokens(item[2]!);
          currentSection.allItems.push({
            name: item[1]!.trim(),
            ...parsedTokens,
            ...(currentGroup ? { group: currentGroup } : {}),
          });
          continue;
        }
        // A short non-tree line inside a section is a subgroup header (e.g. `User`, `Built-in`, `Project`).
        if (!trimmed.includes(':') && trimmed.length <= 64) {
          currentGroup = trimmed;
        }
      }
      continue;
    }

    if (phase === 'suggestions') {
      if (!trimmed) continue;
      const hit = SUGGESTION_LINE.exec(trimmed);
      if (hit) {
        if (suggestions.length >= MAX_SUGGESTIONS) continue;
        const marker = hit[1]!;
        const body = hit[2]!.trim();
        const split = SAVINGS_SPLIT.exec(body);
        suggestions.push({
          title: (split ? split[1]! : body).trim(),
          ...(split ? { savings: split[2]!.trim() } : {}),
          tone: marker === '⚠' || marker === '!' ? 'warning' : 'info',
        });
      } else if (suggestions.length > 0) {
        const last = suggestions[suggestions.length - 1]!;
        last.detail = last.detail ? `${last.detail} ${trimmed}` : trimmed;
      }
    }
  }

  if (used === undefined || size === undefined || size <= 0 || categories.length === 0) return undefined;
  const sections = rawSections.filter(s => s.allItems.length > 0).map(finalizeSection);
  return {
    ...(model ? { model } : {}),
    used,
    size,
    ...(percent !== undefined ? { percent } : {}),
    ...(estimated ? { estimated } : {}),
    ...(autoCompact && (autoCompact.tokens !== undefined || autoCompact.note) ? { autoCompact } : {}),
    categories,
    ...(sections.length > 0 ? { sections } : {}),
    ...(suggestions.length > 0 ? { suggestions } : {}),
  };
}

function splitMarkdownCells(line: string): string[] | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return undefined;
  const cells = trimmed.slice(1, -1).split('|').map(cell => cell.trim());
  if (cells.length < 2) return undefined;
  if (cells.every(cell => /^:?-{2,}:?$/.test(cell))) return undefined;
  return cells;
}

function parseMarkdownContextOutput(plain: string): NativeContextCommandResult | undefined {
  const lines = plain.replace(/\r\n?/g, '\n').split('\n');
  if (!lines.some(line => /^##\s+Context Usage\s*$/i.test(line.trim()))) return undefined;

  let model: string | undefined;
  let used: number | undefined;
  let size: number | undefined;
  let percent: number | undefined;
  let estimated: boolean | undefined;
  const categories: NativeContextCommandCategory[] = [];
  const rawSections: Array<{ id: string; title: string; command?: string; allItems: NativeContextCommandItem[] }> = [];

  let currentHeading: string | undefined;
  let tableHeader: string[] | undefined;

  const sectionCommandFor = (title: string): string | undefined => {
    const lower = title.toLowerCase();
    if (lower.includes('mcp')) return 'mcp';
    if (lower.includes('memory')) return 'memory';
    if (lower.includes('skill')) return 'skills';
    return undefined;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      tableHeader = undefined;
      continue;
    }

    const modelMatch = /^\*\*Model:\*\*\s*(.+)$/.exec(trimmed);
    if (modelMatch) {
      model = modelMatch[1]!.trim();
      continue;
    }
    const tokensMatch = /^\*\*Tokens:\*\*\s*(.+)$/.exec(trimmed);
    if (tokensMatch) {
      const summary = TOKEN_SUMMARY.exec(tokensMatch[1]!.trim());
      if (summary) {
        used = parseTokenCount(summary[1]!);
        size = parseTokenCount(summary[2]!);
        percent = parsePercent(summary[3]);
      }
      continue;
    }
    const headingMatch = /^###\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      currentHeading = headingMatch[1]!.trim();
      tableHeader = undefined;
      if (/^Estimated/i.test(currentHeading)) estimated = true;
      continue;
    }

    const cells = splitMarkdownCells(trimmed);
    if (!cells || !currentHeading) continue;

    if (!tableHeader) {
      tableHeader = cells.map(c => c.toLowerCase());
      continue;
    }

    if (/usage\s+by\s+category/i.test(currentHeading)) {
      if (categories.length >= MAX_CATEGORIES) continue;
      const label = cells[0]!;
      const tokens = parseTokenCount(cells[1] ?? '');
      const pct = parsePercent((cells[2] ?? '').replace(/%$/, ''));
      if (label && tokens !== undefined) {
        const id = categoryId(label);
        categories.push({
          id,
          label,
          tokens,
          ...(pct !== undefined ? { percent: pct } : {}),
          role: categoryRole(undefined, id, label),
        });
      }
      continue;
    }

    let section = rawSections.find(s => s.title === currentHeading);
    if (!section) {
      if (rawSections.length >= MAX_SECTIONS) continue;
      const command = sectionCommandFor(currentHeading);
      section = { id: slugify(currentHeading), title: currentHeading, ...(command ? { command } : {}), allItems: [] };
      rawSections.push(section);
    }

    if (tableHeader.length >= 3) {
      if (cells.length < 3) continue;
      // `| Tool | Server | Tokens |`, `| Type | Path | Tokens |`, `| Skill | Source | Tokens |`
      const isMemory = tableHeader[0] === 'type' && tableHeader[1] === 'path';
      const name = isMemory ? cells[1]! : cells[0]!;
      const group = isMemory ? cells[0]! : cells[1]!;
      const parsedTokens = parseItemTokens(cells[2]!);
      section.allItems.push({ name, ...parsedTokens, ...(group ? { group } : {}) });
    } else if (tableHeader.length === 2) {
      const parsedTokens = parseItemTokens(cells[1]!);
      section.allItems.push({ name: cells[0]!, ...parsedTokens });
    }
  }

  if (used === undefined || size === undefined || size <= 0 || categories.length === 0) return undefined;
  const sections = rawSections.filter(s => s.allItems.length > 0).map(finalizeSection);
  return {
    ...(model ? { model } : {}),
    used,
    size,
    ...(percent !== undefined ? { percent } : {}),
    ...(estimated ? { estimated } : {}),
    categories,
    ...(sections.length > 0 ? { sections } : {}),
  };
}

/**
 * Parses Claude Code's `/context` output (both the ANSI TUI stdout format and the Markdown fallback)
 * into a backend-agnostic `NativeContextCommandResult`. Returns `undefined` if unrecognized.
 */
export function parseClaudeContextCommand(rawText: string): NativeContextCommandResult | undefined {
  const plain = clipDetail(rawText, ACTIVITY_BLOB_LIMIT);
  if (!plain) return undefined;
  return parseTuiContextOutput(plain) ?? parseMarkdownContextOutput(plain);
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(tokens >= 100_000 ? 0 : 1).replace(/\.0$/, '')}k`;
  return String(Math.round(tokens));
}

/** Readable plain-text fallback for clients that do not render structured context cards. */
export function formatContextCommandSummary(result: NativeContextCommandResult): string {
  const pct = result.percent ?? Math.round((result.used / Math.max(1, result.size)) * 100);
  const head = [
    result.model,
    `${formatCompactTokens(result.used)} / ${formatCompactTokens(result.size)} tokens (${pct}%)`,
  ].filter(Boolean).join(' · ');
  const lines = [head];
  for (const cat of result.categories) {
    const share = cat.percent !== undefined ? ` (${cat.percent}%)` : '';
    lines.push(`${cat.label}: ${formatCompactTokens(cat.tokens)}${share}`);
  }
  return lines.join('\n');
}
