import { randomUUID } from 'node:crypto';
import {
  MAIL_BUDGET,
  type LocalizedText,
  type MailAccount,
  type MailDraft,
  type MailDraftInput,
  type MailEvent,
  type MailFolder,
  type MailLabel,
  type MailListPage,
  type MailListQuery,
  type MailMessage,
  type MailModifyInput,
  type MailProviderInfo,
  type MailSendResult,
  type MailState,
  type MailThread,
  type PluginApprovalRequest,
} from '../../../../packages/contracts/src/index.js';
import type { MailProvider, MailReadOptions } from '../../../../packages/plugin-api/src/index.js';
import { AppError } from '../errors.js';
import { sanitizeMailHtml } from './sanitize.js';

export const CORE_MAIL_APPROVAL_PLUGIN_ID = 'riffet.mail';

export interface RegisteredMailProvider {
  owner: string;
  id: string;
  title: LocalizedText;
  provider: MailProvider;
  signal: AbortSignal;
}

interface PendingMailApproval {
  id: string;
  kind: 'send_draft' | 'trash_messages' | 'send_receipt' | 'decline_receipt';
  accountId: string;
  draftId?: string;
  messageIds?: string[];
  messageId?: string;
  sendTime?: string;
  createdAt: number;
}

export interface MailApprovalSink {
  request(request: PluginApprovalRequest): unknown;
  withdraw?(id: string): void;
}

export interface MailServiceDeps {
  providers: () => RegisteredMailProvider[];
  onProvidersChanged?: (listener: () => void) => () => void;
  approvals?: () => MailApprovalSink | undefined;
  onEvent?: (event: MailEvent) => void;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

function combineSignals(a: AbortSignal, b?: AbortSignal, timeoutMs = DEFAULT_TIMEOUT_MS): { signal: AbortSignal; done: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('Mail provider timed out', 'TimeoutError')), timeoutMs);
  timer.unref();
  const abortFrom = (source: AbortSignal) => {
    if (!controller.signal.aborted) controller.abort(source.reason);
  };
  if (a.aborted) abortFrom(a);
  else a.addEventListener('abort', () => abortFrom(a), { once: true });
  if (b) {
    if (b.aborted) abortFrom(b);
    else b.addEventListener('abort', () => abortFrom(b), { once: true });
  }
  return { signal: controller.signal, done: () => clearTimeout(timer) };
}

function sanitizeMessage(message: MailMessage): MailMessage {
  return message.bodyHtml ? { ...message, bodyHtml: sanitizeMailHtml(message.bodyHtml) } : message;
}

function sanitizeDraft(draft: MailDraft): MailDraft {
  return draft.bodyHtml ? { ...draft, bodyHtml: sanitizeMailHtml(draft.bodyHtml) } : draft;
}

function isTrashFolder(folder?: string): boolean {
  if (!folder) return false;
  const normalized = folder.trim().toLowerCase();
  return normalized === 'trash' || normalized === 'deleted' || normalized === 'bin';
}

