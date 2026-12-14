import { useCallback, useEffect, useRef, useState, type MutableRefObject, type RefObject } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { Attachment } from '@contracts';
import { api, apiFor, HttpError } from '@/lib/api';
import { createStore, type Store } from '@/lib/store';
import { errorMessage } from '@/lib/utils';
import { attachmentMimeType, planIntake, type CandidateFile, type PendingUpload } from './composerAttachmentIntake';
import { readBase64, readUploadData, uploadName } from './image-upload';

interface QueuedUpload {
  file: File;
  batch: symbol;
  // Only the chip subscribes. Chunk acknowledgements must not rewrite the saved draft.
  progress: Store<{ sent: number }>;
}

/**
 * Manages draft attachments and their in-flight uploads, retries, deduplication keys,
 * and cancellation across draft key switches and unmounts.
 */
export function useComposerUploads({
  projectId,
  serverId,
  inlineOnly,
  initialAttachments,
  initialPendingUploads,
  disabled,
  attachmentsAllowed,
  draftGenerationRef,
  fileInputRef,
  onError,
  refocusDraft,
}: {
  projectId: string;
  serverId?: string;
  inlineOnly?: boolean;
  initialAttachments: () => Attachment[];
  initialPendingUploads: () => PendingUpload[];
  disabled?: boolean;
  attachmentsAllowed?: boolean;
  draftGenerationRef: MutableRefObject<number>;
  fileInputRef: RefObject<HTMLInputElement | null>;
  onError: (message: string) => void;
  refocusDraft: () => void;
}) {
  const { t } = useLingui();
  const [attachments, setAttachments] = useState<Attachment[]>(initialAttachments);
  const [pendingUploads, setPendingUploads] = useState<PendingUpload[]>(initialPendingUploads);
  const attachmentsRef = useRef(attachments);
  const pendingUploadsRef = useRef(pendingUploads);
  const uploadFilesRef = useRef(new Map<string, QueuedUpload>());
  const progressForUpload = useCallback((key: string) => uploadFilesRef.current.get(key)?.progress, []);
  const reselectUploadKeyRef = useRef<string | undefined>(undefined);
  /**
   * Dedupe key per accepted attachment id. Draft attachments are plain `Attachment` records, which
   * carry no `lastModified`, so the key `validateIntake`/`newCandidates` work with is the one the
   * `File` produced — kept here rather than on the record so nothing downstream has to know about it.
   */
  const attachmentKeysRef = useRef(new Map<string, string>());
  const uploadControllersRef = useRef(new Map<string, AbortController>());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const controller of uploadControllersRef.current.values()) controller.abort();
      uploadControllersRef.current.clear();
      uploadFilesRef.current.clear();
    };
  }, []);

  const isUploadStillPending = (key: string, generation: number) =>
    mountedRef.current
    && generation === draftGenerationRef.current
    && uploadFilesRef.current.has(key)
    && pendingUploadsRef.current.some(item => item.key === key);

  const updatePendingUploads = (update: (current: PendingUpload[]) => PendingUpload[]) => {
    pendingUploadsRef.current = update(pendingUploadsRef.current);
    setPendingUploads(pendingUploadsRef.current);
  };

  const updateAttachments = (next: Attachment[] | ((current: Attachment[]) => Attachment[])) => {
    const value = typeof next === 'function' ? next(attachmentsRef.current) : next;
    const ids = new Set(value.map((item) => item.id));
    for (const id of attachmentKeysRef.current.keys()) {
      if (!ids.has(id)) attachmentKeysRef.current.delete(id);
    }
    attachmentsRef.current = value;
    setAttachments(value);
  };

  const uploadFile = async (key: string, queued: QueuedUpload, generation = draftGenerationRef.current) => {
    if (!isUploadStillPending(key, generation)) return;
    if (uploadControllersRef.current.has(key)) return;
    const controller = new AbortController();
    uploadControllersRef.current.set(key, controller);
    const { file, progress } = queued;
    progress.set({ sent: 0 });
    updatePendingUploads(current => current.map(item => item.key === key ? { ...item, error: undefined } : item));
    try {
      const mimeType = attachmentMimeType(file);
      const client = apiFor(serverId);
      const signal = controller.signal;
      let attachment: Attachment;
      if (mimeType.startsWith('image/')) {
        const image = mimeType === file.type ? file : new File([file], file.name, { type: mimeType, lastModified: file.lastModified });
        const data = await readUploadData(image);
        if (signal.aborted || !isUploadStillPending(key, generation)) return;
        attachment = await client.upload(projectId, { name: uploadName(image, data.mimeType), ...data }, signal);
      } else {
        const name = uploadName(file, mimeType);
        attachment = await client.upload(projectId, {
          file, name, mimeType,
          onProgress: (sent) => progress.set({ sent }),
          legacyData: () => readBase64(file, name),
        }, signal);
      }
      if (signal.aborted || !isUploadStillPending(key, generation)) return;
      attachmentKeysRef.current.set(attachment.id, key);
      updateAttachments(current => [...current, attachment]);
      updatePendingUploads(current => current.filter(item => item.key !== key));
      uploadFilesRef.current.delete(key);
    } catch (error) {
      if (!controller.signal.aborted && isUploadStillPending(key, generation)) {
        const message = errorMessage(error, t`上传失败`);
        updatePendingUploads(current => current.map(item => item.key === key ? { ...item, error: message } : item));
        if (error instanceof HttpError && error.status === 415) onError(message);
      }
    } finally {
      if (uploadControllersRef.current.get(key) === controller) uploadControllersRef.current.delete(key);
    }
  };

  /**
   * The one intake path for every source: the picker, a paste, the card's drop and the window's.
   *
   * The decisions — refuse the batch, drop duplicates, or upload these files — belong to
   * `planIntake`, which is pure and tested; this function holds the side effects: reading, uploading
   * and appending to the draft. A refused batch is refused whole, before a single byte is read, so
   * the user learns now instead of after 19 files have uploaded and the server rejects the message.
   */
  const ingestFiles = async (list: FileList | File[] | null, replaceKey?: string) => {
    if (!mountedRef.current || disabled || attachmentsAllowed === false) return;
    const items = list ? Array.from(list) : [];
    list = null;
    if (!items.length) return;
    const candidates: CandidateFile[] = items.map((file) => ({ name: file.name, size: file.size, type: file.type, lastModified: file.lastModified }));
    if (replaceKey && !pendingUploadsRef.current.some(item => item.key === replaceKey)) return;
    const pending = pendingUploadsRef.current.filter(upload => upload.key !== replaceKey);
    const generation = draftGenerationRef.current;
    const plan = planIntake(candidates, attachmentsRef.current.length + pending.length,
      new Set([...attachmentKeysRef.current.values(), ...pending.map(upload => upload.key)]), inlineOnly);
    if (plan.kind === 'rejected') { onError(plan.reason); return; }
    if (plan.kind === 'empty') return;
    if (replaceKey) {
      uploadControllersRef.current.get(replaceKey)?.abort();
      uploadControllersRef.current.delete(replaceKey);
      uploadFilesRef.current.delete(replaceKey);
    }
    // Reserve the whole batch before the first await, including its dedupe keys.
    const batch = Symbol();
    updatePendingUploads(current => [...current.filter(upload => upload.key !== replaceKey), ...plan.entries.map(entry => {
      const file = items[entry.index]!;
      uploadFilesRef.current.set(entry.key, { file, batch, progress: createStore({ sent: 0 }) });
      return { key: entry.key, name: file.name, size: file.size, image: attachmentMimeType(file).startsWith('image/') };
    })]);
    // Drop the local File[] reference so removing an item or unmounting releases queued Files immediately.
    items.length = 0;
    // Each file settles independently. A failed neighbour never discards an uploaded attachment.
    for (const entry of plan.entries) {
      if (!mountedRef.current || generation !== draftGenerationRef.current) return;
      const queued = uploadFilesRef.current.get(entry.key);
      if (queued?.batch === batch) await uploadFile(entry.key, queued, generation);
    }
  };

  const retryUpload = async (key: string) => {
    if (!mountedRef.current) return;
    const queued = uploadFilesRef.current.get(key);
    if (queued) { await uploadFile(key, queued); return; }
    const upload = pendingUploadsRef.current.find(item => item.key === key);
    if (!upload || uploadControllersRef.current.has(key)) return;
    if (upload.attachmentId) {
      const generation = draftGenerationRef.current;
      const controller = new AbortController();
      uploadControllersRef.current.set(key, controller);
      try {
        const attachment = await api.attachmentMetadata(upload.attachmentId, projectId, controller.signal);
        if (controller.signal.aborted || generation !== draftGenerationRef.current) return;
        updateAttachments(current => current.some(item => item.id === attachment.id) ? current : [...current, attachment]);
        updatePendingUploads(current => current.filter(item => item.key !== key));
        return;
      } catch (error) {
        if (controller.signal.aborted || generation !== draftGenerationRef.current) return;
        if (!(error instanceof HttpError && error.status === 404)) {
          updatePendingUploads(current => current.map(item => item.key === key ? { ...item, error: errorMessage(error, t`无法读取附件`) } : item));
          return;
        }
      } finally {
        if (uploadControllersRef.current.get(key) === controller) uploadControllersRef.current.delete(key);
      }
    }
    // Browser reloads retain metadata, but cannot promise access to the original local file.
    reselectUploadKeyRef.current = key;
    fileInputRef.current?.click();
  };

  const removeUpload = (key: string) => {
    uploadControllersRef.current.get(key)?.abort();
    uploadControllersRef.current.delete(key);
    uploadFilesRef.current.delete(key);
    updatePendingUploads(current => current.filter(item => item.key !== key));
  };

  /** Drop one draft attachment, and the key that identified it, together. */
  const removeAttachment = (id: string) => {
    attachmentKeysRef.current.delete(id);
    updateAttachments((current) => current.filter((item) => item.id !== id));
    refocusDraft();
  };

  const resetForDraft = (nextAttachments: Attachment[], nextPendingUploads: PendingUpload[], keys?: Record<string, string>) => {
    for (const controller of uploadControllersRef.current.values()) controller.abort();
    uploadControllersRef.current.clear();
    uploadFilesRef.current.clear();
    reselectUploadKeyRef.current = undefined;
    updatePendingUploads(() => nextPendingUploads);
    updateAttachments(nextAttachments);
    if (keys) {
      for (const item of nextAttachments) {
        if (keys[item.id]) attachmentKeysRef.current.set(item.id, keys[item.id]!);
      }
    }
  };

  return {
    attachments,
    attachmentsRef,
    pendingUploads,
    progressForUpload,
    pendingUploadsRef,
    attachmentKeysRef,
    reselectUploadKeyRef,
    uploading: pendingUploads.length > 0,
    updateAttachments,
    updatePendingUploads,
    ingestFiles,
    retryUpload,
    removeUpload,
    removeAttachment,
    resetForDraft,
  };
}
