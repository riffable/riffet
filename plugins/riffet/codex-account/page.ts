import type { UsageWindow } from '@contracts';
import type { AccountUsageSnapshot, PluginHost, PluginPage, PluginPageItem, PluginPageProvider, PluginPageSection } from '@riffet/plugin-api';
import { accountLanguage, accountWords, type Words } from './messages.js';

const REFRESH = 'refresh';
const USE_CARD = 'use-reset-card';
type UsageHost = NonNullable<PluginHost['accountUsage']>;
type Target = ReturnType<UsageHost['targets']>[number];

function selectedTarget(targets: Target[], path: string | undefined): Target | undefined {
  if (path !== undefined) return targets.find(target => target.id === path);
  return targets.length === 1 ? targets[0] : undefined;
}

function providerRow(target: Target, words: Words): PluginPageItem {
  return { kind: 'row', id: 'provider', label: words.provider, value: target.name };
}

function windowLabel(minutes: number | undefined, words: Words, number: Intl.NumberFormat): string {
  if (!minutes) return words.quota;
  if (minutes === 1440) return words.daily;
  if (minutes === 10080) return words.weekly;
  if (minutes >= 40320 && minutes <= 44640) return words.monthly;
  return minutes % 60 === 0 ? words.hours(number.format(minutes / 60)) : words.minutes(number.format(minutes));
}

function accountPage(
  { usage, details, actionRef }: AccountUsageSnapshot,
  target: Target,
  path: string | undefined,
  language: ReturnType<typeof accountLanguage>,
  canManageAccount: boolean,
): PluginPage {
  const words = accountWords(language);
  const number = new Intl.NumberFormat(language, { maximumSignificantDigits: 21 });
  // PluginPage currently transports plain text for dates. Use an explicit timezone on every client.
  const utc = new Intl.DateTimeFormat(language, {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    timeZone: 'UTC', timeZoneName: 'short',
  });
  const time = (iso: string | undefined) => {
    const instant = iso ? Date.parse(iso) : Number.NaN;
    return Number.isFinite(instant) ? utc.format(instant) : undefined;
  };
  const windows = (values: UsageWindow[], id = 'window', group?: string): PluginPageItem[] => values.map((window, index) => {
    const resetsAt = time(window.resetsAt);
    const label = windowLabel(window.windowMinutes, words, number);
    return {
      kind: 'meter', id: `${id}-${index}`, sense: 'quota', percent: window.usedPercent,
      label: group ? `${label} · ${group}` : label,
      ...(resetsAt ? { detail: words.resetAt(resetsAt) } : {}),
    };
  });

  const account = usage.account;
  const codex = details?.kind === 'codex.v1' ? details : undefined;
  const items: PluginPageItem[] = [];
  if (account?.plan && account.plan !== 'unknown') {
    items.push({ kind: 'row', id: 'plan', label: words.plan, value: account.plan.replace(/_/g, ' ').replace(/\b[a-z]/g, letter => letter.toUpperCase()) });
  }
  const reason = codex?.limitReason;
  const ordinaryUsageAllowed = codex?.ordinaryUsageAllowed;
  if (reason || account?.limitReached || ordinaryUsageAllowed === false) {
    const knownReason = reason && Object.hasOwn(words.limitReasons, reason)
      ? words.limitReasons[reason as keyof Words['limitReasons']] : undefined;
    const description = knownReason ?? (ordinaryUsageAllowed === false ? words.blocked : words.limitReasons.rate_limit_reached);
    items.push({ kind: 'row', id: 'status', label: words.includedUsage, value: description, tone: 'warning' });
  }
  items.push(...windows(account?.windows ?? []));
  const credits = account?.credits;
  if (credits) {
    const balance = credits.balance;
    const value = credits.unlimited ? words.unlimited
      : balance !== undefined && Number.isFinite(balance) ? new Intl.NumberFormat(language, {
          ...(balance !== 0 && Math.abs(balance) < 0.01 ? { maximumSignificantDigits: 2 } : { maximumFractionDigits: 2 }),
        }).format(balance) : '—';
    items.push({ kind: 'row', id: 'credits', label: 'Credits', value });
  }
  const sections: PluginPageSection[] = [{ id: 'account', items }];

  const groupItems = codex?.groups.flatMap((group, index) => windows(group.windows, `group-${index}`, group.name ?? group.id));
  if (groupItems?.length) {
    sections.push({ id: 'groups', title: words.extraQuotas, items: groupItems });
  }
  if (!items.length && sections.length === 1) items.push({ kind: 'row', id: 'empty', label: words.emptyReading });
  if (path === undefined) items.unshift(providerRow(target, words));
  items.push({
    kind: 'row', id: 'read-at', label: words.readAt, value: time(usage.fetchedAt),
    buttons: [{ action: REFRESH, label: words.refresh, item: target.id }],
  });
  const cards = codex?.resetCredits;
  if (cards) {
    const { availableCount, credits } = cards;
    // An incomplete list cannot establish which card expires first.
    const complete = availableCount > 0 && credits?.length === availableCount
      && credits.every(card => card.status === 'available' && card.expiresAt !== undefined);
    const first = complete ? credits.flatMap(card => card.expiresAt ?? []).sort()[0] : undefined;
    const expiry = time(first);
    const offer = canManageAccount && availableCount > 0;
    const detail = offer && !actionRef ? words.needsRefresh : expiry ? words.cardExpiry(expiry, availableCount > 1) : undefined;
    sections.push({ id: 'reset-cards', items: [{
      kind: 'row', id: 'reset-cards', label: words.resetCards, value: words.cardCount(availableCount),
      detail,
      ...(offer ? { buttons: [{
        action: USE_CARD, label: words.use, item: actionRef, disabled: !actionRef,
        confirm: words.confirmUse(target.name), confirmDetail: words.useDetail, destructive: true,
      }] } : {}),
    }] });
  }
  return { ...(path === undefined ? {} : { title: target.name }), sections };
}

