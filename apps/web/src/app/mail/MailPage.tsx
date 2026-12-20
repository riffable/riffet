import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { t } from '@lingui/core/macro';
import {
  MAIL_BUDGET,
  type MailAccount,
  type MailDraft,
  type MailDraftInput,
  type MailFolder,
  type MailLabel,
  type MailMessage,
  type MailMessageSummary,
  type MailThread,
} from '@contracts';
import { api } from '@/lib/api';
import { confirmDialog } from '@/lib/dialogs';
import { toast } from '@/lib/toast';
import { useVisibleInterval } from '@/lib/use-visible-interval';
import { cn } from '@/lib/utils';
import {
  clearMailCache,
  getCachedDetail,
  loadMailSnapshot,
  mailListCacheKey,
  mergeIncrementalMessages,
  saveMailSnapshot,
  setCachedDetail,
  updateCachedDetailMessage,
} from './mailCache';
import { PageHeader } from '@/app/PageScaffold';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { EmptyState, Field, Input, Select, Spinner, StatusDot, Textarea } from '@/components/ui/controls';
import { Notice } from '@/components/ui/notice';
import { Tip } from '@/components/ui/tooltip';
import {
  IconArchive,
  IconArrowLeft,
  IconFileText,
  IconFolder,
  IconInbox,
  IconPaperclip,
  IconPlus,
  IconRefreshCw,
  IconSearch,
  IconSend,
  IconShieldCheck,
  IconStar,
  IconStarFilled,
  IconTag,
  IconTrash2,
  IconTriangleAlert,
  IconX,
} from '@/components/icons';

export interface MailPageProps {
  title?: string;
  sidebarCollapsed?: boolean;
  onClose?: () => void;
  onOpenSidebar?: () => void;
  onExpandSidebar?: () => void;
  onOpenPlugins?: () => void;
}

type NavTarget =
  | { kind: 'folder'; id: string; label: string; system?: MailFolder['system'] }
  | { kind: 'label'; id: string; label: string }
  | { kind: 'flagged' }
  | { kind: 'drafts' };

interface ComposeState {
  draftId?: string;
  mode: 'new' | 'reply' | 'reply_all' | 'forward';
  replyToMessageId?: string;
  to: string;
  cc: string;
  subject: string;
  body: string;
  saving?: boolean;
  sending?: boolean;
  webUrl?: string;
}

function formatShortDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  if (sameDay) return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString(undefined, sameYear ? { month: 'numeric', day: 'numeric' } : { year: 'numeric', month: 'numeric', day: 'numeric' });
}

function parseAddressList(raw: string): string[] {
  return raw.split(/[,;，；]/).map((item) => item.trim()).filter(Boolean);
}

function folderIcon(folder: MailFolder) {
  switch (folder.system) {
    case 'inbox': return IconInbox;
    case 'sent': return IconSend;
    case 'draft': return IconFileText;
    case 'archive': return IconArchive;
    case 'trash': return IconTrash2;
    case 'spam': return IconTriangleAlert;
    default: return IconFolder;
  }
}

function prepareEmailHtmlForSrcDoc(bodyHtml: string): string {
  // srcDoc inherits the app CSP (`img-src 'self' data: blob:`), so remote http(s) <img> tags
  // always render as broken-image icons (and tracking pixels). Hide them cleanly without weakening CSP.
  return bodyHtml.replace(/<img\b[^>]*>/gi, (tag) => {
    const srcMatch = tag.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i);
    const src = (srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3] ?? '').trim().toLowerCase();
    if (src.startsWith('http://') || src.startsWith('https://')) {
      return '';
    }
    return tag;
  });
}

