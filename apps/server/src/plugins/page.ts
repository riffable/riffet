// A plugin's page and README (docs/PLUGIN_ARCHITECTURE.md「插件页」). What a plugin answers reaches every client as it
// is, so the page is checked and trimmed here, for in-process and isolated packages alike: one malformed item must not
// break the details a user turns the plugin off from.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PLUGIN_PAGE_BUDGET, PLUGIN_PAGE_EXTRA_KINDS, type PluginPage, type PluginPageButton, type PluginPageExtraKind, type PluginPageItem, type PluginPageOption, type PluginPageRef, type PluginPageSection, type PluginPageTone } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const malformed = (what: string) => new Error(`the plugin's page has a malformed ${what}`);
const text = (value: unknown, max: number, what: string): string => {
  if (typeof value !== 'string' || !value.trim()) throw malformed(what);
  return value.slice(0, max);
};
/** Absent, or empty, is no text. */
const optionalText = (value: unknown, max: number, what: string): string | undefined => value === undefined || value === null || (typeof value === 'string' && !value.trim()) ? undefined : text(value, max, what);
const list = (value: unknown, max: number, what: string): unknown[] => {
  if (!Array.isArray(value)) throw malformed(what);
  return value.slice(0, max);
};
const defined = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;

function button(raw: unknown): PluginPageButton {
  if (!isRecord(raw)) throw malformed('button');
  return defined({
    action: text(raw.action, 64, 'button'), label: text(raw.label, 80, 'button'), item: optionalText(raw.item, 512, 'button'),
    destructive: raw.destructive === true || undefined, confirm: optionalText(raw.confirm, 200, 'button'), confirmDetail: optionalText(raw.confirmDetail, 300, 'button'), disabled: raw.disabled === true || undefined,
  });
}

function agentValue(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') throw malformed('agent');
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > 1024) throw malformed('agent');
  if (trimmed.startsWith('{')) {
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { throw malformed('agent'); }
    if (!isRecord(parsed)) throw malformed('agent');
    if (typeof parsed.memberId === 'string' && parsed.memberId.length > 128) throw malformed('agent');
    const memberId = optionalText(parsed.memberId, 128, 'agent');
    const backendId = optionalText(parsed.backendId, 64, 'agent');
    if (!memberId && !backendId) throw malformed('agent');
    const profileId = optionalText(parsed.profileId, 128, 'agent');
    const model = optionalText(parsed.model, 256, 'agent');
    return JSON.stringify(defined({ memberId, backendId, profileId, model }));
  }
  return text(trimmed, 64, 'agent');
}

function optionIcon(raw: unknown): PluginPageOption['icon'] {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw) || raw.kind !== 'agent') throw malformed('option icon');
  return { kind: 'agent', id: text(raw.id, 64, 'option icon') };
}

function option(raw: unknown): PluginPageOption {
  if (!isRecord(raw)) throw malformed('option');
  return defined({
    value: typeof raw.value === 'string' ? raw.value.slice(0, 512) : (() => { throw malformed('option'); })(),
    label: text(raw.label, 120, 'option'), detail: optionalText(raw.detail, 200, 'option'),
    icon: optionIcon(raw.icon),
    disabled: raw.disabled === true || undefined,
    button: raw.button === undefined ? undefined : button(raw.button),
  });
}

const PATH = /^[^\u0000-\u001f\u007f]+$/u;

/** A subpage path as a client or a `link` names it; absent or empty is the page itself. */
export function pagePath(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || raw.length > PLUGIN_PAGE_BUDGET.pathChars || !PATH.test(raw)) throw new AppError('INVALID_INPUT', 'path must be a short line of text');
  return raw;
}

const TONES: readonly PluginPageTone[] = ['ok', 'warning', 'danger', 'neutral'];
const tone = (raw: unknown): PluginPageTone | undefined => raw === undefined || raw === null ? undefined
  : TONES.includes(raw as PluginPageTone) ? raw as PluginPageTone : (() => { throw malformed('tone'); })();
const badges = (raw: unknown): string[] | undefined => raw === undefined || raw === null ? undefined
  : list(raw, 3, 'badges').map(value => text(value, 24, 'badge'));
function ref(raw: unknown): PluginPageRef | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw) || raw.kind !== 'session') throw malformed('ref');
  return { kind: 'session', id: text(raw.id, 128, 'ref') };
}
function linkTarget(raw: Record<string, unknown>): { page?: string; url?: string } {
  if ((raw.page === undefined) === (raw.url === undefined)) throw malformed('link');
  if (raw.page !== undefined) {
    if (typeof raw.page !== 'string' || !raw.page || raw.page.length > PLUGIN_PAGE_BUDGET.pathChars || !PATH.test(raw.page)) throw malformed('link');
    return { page: raw.page };
  }
  const url = text(raw.url, 2048, 'link');
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw malformed('link'); }
  if (parsed.protocol !== 'https:') throw malformed('link');
  return { url: parsed.href };
}

