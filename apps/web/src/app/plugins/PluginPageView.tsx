import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { parseSelection, PLUGIN_PAGE_BUDGET, type NativeBackendId, type PluginPage, type PluginPageButton, type PluginPageChange, type PluginPageItem, type PluginPageOption, type PluginPageSection } from '@contracts';
import { AgentLogo } from '@/components/AgentLogo';
import { IconArrowLeft, IconChevronDown, IconChevronRight, IconX } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Badge, fieldClass, Input, Select, Spinner, StatusDot, Switch, Textarea } from '@/components/ui/controls';
import { SearchField } from '@/components/ui/search-field';
import { SecretInput } from '@/components/ui/secret-input';
import { Progress } from '@/components/ui/progress';
import { RadioGroup } from '@/components/ui/radio-group';
import { api } from '@/lib/api';
import { agentMarkStyle, useBackendLabel } from '@/lib/backends';
import { confirmDialog } from '@/lib/dialogs';
import { errorMessage, cn } from '@/lib/utils';
import { type AgentModelValue, useAgentModelChoice } from '../session/agentModelChoice';
import { classifyEnterGesture, isComposingKey } from '../session/composerKeyboard';
import { ModelPicker } from '../session/ModelPicker';
import { SettingsExternalLinkRow, SettingsGroup, SettingsLinkRow, SettingsRow } from '../settings/SettingsLayout';
import { useCatalog, useLists, useStores } from '../state/stores';
import { MemberAvatar } from '../team/MemberAvatar';

/** Subpages a page may open within one another (docs/design/system/plugins.md §6.5). */
const MAX_SUBPAGE_DEPTH = 2;

/**
 * A plugin's own page (docs/PLUGIN_ARCHITECTURE.md「插件页」): what the plugin builds, drawn with the settings' controls.
 * Each change is saved at once and answered with the page read again; one change at a time. A `link` opens a subpage
 * here, with the way back at the top; `header` and `footer` belong to the page itself and are not shown on a subpage.
 * `root` is the path this page starts at (the full-screen page's, plugins.md §6.5); a link to one of `elsewhere.pages`
 * is opened by `elsewhere.open` instead, such as the full-screen page's root from the details. When the top of the page
 * links to none of them, `elsewhere.entry` is shown under `header` so the way there is never missing.
 */
