import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { ModelStatus, NativeBackendUsage, NativeModelFallback } from '@contracts';
import { IconCheck, IconChevronDown, IconRotateCw, IconSearch, IconServer, IconTriangleAlert } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Segmented, Switch, Spinner, StatusDot } from '@/components/ui/controls';
import { Tip } from '@/components/ui/tooltip';
import { contextChoices, displayModelLabel, isOn, optionLabel, paramHint, paramKind, paramTitle, selectionTags, toggledValue, type ModelParam, type ParamKind } from '@/lib/models';
export { selectionTags };
import { cn } from '@/lib/utils';
import type { UsageTarget } from '@/lib/usage-store';
import { useVisibleInterval } from '@/lib/use-visible-interval';
import { accountFigures, formatCostMultiplier, loadHint, loadTone, statusQuotaTags } from '@/lib/usage';
import { MOBILE_LAYOUT_QUERY, useMediaQuery } from '@/lib/use-media-query';
import { useAccountUsageSummary } from '../AccountUsageSummary';
import type { Choice } from './model';
import { isComposingKey } from './composerKeyboard';

const kindOrder: Record<ParamKind, number> = { effort: 0, toggle: 1, select: 2, fast: 3, max: 4 };
const mobilePickerTriggerClass = 'inline-flex h-11 w-full min-w-0 items-center justify-between gap-1.5 rounded-control border border-line-strong bg-bg px-3 text-base text-fg-2 outline-none transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50 disabled:hover:bg-transparent data-[state=open]:bg-hover data-[state=open]:text-fg';
/**
 * The same control on a pointer device. It is one row tall and sits at the end of the row, exactly
 * like the switches beside it: a labelled box on its own line made the Effort parameter look like a
 * different kind of setting from Thinking, Fast and Max, which are three rows of the same height.
 */
const desktopPickerTriggerClass = 'inline-flex h-6 min-w-0 items-center justify-between gap-1 rounded-small border border-line-strong bg-bg px-2 text-xs text-fg-2 outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50 disabled:hover:bg-transparent data-[state=open]:bg-hover data-[state=open]:text-fg';

function SlidingSegments({ param, onChange, disabled, options = param.options, value = param.value, label }: { param: ModelParam; onChange: (value: string) => void; disabled?: boolean; options?: ModelParam['options']; value?: string; label?: string }) {
  const segments = options.map((option) => ({ value: option.value, label: optionLabel(param, option.value), disabled }));
  return <Segmented size="xs" fill ariaLabel={label ?? paramTitle(param)} value={value} options={segments} onChange={onChange} />;
}