/**
 * `secret` is whether the item's key is a secret setting: its value is dropped; whether one is saved and its masked form are told.
 * `ownKeys`: the provider keeps values of its own (`PluginPageProvider.set`), so a key need not be a setting.
 */
function item(raw: unknown, settings: ReadonlyMap<string, 'text' | 'secret'>, secretSet: (key: string) => boolean, hintOf?: (key: string) => string | undefined, ownKeys = false): PluginPageItem {
  if (!isRecord(raw)) throw malformed('item');
  const keyed = () => {
    const key = text(raw.key, 64, 'item');
    if (!settings.has(key) && !ownKeys) throw new Error(`the plugin's page names "${key}", which is not one of its settings`);
    if (settings.get(key) === 'secret' && raw.kind !== 'text') throw new Error(`the plugin's page shows the secret "${key}" as a ${String(raw.kind)}`);
    return key;
  };
  const label = () => text(raw.label, 120, 'item');
  switch (raw.kind) {
    case 'choice': return { kind: 'choice', key: keyed(), label: label(), value: typeof raw.value === 'string' ? raw.value : '', options: list(raw.options, 100, 'choice').map(option) };
    case 'toggle': return defined({ kind: 'toggle' as const, key: keyed(), label: label(), on: raw.on === true, detail: optionalText(raw.detail, 200, 'toggle') });
    case 'text': {
      const key = keyed();
      const secret = settings.get(key) === 'secret';
      return defined({
        kind: 'text' as const, key, label: label(), placeholder: optionalText(raw.placeholder, 200, 'text'),
        multiline: !secret && raw.multiline === true ? true : undefined,
        ...(secret ? { secret: true, set: secretSet(key), secretHint: hintOf?.(key) } : { value: typeof raw.value === 'string' ? raw.value.slice(0, PLUGIN_PAGE_BUDGET.textChars) : undefined }),
      });
    }
    case 'list': return defined({ kind: 'list' as const, key: keyed(), label: label(), values: list(raw.values, 200, 'list').map(value => text(value, 512, 'list')), placeholder: optionalText(raw.placeholder, 200, 'list') });
    case 'row': return defined({
      kind: 'row' as const, id: text(raw.id, 200, 'row'), label: label(), value: optionalText(raw.value, 200, 'row'), detail: optionalText(raw.detail, 400, 'row'),
      buttons: raw.buttons === undefined ? undefined : list(raw.buttons, 4, 'row').map(button),
      tone: tone(raw.tone), badges: badges(raw.badges), ref: ref(raw.ref),
    });
    case 'link': return defined({
      kind: 'link' as const, id: text(raw.id, 200, 'link'), label: label(), value: optionalText(raw.value, 200, 'link'), detail: optionalText(raw.detail, 400, 'link'),
      badges: badges(raw.badges), ...linkTarget(raw),
    });
    case 'meter': {
      if (typeof raw.percent !== 'number' || !Number.isFinite(raw.percent)) throw malformed('meter');
      if (raw.sense !== 'quota' && raw.sense !== 'progress') throw malformed('meter');
      return defined({
        kind: 'meter' as const, id: text(raw.id, 200, 'meter'), label: label(), percent: Math.min(100, Math.max(0, raw.percent)), sense: raw.sense,
        value: optionalText(raw.value, 200, 'meter'), detail: optionalText(raw.detail, 400, 'meter'),
        buttons: raw.buttons === undefined ? undefined : list(raw.buttons, 4, 'meter').map(button),
      });
    }
    case 'agent': return defined({
      kind: 'agent' as const, key: keyed(), label: label(),
      value: agentValue(raw.value),
      detail: optionalText(raw.detail, 200, 'agent'),
      projectId: optionalText(raw.projectId, 128, 'agent'),
      includeMembers: raw.includeMembers === true || undefined,
      placeholder: optionalText(raw.placeholder, 120, 'agent'),
    });
    case 'buttons': return { kind: 'buttons', buttons: list(raw.buttons, 8, 'buttons').map(button) };
    default: throw malformed(`item kind ${String(raw.kind)}`);
  }
}

export function checkedPage(raw: unknown, settings: ReadonlyMap<string, 'text' | 'secret'>, secretSet: (key: string) => boolean, hintOf?: (key: string) => string | undefined, ownKeys = false): PluginPage {
  if (!isRecord(raw)) throw malformed('answer');
  const ids = new Set<string>();
  const sections = list(raw.sections, 32, 'section list').map((section): PluginPageSection => {
    if (!isRecord(section)) throw malformed('section');
    const id = text(section.id, 64, 'section');
    if (ids.has(id)) throw malformed(`section id ${id}`);
    ids.add(id);
    return defined({ id, title: optionalText(section.title, 80, 'section'), footer: optionalText(section.footer, 400, 'section'), items: list(section.items, 200, 'section').map(entry => item(entry, settings, secretSet, hintOf, ownKeys)) });
  });
  const refreshMs = typeof raw.refreshMs === 'number' && Number.isFinite(raw.refreshMs) ? Math.min(Math.max(Math.round(raw.refreshMs), 500), 60_000) : undefined;
  return defined({ title: optionalText(raw.title, 120, 'title'), sections, refreshMs });
}

