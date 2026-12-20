// Mail providers (`contributes.mailProviders`): what a plugin implementing Feishu Mail, Gmail, Outlook or IMAP exports.
//
// The core owns the unified workbench UI, caching, the `mail_*` Agent tools and inbox approvals for high-risk writes.
// A provider only translates its platform API/CLI into the shared mail types and never touches sessions or approvals.

import type {
  MailAccount,
  MailDraft,
  MailDraftInput,
  MailEvent,
  MailFolder,
  MailLabel,
  MailListPage,
  MailListQuery,
  MailMessage,
  MailModifyInput,
  MailProviderCapabilities,
  MailProviderHints,
  MailSendResult,
  MailThread,
} from '@riffet/contracts';

export interface MailProviderContext {
  /** Aborts when the caller cancels, times out, or the plugin is deactivated. */
  readonly signal: AbortSignal;
  /** Client BCP-47 locale tag when known (e.g. `zh-Hans`, `en`). */
  readonly locale?: string;
}

export interface MailReadOptions {
  /** False skips HTML body to save tokens/bandwidth (default true in UI, false in Agent tools). */
  html?: boolean;
}

/** One mail platform, keyed in `Contributions.mailProviders` by the id declared in `contributes.mailProviders`. */
export interface MailProvider {
  readonly capabilities: MailProviderCapabilities;
  readonly hints?: MailProviderHints;

  /** Accounts currently visible to this provider (e.g. the logged-in Feishu user mailbox). */
  accounts(context: MailProviderContext): Promise<MailAccount[]>;

  listFolders(accountId: string, context: MailProviderContext): Promise<MailFolder[]>;
  listLabels?(accountId: string, context: MailProviderContext): Promise<MailLabel[]>;

  listMessages(accountId: string, query: MailListQuery, context: MailProviderContext): Promise<MailListPage>;
  getMessage(accountId: string, messageId: string, options: MailReadOptions, context: MailProviderContext): Promise<MailMessage>;
  getMessages?(accountId: string, messageIds: string[], options: MailReadOptions, context: MailProviderContext): Promise<MailMessage[]>;
  getThread?(accountId: string, threadId: string, options: MailReadOptions, context: MailProviderContext): Promise<MailThread>;

  listDrafts(accountId: string, query: { limit?: number; pageToken?: string }, context: MailProviderContext): Promise<{ drafts: MailDraft[]; nextPageToken?: string; hasMore: boolean }>;
  createDraft(accountId: string, input: MailDraftInput, context: MailProviderContext): Promise<MailDraft>;
  updateDraft?(accountId: string, draftId: string, input: MailDraftInput, context: MailProviderContext): Promise<MailDraft>;
  deleteDraft?(accountId: string, draftId: string, context: MailProviderContext): Promise<void>;

  /** Reversible modifications only (read/unread, labels, archive/move). Must reject moves to trash. */
  modifyMessages(accountId: string, input: MailModifyInput, context: MailProviderContext): Promise<void>;

  /** High-risk writes: invoked by the core only after explicit user confirmation / inbox approval. */
  trashMessages?(accountId: string, messageIds: string[], context: MailProviderContext): Promise<void>;
  sendDraft?(accountId: string, draftId: string, options: { sendTime?: string }, context: MailProviderContext): Promise<MailSendResult>;
  respondReceipt?(accountId: string, messageId: string, action: 'send' | 'decline', context: MailProviderContext): Promise<void>;

  /** Optional live event stream. Stop promptly when `context.signal` aborts. */
  watch?(accountId: string, context: MailProviderContext, onEvent: (event: MailEvent) => void): Promise<void>;

  /** Optional attachment bytes download for preview/save. */
  downloadAttachment?(accountId: string, messageId: string, attachmentId: string, context: MailProviderContext): Promise<{ data: Buffer; mimeType: string; filename: string }>;
}