export function PluginPageView({ pluginId, root, elsewhere, surface, refreshKey = 0, disabled, onChanged, header, footer }: { pluginId: string; root?: string; elsewhere?: PageElsewhere; surface?: 'page'; refreshKey?: number; disabled?: boolean; onChanged?: () => void; header?: ReactNode; footer?: ReactNode }) {
  const { t, i18n } = useLingui();
  const locale = i18n.locale;
  const { lists, handlers } = useStores();
  const [trail, setTrail] = useState<string[]>([]);
  const path = trail.at(-1) ?? root;
  const atRoot = trail.length === 0;
  const [page, setPage] = useState<PluginPage>();
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const busyRef = useRef(false);
  const requestSeqRef = useRef(0);
  const pendingRefreshRef = useRef(false);
  const lastRefreshKeyRef = useRef(refreshKey);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const silentRead = useCallback((signal?: AbortSignal) => {
    const seq = ++requestSeqRef.current;
    void api.pluginPage(pluginId, locale, signal, path)
      .then(answer => {
        if (alive.current && !signal?.aborted && !busyRef.current && seq === requestSeqRef.current) setPage(answer.page);
      })
      .catch(() => undefined);
  }, [pluginId, locale, path]);

  useEffect(() => {
    const controller = new AbortController();
    const seq = ++requestSeqRef.current;
    lastRefreshKeyRef.current = refreshKey;
    pendingRefreshRef.current = false;
    setPage(undefined); setError(''); setMessage('');
    api.pluginPage(pluginId, locale, controller.signal, path)
      .then(answer => { if (alive.current && !controller.signal.aborted && seq === requestSeqRef.current) setPage(answer.page); })
      .catch(e => { if (alive.current && !controller.signal.aborted && seq === requestSeqRef.current) setError(errorMessage(e, t({ message: '无法读取' }))); });
    return () => controller.abort();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pluginId, locale, path]);

  // Silent in-place refresh when an external flow (e.g. device-code sign-in) finishes.
  useEffect(() => {
    if (refreshKey === lastRefreshKeyRef.current) return;
    lastRefreshKeyRef.current = refreshKey;
    if (busyRef.current) { pendingRefreshRef.current = true; return; }
    const controller = new AbortController();
    silentRead(controller.signal);
    return () => controller.abort();
  }, [refreshKey, silentRead]);

  // State that changes on its own (a download): read again while the page asks for it.
  useEffect(() => {
    if (!page?.refreshMs) return;
    const timer = window.setTimeout(() => {
      if (busyRef.current) return;
      silentRead();
    }, page.refreshMs);
    return () => window.clearTimeout(timer);
  }, [page, silentRead]);

  const change = async (body: Omit<PluginPageChange, 'locale'>) => {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); setError(''); setMessage('');
    // Invalidate any in-flight background GET so stale reads never overwrite this write.
    const seq = ++requestSeqRef.current;
    try {
      const answer = await api.changePluginPage(pluginId, { ...body, locale, ...(path ? { path } : {}) });
      if (!alive.current || seq !== requestSeqRef.current) return;
      setPage(answer.page); setMessage(answer.message ?? '');
      onChanged?.();
    } catch (e) { if (alive.current && seq === requestSeqRef.current) setError(errorMessage(e, t({ message: '操作失败' }))); }
    finally {
      busyRef.current = false;
      if (alive.current) {
        setBusy(false);
        if (pendingRefreshRef.current) {
          pendingRefreshRef.current = false;
          silentRead();
        }
      }
    }
  };
  const set = (key: string, value: string | boolean | string[] | null) => change({ set: { key, value } });
  const press = async (button: PluginPageButton) => {
    if (button.confirm && !await confirmDialog({ title: button.confirm, description: button.confirmDetail, confirmLabel: button.label, destructive: button.destructive })) return;
    await change({ run: { action: button.action, ...(button.item !== undefined ? { item: button.item } : {}) } });
  };
  const locked = disabled || busy;
  const reveal = async (key: string) => (await api.revealSecret({ kind: 'plugin', pluginId, key })).value;
  const open = (next: string) => {
    if (elsewhere?.pages.includes(next)) elsewhere.open(next);
    else if (trail.length < MAX_SUBPAGE_DEPTH) setTrail([...trail, next]);
  };
  const openSession = (id: string) => {
    const target = lists.get().sessions.find(session => session.id === id);
    if (target) handlers.selectSession(target);
  };
  const navigation: PageNavigation = { open, openSession, canOpen: trail.length < MAX_SUBPAGE_DEPTH, ...(elsewhere ? { elsewhere: elsewhere.pages } : {}) };

  const back = !atRoot && <div className="-mb-2 flex min-w-0 items-center gap-2">
    <Button type="button" size="icon-xs" variant="quiet" aria-label={t`返回`} onClick={() => setTrail(trail.slice(0, -1))}><IconArrowLeft /></Button>
    {page?.title && <h3 className={cn('min-w-0 truncate text-fg', surface === 'page' ? 'text-xl font-semibold' : 'text-sm font-semibold')}>{page.title}</h3>}
  </div>;
  if (!page) return <div className="flex min-w-0 flex-col gap-6">
    {atRoot ? header : back}
    {error ? <p role="alert" className="text-sm text-danger">{error}</p> : <div className="flex justify-center p-6"><Spinner /></div>}
  </div>;
  return <div className="flex min-w-0 flex-col gap-6">
    {atRoot ? header : back}
    {atRoot && elsewhere?.entry && !page.sections.some(section => section.items.some(item => item.kind === 'link' && item.page !== undefined && elsewhere.pages.includes(item.page))) && elsewhere.entry}
    {(error || message) && <p role={error ? 'alert' : 'status'} className={cn('text-sm', error ? 'text-danger' : 'text-fg-3')}>{error || message}</p>}
    {page.sections.map(section => <PageSection key={`${path ?? ''}:${section.id}`} section={section} locked={locked} set={set} press={press} reveal={reveal} navigation={navigation} />)}
    {atRoot && footer}
  </div>;
}

