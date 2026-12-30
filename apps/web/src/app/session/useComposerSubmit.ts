import { useRef, useState, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { Attachment } from '@contracts';
import { isAgentReference, isSessionReference, type PromptContextReference } from '@/lib/api';
import { stripAgentPickerSlots } from './agentMentions';
import { unsavedDrafts } from './composerDraft';
import { attachmentSizeError, type PendingUpload } from './composerAttachmentIntake';
import { joinPastedTextCards, type PastedTextCard } from './composerPastedText';
import { joinQuotes } from './quotes';
import { leadingSlashCommand } from './slashMenu';
import type { SlashCommand } from './model';

interface UseComposerSubmitOptions {
  inlineAttachmentsOnly?: boolean;
  commands?: readonly SlashCommand[];
  storageKey: string;
  serverActionDisabled: boolean;
  submitDisabled?: boolean;
  dictating: boolean;
  isMobile: boolean;
  referencesEnabled: boolean;
  sessionMentions: boolean;
  agentCandidatesCount: number;
  scheduledAt: Date | null;
  setScheduledAt: Dispatch<SetStateAction<Date | null>>;
  textRef: MutableRefObject<string>;
  quotesRef: MutableRefObject<string[]>;
  pastedTextsRef?: MutableRefObject<PastedTextCard[]>;
  textRevisionRef: MutableRefObject<number>;
  attachmentsRef: MutableRefObject<Attachment[]>;
  pendingUploadsRef: MutableRefObject<PendingUpload[]>;
  referencesRef: MutableRefObject<PromptContextReference[]>;
  referencesRevisionRef: MutableRefObject<number>;
  mountedRef: MutableRefObject<boolean>;
  pendingDraftRef: MutableRefObject<unknown>;
  draftTimerRef: MutableRefObject<number | undefined>;
  blurTimerRef: MutableRefObject<number | undefined>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  updateText: (next: string) => void;
  updateQuotes: (next: string[]) => void;
  clearPastedTexts?: () => void;
  updateAttachments: (updater: Attachment[] | ((current: Attachment[]) => Attachment[])) => void;
  updateReferences: (next: PromptContextReference[]) => void;
  resetDroppedMentions: () => void;
  clearTrigger: () => void;
  saveDraft: (key: string, draft: ReturnType<UseComposerSubmitOptions['currentDraft']>) => void;
  currentDraft: () => { text: string; attachments: Attachment[]; pendingUploads?: PendingUpload[]; references: PromptContextReference[] };
  setFocused: (focused: boolean) => void;
  onSubmit: (
    text: string,
    attachments: Attachment[],
    references: PromptContextReference[],
    onStored?: () => boolean,
  ) => boolean | void | Promise<boolean | void>;
  onSendLater?: (
    text: string,
    attachments: Attachment[],
    references: PromptContextReference[],
    at: Date,
  ) => boolean | void | Promise<boolean | void>;
  onSubmitPersisted?: (unmounted?: boolean) => void;
  onError: (message: string) => void;
}

export function useComposerSubmit(options: UseComposerSubmitOptions) {
  const { t } = useLingui();
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);

  const submit = async (later?: Date) => {
    const {
      storageKey,
      serverActionDisabled,
      submitDisabled,
      dictating,
      isMobile,
      referencesEnabled,
      sessionMentions,
      agentCandidatesCount,
      scheduledAt,
      setScheduledAt,
      textRef,
      quotesRef,
      pastedTextsRef,
      textRevisionRef,
      attachmentsRef,
      pendingUploadsRef,
      referencesRef,
      referencesRevisionRef,
      mountedRef,
      pendingDraftRef,
      draftTimerRef,
      blurTimerRef,
      textareaRef,
      updateText,
      updateQuotes,
      clearPastedTexts,
      updateAttachments,
      updateReferences,
      resetDroppedMentions,
      clearTrigger,
      saveDraft,
      currentDraft,
      setFocused,
      onSubmit,
      onSendLater,
      onSubmitPersisted,
      onError,
    } = options;
    const rawBody = stripAgentPickerSlots(textRef.current);
    const pastedCards = pastedTextsRef?.current ?? [];
    const body = joinPastedTextCards(pastedCards, rawBody);
    const targetLater = later ?? scheduledAt ?? undefined;
    if (!body.trim() || serverActionDisabled || submitDisabled || submittingRef.current || pendingUploadsRef.current.length > 0 || dictating) return;
    if (targetLater && !onSendLater) return;
    if (targetLater && targetLater.getTime() <= Date.now()) {
      onError(t`定时发送时间已过，请重新选择`);
      return;
    }
    // A Markdown quote prepended here would turn a command into a prompt, including for scheduled sends.
    const command = (quotesRef.current.length || pastedCards.length) && options.commands ? leadingSlashCommand(rawBody) : undefined;
    if (command && !options.commands?.some(item => item.name === command.name && item.kind === 'skill')) {
      onError(t`请先移除附件和引用`);
      return;
    }
    const prompt = joinQuotes(quotesRef.current, body);
    const submittedTextRevision = textRevisionRef.current;
    const submittedAttachments = [...attachmentsRef.current];
    // A home draft may have received a large task file before switching to a direct model.
    if (options.inlineAttachmentsOnly) {
      const reason = attachmentSizeError(submittedAttachments, true);
      if (reason) { onError(reason); return; }
    }
    const submittedReferences = referencesEnabled ? [...referencesRef.current] : [];
    if (submittedReferences.some(isSessionReference) && !sessionMentions) { onError(t`当前 Agent 无法读取会话引用`); return; }
    if (submittedReferences.some(isAgentReference) && !agentCandidatesCount) { onError(t`当前 Agent 无法调用其他 Agent`); return; }
    const submittedReferencesRevision = referencesRevisionRef.current;
    let stored = false;
    let draftSaved = true;
    // A durable Outbox takes ownership before POST. HTTP latency must not keep a second sendable copy.
    const onStored = () => {
      if (stored) return draftSaved;
      stored = true;
      if (targetLater) setScheduledAt(null);
      if (textRevisionRef.current === submittedTextRevision) {
        updateText('');
        if (quotesRef.current.length) updateQuotes([]);
        if (pastedCards.length) clearPastedTexts?.();
        resetDroppedMentions();
        clearTrigger();
      }
      if (submittedAttachments.length) {
        const submittedIds = new Set(submittedAttachments.map((attachment) => attachment.id));
        updateAttachments((current) => current.filter((attachment) => !submittedIds.has(attachment.id)));
      }
      // Once this composer is gone the host's list belongs to whichever one replaced it (a
      // conversation opened while the send was on its way); only this draft's copy is cleared.
      if (referencesEnabled && referencesRevisionRef.current === submittedReferencesRevision) {
        if (mountedRef.current) updateReferences([]); else referencesRef.current = [];
      }
      // Store what is left here rather than leaving it to the debounced effect: a submit that
      // navigates away unmounts this composer first, its unmount flush already wrote the sent
      // draft, and that draft would come back under the same key.
      if (storageKey) {
        pendingDraftRef.current = null;
        window.clearTimeout(draftTimerRef.current);
        if (!mountedRef.current && onSubmitPersisted) {
          // Another home composer may now own this key. It acknowledges against the accepted
          // request and synchronizes its own fresh input before the old receipt is removed.
          onSubmitPersisted(true);
        } else {
          saveDraft(storageKey, currentDraft());
          if (!unsavedDrafts.has(storageKey)) onSubmitPersisted?.();
        }
      }
      // Tapping Send on a phone dismisses the keyboard; give the transcript its space back.
      const ownerDocument = textareaRef.current?.ownerDocument;
      if (isMobile && ownerDocument && ownerDocument.activeElement !== textareaRef.current) {
        (ownerDocument.activeElement as HTMLElement | null)?.blur();
        window.clearTimeout(blurTimerRef.current);
        setFocused(false);
      }
      draftSaved = !storageKey || !unsavedDrafts.has(storageKey);
      return draftSaved;
    };
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const ok = targetLater
        ? await onSendLater!(prompt, submittedAttachments, submittedReferences, targetLater)
        : await onSubmit(prompt, submittedAttachments, submittedReferences, onStored);
      // Hosts without an Outbox retain their existing acknowledgement-after-success behavior.
      if (ok && !stored) onStored();
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return { submitting, submit };
}
