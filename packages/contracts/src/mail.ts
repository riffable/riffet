// Unified mail contracts shared by Riffet core, clients and `contributes.mailProviders` plugins.

import type { LocalizedText } from './plugins.js';

/** The contribution id of a mail provider (`contributes.mailProviders`), e.g. `example.mail/imap`. */
export type MailProviderKind = string;

/** System folder semantics shared across Feishu Mail, Gmail, Outlook and IMAP. */
export const MAIL_SYSTEM_FOLDERS = ['inbox', 'sent', 'draft', 'archive', 'trash', 'spam'] as const;
export type MailSystemFolder = typeof MAIL_SYSTEM_FOLDERS[number];

/** Standard system label semantics that providers map their native flags onto. */
export const MAIL_SYSTEM_LABELS = ['unread', 'flagged', 'important', 'other', 'read_receipt_request'] as const;
export type MailSystemLabel = typeof MAIL_SYSTEM_LABELS[number];

export const MAIL_BUDGET = {
  pageDefault: 30,
  pageMax: 100,
  batchModifyMax: 20,
  batchReadMax: 20,
  toolTextChars: 12_000,
  approvalPreviewChars: 800,
  pollIntervalMs: 60_000,
} as const;

/** What a mail provider supports; UI and Agent tools gate features by these flags rather than vendor id. */
export interface MailProviderCapabilities {
  threads?: boolean;
  labels?: boolean;
  customFolders?: boolean;
  serverSearch?: boolean;
  scheduledSend?: boolean;
  readReceipt?: boolean;
  recall?: boolean;
  templates?: boolean;
  aliases?: boolean;
  /** Emits incoming/updated mail events over a live connection; otherwise the host polls while visible. */
  watch?: boolean;
}

export interface MailProviderHints {
  /** Short localized status or onboarding note, e.g. required CLI login command. */
  setup?: LocalizedText;
  /** Command the user can run to authorize or fix missing scopes. */
  loginCommand?: string;
}

export type MailAccountStatus = 'ready' | 'login_required' | 'unavailable';

/** One mail account exposed by a provider. Credentials never leave the owning plugin/CLI. */
export interface MailAccount {
  /** Globally unique within the server, typically `<providerKind>:<mailboxKey>`. */
  id: string;
  providerId: MailProviderKind;
  providerTitle: LocalizedText;
  /** Primary email address (e.g. `alice@example.com`). */
  email: string;
  displayName?: string;
  status: MailAccountStatus;
  statusMessage?: string;
  capabilities: MailProviderCapabilities;
  /** Optional hints for the settings/plugin page when login or scopes are missing. */
  hints?: MailProviderHints;
  /** Last successful sync time (UTC ISO 8601). */
  syncedAt?: string;
}

export interface MailFolder {
  id: string;
  name: string;
  system?: MailSystemFolder;
  /** Optional sub-bucket inside inbox (e.g. Feishu "重要邮件" / "其他邮件"). */
  category?: 'important' | 'other';
  parentId?: string;
  unreadCount?: number;
  totalCount?: number;
}

export interface MailLabel {
  id: string;
  name: string;
  system?: MailSystemLabel;
  unreadCount?: number;
}

export interface MailParticipant {
  name?: string;
  email: string;
}

export interface MailAttachmentMeta {
  id: string;
  filename: string;
  mimeType?: string;
  sizeBytes?: number;
  inline?: boolean;
  cid?: string;
}

export interface MailMessageSummary {
  id: string;
  threadId?: string;
  accountId: string;
  folderId?: string;
  from: MailParticipant;
  to: MailParticipant[];
  cc?: MailParticipant[];
  subject: string;
  snippet: string;
  /** UTC ISO 8601 timestamp. */
  date: string;
  unread: boolean;
  flagged: boolean;
  hasAttachments: boolean;
  labels: string[];
  /** Provider-reported risk warning (e.g. spoofed sender / phishing). */
  risk?: 'warning' | 'danger';
  riskMessage?: string;
  /** True when the sender requested a read receipt (MDN). */
  readReceiptRequested?: boolean;
  /** Optional deep link back to the provider's web client. */
  webUrl?: string;
}

export interface MailMessage extends MailMessageSummary {
  bcc?: MailParticipant[];
  replyTo?: MailParticipant[];
  bodyText?: string;
  bodyHtml?: string;
  attachments: MailAttachmentMeta[];
  /** Raw provider headers needed for replies when composing outside the provider API. */
  inReplyTo?: string;
  references?: string[];
}

export interface MailThread {
  id: string;
  accountId: string;
  subject: string;
  messages: MailMessage[];
}

export interface MailDraft {
  id: string;
  accountId: string;
  threadId?: string;
  replyToMessageId?: string;
  mode?: 'new' | 'reply' | 'reply_all' | 'forward';
  from?: string;
  to: MailParticipant[];
  cc?: MailParticipant[];
  bcc?: MailParticipant[];
  subject: string;
  bodyText?: string;
  bodyHtml?: string;
  updatedAt?: string;
  /** Deep link to open this draft directly in the provider's client, if returned on create/edit. */
  webUrl?: string;
  attachments?: MailAttachmentMeta[];
}

export interface MailDraftInput {
  mode?: 'new' | 'reply' | 'reply_all' | 'forward';
  /** Required for `reply`, `reply_all` and `forward`. */
  replyToMessageId?: string;
  from?: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body?: string;
  /** True forces plain text; otherwise HTML is preferred. */
  plainText?: boolean;
  requestReceipt?: boolean;
}

export interface MailListQuery {
  folderId?: string;
  labelId?: string;
  query?: string;
  from?: string[];
  unreadOnly?: boolean;
  flaggedOnly?: boolean;
  limit?: number;
  pageToken?: string;
}

export interface MailListPage {
  messages: MailMessageSummary[];
  nextPageToken?: string;
  hasMore: boolean;
}

export interface MailModifyInput {
  messageIds: string[];
  addLabels?: string[];
  removeLabels?: string[];
  /** Move messages into a folder (never `trash`; use the trashed approval flow). */
  moveToFolder?: string;
}

export interface MailSendResult {
  messageId?: string;
  threadId?: string;
  scheduledAt?: string;
  status: 'sent' | 'scheduled' | 'queued';
}

export interface MailEvent {
  type: 'message_received' | 'message_updated' | 'mailbox_changed';
  accountId: string;
  messageId?: string;
  threadId?: string;
  at: string;
}

export interface MailProviderInfo {
  id: MailProviderKind;
  title: LocalizedText;
  pluginId: string;
  capabilities: MailProviderCapabilities;
  hints?: MailProviderHints;
}

export interface MailState {
  providers: MailProviderInfo[];
  accounts: MailAccount[];
}