/** Pages a container draws in another place, and how it opens them. */
export interface PageElsewhere { pages: readonly string[]; open(page: string): void; entry?: ReactNode }
export interface PageNavigation { open(path: string): void; openSession(id: string): void; canOpen: boolean; elsewhere?: readonly string[] }

/** A section; one with more rows than `filterThreshold` gets a filter over its rows' text (plugins.md §6.5). */
function PageSection({ section, locked, set, press, reveal, navigation }: { section: PluginPageSection; locked: boolean; set: (key: string, value: string | boolean | string[] | null) => void; press: (button: PluginPageButton) => void; reveal: (key: string) => Promise<string>; navigation: PageNavigation }) {
  const { t } = useLingui();
  const [query, setQuery] = useState('');
  const filterable = section.items.length > PLUGIN_PAGE_BUDGET.filterThreshold;
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const items = filterable && words.length ? section.items.filter(item => {
    const text = [item.kind === 'buttons' ? '' : item.label, 'value' in item ? item.value : '', 'detail' in item ? item.detail : '', ...('badges' in item ? item.badges ?? [] : [])].join(' ').toLowerCase();
    return words.every(word => text.includes(word));
  }) : section.items;
  return <div className="flex min-w-0 flex-col gap-2">
    {filterable && <SearchField value={query} onChange={setQuery} placeholder={t`筛选`} aria-label={section.title ? t`筛选${section.title}` : t`筛选`} />}
    {items.length ? <SettingsGroup title={section.title} note={section.footer}>
      {items.map((item, index) => <PageItem key={itemKey(item, index)} item={item} heading={section.title} locked={locked} set={set} press={press} reveal={reveal} navigation={navigation} />)}
    </SettingsGroup> : <p className="py-6 text-center text-sm text-fg-3"><Trans>没有符合条件的项</Trans></p>}
  </div>;
}

const itemKey = (item: PluginPageItem, index: number) => item.kind === 'row' || item.kind === 'meter' || item.kind === 'link' ? item.kind + ':' + item.id : item.kind === 'buttons' ? 'buttons:' + index : item.kind + ':' + item.key;

function PageButton({ button, locked, press }: { button: PluginPageButton; locked: boolean; press: (button: PluginPageButton) => void }) {
  return <Button type="button" size="xs" variant="secondary" disabled={locked || button.disabled} onClick={() => press(button)}>{button.label}</Button>;
}

function optionIcon(option: PluginPageOption) {
  if (option.icon?.kind === 'agent') {
    const backend = option.icon.id as NativeBackendId;
    return <AgentLogo backend={backend} size={14} style={agentMarkStyle(backend)} />;
  }
  return undefined;
}

/** `heading` is the section's title: a choice named the same does not say it again. */
const ROW_TONES = { ok: 'success', warning: 'warning', danger: 'danger', neutral: 'idle' } as const;