function notice(message: string, detail?: string): PluginPage {
  return { sections: [{ id: 'notice', items: [{ kind: 'row', id: 'notice', label: message, detail }] }] };
}

export function codexAccountPage(host: PluginHost): PluginPageProvider {
  return {
    async read({ locale, path, canManageAccount }) {
      const language = accountLanguage(locale);
      const words = accountWords(language);
      const account = host.accountUsage;
      if (!account) return notice(words.unavailable);
      const targets = account.targets();
      if (!targets.length) return notice(words.unavailable, words.connect);
      const target = selectedTarget(targets, path);
      if (!target) {
        if (path !== undefined) return notice(words.targetUnavailable);
        return {
          sections: [{
            id: 'providers', title: words.provider,
            items: targets.map(({ id, name }) => ({ kind: 'link', id, label: name, page: id })),
          }],
        };
      }
      let snapshot: AccountUsageSnapshot;
      try {
        snapshot = await account.read(target.id);
      } catch {
        const remainingTargets = account.targets();
        if (!remainingTargets.length) return notice(words.unavailable, words.connect);
        if (!remainingTargets.some(({ id }) => id === target.id)) return notice(words.targetUnavailable);
        return {
          ...(path === undefined ? {} : { title: target.name }),
          sections: [{
            id: 'read-failed', items: [
              ...(path === undefined ? [providerRow(target, words)] : []),
              {
                kind: 'row', id: 'read-failed', label: words.readFailed,
                buttons: [{ action: REFRESH, label: words.refresh, item: target.id }],
              },
            ],
          }],
        };
      }
      return accountPage(snapshot, target, path, language, canManageAccount === true);
    },
    async run({ locale, path, runAccountAction }, action, item) {
      const words = accountWords(accountLanguage(locale));
      if (action !== REFRESH && action !== USE_CARD) throw host.error('INTEGRATION_ACTION_NOT_FOUND', words.unavailable, 404);
      const account = host.accountUsage;
      const targets = account?.targets() ?? [];
      const target = selectedTarget(targets, path);
      if (!account || !target || (action === REFRESH && target.id !== item)) {
        throw host.error('INVALID_INPUT', account && !targets.length ? words.connect : words.targetUnavailable, 400);
      }
      if (action === USE_CARD) {
        if (!item || !runAccountAction) throw host.error('ACCOUNT_ACTION_DENIED', words.targetUnavailable, 403);
        const result = await runAccountAction(target.id);
        return { refreshedAccount: target.id, message: words.resetResult[result] };
      }
      try {
        await account.read(target.id, { refresh: true });
      } catch {
        throw host.error('ACCOUNT_USAGE_UNAVAILABLE', account.targets().length ? words.readFailed : words.connect, 503);
      }
      return { refreshedAccount: target.id };
    },
  };
}