function ParamControl({ param, onChange, disabled, mobile = false }: { param: ModelParam; onChange: (value: string) => void; disabled?: boolean; mobile?: boolean }) {
  const kind = paramKind(param);
  if (kind === 'effort' || kind === 'select') {
    const title = paramTitle(param);
    // More than four steps cannot be a segment strip on any width: every label would be ellipsised
    // and the reader could not see which level is selected. Nine effort levels is the normal case.
    const asList = mobile || param.options.length > 4;
    const control = asList ? (
      <DropdownMenu>
        <DropdownMenuTrigger aria-label={title} disabled={disabled} className={cn('group/param', mobile ? mobilePickerTriggerClass : desktopPickerTriggerClass)}>
          <span className={cn('min-w-0 truncate', !mobile && 'max-w-36')}>{optionLabel(param, param.value)}</span>
          <IconChevronDown aria-hidden className="size-3 shrink-0 text-fg-4 transition-transform duration-[var(--duration-base)] ease-[var(--ease-standard)] group-data-[state=open]/param:rotate-180" />
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align={mobile ? 'start' : 'end'} aria-label={title} className="w-[min(300px,calc(100vw-24px))]">
          <DropdownMenuRadioGroup value={param.value} onValueChange={onChange}>
            {param.options.map((option) => (
              <DropdownMenuRadioItem key={option.value} value={option.value} disabled={disabled} className={cn('px-2', option.value === param.value ? 'text-fg' : 'text-fg-2')}>
                <span className="min-w-0 flex-1 truncate">{optionLabel(param, option.value)}</span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    ) : <SlidingSegments param={param} onChange={onChange} disabled={disabled} />;
    // A touch sheet stacks label over control, because a 44px control cannot share a row with its
    // own label. A pointer device has no such constraint, so the row matches the switches'.
    if (mobile) return <div className="flex flex-col gap-1.5"><span className="text-xs font-medium text-fg-2">{title}</span>{control}</div>;
    return (
      <div className="flex min-h-6 items-center gap-3">
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-fg-2">{title}</span>
        <span className="flex shrink-0 items-center">{control}</span>
      </div>
    );
  }
  const on = isOn(param);
  const row = (
    <div className="flex min-h-11 cursor-default items-center gap-3 md:min-h-0">
      <span className="flex min-w-0 flex-1 flex-col">
        {/*
          One label shape for every parameter: the title, in the same size and colour as the rest.
          The glyph before Fast and the inverted MAX chip this used to carry were three different
          treatments of the same thing — a parameter's name — and the panel read as noise. What a
          row *does* is said by its hint and by the switch already on the right.
        */}
        <span className="truncate text-xs font-medium text-fg-2">
          {paramTitle(param)}
        </span>
        {paramHint(param) && <span className="truncate text-2xs text-fg-3">{paramHint(param)}</span>}
      </span>
      {/* Fast is a switch only: "follow the CLI's own setting" read as a third state nobody could see the effect of. */}
      <Switch checked={on} disabled={disabled} onCheckedChange={(checked) => onChange(toggledValue(param, checked))} aria-label={paramTitle(param)} />
    </div>
  );
  if (kind !== 'max') return row;
  // Max owns the widest window; the remaining documented windows stay pickable underneath, so
  // turning Max off never strands the reader on a window they did not choose. While Max *is* on the
  // strip is not drawn: it would show no selection (none of its windows is the current one) and the
  // switch above already says which window is in force. Turning Max off returns to the fallen-back
  // window, and the strip comes back for a different one.
  const windows = contextChoices(param);
  return (
    <div className="flex flex-col gap-1.5">
      {row}
      {windows.length > 1 && !on && (
        // The window strip is the same row shape as everything above it, so Max reads as one
        // setting with a switch and a fallback rather than two unrelated controls.
        <div className="flex min-h-6 items-center gap-3">
          <span className="min-w-0 flex-1 truncate text-xs font-medium text-fg-2">Context</span>
          <span className="flex shrink-0 items-center">
            <SlidingSegments param={param} options={windows} value={param.value} onChange={onChange} disabled={disabled} label="Context" />
          </span>
        </div>
      )}
    </div>
  );
}

function bareModelId(modelId: string, activeProviderId?: string): string | undefined {
  const sep = modelId.indexOf('\u0000');
  if (sep < 0) return modelId;
  return activeProviderId && modelId.slice(0, sep) === activeProviderId ? modelId.slice(sep + 1) : undefined;
}

export function modelUsageStatus(
  usage: NativeBackendUsage | undefined,
  model: Pick<Choice, 'id' | 'aliases'>,
  activeProviderId?: string,
  selectedEffort?: string,
  isSelected?: boolean,
): ModelStatus | undefined {
  if (!usage) return undefined;
  const bare = bareModelId(model.id, activeProviderId);
  if (bare === undefined) return undefined;
  const direct = usage.models[bare];
  if (direct) return direct;
  const aliases = model.aliases;
  if (!aliases?.length) return undefined;
  if (isSelected && selectedEffort && selectedEffort !== 'default') {
    const effortId = `${bare}-${selectedEffort}`;
    if (aliases.includes(effortId) && usage.models[effortId]) return usage.models[effortId];
  }
  let picked: ModelStatus | undefined;
  let pickedPercent = -1;
  for (const alias of aliases) {
    const candidate = usage.models[alias];
    if (!candidate) continue;
    const used = candidate.quota?.depleted ? 100 : (candidate.quota?.usedPercent ?? -1);
    if (!picked || used > pickedPercent) {
      picked = candidate;
      pickedPercent = used;
    }
  }
  return picked;
}

const loadToneClass = { danger: 'text-danger', warning: 'text-warning', muted: 'text-fg-4' } as const;
/** The account row reads at the parameters' weight; a model row's tags sit a step quieter. */
const figureToneClass = { danger: 'text-danger', warning: 'text-warning', muted: 'text-fg-2' } as const;

/** A model's quota and load, as short figures after its name; nothing when the provider reported neither. */
function ModelStatusTags({ status }: { status?: ModelStatus }) {
  if (!status) return null;
  const tags = statusQuotaTags(status);
  return (
    <>
      {tags.map((tag, index) => (
        <Tip key={`${tag.text}:${index}`} label={tag.hint}><span className={cn('shrink-0 text-2xs tabular-nums', loadToneClass[tag.tone])}>{tag.text}</span></Tip>
      ))}
      {status.loadPercent !== undefined && (
        <Tip label={loadHint(status.loadPercent)}><span className={cn('shrink-0 text-2xs tabular-nums', loadToneClass[loadTone(status.loadPercent)])}>Load {status.loadPercent}%</span></Tip>
      )}
    </>
  );
}

/**
 * The pixel height a model list needs on a pointer device: 32px rows, a 24px heading for the first
 * group and 30px for each one after it, inside the list's 4px padding. Mirrors the classes below.
 */
function modelListHeight(models: Choice[], fallbackGroup?: string) {
  let height = 8;
  let group: string | undefined | null = null;
  let headings = 0;
  for (const model of models) {
    const next = model.group ?? fallbackGroup;
    if (next !== group) { if (next) { height += headings ? 30 : 24; headings += 1; } group = next; }
    height += 32;
  }
  return height;
}

/** Tallest the list grows before it scrolls. */
const MODEL_LIST_MAX = 256;

/** One provider in a provider→models menu: the profile and the choices it offers. */
export interface ModelProviderChoices {
  id: string;
  label: string;
  /** Composed choices (`profileId\0model`), the same ids the flat list uses. */
  models: Choice[];
  /** No catalog yet: the row says so instead of looking empty. */
  loading?: boolean;
  issue?: string;
  /**
   * The agent this provider runs under, when the column lists several agents (a new session).
   * Consecutive providers of one agent sit under its name; an agent with one provider is one row.
   */
  agent?: ProviderHeading & { /** Agents of another section (team members) follow the agents below a rule. */ section?: string };
  /**
   * Under a team member (`agent` is the member): the Agent this provider runs the member on. The
   * member's Agents then take a column of their own, and their providers the next.
   */
  via?: ProviderHeading;
  /** The provider an agent's column opens on when it is not the one in force (its saved default). */
  preferred?: boolean;
  /** The model choice id last remembered on this provider (`profileId\0model` or `\u0001…`). */
  rememberedModelId?: string;
}

export interface ProviderHeading { id: string; label: string; icon: ReactNode }

type PickerChoice = Choice & { icon?: ReactNode; alternate?: true };

/** Providers by the heading `of` files them under, in list order. */
function groupBy<H extends ProviderHeading>(providers: ModelProviderChoices[], of: (provider: ModelProviderChoices) => H | undefined) {
  const groups: Array<{ agent: H; providers: ModelProviderChoices[] }> = [];
  for (const provider of providers) {
    const heading = of(provider);
    if (!heading) continue;
    const group = groups.find((entry) => entry.agent.id === heading.id);
    if (group) group.providers.push(provider); else groups.push({ agent: heading, providers: [provider] });
  }
  return groups;
}
/** The agents of an agent column, in list order, each with its providers. */
const agentGroups = (providers: ModelProviderChoices[]) => groupBy(providers, (provider) => provider.agent);
/** A member's providers by the Agent each runs it on; none for an agent's own. */
const runnerGroups = (providers: ModelProviderChoices[]) => groupBy(providers, (provider) => provider.via);

/** What a model found by a search across the column is filed under: agent (or member and its Agent), then the provider where there are several. */
export function sourceTitle(provider: ModelProviderChoices, providers: ModelProviderChoices[]) {
  const agent = provider.agent;
  if (!agent) return provider.label;
  const via = provider.via;
  const siblings = providers.filter((other) => other.agent?.id === agent.id && other.via?.id === via?.id).length;
  return [agent.label, via?.label, siblings > 1 ? provider.label : undefined].filter(Boolean).join(' · ');
}

function revealInList(container: HTMLElement | null, item: HTMLElement | null, align: 'center' | 'nearest') {
  if (!container || !item) return;
  const top = item.offsetTop;
  const height = item.offsetHeight;
  const viewHeight = container.clientHeight;
  if (!viewHeight || !height) return;
  if (align === 'center') {
    const target = top - (viewHeight - height) / 2;
    container.scrollTop = Math.max(0, Math.min(target, container.scrollHeight - viewHeight));
    return;
  }
  const style = getComputedStyle(container);
  const padTop = Number.parseFloat(style.paddingTop) || 0;
  const padBottom = Number.parseFloat(style.paddingBottom) || 0;
  if (top - padTop < container.scrollTop) container.scrollTop = Math.max(0, top - padTop);
  else if (top + height + padBottom > container.scrollTop + viewHeight) {
    container.scrollTop = Math.min(top + height + padBottom - viewHeight, container.scrollHeight - viewHeight);
  }
}

/**
 * Runs inside the portalled popover content: Radix's Portal mounts its DOM after `open` renders,
 * so reading or scrolling the listboxes from `ModelPicker` itself runs before they exist.
 */
function PickerScrollSync({ listRef, agentsRef, runnersRef, providersRef, activeOptionId, revealKey, columnKey, layoutKey, hasCurrent, manual }: {
  listRef: RefObject<HTMLDivElement | null>;
  agentsRef: RefObject<HTMLDivElement | null>;
  runnersRef: RefObject<HTMLDivElement | null>;
  providersRef: RefObject<HTMLDivElement | null>;
  activeOptionId: string | undefined;
  revealKey: string;
  columnKey: string;
  layoutKey: string;
  hasCurrent: boolean;
  manual: boolean;
}) {
  const lastReveal = useRef<string | undefined>(undefined);
  const lastColumn = useRef<string | undefined>(undefined);
  const lastLayout = useRef<string | undefined>(undefined);
  const lastHadCurrent = useRef(false);
  useLayoutEffect(() => {
    const revealChanged = lastReveal.current !== revealKey;
    const loadedCurrent = !manual && hasCurrent && !lastHadCurrent.current;
    const layoutChanged = lastLayout.current !== layoutKey;
    lastReveal.current = revealKey;
    lastLayout.current = layoutKey;
    lastHadCurrent.current = hasCurrent;
    if (lastColumn.current !== columnKey || layoutChanged) {
      lastColumn.current = columnKey;
      revealInList(agentsRef.current, agentsRef.current?.querySelector<HTMLElement>('[data-preview="true"]') ?? agentsRef.current?.querySelector<HTMLElement>('[aria-selected="true"]') ?? null, 'nearest');
      revealInList(runnersRef.current, runnersRef.current?.querySelector<HTMLElement>('[data-preview="true"]') ?? null, 'nearest');
      revealInList(providersRef.current, providersRef.current?.querySelector<HTMLElement>('[aria-selected="true"], [data-preview="true"]') ?? null, 'nearest');
    }
    const item = activeOptionId ? document.getElementById(activeOptionId) : null;
    revealInList(listRef.current, item, revealChanged || loadedCurrent ? 'center' : 'nearest');
  }, [listRef, agentsRef, runnersRef, providersRef, activeOptionId, revealKey, columnKey, layoutKey, hasCurrent, manual]);
  return null;
}

export interface ModelPickerProps {
  models: Choice[];
  placeholder?: string;
  value?: string;
  params?: ModelParam[];
  onChange: (id: string) => void;
  onParamChange?: (id: string, value: string) => void;
  /** Active fallback/downgrade reported by the provider while keeping the user's configured selection. */
  modelFallback?: NativeModelFallback;
  disabled?: boolean;
  /** Shows a spinner in the trigger once the catalog has been arriving for a while; a quick read shows nothing. */
  loading?: boolean;
  /** A catalog read is in flight, also one behind a list already shown; holds the retry. */
  refreshing?: boolean;
  /** Why the last catalog read failed. */
  error?: string;
  /**
   * Reads the catalog again. An empty list without a diagnostic retries directly; a failure opens
   * the existing popover so its reason and retry remain readable on touch screens too.
   */
  onRetry?: () => void;
  side?: 'top' | 'bottom';
  /**
   * The menu's edge on its trigger's, so the list stays put as the trigger's tags change width:
   * `end` where the trigger closes a right-aligned row, `start` where it opens a left-aligned one.
   */
  align?: 'start' | 'end';
  className?: string;
  /** Show parameters below the trigger in a settings sheet, outside the model list. */
  inlineParams?: boolean;
  /** Account quota and per-model load for the provider currently in force. */
  usageTarget?: UsageTarget;
  /** Re-reads the catalog as the list opens; a failed read leaves the last known list in place. */
  refreshCatalog?: (signal: AbortSignal) => Promise<void> | void;
  /** Providers available when starting or continuing the conversation. */
  providers?: ModelProviderChoices[];
  activeProviderId?: string;
  /** The fixed provider of an existing conversation; shown in the menu without offering a switch. */
  providerLabel?: string;
  /** Privacy consequence when moving an existing conversation to another provider. */
  providerSwitchNote?: string;
  /** A provider other than the one in force was brought up in the column, so its list can be read. */
  onPreviewProvider?: (id: string) => void;
  /**
   * When present, clicking an available agent or provider immediately switches to it (and its
   * remembered model) while keeping the menu open; omitted in live-session menus that must confirm
   * a model before migrating the conversation.
   */
  onSelectProvider?: (id: string) => void;
  /** Before the model's name in the trigger: the agent's mark when the menu also picks the agent. */
  leading?: ReactNode;
  /** Shown at the top of the popover when agents and models are read from a linked server. */
  sourceLabel?: string;
  /** The model's name in the trigger, where the trigger is set larger than the composer's (a council seat). */
  labelClassName?: string;
  /** A composer's button: the parameters the reader chose to see (外观 › 会话) follow the name. */
  paramsInTrigger?: boolean;
  /** Opened by its host rather than its trigger (a mention written in the draft); `onOpenChange` hears every change. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** What the trigger names instead of the model, when it runs under a member. */
  selectionLabel?: string;
  /** Secondary source name when a model can be selected from several providers. */
  selectionDetail?: string;
  /** Choices that close the menu. Listed below agents when present, otherwise above models. */
  alternateChoices?: {
    label: string;
    options: Array<Choice & { icon?: ReactNode }>;
    value?: string;
    onChange: (id: string) => void;
  };
}

interface PresentedIssue {
  title: string;
  hint?: string;
  detail?: string;
}

/** Host-only data. A sandboxed picker has a supplied catalog and no account or session access. */
interface PickerHost {
  usage?: NativeBackendUsage;
  usageLoading: boolean;
  reloadUsage: (refresh?: boolean) => void;
  waited: boolean;
  failure?: string;
  failureHint?: string;
  failureDetail?: string;
  presentIssue?: (issue: string) => PresentedIssue;
  fallback: (model: string, original?: string) => string;
  shows: (key: 'composerEffort' | 'composerFast' | 'composerMax' | 'composerContextWindow') => boolean;
  empty: string;
  reload: string;
  retry: string;
  searchMembers: string;
  members: string;
  noMatches: string;
  chooseMember: string;
  multiplierLabel: string;
  supplementalBalance: string;
}

export function ModelPickerView({ labelText, host, models, value, params = [], onChange, onParamChange, disabled, side = 'top', align = 'start', placeholder, className, inlineParams = false, usageTarget, refreshCatalog, providers, activeProviderId, providerLabel, providerSwitchNote, onPreviewProvider, onSelectProvider, leading, sourceLabel, labelClassName, paramsInTrigger = false, loading = false, refreshing = false, error, onRetry, open: openProp, onOpenChange, alternateChoices, selectionLabel, selectionDetail, modelFallback }: ModelPickerProps & { labelText: string; host?: PickerHost }) {
  const multiplierLabel = host?.multiplierLabel ?? 'Cost multiplier';
  const shownPlaceholder = placeholder ?? labelText;
  const { usage, usageLoading, reloadUsage, waited, failure, failureHint, failureDetail, presentIssue } = host ?? {};
  const [openState, setOpenState] = useState(false);
  const controlled = openProp !== undefined;
  const open = controlled ? openProp : openState;
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const setOpen = useCallback((next: boolean) => { if (!controlled) setOpenState(next); onOpenChangeRef.current?.(next); }, [controlled]);
  const supplement = useAccountUsageSummary(usage, usageTarget, () => setOpen(false));
  const [openCycle, setOpenCycle] = useState(0);
  const [query, setQuery] = useState('');
  const isMobile = useMediaQuery(MOBILE_LAYOUT_QUERY);
  const contentRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const agentsRef = useRef<HTMLDivElement>(null);
  const runnersRef = useRef<HTMLDivElement>(null);
  const providersRef = useRef<HTMLDivElement>(null);
  const usageFigures = usage?.account ? accountFigures(usage.account) : [];
  const refreshCatalogRef = useRef(refreshCatalog);
  // Opening a failed catalog reveals its diagnostic; retry is an explicit action inside it.
  refreshCatalogRef.current = error?.trim() ? undefined : refreshCatalog;
  // A provider column needs the width of a pointer device's popover; a phone sheet keeps the one
  // grouped list, whose headings already say which provider each run of models came from.
  const picksAgent = !isMobile && providers !== undefined && onSelectProvider !== undefined;
  const currentProvider = providers?.find((provider) => provider.id === activeProviderId);
  const providerCount = providers?.length ?? 0;
  const providerColumn = !isMobile && (providerCount > 1 || (picksAgent && providerCount > 0));
  const agentColumn = providerColumn && Boolean(providers?.some((provider) => provider.agent));
  const groups = useMemo(() => agentColumn && providers ? agentGroups(providers) : [], [agentColumn, providers]);
  /** A member's Agents, by member; empty for an agent. */
  const runners = useMemo(() => new Map(groups.map((group) => [group.agent.id, runnerGroups(group.providers)])), [groups]);
  /**
   * Agents in one column, the previewed agent's providers in a second, its models in the third. A
   * member's Agents take the second column, and their providers a third where any has several.
   */
  const providerTier = groups.some((group) => runners.get(group.agent.id)!.length > 0 || group.providers.length > 1);
  const runnerTier = [...runners.values()].some((list) => list.some((runner) => runner.providers.length > 1));
  const [previewProviderId, setPreviewProviderId] = useState(activeProviderId);
  const previewProvider = providers?.find((provider) => provider.id === previewProviderId) ?? providers?.[0];
  // Among several agents nothing is ticked until one is chosen.
  const activeProvider = currentProvider ?? (picksAgent || agentColumn ? undefined : providers?.[0]);
  /** Whether the listed provider is the one in force; parameters and quota only describe that one. */
  const previewIsActive = picksAgent && !activeProvider ? false : !providerColumn || previewProvider?.id === activeProvider?.id;
  const selectableModels = providerColumn ? previewProvider?.models : picksAgent && !activeProvider ? undefined : models;
  const alternateOptions = alternateChoices?.options;
  const alternateLabel = alternateChoices?.label;
  const alternateValue = alternateChoices?.value;
  const agentRows = useMemo(() => agentColumn && alternateOptions?.length
    ? [...groups, ...alternateOptions.map(option => ({ agent: { ...option, section: 'members' } }))]
    : groups, [agentColumn, groups, alternateOptions]);
  /*
   * Beside the providers the list is as tall as the longest provider's needs (or the provider
   * column's), so moving between providers never resizes it; a short provider leaves room only
   * when another one needs it. A loading or empty provider shows a one-line note in the same space.
   */
  const providerListHeight = useMemo(() => {
    if (!providerColumn || !providers) return 0;
    // Each column scrolls on its own; the list is as tall as the tallest of them needs.
    const rowsOf = (count: number) => 8 + count * 34 - 2;
    const rules = agentRows.filter((row, index) => index > 0 && row.agent.section !== agentRows[index - 1]!.agent.section).length * 9;
    const column = agentColumn ? Math.max(rowsOf(agentRows.length) + rules, ...groups.map((group) => {
      const own = runners.get(group.agent.id)!;
      if (!own.length) return providerTier ? rowsOf(group.providers.length) : 0;
      return Math.max(rowsOf(own.length), ...own.map((runner) => runnerTier ? rowsOf(runner.providers.length) : 0));
    })) : rowsOf(providers.length);
    // Another agent's list still on its way may be long; the height is held once the menu opens, so it is allowed for.
    const lists = providers.map((provider) => provider.models.length ? modelListHeight(provider.models, providerLabel) : agentColumn && !provider.issue ? MODEL_LIST_MAX : provider.issue ? 120 : 72);
    const alternateHeight = !agentColumn && alternateOptions?.length ? modelListHeight(alternateOptions, alternateLabel) : 0;
    return Math.min(MODEL_LIST_MAX, Math.max(column, Math.max(...lists) + alternateHeight));
  }, [providerColumn, providers, providerLabel, agentColumn, agentRows, groups, runners, providerTier, runnerTier, alternateOptions, alternateLabel]);
  // Catalog and quota reads start together on open; only quota polls while the list stays open.
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void refreshCatalogRef.current?.(controller.signal);
    return () => controller.abort();
  }, [open, usageTarget?.serverId, usageTarget?.backendId, usageTarget?.profileId, usageTarget?.sessionId]);
  useEffect(() => { if (open) reloadUsage?.(); }, [open, reloadUsage]);
  useVisibleInterval(() => reloadUsage?.(), 30_000, open && Boolean(usageTarget));
  /** What every opening starts from: no search, the provider in force, the highlight on the current model. */
  const startOpen = () => { setQuery(''); setPreviewProviderId(activeProviderId); setOpenCycle((cycle) => cycle + 1); };
  // A host that opens the menu itself starts it the same way.
  const openedByHost = controlled && openProp;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (openedByHost) startOpen(); }, [openedByHost]);
  // Opening the list, or switching provider for real, starts on the provider in force.
  useEffect(() => {
    if (open) setPreviewProviderId(activeProviderId);
  }, [open, activeProviderId]);
  const current = models.find((model) => model.id === value);
  const currentAlternate = alternateOptions?.find((option) => option.id === alternateValue);
  const label = currentAlternate?.label ?? selectionLabel ?? current?.label ?? (value || shownPlaceholder);
  const fallbackActualLabel = modelFallback
    ? (models.find((model) => bareModelId(model.id, activeProviderId) === modelFallback.model)?.label ?? displayModelLabel(modelFallback.model))
    : undefined;
  const fallbackOriginalLabel = modelFallback?.originalModel
    ? (models.find((model) => bareModelId(model.id, activeProviderId) === modelFallback.originalModel)?.label ?? displayModelLabel(modelFallback.originalModel))
    : undefined;
  const fallbackSummary = fallbackActualLabel ? host?.fallback(fallbackActualLabel, fallbackOriginalLabel) : undefined;
  const triggerLabel = fallbackActualLabel ?? label;
  const triggerDetail = currentAlternate?.description ?? selectionDetail;
  // Stays the retry while that retry runs, so the focused trigger is not disabled out from under it.
  // The Agent menu always opens so even an empty list can be rechecked.
  const retryOnly = !models.length && !failure && Boolean(onRetry) && !picksAgent && !agentColumn && !alternateOptions?.length;
  const retryHeld = retryOnly && (loading || refreshing);
  const retryTitle = retryOnly && !loading ? failure ?? host?.empty : undefined;
  const tags = selectionTags(params);
  const paramTags = [tags.effort, tags.fast && 'Fast', tags.max && 'MAX', tags.context].filter((tag): tag is string => Boolean(tag));
  const summaryTip = paramTags.length || triggerDetail ? [triggerLabel, triggerDetail, ...paramTags].filter(Boolean).join(' · ') : undefined;
  const shows = host?.shows ?? (() => true);
  const triggerTags = paramsInTrigger && !inlineParams
    ? [shows('composerEffort') && tags.effort, shows('composerFast') && tags.fast && 'Fast', shows('composerMax') && tags.max && 'MAX', shows('composerContextWindow') && tags.context].filter((tag): tag is string => Boolean(tag))
    : [];
  const alternateSummary = alternateValue ? [label, currentAlternate?.description].filter(Boolean).join(' · ') : undefined;
  const fallbackTip = fallbackSummary ? [fallbackSummary, ...paramTags].join(' · ') : undefined;
  const triggerTip = retryTitle ?? failure ?? fallbackTip ?? alternateSummary ?? summaryTip;
  const selectedEffort = params.find((param) => paramKind(param) === 'effort')?.value;
  const sorted = useMemo(() => [...params].sort((a, b) => kindOrder[paramKind(a)] - kindOrder[paramKind(b)]), [params]);
  const filtered = useMemo((): PickerChoice[] => {
    const needle = query.trim().toLowerCase();
    // The agent column already shows the members. Also include them in search results.
    const alternatives = alternateOptions?.filter((option) => {
      if (agentColumn) return Boolean(needle) && option.label.toLowerCase().includes(needle);
      return !needle || `${option.label} ${option.id} ${option.description ?? ''}`.toLowerCase().includes(needle);
    })
      .map((option): PickerChoice => ({ ...option, alternate: true, group: alternateLabel })) ?? [];
    // Search all loaded providers, including those the current conversation can move to.
    let matchingModels = selectableModels ?? [];
    if (needle) {
      const matches = (model: Choice) => `${model.label} ${model.id}`.toLowerCase().includes(needle);
      matchingModels = providerColumn && providers
        ? providers.flatMap((provider) => provider.models.filter(matches).map((model) => ({ ...model, group: sourceTitle(provider, providers) })))
        : matchingModels.filter(matches);
    }
    return alternatives.length ? [...alternatives, ...matchingModels] : matchingModels;
  }, [selectableModels, query, providerColumn, agentColumn, providers, alternateOptions, alternateLabel]);
  /** Runs of one provider, in list order, so each heading can name its group for a screen reader. */
  const sections = useMemo(() => {
    const runs: Array<{ group?: string; start: number; models: PickerChoice[] }> = [];
    // Beside the columns the list is one provider's, which the column already names; only a search across them is filed by group.
    const headed = !providerColumn || Boolean(query.trim());
    filtered.forEach((model, index) => {
      const group = headed || model.alternate ? model.group ?? providerLabel : undefined;
      const last = runs.at(-1);
      if (last && last.group === group && last.models[0]?.alternate === model.alternate) last.models.push(model);
      else runs.push({ group, start: index, models: [model] });
    });
    return runs;
  }, [filtered, providerLabel, providerColumn, query]);
  /*
   * The search field keeps focus while ↑/↓ move the active row and Enter picks it — the combobox the
   * composer's own `/` and `@` menus use (`aria-activedescendant`). A fresh list starts on the current
   * model, a search on its first match.
   */
  const listId = useId();
  const optionId = (index: number) => `${listId}-option-${index}`;
  const activeTargetId = previewIsActive ? value : previewProvider?.rememberedModelId;
  const currentIndex = useMemo(
    () => (query.trim() || (!activeTargetId && !alternateValue) ? -1 : filtered.findIndex((model) => model.id === (model.alternate ? alternateValue : activeTargetId))),
    [filtered, query, activeTargetId, alternateValue],
  );
  // Only an opening, a provider switch or a new search moves highlight back to the default slot;
  // a catalog or usage re-render under the reader's arrow keys or pointer must leave it alone.
  const highlightKey = `${openCycle}|${previewProvider?.id ?? ''}|${query}`;
  const [highlightState, setHighlightState] = useState<{ key: string; index: number }>({ key: '', index: -1 });
  const manualHighlight = highlightState.key === highlightKey;
  const highlight = manualHighlight ? highlightState.index : Math.max(0, currentIndex);
  const active = Math.min(highlight, Math.max(0, filtered.length - 1));
  const setHighlight = (index: number) => setHighlightState({ key: highlightKey, index });
  const choose = (model: PickerChoice) => {
    if (model.alternate) {
      if (model.id !== alternateValue) alternateChoices?.onChange(model.id);
      setOpen(false);
      return;
    }
    // Reopening the current model to adjust effort must not reset its other parameters.
    if (model.id !== value) onChange(model.id);
    if (inlineParams || !onParamChange) setOpen(false); else setQuery('');
  };

  const paramRows = onParamChange ? sorted.map((param) => <ParamControl key={param.id} param={param} disabled={disabled} mobile={isMobile} onChange={(next) => onParamChange(param.id, next)} />) : [];
  const controls = inlineParams && paramRows.length > 0 ? <div className="flex shrink-0 flex-col gap-3">{paramRows}</div> : null;
  /*
   * The account's quota sits under the parameters: it describes the provider in force as they do.
   * "All models" is what a model's own quota tag cannot say — every model draws on these windows,
   * and a tagged model on its own cap besides. Metered windows stack one per row with remaining
   * share and reset time visible. Background updates keep the previous figures in place.
   */
  const windowFigures = usageFigures.filter((figure) => figure.kind === 'window');
  const fallbackFigures = usageFigures.filter((figure) => figure.kind !== 'window');
  const creditFigure = usageFigures.find((figure) => figure.kind === 'credit');
  const limitFigure = usageFigures.find((figure) => figure.kind === 'limit');
  const accountRow = usageFigures.length > 0 ? (
    windowFigures.length > 0 ? (
      <div className="flex flex-col gap-1.5">
        <div className="flex min-h-5 items-center gap-3">
          <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
            <span className="truncate text-xs font-medium text-fg-2">Quota left</span>
            <span className="truncate text-2xs text-fg-3">All models</span>
          </span>
          {limitFigure && <span className="shrink-0 text-xs font-medium text-danger">{limitFigure.value}</span>}
        </div>
        <div className="flex flex-col gap-1">
          {windowFigures.map((figure, index) => (
            <Tip key={`${figure.name ?? ''}:${index}`} label={figure.hint} side="top">
              <div className="flex min-h-5 items-baseline justify-between gap-3 text-xs tabular-nums">
                <span className="flex min-w-0 flex-col text-fg-3">
                  <span className="truncate">{figure.name}</span>
                  {figure.amount && <span className="break-words text-2xs">{figure.amount}</span>}
                </span>
                <span className="flex shrink-0 items-baseline gap-2.5">
                  {figure.reset && <span className="text-2xs text-fg-4">{figure.reset}</span>}
                  <span className={cn('min-w-9 text-right font-medium', figureToneClass[figure.tone])}>{figure.value}</span>
                </span>
              </div>
            </Tip>
          ))}
          {creditFigure && (
            <div className="flex min-h-5 items-baseline justify-between gap-3 text-xs tabular-nums">
              <span className="text-fg-3">{host?.supplementalBalance ?? 'Supplemental balance'}</span>
              <span className="min-w-0 break-words text-right font-medium text-fg-2">{creditFigure.value}</span>
            </div>
          )}
        </div>
      </div>
    ) : (
      <div className="flex min-h-6 items-center gap-3">
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-xs font-medium text-fg-2">Quota left</span>
          <span className="truncate text-2xs text-fg-3">All models</span>
        </span>
        <span className="flex shrink-0 items-center gap-2.5 text-xs tabular-nums">
          {fallbackFigures.map((figure, index) => (
            <span key={`${figure.kind}:${index}`} className={cn('font-medium', figureToneClass[figure.tone])}>{figure.value}</span>
          ))}
        </span>
      </div>
    )
  ) : null;
  const settingsRows = previewIsActive && !inlineParams ? paramRows : [];
  const searchLabel = alternateChoices ? host?.searchMembers : host ? 'Search models' : labelText;

  const searchHeader = (
    <div className="flex h-11 shrink-0 items-center gap-2 edge-b px-3 md:h-9">
      <IconSearch className="size-3.5 shrink-0 text-fg-4" />
      <input
        ref={searchRef}
        autoFocus={!isMobile && window.matchMedia('(hover: hover)').matches}
        className="h-full min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-fg-4"
        aria-label={searchLabel}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded
        aria-controls={listId}
        aria-describedby={providerSwitchNote ? `${listId}-provider-note` : undefined}
        aria-activedescendant={filtered.length ? optionId(active) : undefined}
        placeholder={searchLabel}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (isComposingKey(event.nativeEvent) || !filtered.length) return;
          const count = filtered.length;
          if (event.key === 'ArrowDown') { event.preventDefault(); setHighlight((active + 1) % count); }
          else if (event.key === 'ArrowUp') { event.preventDefault(); setHighlight((active - 1 + count) % count); }
          else if (event.key === 'Enter' && !disabled) { event.preventDefault(); choose(filtered[active]!); }
        }}
      />
    </div>
  );

  const modelList = (
    // Beside the providers the list starts at the height every provider fits in, then takes up
    // whatever the locked popover leaves it (see `lockedHeight`).
    <div ref={listRef} id={listId} role="listbox" aria-label={alternateChoices ? host?.members : 'Models'} style={providerColumn ? { flexBasis: providerListHeight } : undefined} className={cn('relative min-h-0 overflow-y-auto overscroll-contain p-1', providerColumn ? 'shrink grow' : 'max-h-64')}>
      {/* Sections come from the *rendered* rows, so a search that filters a group down to
          nothing never leaves its heading behind. */}
      {sections.map((section) => (
        <div key={`${section.start}:${section.group ?? ''}`} role={section.group ? 'group' : undefined} aria-label={section.group}
          className={cn(!section.models[0]?.alternate && filtered[section.start - 1]?.alternate && 'mt-1 edge-t pt-1')}>
          {section.group && <Tip label={section.group}><div aria-hidden className={cn('truncate px-2 pb-1 text-xs font-medium text-fg-3', section.start ? 'pt-2.5' : 'pt-1')}>{section.group}</div></Tip>}
          {section.models.map((model, offset) => {
            const index = section.start + offset;
            const selected = model.id === (model.alternate ? alternateValue : value);
            const status = !model.alternate && previewIsActive ? modelUsageStatus(usage, model, activeProviderId, selectedEffort, selected) : undefined;
            const multiplier = model.alternate ? undefined : formatCostMultiplier(status?.costMultiplier ?? model.costMultiplier);
            return (
              <button
                key={model.id}
                id={optionId(index)}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={selected}
                onPointerMove={() => setHighlight(index)}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => choose(model)}
                disabled={disabled}
                className={cn('flex min-h-11 w-full items-center gap-2 rounded-menu-item px-2 text-left text-sm transition-colors disabled:opacity-50 md:h-8 md:min-h-0', index === active && 'bg-hover', selected ? 'text-fg' : 'text-fg-2')}
              >
                {model.icon}
                <span className="min-w-0 flex-1 truncate">{model.label}</span>
                {model.alternate && model.description && <span className="max-w-28 truncate text-2xs text-fg-3">{model.description}</span>}
                <ModelStatusTags status={status} />
                {multiplier && <Tip label={multiplierLabel}><span className="max-w-20 shrink-0 truncate text-2xs tabular-nums text-fg-3">{multiplier}</span></Tip>}
                {selected && <IconCheck className="size-3.5 shrink-0 text-fg-2" />}
              </button>
            );
          })}
        </div>
      ))}
      {/* Another agent that lists nothing offers only its default model; why it lists nothing stays readable under it. */}
      {agentColumn && !previewIsActive && !query.trim() && filtered.length > 0 && previewProvider?.issue && (() => {
        const note = presentIssue?.(previewProvider.issue) ?? { title: previewProvider.issue };
        return (
          <Tip label={note.detail ? <span className="block max-h-60 overflow-y-auto whitespace-pre-wrap break-words font-mono text-2xs">{note.detail}</span> : undefined} side="top" disabled={!note.detail}>
            <div role="note" className="px-2 pb-1 pt-2 text-xs leading-relaxed text-fg-3 [overflow-wrap:anywhere]">
              <span>{note.title}</span>
              {note.hint && <span className="mt-0.5 block text-2xs text-fg-4">{note.hint}</span>}
            </div>
          </Tip>
        );
      })()}
      {!filtered.length && (() => {
        const rawIssue = !query.trim() && providerColumn && !previewProvider?.loading ? previewProvider?.issue : undefined;
        const issueCard = rawIssue
          ? (() => {
              const presented = presentIssue?.(rawIssue) ?? { title: rawIssue };
              return previewIsActive && failure
                ? { title: failure, hint: failureHint ?? presented.hint, detail: failureDetail ?? presented.detail }
                : presented;
            })()
          : !query.trim() && providerColumn && !previewProvider?.loading && previewIsActive && failure
            ? { title: failure, hint: failureHint, detail: failureDetail }
            : undefined;
        if (issueCard) {
          return (
            <div className="flex flex-col items-start gap-2.5 px-2.5 py-3 text-left">
              <div className="flex w-full items-start gap-2 rounded-control bg-danger/10 px-3 py-2.5">
                <IconTriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0 text-danger" />
                <Tip label={issueCard.detail ? <span className="block max-h-60 overflow-y-auto whitespace-pre-wrap break-words font-mono text-2xs">{issueCard.detail}</span> : undefined} side="top" disabled={!issueCard.detail}>
                  <div className="min-w-0 flex-1">
                    <div className="line-clamp-3 text-xs font-medium leading-snug text-fg [overflow-wrap:anywhere]">{issueCard.title}</div>
                    {issueCard.hint && <p className="mt-1 text-2xs leading-relaxed text-fg-3 [overflow-wrap:anywhere]">{issueCard.hint}</p>}
                  </div>
                </Tip>
              </div>
              {previewIsActive && onRetry && (
                <Button size="xs" variant="secondary" disabled={loading || refreshing} onClick={onRetry}>
                  <IconRotateCw aria-hidden className="size-3" />
                  {host?.retry}
                </Button>
              )}
            </div>
          );
        }
        return (
          <div className="px-2 py-6 text-center text-sm text-fg-3">
            {query.trim() ? alternateChoices ? host?.noMatches : 'No matching models'
              : providerColumn && previewProvider?.loading ? 'Loading…'
                : 'No models available'}
          </div>
        );
      })()}
    </div>
  );

  // Looking around another provider stays a preview unless `onSelectProvider` opts into instant
  // switching (used by new-session pickers where each provider's last model is remembered).
  const preview = (provider: ModelProviderChoices) => {
    setPreviewProviderId(provider.id);
    setQuery('');
    setHighlightState({ key: '', index: -1 });
    if (provider.id !== activeProvider?.id) onPreviewProvider?.(provider.id);
    searchRef.current?.focus({ preventScroll: true });
  };
  const columnClass = 'relative flex shrink-0 flex-col gap-0.5 overflow-y-auto overscroll-contain edge-r p-1 [contain:size]';
  const rowClass = (shown: boolean, muted?: boolean) => cn('flex min-h-11 w-full shrink-0 items-center gap-2 rounded-menu-item px-2 text-left text-sm transition-colors md:h-8 md:min-h-0 [&_svg]:shrink-0', shown ? 'bg-hover text-fg' : 'text-fg-2', muted && !shown && 'text-fg-4');
  const unusable = (provider: ModelProviderChoices) => Boolean(provider.issue) && !provider.models.length;
  const selectProvider = (provider: ModelProviderChoices) => {
    preview(provider);
    if (onSelectProvider && provider.id !== activeProvider?.id && !unusable(provider)) onSelectProvider(provider.id);
  };
  const previewGroup = groups.find((group) => group.agent.id === previewProvider?.agent?.id);
  const activeAgentId = activeProvider?.agent?.id;
  const previewRunners = previewGroup ? runners.get(previewGroup.agent.id)! : [];
  const previewRunner = previewRunners.find((runner) => runner.agent.id === previewProvider?.via?.id);
  /** An agent (or a member's Agent) opens on the provider in force, else its saved default, else its first. */
  const openOn = (list: ModelProviderChoices[]) => {
    const inForce = list.find((provider) => provider.id === activeProvider?.id);
    if (inForce) { preview(inForce); return; }
    const target = list.find((provider) => provider.preferred && !unusable(provider))
      ?? list.find((provider) => !unusable(provider))
      ?? list.find((provider) => provider.preferred)
      ?? list[0]!;
    selectProvider(target);
  };
  const providerRow = (provider: ModelProviderChoices) => (
    <button
      key={provider.id}
      type="button"
      role="option"
      aria-selected={provider.id === activeProvider?.id}
      data-preview={provider.id === previewProvider?.id || undefined}
      onClick={() => selectProvider(provider)}
      className={rowClass(provider.id === previewProvider?.id, unusable(provider))}
    >
      <span className="min-w-0 flex-1 truncate">{provider.label}</span>
      {provider.id === activeProvider?.id && <IconCheck className="size-3.5 shrink-0 text-fg-2" />}
    </button>
  );
  const providerList = !providerColumn ? null : agentColumn ? (
    <>
      <div ref={agentsRef} role="listbox" aria-label="Agents" className={cn(columnClass, 'w-44')}>
        {agentRows.map((row, index) => {
          const { agent } = row;
          const direct = !('providers' in row);
          const selected = agent.id === (direct ? alternateValue : activeAgentId);
          const shown = direct ? selected : agent.id === previewGroup?.agent.id;
          return (
            <Fragment key={`${agent.section ?? ''}:${agent.id}`}>
              {index > 0 && agent.section !== agentRows[index - 1]!.agent.section && <div aria-hidden className="-mx-1 my-1 h-px shrink-0 bg-line" />}
              <button
                type="button"
                role="option"
                aria-selected={selected}
                data-preview={shown || undefined}
                onClick={() => direct ? choose({ ...agent, alternate: true }) : openOn(row.providers)}
                className={cn(rowClass(shown, !direct && row.providers.every(unusable)), 'focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus', direct && 'hover:bg-hover hover:text-fg')}
              >
                {agent.icon}
                <span className="min-w-0 flex-1 truncate">{agent.label}</span>
                {selected && <IconCheck className="size-3.5 shrink-0 text-fg-2" />}
              </button>
            </Fragment>
          );
        })}
      </div>
      {providerTier && previewRunners.length > 0 && (
        <div ref={runnersRef} role="listbox" aria-label="Agents" className={cn(columnClass, 'w-40')}>
          {previewRunners.map((runner) => {
            const inForce = runner.providers.some((provider) => provider.id === activeProvider?.id);
            return (
              <button
                key={runner.agent.id}
                type="button"
                role="option"
                aria-selected={inForce}
                data-preview={runner.agent.id === previewRunner?.agent.id || undefined}
                onClick={() => openOn(runner.providers)}
                className={rowClass(runner.agent.id === previewRunner?.agent.id, runner.providers.every(unusable))}
              >
                {runner.agent.icon}
                <span className="min-w-0 flex-1 truncate">{runner.agent.label}</span>
                {inForce && <IconCheck className="size-3.5 shrink-0 text-fg-2" />}
              </button>
            );
          })}
        </div>
      )}
      {runnerTier && previewRunner && (
        <div ref={providersRef} role="listbox" aria-label="Providers" className={cn(columnClass, 'w-40')}>
          {previewRunner.providers.map(providerRow)}
        </div>
      )}
      {providerTier && !previewRunners.length && (
        <div ref={providersRef} role="listbox" aria-label="Providers" className={cn(columnClass, 'w-40')}>
          {previewGroup?.providers.map(providerRow)}
        </div>
      )}
    </>
  ) : (
    <div ref={providersRef} role="listbox" aria-label="Providers" className={cn(columnClass, 'w-32')}>
      {providers!.map((provider) => (
        <button
          key={provider.id}
          type="button"
          role="option"
          aria-selected={provider.id === activeProvider?.id}
          data-preview={provider.id === previewProvider?.id || undefined}
          onClick={() => selectProvider(provider)}
          className={rowClass(provider.id === previewProvider?.id)}
        >
          <span className="min-w-0 flex-1 truncate">{provider.label}</span>
          {provider.id === activeProvider?.id && <IconCheck className="size-3.5 shrink-0 text-fg-2" />}
        </button>
      ))}
    </div>
  );

  /*
   * The popover opens above its trigger, so any change in its height moves its top edge — and the
   * provider row under the pointer with it. Its height is read once it opens and held until it
   * closes: previewing another provider (which hides the parameters and the quota row) or a
   * parameter that adds a row only resizes the model list inside it. When opening below (`side ===
   * 'bottom'`), `minHeight` holds the floor across provider previews while still letting async
   * parameters and quota expand the popover down to `max-h` instead of squeezing the lists.
   */
  const [lockedHeight, setLockedHeight] = useState<number>();
  const showQuota = previewIsActive && Boolean(accountRow || supplement);
  const footerCount = settingsRows.length + (showQuota ? Number(Boolean(accountRow)) + windowFigures.length + Number(Boolean(supplement)) : 0);
  useEffect(() => {
    if (!open || !providerColumn) { setLockedHeight(undefined); return; }
    if (side === 'top' && (loading || (usageLoading && !usage))) return;
    // The portal mounts its content a render after `open`, so the content is read on the next
    // frame, found through the list it holds; the frame painted before it is the same height.
    const frame = requestAnimationFrame(() => {
      const height = document.getElementById(listId)?.closest<HTMLElement>('.ui-popover-content')?.offsetHeight;
      if (height) setLockedHeight((previous) => (previewIsActive ? Math.max(previous ?? 0, height) : previous ?? height));
    });
    return () => cancelAnimationFrame(frame);
  }, [open, providerColumn, listId, side, loading, usageLoading, usage, previewIsActive, footerCount]);

  const fallbackBanner = modelFallback && previewIsActive && fallbackSummary ? (
    <div role="status" className={cn('flex shrink-0 items-start gap-2 bg-warning/10 px-3 py-2 text-xs text-fg-2', inlineParams ? 'rounded-container' : 'edge-b')}>
      <IconTriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />
      <div className="min-w-0 flex-1">
        <div className="font-medium text-fg">{fallbackSummary}</div>
        {modelFallback.reason && (
          inlineParams
            ? <p className="mt-0.5 break-words text-2xs leading-relaxed text-fg-3">{modelFallback.reason}</p>
            : <Tip label={<span className="block max-h-60 overflow-y-auto whitespace-pre-wrap break-words">{modelFallback.reason}</span>} side="top">
                <p className="mt-0.5 line-clamp-2 text-2xs leading-snug text-fg-3">{modelFallback.reason}</p>
              </Tip>
        )}
      </div>
    </div>
  ) : null;
  const hasFallbackSpace = Boolean(!inlineParams && modelFallback);
  const showTopFailure = Boolean(failure && previewIsActive && (!providerColumn || Boolean(selectableModels?.length) || Boolean(query.trim())));

  // On mobile the sheet needs its own scroll lock; on desktop let Popover inherit modal state when inside a Dialog.
  const picker = (
    <Popover modal={isMobile || undefined} open={open} onOpenChange={(next) => { if (next) startOpen(); setOpen(next); }}>
      <Tip label={triggerTip} side="top" disabled={inlineParams || open || !triggerTip}>
        <PopoverTrigger
          data-model-picker
          aria-label={retryOnly ? host?.reload : alternateChoices ? host?.chooseMember : labelText}
          aria-description={retryTitle ?? failure ?? fallbackTip ?? alternateSummary ?? (paramTags.length ? paramTags.join(' · ') : undefined)}
          aria-busy={loading || undefined}
          disabled={disabled || (!models.length && !retryOnly && !failure && !picksAgent && !agentColumn && !providers?.length && !alternateOptions?.length)}
          // With nothing to list the trigger opens no popup.
          {...(retryOnly ? { 'aria-haspopup': undefined, 'aria-expanded': undefined, 'aria-controls': undefined, 'aria-disabled': retryHeld || undefined } : {})}
          // Radix skips its toggle for a prevented click, so an empty list is read again instead of opened.
          onClick={retryOnly ? (event) => { event.preventDefault(); if (!retryHeld) onRetry?.(); } : undefined}
          className={cn('group/model inline-flex h-7 min-w-0 items-center gap-1.5 rounded-full px-2.5 text-sm text-fg-3 outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50 disabled:hover:bg-transparent data-[state=open]:bg-hover data-[state=open]:text-fg', inlineParams && mobilePickerTriggerClass, !models.length && failure && 'text-danger hover:text-danger', modelFallback && 'text-warning hover:text-warning data-[state=open]:text-warning', retryHeld && 'opacity-60 hover:bg-transparent', className)}
        >
          {currentAlternate?.icon ?? leading}
          <span className={cn('max-w-32 truncate sm:max-w-44', inlineParams && 'min-w-0 flex-1 max-w-none text-left sm:max-w-none', labelClassName)}>
            {triggerLabel}
            {triggerDetail && <span className="ml-1.5 text-xs text-fg-3">· {triggerDetail}</span>}
          </span>
          {triggerTags.length > 0 && <span className="shrink-0 text-xs text-fg-3">· {triggerTags.join(' · ')}</span>}
          {modelFallback && <IconTriangleAlert aria-hidden className="size-3.5 shrink-0 text-warning" />}
          {!modelFallback && failure && <StatusDot tone="warning" />}
          {loading ? waited && <Spinner className="size-3 shrink-0 text-fg-4" /> : retryOnly ? <IconRotateCw aria-hidden className="size-3 shrink-0" /> : null}
        </PopoverTrigger>
      </Tip>
      <PopoverContent
        ref={contentRef}
        tabIndex={-1}
        side={side}
        align={align}
        // Opening rightwards from the agent's mark, the agent column's marks sit under it: the
        // trigger insets its mark 10px, the column's rows 12 (4 of list padding, 8 of row).
        alignOffset={agentColumn && align === 'start' ? -2 : 0}
        onOpenAutoFocus={(event) => {
          if (!isMobile) return;
          event.preventDefault();
          contentRef.current?.focus({ preventScroll: true });
        }}
        style={lockedHeight ? (side === 'bottom' ? { minHeight: `min(${lockedHeight}px, ${hasFallbackSpace ? '78dvh' : '64dvh'}, var(--radix-popover-content-available-height, ${hasFallbackSpace ? '78dvh' : '64dvh'}))` } : { height: `min(${lockedHeight}px, var(--radix-popover-content-available-height, ${lockedHeight}px))` }) : undefined}
        className={cn('flex flex-col', hasFallbackSpace ? 'max-h-[min(78dvh,500px,var(--radix-popover-content-available-height,500px))]' : 'max-h-[min(64dvh,420px,var(--radix-popover-content-available-height,420px))]', agentColumn ? runnerTier && previewRunners.length ? 'w-[min(820px,calc(100vw-24px))]' : providerTier ? 'w-[min(660px,calc(100vw-24px))]' : 'w-[min(500px,calc(100vw-24px))]' : providerColumn ? 'w-[min(440px,calc(100vw-24px))]' : usageTarget ? 'w-[min(360px,calc(100vw-24px))]' : 'w-[min(300px,calc(100vw-24px))]')}
      >
        {sourceLabel && (
          <div className="flex shrink-0 items-center gap-1.5 edge-b bg-subtle/40 px-3 py-1.5 text-2xs text-fg-3">
            <IconServer className="size-3 shrink-0 text-fg-4" />
            <span className="truncate">{sourceLabel}</span>
          </div>
        )}
        {providerSwitchNote && (
          <p id={`${listId}-provider-note`} className="shrink-0 edge-b bg-subtle/40 px-3 py-1.5 text-xs text-fg-2">{providerSwitchNote}</p>
        )}
        {!inlineParams && fallbackBanner}
        {/* The failure is the active agent's; when a provider column is empty it renders inside that pane instead. */}
        {showTopFailure && (
          <div role="status" className="flex shrink-0 items-start gap-2 edge-b bg-danger/10 px-3 py-2 text-xs text-fg-2">
            <IconTriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0 text-danger" />
            <Tip label={failureDetail ? <span className="block max-h-60 overflow-y-auto whitespace-pre-wrap break-words font-mono text-2xs">{failureDetail}</span> : undefined} side="top" disabled={!failureDetail}>
              <div className="min-w-0 flex-1">
                <div className="line-clamp-2 font-medium leading-snug text-fg [overflow-wrap:anywhere]">{failure}</div>
                {failureHint && <p className="mt-0.5 line-clamp-2 text-2xs leading-snug text-fg-3 [overflow-wrap:anywhere]">{failureHint}</p>}
              </div>
            </Tip>
            {onRetry && <Button size="xs" variant="quiet" className="-my-0.5 shrink-0" disabled={loading || refreshing} onClick={onRetry}>{host?.retry}</Button>}
          </div>
        )}
        {providerColumn ? (
          <div className="flex min-h-0 flex-1">
            {providerList}
            <div className="flex min-w-0 flex-1 flex-col">
              {searchHeader}
              {modelList}
            </div>
          </div>
        ) : (
          <>
            {searchHeader}
            {modelList}
          </>
        )}
        {/* Both describe the provider in force and go while another is previewed; what comes and
            goes at the bottom moves nothing above it. */}
        {(settingsRows.length > 0 || showQuota) && (
          <div className="flex shrink-0 flex-col gap-3 edge-t bg-subtle/60 px-3 py-3">
            {settingsRows}
            {showQuota && <div className="flex flex-col gap-1">
              {accountRow}
              {supplement}
            </div>}
          </div>
        )}
        {/* Mounted after the listboxes so their refs are attached before this layout effect runs. */}
        <PickerScrollSync
          listRef={listRef}
          agentsRef={agentsRef}
          runnersRef={runnersRef}
          providersRef={providersRef}
          activeOptionId={filtered.length ? optionId(active) : undefined}
          revealKey={`${openCycle}|${previewProvider?.id ?? ''}|${query.trim() ? 'q' : ''}`}
          columnKey={`${openCycle}|${previewGroup?.agent.id ?? ''}|${previewRunner?.agent.id ?? ''}`}
          layoutKey={`${footerCount}|${previewIsActive ? 1 : 0}`}
          hasCurrent={currentIndex >= 0}
          manual={manualHighlight}
        />
      </PopoverContent>
    </Popover>
  );
  return inlineParams ? <div className="flex w-full min-w-0 flex-col gap-3">{fallbackBanner}{picker}{controls}</div> : picker;
}