export function PageItem({ item, heading, locked, set, press, reveal, navigation }: { item: PluginPageItem; heading?: string; locked: boolean; set: (key: string, value: string | boolean | string[] | null) => void; press: (button: PluginPageButton) => void; reveal: (key: string) => Promise<string>; navigation: PageNavigation }) {
  switch (item.kind) {
    case 'choice': {
      if (item.options.some(option => option.button)) {
        return <div className="flex flex-col py-2">
          {item.label !== heading && <span className="py-1.5 text-sm text-fg">{item.label}</span>}
          <RadioGroup<string>
            ariaLabel={item.label}
            value={item.value}
            // Not disabled while a change is saving: arrows select in a radio group, and disabling the
            // group would drop focus after the first step. Changes are ignored until it settles.
            busy={locked}
            onValueChange={value => { if (!locked && value !== item.value) set(item.key, value); }}
            options={item.options.map(option => ({
              value: option.value,
              label: option.label,
              disabled: option.disabled,
              trailing: (option.detail || option.button) && <>
                {option.detail && <span className="shrink-0 text-xs text-fg-3">{option.detail}</span>}
                {option.button && <PageButton button={option.button} locked={locked} press={press} />}
              </>,
            }))}
          />
        </div>;
      }
      const selected = item.options.find(option => option.value === item.value);
      return <SettingsRow title={item.label} description={selected?.detail}>
        <Select<string>
          label={item.label}
          className="w-72 max-md:w-full"
          value={item.value}
          disabled={locked}
          options={item.options.map(option => ({
            value: option.value,
            label: option.label,
            detail: option.detail,
            icon: optionIcon(option),
            disabled: option.disabled,
          }))}
          onChange={value => { if (!locked && value !== item.value) set(item.key, value); }}
        />
      </SettingsRow>;
    }
    case 'agent': return <AgentItem item={item} locked={locked} set={set} />;
    case 'toggle': return <SettingsRow title={item.label} description={item.detail}><Switch checked={item.on} disabled={locked} aria-label={item.label} onCheckedChange={on => set(item.key, on)} /></SettingsRow>;
    case 'text': return <TextItem item={item} locked={locked} set={set} reveal={item.secret && item.set ? () => reveal(item.key) : undefined} />;
    case 'list': return <ListItem item={item} locked={locked} set={set} />;
    case 'row': {
      const title = item.badges?.length ? <span className="flex min-w-0 items-center gap-2"><span className="min-w-0 truncate">{item.label}</span>{item.badges.map(badge => <Badge key={badge}>{badge}</Badge>)}</span> : item.label;
      const value = (item.value || item.tone) && <span className="flex items-center gap-2 text-sm tabular-nums text-fg-2">
        {item.tone && <StatusDot tone={ROW_TONES[item.tone]} />}
        {item.value}
      </span>;
      const buttons = item.buttons?.map((button, index) => <PageButton key={index} button={button} locked={locked} press={press} />);
      const plain = <SettingsRow title={title} description={item.detail}>
        <div className="flex flex-wrap items-center justify-end gap-2">{value}{buttons}</div>
      </SettingsRow>;
      return item.ref ? <SessionRow sessionId={item.ref.id} title={title} detail={item.detail} value={value} buttons={buttons} plain={plain} navigation={navigation} /> : plain;
    }
    case 'link': {
      const meta = item.badges?.map(badge => <Badge key={badge}>{badge}</Badge>);
      if (item.url) return <SettingsExternalLinkRow title={item.label} value={item.value} href={item.url} />;
      const target = item.page;
      if (!target || !navigation.canOpen && !navigation.elsewhere?.includes(target)) return <SettingsRow title={item.label} description={item.detail}>{item.value && <span className="text-sm text-fg-3">{item.value}</span>}</SettingsRow>;
      return <SettingsLinkRow title={item.label} value={item.value} description={item.detail} meta={meta} onClick={() => navigation.open(target)} />;
    }
    case 'meter': return <MeterItem item={item} locked={locked} press={press} />;
    case 'buttons': return <div className="flex flex-wrap gap-2 py-3">{item.buttons.map((button, index) => <PageButton key={index} button={button} locked={locked} press={press} />)}</div>;
    default: return null;
  }
}

type MemberValue = Partial<AgentModelValue> & { memberId: string };

