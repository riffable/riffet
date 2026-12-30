import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { PLUGIN_PAGE_BUDGET, type AgentMember, type NativeBackendId, type PluginPage, type PluginPageButton, type PluginPageChange, type PluginPageItem, type PluginPageOption, type PluginPageSection, type PluginClientName } from '@contracts';
import { AgentLogo } from '@/components/AgentLogo';
import { IconArrowLeft, IconChevronRight, IconX } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Badge, EmptyState, Input, Select, Spinner, StatusDot, Switch, Textarea } from '@/components/ui/controls';
import { SearchField } from '@/components/ui/search-field';
import { SecretInput } from '@/components/ui/secret-input';
import { Progress } from '@/components/ui/progress';
import { RadioGroup } from '@/components/ui/radio-group';
import { api } from '@/lib/api';
import { confirmDialog } from '@/lib/dialogs';
import { toast } from '@/lib/toast';
import { invalidateModelUsage } from '@/lib/usage-store';
import { errorMessage, cn } from '@/lib/utils';
import type { AgentModelValue } from '../session/agentModelChoice';
import { classifyEnterGesture, isComposingKey } from '../session/composerKeyboard';
import { AgentModelField } from '../settings/AgentModelField';
import { SettingsExternalLinkRow, SettingsGroup, SettingsLinkRow, SettingsRow } from '../settings/SettingsLayout';
import { useCatalog, useLists, useStores } from '../state/stores';

/**
 * A plugin's own page (docs/PLUGIN_ARCHITECTURE.md「插件页」): what the plugin builds, drawn with the settings' controls.
 * Each change is saved at once and answered with the page read again; one change at a time. A `link` opens a subpage
 * here, with the way back at the top; `header` and `footer` belong to the page itself and are not shown on a subpage.
 * `root` is the path this page starts at (the full-screen page's, plugins.md §6.5); a link to one of `elsewhere.pages`
 * is opened by `elsewhere.open` instead, such as the full-screen page's root from the details. When the top of the page
 * links to none of them, `elsewhere.entry` is shown under `header` so the way there is never missing.
 * `onBusyChange` holds the enclosing editor through a destructive button's request.
 */