function clipPreview(text: string | undefined, max: number = MAIL_BUDGET.approvalPreviewChars): string {
  const clean = (text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/**
 * Core mail service aggregating `contributes.mailProviders` plugins.
 * Accounts stay bound to this server (Class B in docs/guide/multi-server.md).
 */
export class MailService {
  private readonly accountIndex = new Map<string, RegisteredMailProvider>();
  private readonly pendingApprovals = new Map<string, PendingMailApproval>();
  private readonly watchers = new Map<string, AbortController>();
  private readonly listeners = new Set<() => void>();
  private unsubscribeProviders?: () => void;
  private cachedAccounts: MailAccount[] = [];
  private accountsLoaded = false;

  constructor(private readonly deps: MailServiceDeps) {
    if (deps.onProvidersChanged) {
      this.unsubscribeProviders = deps.onProvidersChanged(() => {
        this.accountIndex.clear();
        this.accountsLoaded = false;
        this.syncWatchers();
        this.emitChanged();
      });
    }
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emitChanged(): void {
    for (const listener of [...this.listeners]) {
      try { listener(); } catch (error) { console.warn('[riffet] mail listener failed:', error instanceof Error ? error.message : error); }
    }
  }

  stop(): void {
    this.unsubscribeProviders?.();
    this.unsubscribeProviders = undefined;
    for (const controller of this.watchers.values()) controller.abort();
    this.watchers.clear();
    this.listeners.clear();
  }

  providers(): MailProviderInfo[] {
    return this.deps.providers().map(entry => ({
      id: entry.id,
      title: entry.title,
      pluginId: entry.owner,
      capabilities: entry.provider.capabilities,
      ...(entry.provider.hints ? { hints: entry.provider.hints } : {}),
    }));
  }

  async state(locale?: string): Promise<MailState> {
    const accounts = await this.listAccounts({ locale });
    return { providers: this.providers(), accounts };
  }

  async listAccounts(options: { locale?: string; refresh?: boolean } = {}): Promise<MailAccount[]> {
    if (this.accountsLoaded && !options.refresh && this.cachedAccounts.length > 0) return this.cachedAccounts;
    const entries = this.deps.providers();
    const collected: MailAccount[] = [];
    this.accountIndex.clear();
    await Promise.all(entries.map(async entry => {
      const { signal, done } = combineSignals(entry.signal, undefined, 15_000);
      try {
        const list = await entry.provider.accounts({ signal, ...(options.locale ? { locale: options.locale } : {}) });
        for (const account of list) {
          const normalized: MailAccount = {
            ...account,
            providerId: entry.id,
            providerTitle: account.providerTitle ?? entry.title,
            capabilities: { ...entry.provider.capabilities, ...account.capabilities },
            ...(account.hints ?? entry.provider.hints ? { hints: account.hints ?? entry.provider.hints } : {}),
          };
          collected.push(normalized);
          this.accountIndex.set(normalized.id, entry);
        }
      } catch (error) {
        console.warn(`[riffet] mail provider ${entry.id} failed to list accounts:`, error instanceof Error ? error.message : error);
      } finally {
        done();
      }
    }));
    this.cachedAccounts = collected;
    this.accountsLoaded = true;
    this.syncWatchers();
    return collected;
  }

  /** Starts or stops provider live watchers to match currently ready accounts. */
  private syncWatchers(): void {
    const desired = new Set<string>();
    for (const account of this.cachedAccounts) {
      const entry = this.accountIndex.get(account.id);
      if (account.status !== 'ready' || !entry?.provider.watch) continue;
      desired.add(account.id);
      if (this.watchers.has(account.id)) continue;
      const controller = new AbortController();
      this.watchers.set(account.id, controller);
      const onAbort = () => controller.abort();
      entry.signal.addEventListener('abort', onAbort, { once: true });
      void entry.provider.watch(account.id, { signal: controller.signal }, event => {
        this.deps.onEvent?.(event);
        this.emitChanged();
      }).catch(error => {
        if (!controller.signal.aborted) {
          console.warn(`[riffet] mail watch stopped for ${account.id}:`, error instanceof Error ? error.message : error);
        }
      }).finally(() => {
        entry.signal.removeEventListener('abort', onAbort);
        if (this.watchers.get(account.id) === controller) this.watchers.delete(account.id);
      });
    }
    for (const [id, controller] of [...this.watchers.entries()]) {
      if (!desired.has(id)) {
        controller.abort();
        this.watchers.delete(id);
      }
    }
  }

  async resolveAccount(accountId?: string, locale?: string): Promise<{ account: MailAccount; entry: RegisteredMailProvider }> {
    if (!this.accountsLoaded) await this.listAccounts({ locale });
    if (!accountId) {
      const first = this.cachedAccounts.find(item => item.status === 'ready') ?? this.cachedAccounts[0];
      if (!first) throw new AppError('MAIL_ACCOUNT_NOT_FOUND', 'No mail account is available. Install and sign in to a mail provider plugin.', 404);
      const entry = this.accountIndex.get(first.id);
      if (!entry) throw new AppError('MAIL_PROVIDER_UNAVAILABLE', 'Mail provider is no longer active', 503);
      return { account: first, entry };
    }
    let entry = this.accountIndex.get(accountId);
    let account = this.cachedAccounts.find(item => item.id === accountId);
    if (!entry || !account) {
      await this.listAccounts({ locale, refresh: true });
      entry = this.accountIndex.get(accountId);
      account = this.cachedAccounts.find(item => item.id === accountId);
    }
    if (!entry || !account) throw new AppError('MAIL_ACCOUNT_NOT_FOUND', `Mail account "${accountId}" was not found`, 404);
    return { account, entry };
  }

  private async run<T>(accountId: string | undefined, locale: string | undefined, fn: (entry: RegisteredMailProvider, account: MailAccount, signal: AbortSignal) => Promise<T>): Promise<T> {
    const { account, entry } = await this.resolveAccount(accountId, locale);
    const { signal, done } = combineSignals(entry.signal);
    try {
      return await fn(entry, account, signal);
    } finally {
      done();
    }
  }

  listFolders(accountId?: string, locale?: string): Promise<MailFolder[]> {
    return this.run(accountId, locale, (entry, account, signal) => entry.provider.listFolders(account.id, { signal, ...(locale ? { locale } : {}) }));
  }

  listLabels(accountId?: string, locale?: string): Promise<MailLabel[]> {
    return this.run(accountId, locale, (entry, account, signal) => {
      if (!entry.provider.listLabels) return Promise.resolve([]);
      return entry.provider.listLabels(account.id, { signal, ...(locale ? { locale } : {}) });
    });
  }

  listMessages(accountId: string | undefined, query: MailListQuery, locale?: string): Promise<MailListPage> {
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? MAIL_BUDGET.pageDefault), 1), MAIL_BUDGET.pageMax);
    return this.run(accountId, locale, (entry, account, signal) => entry.provider.listMessages(account.id, { ...query, limit }, { signal, ...(locale ? { locale } : {}) }));
  }

  getMessage(accountId: string | undefined, messageId: string, options: MailReadOptions = {}, locale?: string): Promise<MailMessage> {
    return this.run(accountId, locale, async (entry, account, signal) => {
      const msg = await entry.provider.getMessage(account.id, messageId, options, { signal, ...(locale ? { locale } : {}) });
      return sanitizeMessage(msg);
    });
  }

  getMessages(accountId: string | undefined, messageIds: string[], options: MailReadOptions = {}, locale?: string): Promise<MailMessage[]> {
    const ids = messageIds.slice(0, MAIL_BUDGET.batchReadMax);
    if (!ids.length) return Promise.resolve([]);
    return this.run(accountId, locale, async (entry, account, signal) => {
      const ctx = { signal, ...(locale ? { locale } : {}) };
      if (entry.provider.getMessages) {
        return (await entry.provider.getMessages(account.id, ids, options, ctx)).map(sanitizeMessage);
      }
      return (await Promise.all(ids.map(id => entry.provider.getMessage(account.id, id, options, ctx)))).map(sanitizeMessage);
    });
  }

  getThread(accountId: string | undefined, threadId: string, options: MailReadOptions = {}, locale?: string): Promise<MailThread> {
    return this.run(accountId, locale, async (entry, account, signal) => {
      if (!entry.provider.getThread) throw new AppError('MAIL_UNSUPPORTED', 'This mail provider does not support thread queries', 400);
      const thread = await entry.provider.getThread(account.id, threadId, options, { signal, ...(locale ? { locale } : {}) });
      return { ...thread, messages: thread.messages.map(sanitizeMessage) };
    });
  }

  downloadAttachment(accountId: string | undefined, messageId: string, attachmentId: string, locale?: string): Promise<{ data: Buffer; mimeType: string; filename: string }> {
    return this.run(accountId, locale, (entry, account, signal) => {
      if (!entry.provider.downloadAttachment) throw new AppError('MAIL_UNSUPPORTED', 'This mail provider does not support attachment downloads', 400);
      return entry.provider.downloadAttachment(account.id, messageId, attachmentId, { signal, ...(locale ? { locale } : {}) });
    });
  }

  listDrafts(accountId?: string, query: { limit?: number; pageToken?: string } = {}, locale?: string): Promise<{ drafts: MailDraft[]; nextPageToken?: string; hasMore: boolean }> {
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? MAIL_BUDGET.pageDefault), 1), MAIL_BUDGET.pageMax);
    return this.run(accountId, locale, async (entry, account, signal) => {
      const page = await entry.provider.listDrafts(account.id, { ...query, limit }, { signal, ...(locale ? { locale } : {}) });
      return { ...page, drafts: page.drafts.map(sanitizeDraft) };
    });
  }

  createDraft(accountId: string | undefined, input: MailDraftInput, locale?: string): Promise<MailDraft> {
    return this.run(accountId, locale, async (entry, account, signal) => sanitizeDraft(await entry.provider.createDraft(account.id, input, { signal, ...(locale ? { locale } : {}) })));
  }

  updateDraft(accountId: string | undefined, draftId: string, input: MailDraftInput, locale?: string): Promise<MailDraft> {
    return this.run(accountId, locale, async (entry, account, signal) => {
      if (!entry.provider.updateDraft) throw new AppError('MAIL_UNSUPPORTED', 'This mail provider does not support editing drafts', 400);
      return sanitizeDraft(await entry.provider.updateDraft(account.id, draftId, input, { signal, ...(locale ? { locale } : {}) }));
    });
  }

  deleteDraft(accountId: string | undefined, draftId: string, locale?: string): Promise<void> {
    return this.run(accountId, locale, (entry, account, signal) => {
      if (!entry.provider.deleteDraft) throw new AppError('MAIL_UNSUPPORTED', 'This mail provider does not support deleting drafts', 400);
      return entry.provider.deleteDraft(account.id, draftId, { signal, ...(locale ? { locale } : {}) });
    });
  }

  modifyMessages(accountId: string | undefined, input: MailModifyInput, locale?: string): Promise<void> {
    if (!input.messageIds.length) return Promise.resolve();
    if (isTrashFolder(input.moveToFolder)) {
      throw new AppError('MAIL_TRASH_REQUIRES_CONFIRM', 'Moving messages to trash requires explicit confirmation via the trash flow', 400);
    }
    return this.run(accountId, locale, (entry, account, signal) => entry.provider.modifyMessages(account.id, {
      ...input,
      messageIds: input.messageIds.slice(0, MAIL_BUDGET.batchModifyMax),
    }, { signal, ...(locale ? { locale } : {}) }));
  }

  sendDraftConfirmed(accountId: string | undefined, draftId: string, options: { sendTime?: string; confirmed?: boolean }, locale?: string): Promise<MailSendResult> {
    if (!options.confirmed) throw new AppError('MAIL_CONFIRM_REQUIRED', 'Sending an email requires explicit user confirmation', 400);
    return this.run(accountId, locale, (entry, account, signal) => {
      if (!entry.provider.sendDraft) throw new AppError('MAIL_UNSUPPORTED', 'This mail provider does not support sending drafts', 400);
      return entry.provider.sendDraft(account.id, draftId, { ...(options.sendTime ? { sendTime: options.sendTime } : {}) }, { signal, ...(locale ? { locale } : {}) });
    });
  }

  trashMessagesConfirmed(accountId: string | undefined, messageIds: string[], options: { confirmed?: boolean }, locale?: string): Promise<void> {
    if (!options.confirmed) throw new AppError('MAIL_CONFIRM_REQUIRED', 'Moving messages to trash requires explicit user confirmation', 400);
    if (!messageIds.length) return Promise.resolve();
    return this.run(accountId, locale, (entry, account, signal) => {
      if (!entry.provider.trashMessages) throw new AppError('MAIL_UNSUPPORTED', 'This mail provider does not support trashing messages', 400);
      return entry.provider.trashMessages(account.id, messageIds.slice(0, MAIL_BUDGET.batchModifyMax), { signal, ...(locale ? { locale } : {}) });
    });
  }

  respondReceiptConfirmed(accountId: string | undefined, messageId: string, action: 'send' | 'decline', options: { confirmed?: boolean }, locale?: string): Promise<void> {
    if (action === 'send' && !options.confirmed) throw new AppError('MAIL_CONFIRM_REQUIRED', 'Sending a read receipt requires explicit user confirmation', 400);
    return this.run(accountId, locale, (entry, account, signal) => {
      if (!entry.provider.respondReceipt) throw new AppError('MAIL_UNSUPPORTED', 'This mail provider does not support read receipts', 400);
      return entry.provider.respondReceipt(account.id, messageId, action, { signal, ...(locale ? { locale } : {}) });
    });
  }

  /** Submits a draft-send approval request to the Riffet inbox (used by Agent tools). */
  requestSendApproval(params: { accountId?: string; draftId: string; to: string[]; subject: string; preview?: string; sendTime?: string; sessionId?: string }): { approvalId: string } {
    const sink = this.deps.approvals?.();
    if (!sink) throw new AppError('MAIL_APPROVAL_UNAVAILABLE', 'Inbox approvals are unavailable on this server', 503);
    const id = `send-${randomUUID().slice(0, 12)}`;
    const accountId = params.accountId ?? this.cachedAccounts.find(item => item.status === 'ready')?.id ?? this.cachedAccounts[0]?.id ?? '';
    if (!accountId) throw new AppError('MAIL_ACCOUNT_NOT_FOUND', 'No mail account is available', 404);
    this.pendingApprovals.set(id, { id, kind: 'send_draft', accountId, draftId: params.draftId, ...(params.sendTime ? { sendTime: params.sendTime } : {}), createdAt: Date.now() });
    const lines = [
      `**收件人**：${params.to.join(', ') || '（无）'}`,
      `**主题**：${params.subject || '（无主题）'}`,
      ...(params.sendTime ? [`**定时发送**：${params.sendTime}`] : []),
      ...(params.preview ? ['', clipPreview(params.preview)] : []),
    ];
    sink.request({
      id,
      title: `发送邮件：${clipPreview(params.subject || '（无主题）', 60)}`,
      body: lines.join('\n'),
      actions: [
        { id: 'confirm', label: '确认发送', tone: 'primary' },
        { id: 'cancel', label: '取消', tone: 'neutral' },
      ],
      expiresAt: new Date(Date.now() + APPROVAL_TTL_MS).toISOString(),
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
    });
    return { approvalId: id };
  }

  /** Submits a soft-delete approval request to the Riffet inbox (used by Agent tools). */
  requestTrashApproval(params: { accountId?: string; messageIds: string[]; summary: string; sessionId?: string }): { approvalId: string } {
    const sink = this.deps.approvals?.();
    if (!sink) throw new AppError('MAIL_APPROVAL_UNAVAILABLE', 'Inbox approvals are unavailable on this server', 503);
    const ids = params.messageIds.slice(0, MAIL_BUDGET.batchModifyMax);
    if (!ids.length) throw new AppError('INVALID_INPUT', 'At least one messageId is required', 400);
    const id = `trash-${randomUUID().slice(0, 12)}`;
    const accountId = params.accountId ?? this.cachedAccounts.find(item => item.status === 'ready')?.id ?? this.cachedAccounts[0]?.id ?? '';
    if (!accountId) throw new AppError('MAIL_ACCOUNT_NOT_FOUND', 'No mail account is available', 404);
    this.pendingApprovals.set(id, { id, kind: 'trash_messages', accountId, messageIds: ids, createdAt: Date.now() });
    sink.request({
      id,
      title: `移入已删除（${ids.length} 封邮件）`,
      body: clipPreview(params.summary),
      actions: [
        { id: 'confirm', label: '移入已删除', tone: 'danger' },
        { id: 'cancel', label: '取消', tone: 'neutral' },
      ],
      expiresAt: new Date(Date.now() + APPROVAL_TTL_MS).toISOString(),
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
    });
    return { approvalId: id };
  }

  /** Called by PluginApprovals when the user clicks an action on a `riffet.mail` inbox approval. */
  async decideApproval(id: string, actionId: string): Promise<{ message?: LocalizedText }> {
    const pending = this.pendingApprovals.get(id);
    if (!pending) throw new AppError('MAIL_APPROVAL_EXPIRED', 'This mail approval is no longer active (server may have restarted). Create a new request.', 409);
    if (actionId === 'cancel') {
      this.pendingApprovals.delete(id);
      return { message: { 'zh-Hans': '已取消', en: 'Cancelled' } };
    }
    if (actionId !== 'confirm') throw new AppError('INVALID_ACTION', `Unknown approval action "${actionId}"`, 400);
    if (pending.kind === 'send_draft' && pending.draftId) {
      await this.sendDraftConfirmed(pending.accountId, pending.draftId, { confirmed: true, ...(pending.sendTime ? { sendTime: pending.sendTime } : {}) });
      this.pendingApprovals.delete(id);
      return { message: { 'zh-Hans': '邮件已发送', en: 'Email sent' } };
    }
    if (pending.kind === 'trash_messages' && pending.messageIds?.length) {
      await this.trashMessagesConfirmed(pending.accountId, pending.messageIds, { confirmed: true });
      this.pendingApprovals.delete(id);
      return { message: { 'zh-Hans': `已移入已删除（${pending.messageIds.length} 封）`, en: `Moved ${pending.messageIds.length} messages to trash` } };
    }
    if ((pending.kind === 'send_receipt' || pending.kind === 'decline_receipt') && pending.messageId) {
      const action = pending.kind === 'send_receipt' ? 'send' : 'decline';
      await this.respondReceiptConfirmed(pending.accountId, pending.messageId, action, { confirmed: true });
      this.pendingApprovals.delete(id);
      return { message: { 'zh-Hans': action === 'send' ? '已发送已读回执' : '已忽略回执请求', en: action === 'send' ? 'Read receipt sent' : 'Read receipt declined' } };
    }
    throw new AppError('INVALID_INPUT', 'Malformed pending mail approval', 400);
  }
}