function parseAgentValue(raw: string | undefined, includeMembers?: boolean): AgentModelValue | MemberValue | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { memberId?: unknown; backendId?: unknown; profileId?: unknown; model?: unknown };
      const backendId = typeof parsed.backendId === 'string' ? parsed.backendId.trim() as NativeBackendId : undefined;
      const modelOptions = {
        ...(typeof parsed.profileId === 'string' && parsed.profileId.trim() ? { profileId: parsed.profileId.trim() } : {}),
        ...(typeof parsed.model === 'string' && parsed.model.trim() ? { model: parsed.model.trim() } : {}),
      };
      if (includeMembers && typeof parsed.memberId === 'string' && parsed.memberId.trim()) {
        return { ...modelOptions, ...(backendId ? { backendId } : {}), memberId: parsed.memberId.trim() };
      }
      if (backendId) return { ...modelOptions, backendId };
    } catch { /* fall through */ }
    return undefined;
  }
  return { backendId: trimmed as NativeBackendId };
}

/** Reuses the composer's Agent → provider → model (+ effort/context) menu inside a plugin settings row. */
function AgentItem({ item, locked, set }: { item: Extract<PluginPageItem, { kind: 'agent' }>; locked: boolean; set: (key: string, value: string | null) => void }) {
  const { t } = useLingui();
  const backends = useCatalog((state) => state.backends);
  const members = useLists((state) => item.includeMembers ? state.teamMembers : undefined);
  const backendLabel = useBackendLabel();
  const selection = useMemo(() => parseAgentValue(item.value, item.includeMembers), [item.value, item.includeMembers]);
  const member = selection && 'memberId' in selection ? selection : undefined;
  const choice = selection && !('memberId' in selection) ? selection : undefined;
  const memberOptions = useMemo(() => members?.filter((entry) => !entry.archivedAt).map((entry) => {
    const selected = entry.id === member?.memberId ? member : undefined;
    const backend = selected?.backendId ?? entry.target?.backendId;
    const memberModel = backend === entry.target?.backendId ? entry.target?.model : undefined;
    const { model } = parseSelection(selected?.model ?? memberModel);
    return {
      id: entry.id,
      label: entry.name,
      icon: <MemberAvatar member={entry} size={16} />,
      description: [backend && backendLabel(backend), model].filter(Boolean).join(' · ') || undefined,
    };
  }) ?? [], [members, member, backendLabel]);
  const alternateChoices = useMemo(() => item.includeMembers ? {
    label: t`团队成员`,
    value: member?.memberId,
    options: memberOptions,
    onChange: (id: string) => { if (!locked) set(item.key, JSON.stringify({ memberId: id })); },
  } : undefined, [item.includeMembers, item.key, member?.memberId, memberOptions, set, locked, t]);
  const { picker, pick, params, withParam } = useAgentModelChoice({
    projectId: item.projectId ?? '',
    backends,
    choice,
    agents: true,
    allowDefault: true,
  });
  const save = (next: AgentModelValue | undefined) => {
    if (!next || locked) return;
    set(item.key, JSON.stringify({
      backendId: next.backendId,
      ...(next.profileId ? { profileId: next.profileId } : {}),
      ...(next.model ? { model: next.model } : {}),
    }));
  };
  return <SettingsRow title={item.label} description={item.detail}>
    <div className="flex w-72 max-w-full items-center gap-2 max-md:w-full">
      <span className="relative flex min-w-0 flex-1">
        <ModelPicker
          side="bottom"
          align="end"
          disabled={locked}
          {...picker}
          alternateChoices={alternateChoices}
          leading={member ? <MemberAvatar size={16} /> : picker.leading}
          placeholder={member ? t`成员 · ${member.memberId}` : choice ? t`默认模型` : item.placeholder ?? t`默认 Agent`}
          className={cn(fieldClass, 'h-8 w-full justify-start pr-8 text-fg hover:bg-elevated hover:text-fg data-[state=open]:border-accent data-[state=open]:bg-elevated data-[state=open]:text-fg data-[state=open]:ring-3 data-[state=open]:ring-accent/15 max-md:h-11 max-md:rounded-xl max-md:px-3 max-md:pr-8 max-md:text-base')}
          labelClassName="min-w-0 flex-1 max-w-none truncate text-left sm:max-w-none"
          params={params}
          onParamChange={(id, value) => save(withParam(id, value))}
          onChange={(id) => save(pick(id))}
        />
        <IconChevronDown aria-hidden className="pointer-events-none absolute right-2.5 top-1/2 size-3.5 -translate-y-1/2 text-fg-3" />
      </span>
      {selection && <Button type="button" size="xs" variant="secondary" disabled={locked} onClick={() => set(item.key, null)}><Trans>清除</Trans></Button>}
    </div>
  </SettingsRow>;
}