export function PluginPageView({ pluginId, root, initialPath, onBack, elsewhere, surface, refreshKey = 0, disabled, onChanged, onBusyChange, header, footer, as }: { as?: PluginClientName; pluginId: string; root?: string; initialPath?: string; onBack?: () => void; elsewhere?: PageElsewhere; surface?: 'page'; refreshKey?: number; disabled?: boolean; onChanged?: () => void; onBusyChange?: (busy: boolean) => void; header?: ReactNode; footer?: ReactNode }) {
  const { t, i18n } = useLingui();
  const locale = i18n.locale;
  const { lists, handlers, nav } = useStores();
  // The trail belongs to the visible content. A pending destination must not change its
  // heading, section keys or the path used by actions until the new page arrives.
  const [{ trail, page }, setView] = useState<{ trail: string[]; page?: PluginPage }>(() => ({
    trail: initialPath ? [initialPath] : [],
  }));
  const path = trail.at(-1) ?? root;
  const atRoot = trail.length === 0;
  const [error, setError] = useState('');
  const [load, setLoad] = useState<{ trail: string[]; error?: string }>();
  const readError = load?.error;
  const hasDestination = !!load && load.trail !== trail;
  const navigating = hasDestination && !readError;
  const reading = useRef<AbortController | undefined>(undefined);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const buttonScope = useRef<symbol | undefined>(undefined);
  const busyRef = useRef(false);
  const requestSeqRef = useRef(0);
  const lastRefreshKeyRef = useRef(refreshKey);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // A background read can update the page while a confirmation is open. Navigation or disabling
  // its source revokes the confirmation instead, even if the same path is later reopened.
  useLayoutEffect(() => {
    buttonScope.current = disabled ? undefined : Symbol();
    return () => { buttonScope.current = undefined; };
  }, [pluginId, path, disabled, navigating]);

  const read = useCallback((next: string[]) => {
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    const seq = ++requestSeqRef.current;
    const current = () => !controller.signal.aborted && seq === requestSeqRef.current;
    void api.pluginPage(pluginId, locale, controller.signal, next.at(-1) ?? root, as)
      .then(answer => {
        if (!current()) return;
        setView({ trail: next, page: answer.page });
        setLoad(undefined);
      })
      .catch(e => { if (current()) setLoad({ trail: next, error: errorMessage(e, t`无法读取`) }); });
  }, [pluginId, locale, root, as, t]);

  useEffect(() => {
    lastRefreshKeyRef.current = refreshKey;
    setError(''); setMessage('');
    read(trail);
    return () => reading.current?.abort();
  // A new trail already arrived with its page. Only a change of source needs an initial read.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [read]);

  useEffect(() => {
    // A refresh must not supersede a write, navigation or its retry.
    if (busy || hasDestination || refreshKey === lastRefreshKeyRef.current) return;
    lastRefreshKeyRef.current = refreshKey;
    read(trail);
  }, [refreshKey, read, busy, hasDestination, trail]);

  // State that changes on its own (a download): read again while the page asks for it.
  useEffect(() => {
    if (!page?.refreshMs || load) return;
    const timer = window.setTimeout(() => {
      if (busyRef.current) return;
      read(trail);
    }, page.refreshMs);
    return () => window.clearTimeout(timer);
  }, [page, read, trail, load]);

  const change = async (body: Omit<PluginPageChange, 'locale'>, destructive = false) => {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); setError(''); setMessage('');
    reading.current?.abort();
    setLoad(undefined);
    if (destructive) onBusyChange?.(true);
    // Invalidate any in-flight background GET so stale reads never overwrite this write.
    const seq = ++requestSeqRef.current;
    const visit = nav.getVisit().id;
    const isCurrent = () => alive.current && seq === requestSeqRef.current;
    const leftPage = () => !isCurrent() || nav.getVisit().id !== visit;
    try {
      const answer = await api.changePluginPage(pluginId, { ...body, locale, ...(path ? { path } : {}) });
      if (answer.usageInvalidation) invalidateModelUsage({ ...answer.usageInvalidation, serverId: '' }, { retainBase: true });
      onChanged?.();
      if (destructive && answer.message && leftPage()) toast.info(answer.message);
      if (isCurrent()) { setView({ trail, page: answer.page }); setMessage(answer.message ?? ''); }
    } catch (e) {
      const message = errorMessage(e, t({ message: '操作失败' }));
      if (destructive && leftPage()) toast.error(message);
      if (isCurrent()) setError(message);
    } finally {
      busyRef.current = false;
      if (destructive) onBusyChange?.(false);
      if (alive.current) setBusy(false);
    }
  };
  const set = (key: string, value: string | boolean | string[] | null) => change({ set: { key, value } });
  const press = async (button: PluginPageButton) => {
    const scope = buttonScope.current;
    if (!scope || busyRef.current) return;
    const navigation = nav.getNavigationRevision();
    if (button.confirm && !await confirmDialog({ title: button.confirm, description: button.confirmDetail, confirmLabel: button.label, destructive: button.destructive })) return;
    if (buttonScope.current !== scope || nav.getNavigationRevision() !== navigation) return;
    await change({ run: { action: button.action, ...(button.item !== undefined ? { item: button.item } : {}) } }, button.destructive);
  };
  const locked = disabled || busy;
  const reveal = async (key: string) => (await api.revealSecret({ kind: 'plugin', pluginId, key })).value;
  const navigate = (next: string[]) => {
    if (busyRef.current) return;
    setError(''); setMessage('');
    setLoad({ trail: next });
    read(next);
  };
  const open = (next: string) => {
    if (elsewhere?.pages.includes(next)) elsewhere.open(next);
    else if (trail.length < PLUGIN_PAGE_BUDGET.subpageDepth) navigate([...trail, next]);
  };
  const openSession = (id: string) => {
    const target = lists.get().sessions.find(session => session.id === id);
    if (target) handlers.selectSession(target);
  };
  const navigation: PageNavigation = { open, openSession, canOpen: trail.length < PLUGIN_PAGE_BUDGET.subpageDepth, ...(elsewhere ? { elsewhere: elsewhere.pages } : {}) };

  const back = !atRoot && <div className="-mb-2 flex min-w-0 items-center gap-2">
    <Button type="button" size="icon-xs" variant="quiet" disabled={busy} aria-label={t`返回`} onClick={() => {
      if (trail.length === 1 && initialPath && onBack) onBack();
      else navigate(trail.slice(0, -1));
    }}><IconArrowLeft /></Button>
    {page?.title && <h3 className={cn('min-w-0 truncate text-fg', surface === 'page' ? 'text-xl font-semibold' : 'text-sm font-semibold')}>{page.title}</h3>}
  </div>;
  const sections = page?.sections.filter(section => section.items.some(item => item.kind !== 'buttons' || item.buttons.length));
  const entry = atRoot && elsewhere?.entry && !sections?.some(section => section.items.some(item => item.kind === 'link' && item.page !== undefined && elsewhere.pages.includes(item.page))) && elsewhere.entry;
  return <div className="flex min-w-0 flex-col gap-6" aria-busy={navigating || undefined}>
    {atRoot ? header : back}
    {readError && <div role="alert" className="flex items-center gap-3">
      <span className="min-w-0 break-words text-sm text-danger">{readError}</span>
      <Button type="button" size="xs" variant="secondary" disabled={busy} onClick={() => navigate(load.trail)}><Trans>重试</Trans></Button>
    </div>}
    {(error || message) && <p role={error ? 'alert' : 'status'} className={cn('text-sm', error ? 'text-danger' : 'text-fg-3')}>{error || message}</p>}
    {!page && !readError && <div className="flex justify-center p-6"><Spinner /></div>}
    {page && entry}
    {page && !sections?.length && !entry && !readError && !error && !message &&
      <EmptyState title={t`暂无内容`}><Button size="sm" variant="secondary" disabled={busy} onClick={() => read(trail)}><Trans>刷新</Trans></Button></EmptyState>}
    {sections?.map(section => <PageSection key={`${path ?? ''}:${section.id}`} section={section} locked={locked} set={set} press={press} reveal={reveal} navigation={navigation} />)}
    {page && atRoot && footer}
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
    return <AgentLogo backend={backend} size={14} />;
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
  const selection = useMemo(() => parseAgentValue(item.value, item.includeMembers), [item.value, item.includeMembers]);
  const member = selection && 'memberId' in selection ? selection : undefined;
  const choice: AgentModelValue | undefined = selection?.backendId
    ? {
      backendId: selection.backendId,
      ...(selection.profileId ? { profileId: selection.profileId } : {}),
      ...(selection.model ? { model: selection.model } : {}),
    }
    : undefined;
  const defaultProfile = (backendId: string) => backends.find((entry) => entry.backendId === backendId)?.profiles.find((profile) => profile.isDefault)?.id;
  /** Picking a member's own Agent and model stores that member on its own defaults. */
  const isMemberOwn = (picked: AgentModelValue, target: AgentMember['target']) => Boolean(target?.backendId)
    && target!.backendId === picked.backendId
    && (target!.profileId ?? defaultProfile(picked.backendId)) === (picked.profileId ?? defaultProfile(picked.backendId))
    && (target!.model ?? '') === (picked.model ?? '');
  const save = (next: AgentModelValue) => {
    if (locked) return;
    if (next.memberId) {
      const target = members?.find((entry) => entry.id === next.memberId)?.target;
      set(item.key, JSON.stringify(
        isMemberOwn(next, target)
          ? { memberId: next.memberId }
          : {
            memberId: next.memberId,
            backendId: next.backendId,
            ...(next.profileId ? { profileId: next.profileId } : {}),
            ...(next.model ? { model: next.model } : {}),
          },
      ));
      return;
    }
    set(item.key, JSON.stringify({
      backendId: next.backendId,
      ...(next.profileId ? { profileId: next.profileId } : {}),
      ...(next.model ? { model: next.model } : {}),
    }));
  };
  return <SettingsRow title={item.label} description={item.detail}>
    <div className="flex w-72 max-w-full items-center gap-2 max-md:w-full">
      <AgentModelField
        fill
        projectId={item.projectId ?? ''}
        backends={backends}
        choice={choice}
        allowDefault
        disabled={locked}
        placeholder={choice ? t`默认模型` : item.placeholder ?? t`默认 Agent`}
        {...(members ? { team: { list: members, ...(member ? { value: member.memberId } : {}) } } : {})}
        onChange={save}
      />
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
  return <div className="card-row -mx-4 flex items-center gap-3 pr-4 max-md:-mx-3 max-md:pr-3">
    <button type="button" data-tile-open onClick={() => navigation.openSession(sessionId)} className="flex min-h-12 min-w-0 flex-1 items-center gap-3 py-2.5 pl-4 text-left outline-none max-md:pl-3">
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
