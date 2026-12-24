import type { CapturedSessionReference, NativeActivity, NativeJob, ReasoningChannel, Run, TaskNotificationResult, TaskNotificationStatus, UserAttachment, WorkbenchEvent, TimelineRow } from '../../contracts/src/index.js';
import type { ProjectedEvent } from './projectEvents.js';
import { hasReceivedInput, isSteerRun } from './standing.js';
import { isRecord, pixelEdge, records, str } from './values.js';

/*
 * The rows a conversation's events fold into, and the few event readers every fold needs. What is
 * built from them lives beside it — `projectEvents.ts` (events joined into entries), `buildTimeline.ts`
 * (rows) and `timelineTurns.ts` (turn grouping) — and `rows.ts` turns rows into sync v3 `TimelineRow`s.
 */

/** Sync rows retain the server's folded turn identity; source Run ids are provenance, not grouping. */
export type TimelineItem = { turn?: string } & (
  | {
      kind: 'user'; key: string; text: string; senderName?: string; event: ProjectedEvent; attachments: UserAttachment[]; references?: CapturedSessionReference[]; run?: Run;
      /** A loaded status row owns this failure. Client-only; the Run retains its outcome. */
      failureShown?: boolean;
    }
  | { kind: 'assistant'; key: string; text: string; phase?: 'commentary' | 'final_answer'; event: ProjectedEvent }
  | { kind: 'thought'; key: string; text: string; channel: ReasoningChannel; event: ProjectedEvent }
  | { kind: 'tool'; key: string; event: ProjectedEvent; job?: NativeJob; activity?: NativeActivity; subagent?: Extract<TimelineRow, { kind: 'tool' }>['subagent'] }
  | { kind: 'plan'; key: string; entries: Record<string, unknown>[]; event: ProjectedEvent }
  | { kind: 'image'; key: string; src: string; event: ProjectedEvent }
  | { kind: 'status'; key: string; tone: 'danger' | 'muted'; text: string; detail?: string; failedRun?: Run; event: ProjectedEvent }
  | { kind: 'task_notification'; key: string; taskId?: string; taskKind: string; status: TaskNotificationStatus; sourceStatus?: string; title: string; command?: string; detail?: string; jobResult?: TaskNotificationResult; subagentToolCallId?: string; tokens?: number; durationMs?: number; event: ProjectedEvent }
  /** Something the CLI did on its own (compaction, background task, local command); later states of the same id replace it in place. */
  | { kind: 'activity'; key: string; activity: NativeActivity; event: ProjectedEvent });

/** A background task linked to its tool shares that tool row; retain its own row when the tool is outside the loaded window unless known via `extraLinked`. */
export function withoutLinkedActivities(timeline: TimelineItem[], extraLinked?: Iterable<NativeActivity>): TimelineItem[] {
  const link = (activity: NativeActivity) => `${activity.id}\0${activity.toolCallId ?? ''}`;
  const linked = new Set<string>();
  for (const item of timeline) {
    if (item.kind === 'tool' && item.activity) linked.add(link(item.activity));
  }
  if (extraLinked) {
    for (const activity of extraLinked) linked.add(link(activity));
  }
  if (!linked.size) return timeline;
  return timeline.filter(item => item.kind !== 'activity' || !linked.has(link(item.activity)));
}

export function chunkText(event: WorkbenchEvent): string {
  const content = event.data.content;
  if (isRecord(content) && typeof content.text === 'string') return content.text;
  return typeof event.data.text === 'string' ? event.data.text : '';
}

/** Upload order comes from the submitted Run. A CLI may echo only some files, a path or a label.
 * Only a matching upload id ties native metadata to a submitted file. */
export function messageAttachments(event: WorkbenchEvent, uploadIds?: readonly string[]): UserAttachment[] {
  const raw = isRecord(event.raw) ? event.raw : undefined;
  const attachments = records(event.data.attachments ?? raw?.attachments).flatMap((item): UserAttachment[] => {
    const id = str(item.id);
    const path = str(item.path);
    const name = str(item.name) ?? (path ? path.slice(path.lastIndexOf('/') + 1) || path : id);
    if (!name) return [];
    const type = item.type === 'image' || item.type === 'file' ? item.type : undefined;
    const mimeType = str(item.mimeType);
    const width = pixelEdge(item.width);
    const height = pixelEdge(item.height);
    return [{ name, ...(id ? { id } : {}), ...(path ? { path } : {}), ...(type ? { type } : {}), ...(mimeType ? { mimeType } : {}), ...(width && height ? { width, height } : {}) }];
  });
  if (!uploadIds?.length) return attachments;
  return uploadIds.map(id => attachments.find(attachment => attachment.id === id) ?? { id, name: id });
}

export function timelineItemTime(item: TimelineItem): string {
  return item.event.sourceEvents.at(-1)?.createdAt ?? item.event.createdAt;
}

export function nativeEventIds(event: WorkbenchEvent): string[] {
  const native = event as WorkbenchEvent & { nativeId?: unknown; nativeAliases?: unknown };
  return [native.nativeId, ...(Array.isArray(native.nativeAliases) ? native.nativeAliases : [])]
    .filter((id): id is string => typeof id === 'string' && Boolean(id));
}

export function nativeSourceIds(event: ProjectedEvent): string[] {
  return [...new Set([event, ...event.sourceEvents].flatMap(nativeEventIds))];
}

/** Whether the provider confirmed receipt of this native run's own input (never borrowed from a parent turn). */
export function hasNativeInputReceipt(run: Run | undefined): boolean {
  return hasReceivedInput(run);
}

/** A steer row whose provider receipt has not landed yet must not split or end its target turn's running block. */
export function isUnreceivedSteer(item: TimelineItem): boolean {
  return item.kind === 'user' && isSteerRun(item.run) && !hasReceivedInput(item.run);
}