/** A row with a bar under it (docs/design/system/plugins.md §6.4): a download under way, or how much of a quota is left. */
function MeterItem({ item, locked, press }: { item: Extract<PluginPageItem, { kind: 'meter' }>; locked: boolean; press: (button: PluginPageButton) => void }) {
  const { t } = useLingui();
  const left = Math.round(100 - item.percent);
  const figure = item.value ?? (item.sense === 'progress' ? `${Math.round(item.percent)}%` : t`剩余 ${left}%`);
  const tone = item.sense === 'quota' ? (left <= 0 ? 'danger' : left < 20 ? 'warning' : 'accent') : 'accent';
  return <div className="flex flex-col gap-2 py-3.5">
    <div className="flex items-center justify-between gap-6 max-md:flex-col max-md:items-stretch max-md:gap-2">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-sm text-fg">{item.label}</span>
        {item.detail && <span className="text-xs text-fg-3">{item.detail}</span>}
      </div>
      <div className="flex shrink-0 items-center gap-3">
        <span className="text-sm tabular-nums text-fg-2">{figure}</span>
        {item.buttons?.map((button, index) => <PageButton key={index} button={button} locked={locked} press={press} />)}
      </div>
    </div>
    <Progress value={(item.sense === 'quota' ? left : item.percent) / 100} tone={tone} role={item.sense === 'progress' ? 'progressbar' : 'meter'} label={item.label} />
  </div>;
}

/** A row standing for a conversation opens it, with its buttons beside it; one this client does not list stays text. */
function SessionRow({ sessionId, title, detail, value, buttons, plain, navigation }: { sessionId: string; title: ReactNode; detail?: string; value: ReactNode; buttons?: ReactNode; plain: ReactNode; navigation: PageNavigation }) {
  const known = useLists(state => state.sessions.some(session => session.id === sessionId));
  if (!known) return plain;
  return <div className="-mx-4 flex items-center gap-3 pr-4 max-md:-mx-3 max-md:pr-3">
    <button type="button" onClick={() => navigation.openSession(sessionId)} className="flex min-h-12 min-w-0 flex-1 items-center gap-3 py-2.5 pl-4 text-left hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus max-md:pl-3">
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-sm text-fg">{title}</span>
        {detail && <span className="line-clamp-2 text-xs text-fg-3">{detail}</span>}
      </span>
      {value}
      <IconChevronRight className="size-4 shrink-0 text-fg-4" />
    </button>
    {buttons && <div className="flex shrink-0 items-center gap-2">{buttons}</div>}
  </div>;
}

