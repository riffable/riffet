import { useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { ChangeRequestDetail, ChangeRequestThread, CodeHostingCapabilities } from '@contracts';
import { IconMessageSquareText, IconSend } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Badge, EmptyState, Spinner, Textarea } from '@/components/ui/controls';
import { api } from '@/lib/api';
import { toast } from '@/lib/toast';
import { cn, errorMessage } from '@/lib/utils';
import { Markdown } from '../session/Markdown';
import { formatShortTime } from './codeUtils';

export function MrCommentsTab({
  detail,
  threads,
  loading,
  capabilities,
  onReload,
}: {
  detail: ChangeRequestDetail;
  threads: ChangeRequestThread[];
  loading: boolean;
  capabilities: CodeHostingCapabilities;
  onReload: () => void;
}) {
  const { t } = useLingui();
  const [newComment, setNewComment] = useState('');
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState<string>();

  const postComment = async (threadId?: string) => {
    const body = (threadId ? replyDrafts[threadId] : newComment)?.trim();
    if (!body) return;
    const key = threadId ?? '__new__';
    setSubmitting(key);
    try {
      await api.codeHostingCommentChangeRequest({
        providerId: detail.providerId,
        repoPath: detail.repoPath,
        number: detail.number,
        body,
        ...(threadId ? { threadId } : {}),
      });
      if (threadId) setReplyDrafts((prev) => ({ ...prev, [threadId]: '' }));
      else setNewComment('');
      toast.success(t`已发送评论`);
      onReload();
    } catch (error) {
      toast.error(errorMessage(error, t`发送评论失败`));
    } finally {
      setSubmitting(undefined);
    }
  };

  const toggleResolve = async (thread: ChangeRequestThread) => {
    setSubmitting(`resolve:${thread.id}`);
    try {
      await api.codeHostingResolveThread({
        providerId: detail.providerId,
        repoPath: detail.repoPath,
        number: detail.number,
        threadId: thread.id,
        resolved: !thread.resolved,
      });
      onReload();
    } catch (error) {
      toast.error(errorMessage(error, t`更新线程状态失败`));
    } finally {
      setSubmitting(undefined);
    }
  };

  if (loading && !threads.length) {
    return <div className="flex h-36 items-center justify-center"><Spinner /></div>;
  }

  return (
    <div className="flex flex-col gap-3">
      {loading && (
        <div className="flex items-center gap-2 text-xs text-fg-3">
          <Spinner className="size-3" />
          <span><Trans>正在刷新评论…</Trans></span>
        </div>
      )}
      {threads.length === 0 ? (
        <EmptyState icon={<IconMessageSquareText />} title={t`暂无评论`} />
      ) : (
        threads.map((thread) => (
          <div key={thread.id} className={cn('flex flex-col gap-2 rounded-card border border-line bg-bg p-3', thread.resolved && 'opacity-70')}>
            <div className="flex items-center justify-between gap-2 text-xs">
              <div className="flex min-w-0 items-center gap-2">
                {thread.path ? (
                  <span className="truncate font-mono text-fg-2">{thread.path}{thread.line ? `:${thread.line}` : ''}</span>
                ) : (
                  <span className="text-fg-3"><Trans>整体评论</Trans></span>
                )}
                {thread.resolved && <Badge tone="success"><Trans>已解决</Trans></Badge>}
              </div>
              {capabilities.inlineComments !== false && (
                <Button variant="ghost" size="xs" busy={submitting === `resolve:${thread.id}`} onClick={() => void toggleResolve(thread)}>
                  {thread.resolved ? <Trans>重新打开</Trans> : <Trans>标记解决</Trans>}
                </Button>
              )}
            </div>
            <div className="flex flex-col gap-2 divide-y divide-line">
              {thread.comments.map((comment) => (
                <div key={comment.id} className="pt-2 first:pt-0">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-fg">{comment.author.displayName || comment.author.username}</span>
                    <span className="text-2xs text-fg-4">{formatShortTime(comment.createdAt)}</span>
                  </div>
                  <div className="mt-1 text-sm text-fg-2">
                    <Markdown text={comment.body} />
                  </div>
                </div>
              ))}
            </div>
            <div className="flex items-end gap-2 pt-1">
              <Textarea
                value={replyDrafts[thread.id] ?? ''}
                onChange={(event) => setReplyDrafts((prev) => ({ ...prev, [thread.id]: event.target.value }))}
                placeholder={t`回复线程…`}
                className="min-h-14 flex-1 text-xs"
              />
              <Button
                variant="secondary"
                size="sm"
                busy={submitting === thread.id}
                disabled={submitting !== thread.id && !(replyDrafts[thread.id] ?? '').trim()}
                onClick={() => void postComment(thread.id)}
              >
                <IconSend />
                <Trans context="code-comment-reply">回复</Trans>
              </Button>
            </div>
          </div>
        ))
      )}

      <div className="flex flex-col gap-2 rounded-card border border-line bg-subtle p-3">
        <Textarea
          value={newComment}
          onChange={(event) => setNewComment(event.target.value)}
          placeholder={t`添加评论…`}
          className="min-h-20"
        />
        <div className="flex justify-end">
          <Button
            variant="primary"
            size="sm"
            busy={submitting === '__new__'}
            disabled={submitting !== '__new__' && !newComment.trim()}
            onClick={() => void postComment()}
          >
            <IconSend />
            <Trans>发表评论</Trans>
          </Button>
        </div>
      </div>
    </div>
  );
}
