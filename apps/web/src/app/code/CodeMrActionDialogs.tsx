import { useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { ChangeRequestDetail, CodeHostingCapabilities } from '@contracts';
import { IconGitMerge, IconShieldCheck } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Field, Input, Switch, Textarea } from '@/components/ui/controls';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

export interface MergeDialogPayload {
  squash: boolean;
  removeSourceBranch: boolean;
  enqueue: boolean;
  commitMessage: string;
}

export function MrActionDialogs({
  detail,
  capabilities,
  busy,
  reviewOpen,
  onReviewOpenChange,
  onSubmitRequestChanges,
  mergeOpen,
  onMergeOpenChange,
  onSubmitMerge,
  bypassOpen,
  onBypassOpenChange,
  onSubmitBypass,
}: {
  detail: ChangeRequestDetail;
  capabilities: CodeHostingCapabilities;
  busy?: string;
  reviewOpen: boolean;
  onReviewOpenChange: (open: boolean) => void;
  onSubmitRequestChanges: (body: string) => Promise<boolean>;
  mergeOpen: boolean;
  onMergeOpenChange: (open: boolean) => void;
  onSubmitMerge: (payload: MergeDialogPayload) => Promise<boolean>;
  bypassOpen: boolean;
  onBypassOpenChange: (open: boolean) => void;
  onSubmitBypass: (reason: string) => Promise<boolean>;
}) {
  const { t } = useLingui();
  const [reviewBody, setReviewBody] = useState('');
  const [squash, setSquash] = useState(false);
  const [removeBranch, setRemoveBranch] = useState(true);
  const [enqueue, setEnqueue] = useState(false);
  const [commitMessage, setCommitMessage] = useState('');
  const [bypassReason, setBypassReason] = useState('');

  const submitReview = async () => {
    if (await onSubmitRequestChanges(reviewBody)) setReviewBody('');
  };
  const submitMerge = async () => {
    if (await onSubmitMerge({ squash, removeSourceBranch: removeBranch, enqueue, commitMessage })) setCommitMessage('');
  };
  const submitBypass = async () => {
    if (await onSubmitBypass(bypassReason)) setBypassReason('');
  };

  return (
    <>
      <Dialog open={reviewOpen} onOpenChange={onReviewOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle><Trans>要求修改此请求？</Trans></DialogTitle>
          </DialogHeader>
          <DialogBody>
            <Field label={t`修改意见`}>
              <Textarea
                value={reviewBody}
                onChange={(event) => setReviewBody(event.target.value)}
                placeholder={t`说明需要修改的内容…`}
                className="min-h-24"
              />
            </Field>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={() => onReviewOpenChange(false)}><Trans>取消</Trans></Button>
            <Button variant="primary" busy={busy === 'review:request_changes'} onClick={() => void submitReview()}>
              <Trans>提交修改意见</Trans>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={mergeOpen} onOpenChange={onMergeOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {enqueue ? <Trans>加入合并队列？</Trans> : <Trans>确认合并此请求？</Trans>}
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-3">
            <div className="truncate rounded-control bg-subtle px-2.5 py-1.5 font-mono text-xs text-fg-2">
              {detail.sourceBranch} → {detail.targetBranch}
            </div>
            <label className="flex items-center justify-between gap-3 text-sm text-fg">
              <span><Trans>压缩提交</Trans></span>
              <Switch checked={squash} onCheckedChange={setSquash} aria-label={t`压缩提交`} />
            </label>
            <label className="flex items-center justify-between gap-3 text-sm text-fg">
              <span><Trans>删除源分支</Trans></span>
              <Switch checked={removeBranch} onCheckedChange={setRemoveBranch} aria-label={t`删除源分支`} />
            </label>
            {capabilities.mergeQueue && (
              <label className="flex items-center justify-between gap-3 text-sm text-fg">
                <span><Trans>加入合并队列</Trans></span>
                <Switch checked={enqueue} onCheckedChange={setEnqueue} aria-label={t`加入合并队列`} />
              </label>
            )}
            <Field label={t`提交说明`}>
              <Input value={commitMessage} onChange={(event) => setCommitMessage(event.target.value)} placeholder={t`可选`} />
            </Field>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={() => onMergeOpenChange(false)}><Trans>取消</Trans></Button>
            <Button variant="primary" busy={busy === 'merge'} onClick={() => void submitMerge()}>
              <IconGitMerge />
              {enqueue ? <Trans>加入队列</Trans> : <Trans>合并</Trans>}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={bypassOpen} onOpenChange={onBypassOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle><Trans>跳过评审门禁？</Trans></DialogTitle>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-3">
            <div className="truncate rounded-control bg-subtle px-2.5 py-1.5 font-mono text-xs text-fg-2">
              {detail.repoPath} !{detail.number}
            </div>
            <Field label={t`原因`}>
              <Input value={bypassReason} onChange={(event) => setBypassReason(event.target.value)} placeholder={t`可选`} />
            </Field>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={() => onBypassOpenChange(false)}><Trans>取消</Trans></Button>
            <Button variant="danger" busy={busy === 'bypass'} onClick={() => void submitBypass()}>
              <IconShieldCheck />
              <Trans>跳过门禁</Trans>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
