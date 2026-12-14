import { createHash, randomUUID } from 'node:crypto';
import { MODEL_PICKER_BUDGET, PLUGIN_PAGE_BUDGET, type UsageWindow } from '@riffet/contracts';
import type { AccountActionResult, AccountUsageSnapshot } from '@riffet/plugin-api';
import type { CodexAppServerClient } from '../shared/codex-app-server.js';
import type { AccountAction, BackendUsageReading, NativeBackendProfileConfig } from '../types.js';
import { usesOwnProvider } from './flavors.js';
import { asRecord, finiteToken, str } from './util.js';

/** A manually supplied API key can also point at the default OpenAI endpoint. */
export function usesCodexAccount({ config }: NativeBackendProfileConfig): boolean {
  return !usesOwnProvider(config) && !str(config.apiKey)?.trim() && !str(config.apiEndpoint)?.trim();
}

function timestamp(value: unknown): string | undefined {
  const seconds = finiteToken(value);
  if (seconds === undefined) return;
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function windows(snapshot: Record<string, unknown>): UsageWindow[] {
  return [snapshot.primary, snapshot.secondary].flatMap(value => {
    const entry = asRecord(value);
    const used = finiteToken(entry?.usedPercent);
    if (used === undefined || !Number.isInteger(used) || used < 0 || used > 2_147_483_647) return [];
    const minutes = finiteToken(entry?.windowDurationMins);
    const resetsAt = timestamp(entry?.resetsAt);
    return [{
      usedPercent: used,
      ...(minutes && Number.isInteger(minutes) && minutes > 0 && minutes <= 2_147_483_647 ? { windowMinutes: minutes } : {}),
      ...(resetsAt ? { resetsAt } : {}),
    }];
  });
}

const displayText = (value: unknown) => str(value)?.trim().slice(0, PLUGIN_PAGE_BUDGET.textChars) || undefined;

function resetCredits(value: unknown): AccountUsageSnapshot['details']['resetCredits'] {
  const summary = asRecord(value);
  const availableCount = finiteToken(summary?.availableCount);
  if (availableCount === undefined || !Number.isSafeInteger(availableCount) || availableCount < 0) return;
  if (!Array.isArray(summary?.credits)) return { availableCount };
  const credits = summary.credits.slice(0, MODEL_PICKER_BUDGET.accountRows).flatMap(value => {
    const card = asRecord(value);
    if (!card) return [];
    // The provider's opaque redemption id stays out of the cache, including the private snapshot.
    return [{
      title: displayText(card.title), description: displayText(card.description), status: displayText(card.status) ?? 'unknown',
      grantedAt: timestamp(card.grantedAt), expiresAt: card.expiresAt === null ? null : timestamp(card.expiresAt),
    }];
  });
  return { availableCount, credits };
}

/** Only an explicitly identified, available card can be offered. Never fall back to another card. */
function nextReset(limits: Record<string, unknown>) {
  const accountId = str(limits.accountId);
  if (!accountId?.trim()) return;
  const summary = asRecord(limits.rateLimitResetCredits);
  const cards = summary?.credits;
  if (!Array.isArray(cards) || !cards.length || cards.length !== summary?.availableCount || cards.length > MODEL_PICKER_BUDGET.accountRows) return;
  let next: { id: string; expires: number } | undefined;
  for (const row of cards) {
    const card = asRecord(row);
    const id = str(card?.id);
    const expires = card?.expiresAt === null ? Infinity : finiteToken(card?.expiresAt);
    if (!id?.trim() || card?.status !== 'available' || card.resetType !== 'codexRateLimits' ||
        expires === undefined || expires * 1000 <= Date.now()) return;
    if (!next || expires < next.expires || (expires === next.expires && id < next.id)) next = { id, expires };
  }
  if (!next) return;
  const fingerprint = createHash('sha256').update(JSON.stringify(['codex-rate-limit-reset', accountId, next.id])).digest('hex');
  return { creditId: next.id, fingerprint };
}

/** The check and the single write share a short-lived provider connection. Lost replies never trigger a second write. */
export async function redeemReset(transport: CodexAppServerClient, action: AccountAction, current: () => boolean): Promise<AccountActionResult> {
  const limits = await transport.request<Record<string, unknown>>('account/rateLimits/read', {}).catch(() => undefined);
  if (!limits) return 'failed';
  const card = nextReset(limits);
  if (!card || card.fingerprint !== action.fingerprint || !current()) return 'changed';
  try {
    const { outcome } = await transport.request<{ outcome: string }>('account/rateLimitResetCredit/consume', {
      // The client reference rotates on every read. One single-use credit keeps the same
      // upstream key across lost replies, fresh reads and profiles sharing a login.
      creditId: card.creditId, idempotencyKey: card.fingerprint,
    });
    switch (outcome) {
      case 'reset':
      case 'alreadyRedeemed': return 'applied';
      case 'nothingToReset': return 'nothingToReset';
      case 'noCredit': return 'unavailable';
      default: return 'unknown';
    }
  } catch { return 'unknown'; }
}

/** Read the public figures and private page details from one response. Never merge different account snapshots. */
export function codexAccountUsage(limits: Record<string, unknown>): Pick<BackendUsageReading, 'account' | 'accountDetails' | 'accountAction'> {
  const snapshot = asRecord(limits.rateLimits) ?? {};
  const credits = asRecord(snapshot.credits);
  const balance = Number(str(credits?.balance)?.trim() || Number.NaN);
  const plan = str(snapshot.planType);
  const limitReason = str(snapshot.rateLimitReachedType);
  const ordinaryUsageAllowed = typeof limits.ordinaryUsageAllowed === 'boolean' ? limits.ordinaryUsageAllowed : undefined;
  const account = {
    ...(plan && plan !== 'unknown' ? { plan } : {}),
    windows: windows(snapshot),
    ...(credits ? { credits: { ...(Number.isFinite(balance) ? { balance } : {}), ...(credits.unlimited === true ? { unlimited: true } : {}) } } : {}),
    ...(limitReason || snapshot.spendControlReached === true || ordinaryUsageAllowed === false ? { limitReached: true } : {}),
  };
  const groups: AccountUsageSnapshot['details']['groups'] = [];
  for (const [key, raw] of Object.entries(asRecord(limits.rateLimitsByLimitId) ?? {})) {
    const group = asRecord(raw);
    if (!group) continue;
    const id = displayText(group.limitId) ?? displayText(key);
    if (!id || id === (str(snapshot.limitId) ?? 'codex')) continue;
    const groupWindows = windows(group);
    if (groupWindows.length) groups.push({ id, name: displayText(group.limitName), windows: groupWindows });
    if (groups.length >= MODEL_PICKER_BUDGET.accountRows) break;
  }
  const card = nextReset(limits);
  return {
    account,
    ...(card ? { accountAction: { ref: randomUUID(), fingerprint: card.fingerprint } } : {}),
    accountDetails: { kind: 'codex.v1', groups, resetCredits: resetCredits(limits.rateLimitResetCredits), ordinaryUsageAllowed, limitReason },
  };
}