function buildHtmlFrameDoc(bodyHtml: string): string {
  const prepared = prepareEmailHtmlForSrcDoc(bodyHtml);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><style>
    :root { color-scheme: light; font-family: system-ui, -apple-system, sans-serif; font-size: 14px; line-height: 1.6; }
    html, body { margin: 0; padding: 16px; color: #18181b; background: #ffffff; overflow-wrap: break-word; }
    img { max-width: 100%; height: auto; }
    a { color: #2563eb; }
    blockquote { margin: 8px 0; padding-left: 12px; border-left: 2px solid rgba(128,128,128,0.35); opacity: 0.85; }
    pre, code { font-family: ui-monospace, monospace; font-size: 12px; }
    table { max-width: 100%; border-collapse: collapse; }
  </style></head><body>${prepared}</body></html>`;
}

export function MailPage({ title, sidebarCollapsed, onClose, onOpenSidebar, onExpandSidebar, onOpenPlugins }: MailPageProps) {
  const initialSnapshot = useMemo(() => loadMailSnapshot(), []);
  const initialAccountId = initialSnapshot?.activeAccountId
    ?? initialSnapshot?.accounts.find((a) => a.status === 'ready')?.id
    ?? initialSnapshot?.accounts[0]?.id
    ?? '';
  const initialFolders = initialAccountId ? (initialSnapshot?.foldersByAccount[initialAccountId] ?? []) : [];
  const initialLabels = initialAccountId ? (initialSnapshot?.labelsByAccount[initialAccountId] ?? []) : [];
  const initialInbox = initialFolders.find((f) => f.system === 'inbox') ?? initialFolders[0];
  const initialTarget: NavTarget = initialInbox
    ? { kind: 'folder', id: initialInbox.id, label: initialInbox.name, system: initialInbox.system }
    : { kind: 'folder', id: 'inbox', label: '', system: 'inbox' };
  const initialListKey = initialAccountId ? mailListCacheKey(initialAccountId, initialTarget) : '';
  const initialList = initialListKey ? initialSnapshot?.lists[initialListKey] : undefined;

  const [accounts, setAccounts] = useState<MailAccount[]>(() => initialSnapshot?.accounts ?? []);
  const [providerCount, setProviderCount] = useState(() => initialSnapshot?.providerCount ?? 0);
  const [providerTitle, setProviderTitle] = useState<string | undefined>(() => initialSnapshot?.providerTitle);
  const [accountId, setAccountId] = useState(initialAccountId);
  const [loadingState, setLoadingState] = useState(() => !(initialSnapshot && initialSnapshot.accounts.length > 0));
  const [loadError, setLoadError] = useState<string>();

  const [folders, setFolders] = useState<MailFolder[]>(initialFolders);
  const [labels, setLabels] = useState<MailLabel[]>(initialLabels);
  const [navTarget, setNavTarget] = useState<NavTarget>(initialTarget);
  const [searchInput, setSearchInput] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [unreadOnly, setUnreadOnly] = useState(false);

  const [messages, setMessages] = useState<MailMessageSummary[]>(() => initialList?.messages ?? []);
  const [drafts, setDrafts] = useState<MailDraft[]>(() => initialList?.drafts ?? []);
  const [pageToken, setPageToken] = useState<string | undefined>(() => initialList?.nextPageToken);
  const [hasMore, setHasMore] = useState(() => initialList?.hasMore ?? false);
  const [loadingList, setLoadingList] = useState(false);
  const [refreshingList, setRefreshingList] = useState(false);
  const [listError, setListError] = useState<string>();

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [activeId, setActiveId] = useState<string>();
  const [activeThread, setActiveThread] = useState<MailThread>();
  const [activeMessage, setActiveMessage] = useState<MailMessage>();
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState<string>();
  const [preferPlain, setPreferPlain] = useState(false);
  const [compose, setCompose] = useState<ComposeState>();

  const searchRef = useRef<HTMLInputElement>(null);
  const activeKeyRef = useRef(initialListKey);
  const listGenRef = useRef(0);
  const detailGenRef = useRef(0);

  const activeAccount = useMemo(() => accounts.find((item) => item.id === accountId) ?? accounts[0], [accounts, accountId]);
  const systemFolders = useMemo(() => folders.filter((f) => f.system && f.system !== 'draft'), [folders]);
  const customFolders = useMemo(() => folders.filter((f) => !f.system), [folders]);

  const currentListKey = useMemo(() => (
    activeAccount?.id
      ? mailListCacheKey(activeAccount.id, {
        kind: navTarget.kind,
        id: navTarget.kind === 'folder' || navTarget.kind === 'label' ? navTarget.id : undefined,
        query: searchQuery,
        unreadOnly,
      })
      : ''
  ), [activeAccount?.id, navTarget, searchQuery, unreadOnly]);
  activeKeyRef.current = currentListKey;

  const pageTitle = title || providerTitle || t`邮箱`;

  const activeListTitle = useMemo(() => {
    if (navTarget.kind === 'flagged') return t`已加旗标`;
    if (navTarget.kind === 'drafts') return t`草稿箱`;
    return navTarget.label || (navTarget.kind === 'folder' && navTarget.system === 'inbox' ? t`收件箱` : navTarget.id);
  }, [navTarget]);

  const loadMailState = useCallback(async (signal?: AbortSignal) => {
    setLoadError(undefined);
    try {
      const state = await api.mailState(signal);
      if (signal?.aborted) return;
      const nextCount = state.providers.length;
      const nextTitle = nextCount === 1
        ? (state.providers[0]!.title['zh-Hans'] ?? state.providers[0]!.title.en ?? Object.values(state.providers[0]!.title)[0])
        : undefined;
      setProviderCount(nextCount);
      setProviderTitle(nextTitle);
      setAccounts(state.accounts);
      let resolvedId = '';
      setAccountId((current) => {
        if (current && state.accounts.some((a) => a.id === current)) {
          resolvedId = current;
          return current;
        }
        resolvedId = state.accounts.find((a) => a.status === 'ready')?.id ?? state.accounts[0]?.id ?? '';
        return resolvedId;
      });
      if (!state.accounts.length) {
        clearMailCache();
      } else {
        saveMailSnapshot((prev) => ({
          ...prev,
          providerCount: nextCount,
          providerTitle: nextTitle,
          accounts: state.accounts,
          activeAccountId: resolvedId || prev.activeAccountId,
        }));
      }
    } catch (error) {
      if (!signal?.aborted && (error as Error).name !== 'AbortError') {
        const status = (error as { status?: number }).status;
        if (status === 401) clearMailCache();
        setAccounts((prev) => {
          if (!prev.length) setLoadError((error as Error).message || t`读取邮箱状态失败`);
          return prev;
        });
      }
    } finally {
      if (!signal?.aborted) setLoadingState(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadMailState(controller.signal);
    return () => controller.abort();
  }, [loadMailState]);

  const loadMeta = useCallback(async (targetAccount: string, signal?: AbortSignal) => {
    try {
      const [folderRes, labelRes] = await Promise.all([
        api.mailFolders(targetAccount, signal),
        api.mailLabels(targetAccount, signal).catch(() => ({ labels: [] })),
      ]);
      if (signal?.aborted) return;
      setFolders(folderRes.folders);
      setLabels(labelRes.labels);
      saveMailSnapshot((prev) => ({
        ...prev,
        foldersByAccount: { ...prev.foldersByAccount, [targetAccount]: folderRes.folders },
        labelsByAccount: { ...prev.labelsByAccount, [targetAccount]: labelRes.labels },
      }));
      setNavTarget((current) => {
        if (current.kind !== 'folder') return current;
        const match = folderRes.folders.find((f) => f.id === current.id);
        if (match) {
          if (current.label === match.name && current.system === match.system) return current;
          return { kind: 'folder', id: match.id, label: match.name, system: match.system };
        }
        const inbox = folderRes.folders.find((f) => f.system === 'inbox') ?? folderRes.folders[0];
        if (!inbox || inbox.id === current.id) return current;
        return { kind: 'folder', id: inbox.id, label: inbox.name, system: inbox.system };
      });
    } catch {
      // Fall back to default inbox query even if folder metadata fails.
    }
  }, []);

  const loadList = useCallback(async (opts: { append?: boolean; token?: string; signal?: AbortSignal; silent?: boolean } = {}) => {
    if (!activeAccount || activeAccount.status !== 'ready') return;
    const targetKey = mailListCacheKey(activeAccount.id, {
      kind: navTarget.kind,
      id: navTarget.kind === 'folder' || navTarget.kind === 'label' ? navTarget.id : undefined,
      query: searchQuery,
      unreadOnly,
    });
    const gen = ++listGenRef.current;
    if (!opts.append) {
      if (opts.silent) setRefreshingList(true);
      else setLoadingList(true);
    }
    setListError(undefined);
    try {
      if (navTarget.kind === 'drafts') {
        const res = await api.mailDrafts(activeAccount.id, opts.signal);
        if (opts.signal?.aborted || gen !== listGenRef.current || activeKeyRef.current !== targetKey) return;
        setDrafts(res.drafts);
        setMessages([]);
        setHasMore(res.hasMore);
        setPageToken(res.nextPageToken);
        saveMailSnapshot((prev) => ({
          ...prev,
          lists: {
            ...prev.lists,
            [targetKey]: {
              messages: [],
              drafts: res.drafts,
              nextPageToken: res.nextPageToken,
              hasMore: res.hasMore,
              updatedAt: Date.now(),
            },
          },
        }));
        return;
      }
      const res = await api.mailMessages(activeAccount.id, {
        ...(navTarget.kind === 'folder' ? { folderId: navTarget.id } : {}),
        ...(navTarget.kind === 'label' ? { labelId: navTarget.id } : {}),
        ...(navTarget.kind === 'flagged' ? { flaggedOnly: true } : {}),
        ...(searchQuery ? { query: searchQuery } : {}),
        ...(unreadOnly ? { unreadOnly: true } : {}),
        limit: MAIL_BUDGET.pageDefault,
        ...(opts.append && opts.token ? { pageToken: opts.token } : {}),
      }, opts.signal);
      if (opts.signal?.aborted || gen !== listGenRef.current || activeKeyRef.current !== targetKey) return;
      let nextMessages: MailMessageSummary[] = res.messages;
      setMessages((current) => {
        nextMessages = opts.append
          ? [...current, ...res.messages.filter((m) => !current.some((old) => old.id === m.id))]
          : opts.silent
            ? mergeIncrementalMessages(current, res.messages, res.hasMore)
            : res.messages;
        return nextMessages;
      });
      setPageToken((current) => (opts.silent && !opts.append && res.hasMore && current ? current : res.nextPageToken));
      setHasMore(res.hasMore);
      if (!opts.append && !opts.silent) setSelectedIds(new Set());
      if (!opts.append) {
        saveMailSnapshot((prev) => ({
          ...prev,
          lists: {
            ...prev.lists,
            [targetKey]: {
              messages: res.messages,
              drafts: [],
              nextPageToken: res.nextPageToken,
              hasMore: res.hasMore,
              updatedAt: Date.now(),
            },
          },
        }));
      }
    } catch (error) {
      if (!opts.signal?.aborted && gen === listGenRef.current && (error as Error).name !== 'AbortError') {
        setListError((error as Error).message || t`读取邮件列表失败`);
      }
    } finally {
      if (!opts.signal?.aborted && gen === listGenRef.current) {
        setLoadingList(false);
        setRefreshingList(false);
      }
    }
  }, [activeAccount, navTarget, searchQuery, unreadOnly]);

  useEffect(() => {
    if (!activeAccount || activeAccount.status !== 'ready') return;
    const snap = loadMailSnapshot();
    const cachedFolders = snap?.foldersByAccount[activeAccount.id];
    const cachedLabels = snap?.labelsByAccount[activeAccount.id];
    if (cachedFolders) setFolders(cachedFolders);
    if (cachedLabels) setLabels(cachedLabels);
    const controller = new AbortController();
    void loadMeta(activeAccount.id, controller.signal);
    return () => controller.abort();
  }, [activeAccount?.id, activeAccount?.status, loadMeta]);

  useEffect(() => {
    if (!activeAccount || activeAccount.status !== 'ready' || !currentListKey) return;
    const cached = loadMailSnapshot()?.lists[currentListKey];
    if (cached) {
      setMessages(cached.messages);
      setDrafts(cached.drafts);
      setPageToken(cached.nextPageToken);
      setHasMore(cached.hasMore);
    }
    const controller = new AbortController();
    // Always revalidate silently when cached rows are already on screen.
    void loadList({ signal: controller.signal, silent: Boolean(cached) });
    return () => controller.abort();
  }, [activeAccount?.id, activeAccount?.status, currentListKey, loadList]);

  useVisibleInterval(() => {
    if (activeAccount?.status === 'ready' && !compose) void loadList({ silent: true });
  }, MAIL_BUDGET.pollIntervalMs, activeAccount?.status === 'ready');

  const openMessage = useCallback(async (summary: MailMessageSummary) => {
    if (!activeAccount) return;
    setCompose(undefined);
    setActiveId(summary.id);
    setDetailError(undefined);
    const detailKey = `${activeAccount.id}|${activeAccount.capabilities.threads && summary.threadId ? `t:${summary.threadId}` : `m:${summary.id}`}`;
    const cached = getCachedDetail(detailKey);
    if (cached) {
      setActiveThread(cached.thread);
      setActiveMessage(cached.message);
      setLoadingDetail(false);
    } else {
      setLoadingDetail(true);
    }
    const gen = ++detailGenRef.current;
    try {
      if (activeAccount.capabilities.threads && summary.threadId) {
        const thread = await api.mailThread(activeAccount.id, summary.threadId, true);
        if (gen !== detailGenRef.current) return;
        const latest = thread.messages[thread.messages.length - 1];
        setActiveThread(thread);
        setActiveMessage(latest);
        if (latest) setCachedDetail(detailKey, { thread, message: latest, updatedAt: Date.now() });
      } else {
        const message = await api.mailMessage(activeAccount.id, summary.id, true);
        if (gen !== detailGenRef.current) return;
        setActiveThread(undefined);
        setActiveMessage(message);
        setCachedDetail(detailKey, { message, updatedAt: Date.now() });
      }
      if (summary.unread) {
        void api.modifyMailMessages(activeAccount.id, { messageIds: [summary.id], removeLabels: ['UNREAD'] })
          .then(() => {
            setMessages((items) => {
              const next = items.map((m) => m.id === summary.id ? { ...m, unread: false } : m);
              if (activeKeyRef.current) {
                saveMailSnapshot((prev) => {
                  const list = prev.lists[activeKeyRef.current];
                  if (!list) return prev;
                  return {
                    ...prev,
                    lists: {
                      ...prev.lists,
                      [activeKeyRef.current]: { ...list, messages: list.messages.map((m) => m.id === summary.id ? { ...m, unread: false } : m) },
                    },
                  };
                });
              }
              return next;
            });
            updateCachedDetailMessage(summary.id, (msg) => ({ ...msg, unread: false }));
          })
          .catch(() => undefined);
      }
    } catch (error) {
      if (gen === detailGenRef.current && !cached) setDetailError((error as Error).message || t`读取邮件正文失败`);
    } finally {
      if (gen === detailGenRef.current) setLoadingDetail(false);
    }
  }, [activeAccount]);

  const openDraft = useCallback((draft: MailDraft) => {
    setActiveId(draft.id);
    setActiveThread(undefined);
    setActiveMessage(undefined);
    setCompose({
      draftId: draft.id,
      mode: draft.mode ?? 'new',
      ...(draft.replyToMessageId ? { replyToMessageId: draft.replyToMessageId } : {}),
      to: draft.to.map((p) => p.email).join(', '),
      cc: (draft.cc ?? []).map((p) => p.email).join(', '),
      subject: draft.subject,
      body: draft.bodyText ?? draft.bodyHtml ?? '',
      ...(draft.webUrl ? { webUrl: draft.webUrl } : {}),
    });
  }, []);

  const startCompose = useCallback((mode: ComposeState['mode'], source?: MailMessage) => {
    const to = mode === 'reply' && source ? source.from.email
      : mode === 'reply_all' && source ? [source.from.email, ...source.to.map((p) => p.email)].filter(Boolean).join(', ')
        : '';
    const cc = mode === 'reply_all' && source ? (source.cc ?? []).map((p) => p.email).join(', ') : '';
    const prefix = mode === 'forward' ? 'Fwd: ' : mode === 'new' ? '' : 'Re: ';
    const baseSubject = source?.subject ?? '';
    const subject = prefix && baseSubject && !baseSubject.toLowerCase().startsWith(prefix.trim().toLowerCase()) ? `${prefix}${baseSubject}` : baseSubject;
    setCompose({
      mode,
      ...(source && mode !== 'new' ? { replyToMessageId: source.id } : {}),
      to,
      cc,
      subject,
      body: '',
    });
  }, []);

  const toggleFlag = useCallback(async (summary: MailMessageSummary) => {
    if (!activeAccount) return;
    const next = !summary.flagged;
    const apply = (items: MailMessageSummary[]) => items.map((m) => m.id === summary.id ? { ...m, flagged: next } : m);
    setMessages(apply);
    updateCachedDetailMessage(summary.id, (msg) => ({ ...msg, flagged: next }));
    try {
      await api.modifyMailMessages(activeAccount.id, {
        messageIds: [summary.id],
        ...(next ? { addLabels: ['FLAGGED'] } : { removeLabels: ['FLAGGED'] }),
      });
      if (activeKeyRef.current) {
        saveMailSnapshot((prev) => {
          const list = prev.lists[activeKeyRef.current];
          if (!list) return prev;
          return {
            ...prev,
            lists: { ...prev.lists, [activeKeyRef.current]: { ...list, messages: apply(list.messages) } },
          };
        });
      }
    } catch (error) {
      setMessages((items) => items.map((m) => m.id === summary.id ? { ...m, flagged: !next } : m));
      updateCachedDetailMessage(summary.id, (msg) => ({ ...msg, flagged: !next }));
      toast.error((error as Error).message || t`更新旗标失败`);
    }
  }, [activeAccount]);

  const modifyBatch = useCallback(async (ids: string[], input: { addLabels?: string[]; removeLabels?: string[]; moveToFolder?: string }, doneMessage: string) => {
    if (!activeAccount || !ids.length) return;
    try {
      await api.modifyMailMessages(activeAccount.id, { messageIds: ids, ...input });
      toast.success(doneMessage);
      await loadList({ silent: true });
      if (input.moveToFolder && activeId && ids.includes(activeId)) {
        setActiveId(undefined);
        setActiveMessage(undefined);
        setActiveThread(undefined);
      }
    } catch (error) {
      toast.error((error as Error).message || t`操作未完成`);
    }
  }, [activeAccount, activeId, loadList]);

  const trashBatch = useCallback(async (ids: string[]) => {
    if (!activeAccount || !ids.length) return;
    const ok = await confirmDialog({
      title: t`移入已删除`,
      description: t`将 ${ids.length} 封邮件移入已删除文件夹？`,
      confirmLabel: t`移入已删除`,
      destructive: true,
    });
    if (!ok) return;
    try {
      await api.trashMailMessages(activeAccount.id, ids);
      toast.success(t`已移入已删除`);
      if (activeId && ids.includes(activeId)) {
        setActiveId(undefined);
        setActiveMessage(undefined);
        setActiveThread(undefined);
      }
      await loadList({ silent: true });
    } catch (error) {
      toast.error((error as Error).message || t`删除未完成`);
    }
  }, [activeAccount, activeId, loadList]);

  const saveDraft = useCallback(async (): Promise<MailDraft | undefined> => {
    if (!activeAccount || !compose) return undefined;
    setCompose((prev) => prev ? { ...prev, saving: true } : prev);
    const payload: MailDraftInput = {
      mode: compose.mode,
      ...(compose.replyToMessageId ? { replyToMessageId: compose.replyToMessageId } : {}),
      to: parseAddressList(compose.to),
      ...(compose.cc.trim() ? { cc: parseAddressList(compose.cc) } : {}),
      subject: compose.subject,
      body: compose.body,
      plainText: false,
    };
    try {
      const saved = compose.draftId
        ? await api.updateMailDraft(activeAccount.id, compose.draftId, payload)
        : await api.createMailDraft(activeAccount.id, payload);
      setCompose((prev) => prev ? { ...prev, draftId: saved.id, webUrl: saved.webUrl, saving: false } : prev);
      toast.success(t`已保存草稿`);
      return saved;
    } catch (error) {
      setCompose((prev) => prev ? { ...prev, saving: false } : prev);
      toast.error((error as Error).message || t`保存草稿失败`);
      return undefined;
    }
  }, [activeAccount, compose]);

  const sendCompose = useCallback(async () => {
    if (!activeAccount || !compose) return;
    const to = parseAddressList(compose.to);
    if (!to.length) {
      toast.error(t`请填写至少一个收件人`);
      return;
    }
    const ok = await confirmDialog({
      title: t`确认发送邮件`,
      description: t`收件人：${to.join(', ')}\n主题：${compose.subject || t`（无主题）`}`,
      confirmLabel: t`发送`,
    });
    if (!ok) return;
    const saved = await saveDraft();
    if (!saved) return;
    setCompose((prev) => prev ? { ...prev, sending: true } : prev);
    try {
      await api.sendMailDraft(activeAccount.id, saved.id);
      toast.success(t`邮件已发送`);
      setCompose(undefined);
      if (navTarget.kind === 'drafts') await loadList();
    } catch (error) {
      setCompose((prev) => prev ? { ...prev, sending: false } : prev);
      toast.error((error as Error).message || t`发送失败`);
    }
  }, [activeAccount, compose, navTarget.kind, loadList, saveDraft]);

  const handleReceipt = useCallback(async (message: MailMessage, action: 'send' | 'decline') => {
    if (!activeAccount) return;
    if (action === 'send') {
      const ok = await confirmDialog({
        title: t`发送已读回执`,
        description: t`向 ${message.from.email} 发送「已阅读」回执？`,
        confirmLabel: t`发送回执`,
      });
      if (!ok) return;
    }
    try {
      await api.respondMailReceipt(activeAccount.id, message.id, action);
      toast.success(action === 'send' ? t`已发送回执` : t`已忽略回执请求`);
      setActiveMessage((prev) => prev && prev.id === message.id ? { ...prev, readReceiptRequested: false } : prev);
    } catch (error) {
      toast.error((error as Error).message || t`处理回执失败`);
    }
  }, [activeAccount]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const tag = (event.target as HTMLElement | null)?.tagName;
      const editing = tag === 'INPUT' || tag === 'TEXTAREA' || (event.target as HTMLElement | null)?.isContentEditable;
      if (event.key === '/' && !editing) {
        event.preventDefault();
        searchRef.current?.focus();
        return;
      }
      if (event.key === 'Escape') {
        if (compose) setCompose(undefined);
        else if (activeId) { setActiveId(undefined); setActiveMessage(undefined); setActiveThread(undefined); }
        return;
      }
      if (editing || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === 'c') { event.preventDefault(); startCompose('new'); return; }
      if (!messages.length || navTarget.kind === 'drafts') return;
      const index = messages.findIndex((m) => m.id === activeId);
      if (event.key === 'j') {
        event.preventDefault();
        const next = messages[Math.min(index + 1, messages.length - 1)];
        if (next) void openMessage(next);
      } else if (event.key === 'k') {
        event.preventDefault();
        const prev = messages[Math.max(index - 1, 0)];
        if (prev) void openMessage(prev);
      } else if (activeMessage && event.key === 'r') {
        event.preventDefault();
        startCompose('reply', activeMessage);
      } else if (activeMessage && event.key === 'a') {
        event.preventDefault();
        startCompose('reply_all', activeMessage);
      } else if (activeMessage && event.key === 'f') {
        event.preventDefault();
        startCompose('forward', activeMessage);
      } else if (activeMessage && event.key === 'e') {
        event.preventDefault();
        void modifyBatch([activeMessage.id], { moveToFolder: 'ARCHIVE' }, t`已归档`);
      } else if (activeMessage && event.key === 's') {
        const current = messages.find((m) => m.id === activeMessage.id);
        if (current) void toggleFlag(current);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeId, activeMessage, compose, messages, modifyBatch, navTarget.kind, openMessage, startCompose, toggleFlag]);

  const allSelected = messages.length > 0 && messages.every((m) => selectedIds.has(m.id));
  const someSelected = selectedIds.size > 0;
  const showingDetailMobile = Boolean(compose || activeId);

  const header = (
    <PageHeader
      title={pageTitle}
      sidebarCollapsed={Boolean(sidebarCollapsed)}
      onOpenSidebar={onOpenSidebar ?? (() => {})}
      onExpandSidebar={onExpandSidebar ?? (() => {})}
      actions={
        <div className="flex items-center gap-1">
          {activeAccount?.status === 'ready' && (
            <Tip label={t`刷新`}>
              <Button variant="ghost" size="icon-sm" aria-label={t`刷新`} onClick={() => { void loadMailState(); void loadList({ silent: messages.length > 0 || drafts.length > 0 }); }}>
                {/* motion-loop: background mail refresh indicator */}
                <IconRefreshCw className={cn('size-4', (refreshingList || (loadingList && (messages.length > 0 || drafts.length > 0))) && 'motion-safe:animate-spin')} />
              </Button>
            </Tip>
          )}
          {onOpenPlugins && (
            <Button variant="ghost" size="sm" onClick={onOpenPlugins}>{t`管理邮箱插件`}</Button>
          )}
          {onClose && (
            <Button variant="ghost" size="icon-sm" aria-label={t`关闭`} onClick={onClose}>
              <IconX className="size-4" />
            </Button>
          )}
        </div>
      }
    />
  );

  if (loadingState) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-bg">
        {header}
        <div className="flex flex-1 items-center justify-center"><Spinner /></div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-bg">
        {header}
        <div className="p-6">
          <Notice tone="danger" role="alert">{loadError}</Notice>
        </div>
      </div>
    );
  }

  if (!providerCount || !accounts.length) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-bg">
        {header}
        <div className="flex flex-1 items-center justify-center p-6">
          <EmptyState
            title={providerCount ? t`还没有可用的邮箱账号` : t`尚未启用邮箱插件`}
            description={providerCount ? t`请先在插件设置中完成登录和授权。` : t`在插件中心安装并启用飞书邮箱等提供商插件后即可在此收发邮件。`}
          >
            {onOpenPlugins && <Button variant="primary" onClick={onOpenPlugins}>{t`打开插件中心`}</Button>}
          </EmptyState>
        </div>
      </div>
    );
  }

  if (activeAccount && activeAccount.status !== 'ready') {
    return (
      <div className="flex h-full min-h-0 flex-col bg-bg">
        {header}
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-4 p-6">
          <Notice tone="warning">
            <div className="flex flex-col gap-2">
              <div className="font-medium text-fg">{activeAccount.email || t`邮箱需要登录`}</div>
              <div className="text-sm text-fg-2">{activeAccount.statusMessage ?? t`请完成授权后再查看邮件。`}</div>
              {activeAccount.hints?.loginCommand && (
                <code className="rounded-md bg-bg-subtle px-2 py-1 font-mono text-xs text-fg">{activeAccount.hints.loginCommand}</code>
              )}
            </div>
          </Notice>
          <div className="flex gap-2">
            <Button variant="primary" onClick={() => void loadMailState()}>{t`重新检查`}</Button>
            {onOpenPlugins && <Button variant="secondary" onClick={onOpenPlugins}>{t`前往插件设置`}</Button>}
          </div>
        </div>
      </div>
    );
  }

  const threadMessages = activeThread?.messages ?? (activeMessage ? [activeMessage] : []);

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-bg">
      {header}
      <div className="flex min-h-0 flex-1 overflow-hidden border-t border-line">
        {/* Left Navigation Column */}
        <aside className="hidden w-52 shrink-0 flex-col gap-3 overflow-y-auto border-r border-line bg-sidebar p-3 md:flex">
          {accounts.length > 1 && (
            <Select
              label={t`选择邮箱账号`}
              value={accountId}
              onChange={(value) => { setAccountId(value); setActiveId(undefined); setActiveMessage(undefined); setActiveThread(undefined); setCompose(undefined); }}
              options={accounts.map((a) => ({ value: a.id, label: a.email || a.displayName || a.id }))}
            />
          )}

          <div className="relative">
            <IconSearch className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-fg-4" />
            <Input
              ref={searchRef}
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') setSearchQuery(searchInput.trim());
                if (event.key === 'Escape') { setSearchInput(''); setSearchQuery(''); }
              }}
              placeholder={t`搜索邮件 (/)`}
              className="pl-8 pr-7"
            />
            {searchInput && (
              <button
                type="button"
                aria-label={t`清除搜索`}
                onClick={() => { setSearchInput(''); setSearchQuery(''); }}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-fg-4 hover:text-fg"
              >
                <IconX className="size-3.5" />
              </button>
            )}
          </div>

          <Button variant="primary" className="w-full justify-center" onClick={() => startCompose('new')}>
            <IconPlus className="size-4" />
            <span>{t`写邮件`}</span>
          </Button>

          <nav className="flex flex-col gap-0.5" aria-label={t`邮箱文件夹`}>
            {systemFolders.map((folder) => {
              const Icon = folderIcon(folder);
              const selected = navTarget.kind === 'folder' && navTarget.id === folder.id;
              return (
                <button
                  key={folder.id}
                  type="button"
                  onClick={() => { setNavTarget({ kind: 'folder', id: folder.id, label: folder.name, system: folder.system }); setCompose(undefined); }}
                  className={cn(
                    'flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-sm transition-colors',
                    selected ? 'bg-elevated font-medium text-fg shadow-xs' : 'text-fg-2 hover:bg-hover hover:text-fg',
                  )}
                >
                  <Icon className="size-4 shrink-0 text-fg-3" />
                  <span className="min-w-0 flex-1 truncate">{folder.name}</span>
                  {folder.unreadCount !== undefined && folder.unreadCount > 0 && (
                    <span className="shrink-0 text-xs tabular-nums text-fg-3">{folder.unreadCount}</span>
                  )}
                </button>
              );
            })}

            <button
              type="button"
              onClick={() => { setNavTarget({ kind: 'flagged' }); setCompose(undefined); }}
              className={cn(
                'flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-sm transition-colors',
                navTarget.kind === 'flagged' ? 'bg-elevated font-medium text-fg shadow-xs' : 'text-fg-2 hover:bg-hover hover:text-fg',
              )}
            >
              <IconStar className="size-4 shrink-0 text-fg-3" />
              <span className="min-w-0 flex-1 truncate">{t`已加旗标`}</span>
            </button>

            <button
              type="button"
              onClick={() => { setNavTarget({ kind: 'drafts' }); setCompose(undefined); }}
              className={cn(
                'flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-sm transition-colors',
                navTarget.kind === 'drafts' ? 'bg-elevated font-medium text-fg shadow-xs' : 'text-fg-2 hover:bg-hover hover:text-fg',
              )}
            >
              <IconFileText className="size-4 shrink-0 text-fg-3" />
              <span className="min-w-0 flex-1 truncate">{t`草稿箱`}</span>
            </button>
          </nav>

          {customFolders.length > 0 && (
            <div className="flex flex-col gap-0.5 pt-2">
              <div className="px-2.5 pb-1 text-2xs font-medium text-fg-4">{t`文件夹`}</div>
              {customFolders.map((folder) => {
                const selected = navTarget.kind === 'folder' && navTarget.id === folder.id;
                return (
                  <button
                    key={folder.id}
                    type="button"
                    onClick={() => { setNavTarget({ kind: 'folder', id: folder.id, label: folder.name }); setCompose(undefined); }}
                    className={cn(
                      'flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-sm transition-colors',
                      selected ? 'bg-elevated font-medium text-fg shadow-xs' : 'text-fg-2 hover:bg-hover hover:text-fg',
                    )}
                  >
                    <IconFolder className="size-4 shrink-0 text-fg-3" />
                    <span className="min-w-0 flex-1 truncate">{folder.name}</span>
                  </button>
                );
              })}
            </div>
          )}

          {labels.length > 0 && (
            <div className="flex flex-col gap-0.5 pt-2">
              <div className="px-2.5 pb-1 text-2xs font-medium text-fg-4">{t`标签`}</div>
              {labels.map((label) => {
                const selected = navTarget.kind === 'label' && navTarget.id === label.id;
                return (
                  <button
                    key={label.id}
                    type="button"
                    onClick={() => { setNavTarget({ kind: 'label', id: label.id, label: label.name }); setCompose(undefined); }}
                    className={cn(
                      'flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-sm transition-colors',
                      selected ? 'bg-elevated font-medium text-fg shadow-xs' : 'text-fg-2 hover:bg-hover hover:text-fg',
                    )}
                  >
                    <IconTag className="size-4 shrink-0 text-fg-3" />
                    <span className="min-w-0 flex-1 truncate">{label.name}</span>
                  </button>
                );
              })}
            </div>
          )}

          {activeAccount && (
            <div className="mt-auto flex items-center gap-2 px-2 pt-3 text-xs text-fg-4">
              <StatusDot tone="success" />
              <span className="min-w-0 truncate">{activeAccount.email}</span>
            </div>
          )}
        </aside>

        {/* Middle Message List Column */}
        <section className={cn('flex min-h-0 w-full flex-col border-r border-line bg-bg md:w-80 md:shrink-0 xl:w-96', showingDetailMobile && 'max-md:hidden')}>
          <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-line px-3">
            <div className="flex min-w-0 items-center gap-2">
              {navTarget.kind !== 'drafts' && (
                <Checkbox
                  aria-label={t`全选当前页邮件`}
                  checked={allSelected ? true : someSelected ? 'indeterminate' : false}
                  onCheckedChange={(checked) => {
                    if (checked) setSelectedIds(new Set(messages.map((m) => m.id)));
                    else setSelectedIds(new Set());
                  }}
                />
              )}
              <span className="truncate text-sm font-medium text-fg">{someSelected ? t`已选 ${selectedIds.size} 项` : activeListTitle}</span>
            </div>

            {someSelected ? (
              <div className="flex shrink-0 items-center gap-1">
                <Tip label={t`标为已读`}>
                  <Button variant="ghost" size="xs" onClick={() => void modifyBatch([...selectedIds], { removeLabels: ['UNREAD'] }, t`已标为已读`)}>
                    {t`已读`}
                  </Button>
                </Tip>
                <Tip label={t`归档`}>
                  <Button variant="ghost" size="icon-sm" aria-label={t`归档`} onClick={() => void modifyBatch([...selectedIds], { moveToFolder: 'ARCHIVE' }, t`已归档`)}>
                    <IconArchive className="size-3.5" />
                  </Button>
                </Tip>
                <Tip label={t`移入已删除`}>
                  <Button variant="ghost" size="icon-sm" aria-label={t`移入已删除`} onClick={() => void trashBatch([...selectedIds])}>
                    <IconTrash2 className="size-3.5" />
                  </Button>
                </Tip>
              </div>
            ) : (
              <div className="flex shrink-0 items-center gap-1">
                {navTarget.kind !== 'drafts' && (
                  <Button variant={unreadOnly ? 'secondary' : 'ghost'} size="xs" onClick={() => setUnreadOnly((v) => !v)}>
                    {t`未读`}
                  </Button>
                )}
                <Button variant="ghost" size="icon-sm" className="md:hidden" aria-label={t`写邮件`} onClick={() => startCompose('new')}>
                  <IconPlus className="size-4" />
                </Button>
              </div>
            )}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto">
            {listError && (
              <div className="flex flex-col gap-2 p-3">
                <Notice tone="danger" role="alert">{listError}</Notice>
                <Button variant="secondary" size="xs" onClick={() => void loadList()}>{t`重试`}</Button>
              </div>
            )}
            {loadingList && !messages.length && !drafts.length ? (
              <div className="flex h-40 items-center justify-center"><Spinner /></div>
            ) : navTarget.kind === 'drafts' ? (
              drafts.length ? drafts.map((draft) => (
                <button
                  key={draft.id}
                  type="button"
                  onClick={() => openDraft(draft)}
                  className={cn(
                    'flex w-full flex-col gap-1 border-b border-line px-3 py-2.5 text-left transition-colors',
                    activeId === draft.id ? 'bg-elevated' : 'hover:bg-hover',
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-xs font-medium text-fg-2">{draft.to.map((p) => p.name || p.email).join(', ') || t`（无收件人）`}</span>
                    {draft.updatedAt && <span className="shrink-0 text-2xs tabular-nums text-fg-4">{formatShortDate(draft.updatedAt)}</span>}
                  </div>
                  <div className="truncate text-sm font-medium text-fg">{draft.subject || t`（无主题）`}</div>
                  <div className="line-clamp-1 text-xs text-fg-3">{draft.bodyText || ''}</div>
                </button>
              )) : (
                <div className="p-6"><EmptyState title={t`草稿箱为空`} /></div>
              )
            ) : messages.length ? (
              <>
                {messages.map((item) => {
                  const selected = activeId === item.id;
                  const checked = selectedIds.has(item.id);
                  return (
                    <div
                      key={item.id}
                      className={cn(
                        'group flex items-start gap-2 border-b border-line px-3 py-2.5 transition-colors',
                        selected ? 'bg-elevated' : 'hover:bg-hover',
                      )}
                    >
                      <div className="flex shrink-0 items-center gap-1.5 pt-1">
                        <span className={cn('size-2 rounded-full', item.unread ? 'bg-accent' : 'bg-transparent')} aria-hidden />
                        <Checkbox
                          aria-label={t`选择邮件`}
                          checked={checked}
                          onCheckedChange={(on) => {
                            setSelectedIds((prev) => {
                              const next = new Set(prev);
                              if (on) next.add(item.id);
                              else next.delete(item.id);
                              return next;
                            });
                          }}
                        />
                      </div>
                      <button type="button" onClick={() => void openMessage(item)} className="min-w-0 flex-1 text-left">
                        <div className="flex items-center justify-between gap-2">
                          <span className={cn('truncate text-xs', item.unread ? 'font-semibold text-fg' : 'text-fg-2')}>
                            {item.from.name || item.from.email}
                          </span>
                          <span className="shrink-0 text-2xs tabular-nums text-fg-4">{formatShortDate(item.date)}</span>
                        </div>
                        <div className={cn('mt-0.5 truncate text-sm', item.unread ? 'font-semibold text-fg' : 'font-medium text-fg-2')}>
                          {item.subject || t`（无主题）`}
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5">
                          <span className="min-w-0 flex-1 truncate text-xs text-fg-3">{item.snippet}</span>
                          {item.hasAttachments && <IconPaperclip className="size-3 shrink-0 text-fg-4" />}
                        </div>
                      </button>
                      <button
                        type="button"
                        aria-label={item.flagged ? t`取消旗标` : t`加旗标`}
                        onClick={() => void toggleFlag(item)}
                        className="mt-0.5 shrink-0 p-0.5 text-fg-4 hover:text-fg"
                      >
                        {item.flagged ? <IconStarFilled className="size-3.5 text-warning" /> : <IconStar className="size-3.5" />}
                      </button>
                    </div>
                  );
                })}
                {hasMore && pageToken && (
                  <div className="flex justify-center p-3">
                    <Button variant="secondary" size="sm" onClick={() => void loadList({ append: true, token: pageToken })}>
                      {t`加载更多`}
                    </Button>
                  </div>
                )}
              </>
            ) : (
              <div className="p-6">
                <EmptyState
                  title={searchQuery ? t`没有匹配的邮件` : t`这里没有邮件`}
                >
                  {searchQuery && <Button variant="secondary" size="sm" onClick={() => { setSearchInput(''); setSearchQuery(''); }}>{t`清除搜索`}</Button>}
                </EmptyState>
              </div>
            )}
          </div>
        </section>

        {/* Right Reading / Compose Column */}
        <main className={cn('flex min-h-0 min-w-0 flex-1 flex-col bg-bg', !showingDetailMobile && 'max-md:hidden')}>
          {compose ? (
            <div className="flex h-full min-h-0 flex-col">
              <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-line px-4">
                <div className="flex items-center gap-2">
                  <Button variant="ghost" size="icon-sm" className="md:hidden" aria-label={t`返回列表`} onClick={() => setCompose(undefined)}>
                    <IconArrowLeft className="size-4" />
                  </Button>
                  <span className="text-sm font-medium text-fg">
                    {compose.mode === 'reply' ? t({ message: '回复', context: 'mail-reply' }) : compose.mode === 'reply_all' ? t`回复全部` : compose.mode === 'forward' ? t`转发` : t`新邮件`}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <Button variant="secondary" size="sm" busy={compose.saving} onClick={() => void saveDraft()}>{t`存草稿`}</Button>
                  <Button variant="primary" size="sm" busy={compose.sending} onClick={() => void sendCompose()}>
                    <IconSend className="size-3.5" />
                    <span>{t`发送`}</span>
                  </Button>
                  <Button variant="ghost" size="icon-sm" aria-label={t`关闭`} onClick={() => setCompose(undefined)}>
                    <IconX className="size-4" />
                  </Button>
                </div>
              </div>
              <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
                <Field label={t`收件人`}>
                  <Input value={compose.to} onChange={(e) => setCompose((p) => p ? { ...p, to: e.target.value } : p)} placeholder="alice@example.com" />
                </Field>
                <Field label={t`抄送`}>
                  <Input value={compose.cc} onChange={(e) => setCompose((p) => p ? { ...p, cc: e.target.value } : p)} placeholder="optional@example.com" />
                </Field>
                <Field label={t({ message: '主题', context: 'mail-subject' })}>
                  <Input value={compose.subject} onChange={(e) => setCompose((p) => p ? { ...p, subject: e.target.value } : p)} />
                </Field>
                <Field label={t`正文`} className="flex min-h-0 flex-1 flex-col">
                  <Textarea
                    value={compose.body}
                    onChange={(e) => setCompose((p) => p ? { ...p, body: e.target.value } : p)}
                    className="min-h-60 flex-1"
                    placeholder={t`支持纯文本或基础 HTML 排版`}
                  />
                </Field>
                {compose.webUrl && (
                  <a href={compose.webUrl} target="_blank" rel="noreferrer" className="text-xs text-accent hover:underline">
                    {t`在原邮箱客户端中打开草稿`}
                  </a>
                )}
              </div>
            </div>
          ) : loadingDetail ? (
            <div className="flex flex-1 items-center justify-center"><Spinner /></div>
          ) : detailError ? (
            <div className="p-6"><Notice tone="danger" role="alert">{detailError}</Notice></div>
          ) : activeMessage ? (
            <div className="flex h-full min-h-0 flex-col">
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2">
                <div className="flex items-center gap-1">
                  <Button variant="ghost" size="icon-sm" className="md:hidden" aria-label={t`返回列表`} onClick={() => { setActiveId(undefined); setActiveMessage(undefined); setActiveThread(undefined); }}>
                    <IconArrowLeft className="size-4" />
                  </Button>
                  <Button variant="secondary" size="xs" onClick={() => startCompose('reply', activeMessage)}>{t({ message: '回复', context: 'mail-reply' })}</Button>
                  <Button variant="secondary" size="xs" onClick={() => startCompose('reply_all', activeMessage)}>{t`回复全部`}</Button>
                  <Button variant="secondary" size="xs" onClick={() => startCompose('forward', activeMessage)}>{t`转发`}</Button>
                </div>
                <div className="flex items-center gap-1">
                  <Button variant="ghost" size="xs" onClick={() => setPreferPlain((v) => !v)}>
                    {preferPlain ? t`查看排版` : t`纯文本`}
                  </Button>
                  <Tip label={t`归档`}>
                    <Button variant="ghost" size="icon-sm" aria-label={t`归档`} onClick={() => void modifyBatch([activeMessage.id], { moveToFolder: 'ARCHIVE' }, t`已归档`)}>
                      <IconArchive className="size-4" />
                    </Button>
                  </Tip>
                  <Tip label={t`移入已删除`}>
                    <Button variant="ghost" size="icon-sm" aria-label={t`移入已删除`} onClick={() => void trashBatch([activeMessage.id])}>
                      <IconTrash2 className="size-4" />
                    </Button>
                  </Tip>
                </div>
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
                <h1 className="text-lg font-semibold text-fg">{activeThread?.subject || activeMessage.subject || t`（无主题）`}</h1>
                <div className="mt-4 flex flex-col gap-4">
                  {threadMessages.map((msg) => (
                    <article key={msg.id} className="flex flex-col gap-3 rounded-card border border-line bg-bg p-4">
                      {msg.risk && (
                        <Notice tone={msg.risk === 'danger' ? 'danger' : 'warning'}>
                          <div className="flex items-center gap-2 text-xs">
                            <IconShieldCheck className="size-4 shrink-0" />
                            <span>{msg.riskMessage ?? t`此邮件存在安全风险，请核实发件人身份。`}</span>
                          </div>
                        </Notice>
                      )}
                      {msg.readReceiptRequested && (
                        <Notice tone="accent">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <span>{t`发件人请求发送已读回执`}</span>
                            <div className="flex items-center gap-2">
                              <Button variant="secondary" size="xs" onClick={() => void handleReceipt(msg, 'send')}>{t`发送回执`}</Button>
                              <Button variant="ghost" size="xs" onClick={() => void handleReceipt(msg, 'decline')}>{t`忽略`}</Button>
                            </div>
                          </div>
                        </Notice>
                      )}
                      <header className="flex flex-wrap items-start justify-between gap-2 border-b border-line pb-3">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-baseline gap-2">
                            <span className="text-sm font-medium text-fg">{msg.from.name || msg.from.email}</span>
                            <span className="font-mono text-xs text-fg-3">&lt;{msg.from.email}&gt;</span>
                          </div>
                          <div className="mt-1 truncate text-xs text-fg-3">
                            {t`收件人：${msg.to.map((p) => p.email).join(', ')}`}
                          </div>
                          {msg.cc?.length ? (
                            <div className="truncate text-xs text-fg-4">
                              {t`抄送：${msg.cc.map((p) => p.email).join(', ')}`}
                            </div>
                          ) : null}
                        </div>
                        <time className="shrink-0 text-xs tabular-nums text-fg-4">{new Date(msg.date).toLocaleString()}</time>
                      </header>

                      {!preferPlain && msg.bodyHtml ? (
                        <iframe
                          title={msg.subject || t`邮件正文`}
                          sandbox=""
                          srcDoc={buildHtmlFrameDoc(msg.bodyHtml)}
                          className="h-[calc(100dvh-16rem)] min-h-96 w-full rounded-lg border border-line bg-bg"
                        />
                      ) : (
                        <pre className="whitespace-pre-wrap break-words font-sans text-sm leading-relaxed text-fg">
                          {msg.bodyText || msg.snippet || t`（无正文）`}
                        </pre>
                      )}

                      {msg.attachments.length > 0 && (
                        <div className="flex flex-wrap gap-2 border-t border-line pt-3">
                          {msg.attachments.map((att) => (
                            <a
                              key={att.id}
                              href={`/api/mail/accounts/${encodeURIComponent(activeAccount!.id)}/attachments/${encodeURIComponent(msg.id)}/${encodeURIComponent(att.id)}`}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-subtle px-2.5 py-1 text-xs text-fg-2 hover:bg-hover hover:text-fg"
                            >
                              <IconPaperclip className="size-3.5 shrink-0" />
                              <span className="max-w-56 truncate">{att.filename}</span>
                            </a>
                          ))}
                        </div>
                      )}
                    </article>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            <div className="flex flex-1 items-center justify-center p-6">
              <EmptyState
                title={t`选择一封邮件开始阅读`}
                description={t`按 j / k 切换邮件，按 c 写新邮件，按 / 搜索。`}
              >
                <Button variant="secondary" onClick={() => startCompose('new')}>{t`写邮件`}</Button>
              </EmptyState>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