export function TextItem({ item, locked, set, reveal }: { item: Extract<PluginPageItem, { kind: 'text' }>; locked: boolean; set: (key: string, value: string | null) => void; reveal?: () => Promise<string> }) {
  const { t } = useLingui();
  const fieldId = useId();
  const multiline = item.multiline && !item.secret;
  const [expanded, setExpanded] = useState(false);
  const saved = item.value ?? '';
  const [draft, setDraft] = useState(item.secret ? '' : saved);
  useEffect(() => { if (!item.secret) setDraft(saved); }, [saved, item.secret]);
  const commit = () => {
    const value = multiline ? draft : draft.trim();
    if (item.secret ? !value : value === (multiline ? saved : saved.trim())) return;
    set(item.key, value || null);
    // A secret, or a field the page gives no `value` for (an entry such as "add"), is empty again once sent.
    if (item.secret || item.value === undefined) setDraft('');
  };
  if (multiline) return <div className="flex min-w-0 flex-col gap-2 py-3.5 max-md:py-3">
    <div className="flex items-center justify-between gap-3">
      <label htmlFor={fieldId} className="min-w-0 break-words text-sm text-fg">{item.label}</label>
      <Button size="xs" variant="quiet" className="no-hover:min-h-11" aria-expanded={expanded} aria-controls={fieldId} onClick={() => setExpanded(open => !open)}>
        {expanded ? <Trans>收起</Trans> : <Trans>展开</Trans>}
      </Button>
    </div>
    <Textarea key={expanded ? 'expanded' : 'compact'} id={fieldId} rows={expanded ? 10 : 3} maxLength={PLUGIN_PAGE_BUDGET.textChars} aria-label={item.label}
      placeholder={item.placeholder} disabled={locked} value={draft} onChange={e => setDraft(e.target.value)} onBlur={commit}
      onKeyDown={e => {
        if (e.key !== 'Enter' || isComposingKey(e.nativeEvent)) return;
        if (classifyEnterGesture({ ...e, composing: false }) === 'modifiedEnter') {
          e.preventDefault();
          commit();
        }
      }} />
  </div>;
  return <SettingsRow title={item.label}>
    <div className="flex w-72 max-w-full items-center gap-2 max-md:w-full">
      {item.secret
        ? <SecretInput className="flex-1" disabled={locked} value={draft} aria-label={item.label} set={item.set} hint={item.secretHint} reveal={reveal}
          placeholder={item.set ? t({ message: '已设置' }) : item.placeholder}
          onChange={setDraft} onBlur={commit} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); commit(); } }} />
        : <Input autoComplete="off" spellCheck={false} disabled={locked} value={draft} aria-label={item.label} placeholder={item.placeholder}
          onChange={e => setDraft(e.target.value)} onBlur={commit} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); commit(); } }} />}
      {item.secret && item.set && <Button type="button" size="xs" variant="secondary" disabled={locked} onClick={() => set(item.key, null)}><Trans>清除</Trans></Button>}
    </div>
  </SettingsRow>;
}

/** The list is sent whole after each addition or removal. */
function ListItem({ item, locked, set }: { item: Extract<PluginPageItem, { kind: 'list' }>; locked: boolean; set: (key: string, value: string[]) => void }) {
  const { t } = useLingui();
  const [draft, setDraft] = useState('');
  const add = () => {
    const values = draft.split(/[\s,]+/).map(value => value.trim()).filter(value => value && !item.values.includes(value));
    if (!values.length) { setDraft(''); return; }
    set(item.key, [...item.values, ...values]); setDraft('');
  };
  return <SettingsRow title={item.label}>
    <div className="flex w-72 max-w-full flex-col gap-2 max-md:w-full">
      <Input autoComplete="off" spellCheck={false} disabled={locked} value={draft} placeholder={item.placeholder} aria-label={item.label}
        onChange={e => setDraft(e.target.value)} onBlur={add} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); add(); } }} />
      {item.values.length > 0 && <ul className="flex flex-wrap gap-1.5">
        {item.values.map(value => <li key={value} className="flex h-7 max-w-full items-center gap-1 rounded-md bg-hover pl-2.5 pr-1 text-xs text-fg">
          <span className="truncate">{value}</span>
          <Button type="button" size="icon-xs" variant="quiet" disabled={locked} aria-label={t({ message: `移除 ${value}` })} onClick={() => set(item.key, item.values.filter(other => other !== value))}><IconX /></Button>
        </li>)}
      </ul>}
    </div>
  </SettingsRow>;
}
