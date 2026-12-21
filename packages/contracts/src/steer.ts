import type { NativeBackendCapabilities } from './backends.js';

const LEADING_SLASH_TOKEN = /^\s*\/([A-Za-z0-9][\w.:-]*)(?=\s|$)/;
const STEER_CARRIER_OPEN = '<riffet-steer v="1" data="';
const STEER_CARRIER_CLOSE = '</riffet-steer>';

/** Conservative per-attachment path overhead (`\n@<materialized-path>`) when checking `maxChars`. */
const ATTACHMENT_PATH_OVERHEAD = 96;
/** Conservative per-session-reference header overhead when estimating rendered length. */
const SESSION_REF_WRAPPER_OVERHEAD = 48;
const SESSION_REF_ITEM_OVERHEAD = 320;

export type SteerCapabilitySlice = Pick<
  NativeBackendCapabilities,
  'supportsSteer' | 'steerCapabilities' | 'slashCommands' | 'compactCommand'
>;

export interface SteerAttachmentLike {
  /** Missing means unknown; treated as unsupported when only non-image files are allowed. */
  mimeType?: string;
  path?: string;
}

export interface SteerInputCheck {
  text: string;
  attachments?: readonly SteerAttachmentLike[];
  /** Number of attachments still uploading when checking a live composer draft. */
  pendingAttachmentMimes?: readonly (string | undefined)[];
  context?: readonly { path: string; line?: number }[];
  /** Captured session-reference excerpt lengths, when known (e.g. queued runs or prepared sends). */
  sessionReferenceExcerptLengths?: readonly number[];
  /** Count of session references whose excerpts have not been captured yet (live composer drafts). */
  sessionReferenceCount?: number;
  /** True when the client already classified the leading `/` token as a local or CLI slash command. */
  isSlashCommand?: boolean;
}

export type SteerRejectReason =
  | 'unsupported'
  | 'empty'
  | 'slash_command'
  | 'attachment'
  | 'image'
  | 'skill'
  | 'carrier_marker'
  | 'too_long';

const isImageMime = (mimeType: string | undefined): boolean => typeof mimeType === 'string' && /^image\//i.test(mimeType);

function isKnownCliCommand(name: string, capabilities: SteerCapabilitySlice): boolean {
  const compact = capabilities.compactCommand?.replace(/^\//, '').trim();
  if (compact && compact === name) return true;
  return capabilities.slashCommands?.some((item) => item.name.replace(/^\//, '') === name) ?? false;
}

/**
 * Evaluates whether a draft or queued message satisfies a backend's steer input constraints.
 * Returns `null` when steerable, or the first reason steering must be withheld.
 */
export function steerInputRejectReason(
  input: SteerInputCheck,
  capabilities?: SteerCapabilitySlice,
): SteerRejectReason | null {
  if (!capabilities?.supportsSteer) return 'unsupported';
  const trimmed = input.text.trim();
  if (!trimmed) return 'empty';
  if (input.isSlashCommand) return 'slash_command';

  const steer = capabilities.steerCapabilities;
  const attachmentPolicy = steer?.attachments ?? 'all';
  const attachments = input.attachments ?? [];
  const pendingMimes = input.pendingAttachmentMimes ?? [];
  const totalAttachments = attachments.length + pendingMimes.length;
  if (totalAttachments > 0) {
    if (attachmentPolicy === 'none') return 'attachment';
    if (attachmentPolicy === 'files') {
      if (attachments.some((item) => !item.mimeType || isImageMime(item.mimeType))
        || pendingMimes.some((mime) => !mime || isImageMime(mime))) {
        return 'image';
      }
    }
  }

  const skillsAllowed = steer?.skills ?? true;
  const leading = LEADING_SLASH_TOKEN.exec(input.text)?.[1];
  if (!skillsAllowed) {
    // Without a backend skill catalog, inline `/token` matches single-segment paths like `/tmp`;
    // only a leading `/token` is treated as an invocation here. Drivers verify inline tokens against their catalog.
    if (leading) return 'skill';
  } else if (leading && isKnownCliCommand(leading, capabilities)) {
    return 'slash_command';
  }

  const maxChars = steer?.maxChars;
  if (maxChars !== undefined) {
    if (input.text.includes(STEER_CARRIER_OPEN) || input.text.includes(STEER_CARRIER_CLOSE)) {
      return 'carrier_marker';
    }
    let estimated = input.text.length;
    for (const ref of input.context ?? []) {
      estimated += 2 + ref.path.length + (ref.line !== undefined ? 1 + String(ref.line).length : 0);
    }
    if (attachmentPolicy === 'files') {
      for (const item of attachments) {
        estimated += item.path ? 2 + item.path.length : ATTACHMENT_PATH_OVERHEAD;
      }
      estimated += pendingMimes.length * ATTACHMENT_PATH_OVERHEAD;
    }
    if (input.sessionReferenceExcerptLengths?.length) {
      estimated += SESSION_REF_WRAPPER_OVERHEAD;
      for (const len of input.sessionReferenceExcerptLengths) {
        estimated += SESSION_REF_ITEM_OVERHEAD + len;
      }
    } else if (input.sessionReferenceCount && input.sessionReferenceCount > 0) {
      estimated += SESSION_REF_WRAPPER_OVERHEAD + input.sessionReferenceCount * SESSION_REF_ITEM_OVERHEAD;
    }
    if (estimated > maxChars) return 'too_long';
  }

  return null;
}

export function canSteerInput(
  input: SteerInputCheck,
  capabilities?: SteerCapabilitySlice,
): boolean {
  return steerInputRejectReason(input, capabilities) === null;
}