function describeAgentValue(raw: string | undefined, zh: boolean): string {
  const trimmed = raw?.trim();
  if (!trimmed) return zh ? '默认 Agent' : 'Default Agent';
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { memberId?: unknown; backendId?: unknown; model?: unknown };
      const member = typeof parsed.memberId === 'string' ? parsed.memberId.trim() : '';
      if (member) return `${zh ? '成员' : 'Member'} · ${member}`;
      const backend = typeof parsed.backendId === 'string' ? parsed.backendId.trim() : '';
      const model = typeof parsed.model === 'string' ? parsed.model.trim() : '';
      if (backend || model) return [backend, model].filter(Boolean).join(' · ');
    } catch { /* fall through */ }
  }
  return trimmed;
}

/**
 * The page as a client that draws only `kinds` beyond the six every client has reads it (docs/design/system/plugins.md §6.4):
 * an extra kind it cannot draw becomes a row with its summary as the value.
 */
export function pageForClient(page: PluginPage, kinds: ReadonlySet<PluginPageExtraKind>, locale: string | undefined, subpages = true): PluginPage {
  if (subpages && PLUGIN_PAGE_EXTRA_KINDS.every(kind => kinds.has(kind))) return page;
  const zh = (locale ?? '').toLowerCase().startsWith('zh');
  const figure = (percent: number, sense: 'quota' | 'progress') => {
    const shown = Math.round(sense === 'quota' ? 100 - percent : percent);
    return sense === 'progress' ? `${shown}%` : zh ? `剩余 ${shown}%` : `${shown}% left`;
  };
  return {
    ...page,
    sections: page.sections.map(section => ({
      ...section,
      items: section.items.map((entry): PluginPageItem => {
        if (entry.kind === 'meter' && !kinds.has('meter')) {
          return defined({
            kind: 'row' as const, id: entry.id, label: entry.label, value: entry.value ? `${entry.value} · ${figure(entry.percent, entry.sense)}` : figure(entry.percent, entry.sense),
            detail: entry.detail, buttons: entry.buttons,
          });
        }
        if (entry.kind === 'link' && (!kinds.has('link') || entry.page !== undefined && !subpages)) {
          return defined({ kind: 'row' as const, id: entry.id, label: entry.label, value: entry.value, detail: entry.detail });
        }
        if (entry.kind === 'agent' && !kinds.has('agent')) {
          return defined({
            kind: 'row' as const, id: `agent:${entry.key}`, label: entry.label, value: describeAgentValue(entry.value, zh),
            detail: entry.detail,
          });
        }
        return entry;
      }),
    })),
  };
}

/** The extra kinds a client listed in `PLUGIN_PAGE_KINDS_PARAM`; unknown names are ignored. */
export function clientKinds(raw: unknown): Set<PluginPageExtraKind> {
  const names = typeof raw === 'string' ? raw.split(',').map(name => name.trim()) : [];
  return new Set(PLUGIN_PAGE_EXTRA_KINDS.filter(kind => names.includes(kind)));
}

/** How a page's value is kept in the settings: a toggle as `true`/`false`, a list as a JSON array. `null` clears. */
export function settingValue(value: unknown): string | null {
  if (value === null || typeof value === 'string') return value;
  if (typeof value === 'boolean') return String(value);
  if (Array.isArray(value) && value.length <= 200 && value.every(item => typeof item === 'string')) {
    const items = [...new Set(value.map(item => item.trim()).filter(Boolean))];
    return items.length ? JSON.stringify(items) : null;
  }
  throw new Error('a page value is text, true or false, a list of text, or null');
}

/** The tags to try for `locale`, nearest first: `zh-Hans-CN` → `zh-Hans-CN`, `zh-Hans`, `zh`. */
function tags(locale: string | undefined): string[] {
  const parts = (locale ?? '').replaceAll('_', '-').split('-').filter(Boolean);
  return parts.map((_, index) => parts.slice(0, parts.length - index).join('-'));
}

const README_BYTES = 256 * 1024;

/** `README.<tag>.md` nearest `locale`, else `README.md`, from a package's root. */
export async function packageReadme(root: string, locale: string | undefined): Promise<string | undefined> {
  const nearest = tags(locale);
  if (nearest.at(-1)?.toLowerCase() === 'zh' && !nearest.some(tag => tag.toLowerCase() === 'zh-hans')) nearest.splice(-1, 0, 'zh-Hans');
  for (const name of [...nearest.map(tag => `README.${tag}.md`), 'README.md', 'readme.md']) {
    try {
      const bytes = await readFile(join(root, name));
      return bytes.subarray(0, README_BYTES).toString('utf8');
    } catch { /* the next one */ }
  }
  return undefined;
}
