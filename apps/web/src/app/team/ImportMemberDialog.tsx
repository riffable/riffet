import { useEffect, useMemo, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { AgentMember, AgentMemberScope, AgentMemberScopeKind, MemberImportPreview } from '@contracts';
import { Button } from '@/components/ui/button';
import { Field, Input, Segmented, Select, Spinner } from '@/components/ui/controls';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { api, type ProjectRecord } from '@/lib/api';
import { regularProjects } from '@/lib/project-family';
import { toast } from '@/lib/toast';
import { errorMessage } from '@/lib/utils';
import { useLists } from '../state/stores';

/** Files whose placeholders the import fills; a pack keeps its own as written (docs/MEMBER-PACKAGES.md §3). */
const FILLED = new Set(['.mcp.json', '.claude/settings.json']);

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.readAsDataURL(file);
  });
}

/**
 * Imports a `.riffet-member` file someone handed over (docs/MEMBER-PACKAGES.md §3): what it would run is listed before
 * anything is written, secrets are typed in here, and the projects it works in are chosen on this server.
 */
export function ImportMemberDialog({ file, projects, onClose, onImported }: {
  file: File | undefined;
  projects: ProjectRecord[];
  onClose: () => void;
  onImported: (member: AgentMember) => void;
}) {
  const { t } = useLingui();
  const members = useLists((state) => state.teamMembers);
  const codeProjects = useMemo(() => regularProjects(projects).filter((item) => !item.archivedAt), [projects]);
  const [pkg, setPkg] = useState<string>();
  const [preview, setPreview] = useState<MemberImportPreview>();
  const [values, setValues] = useState<Record<string, string>>({});
  const [scopeKind, setScopeKind] = useState<AgentMemberScopeKind>('personal');
  const [projectId, setProjectId] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!file) return;
    let live = true;
    setPkg(undefined); setPreview(undefined); setValues({});
    void (async () => {
      try {
        const encoded = await readBase64(file);
        const read = await api.previewMemberImport(encoded);
        if (!live) return;
        setPkg(encoded);
        setPreview(read);
        setScopeKind(read.manifest.member.scope.kind === 'project' && !codeProjects.length ? 'personal' : read.manifest.member.scope.kind);
        setProjectId(codeProjects[0]?.id ?? '');
      } catch (caught) {
        if (!live) return;
        toast.error(errorMessage(caught, t`无法读取成员文件`));
        onClose();
      }
    })();
    return () => { live = false; };
  }, [file]);

  const names = useMemo(() => [...new Set(preview?.placeholders.filter((item) => FILLED.has(item.file)).map((item) => item.name) ?? [])], [preview]);
  const existing = preview && members?.find((member) => member.origin?.packageId === preview.manifest.packageId);
  const scopeOptions: Array<{ value: AgentMemberScopeKind; label: string; disabled?: boolean }> = useMemo(() => [
    { value: 'personal', label: t`个人事务` },
    { value: 'project', label: t`绑定项目`, disabled: codeProjects.length === 0 },
    { value: 'global', label: t`跨项目通用` },
  ], [t, codeProjects.length]);

  const submit = async () => {
    if (!pkg || !preview) return;
    const scope: AgentMemberScope = scopeKind === 'project' ? { kind: 'project', projectIds: [projectId] } : { kind: scopeKind };
    const filled = Object.fromEntries(Object.entries(values).filter(([, value]) => value.trim()));
    setBusy(true);
    try {
      const result = await api.importMember({ package: pkg, scope, placeholders: filled });
      toast.success(t`已导入「${result.member.name}」`);
      onImported(result.member);
      onClose();
    } catch (caught) {
      toast.error(errorMessage(caught, t`无法导入成员`));
    } finally {
      setBusy(false);
    }
  };

  const member = preview?.manifest.member;
  return (
    <Dialog open={Boolean(file)} onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
      <DialogContent aria-describedby={undefined} className="md:max-w-xl">
        <DialogHeader>
          <DialogTitle>{member ? t`导入「${member.name}」` : t`导入成员`}</DialogTitle>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-5">
          {!preview || !member ? (
            <div className="grid min-h-32 place-items-center"><Spinner /></div>
          ) : (
            <>
              {member.description && <p className="text-sm text-fg-2">{member.description}</p>}
              {existing && <Notice><Trans>已经从这个文件导入过「{existing.name}」，再导入会新建一个成员。</Trans></Notice>}

              {preview.executables.length > 0 && (
                <section className="flex flex-col gap-1.5">
                  <h3 className="text-sm font-medium text-fg"><Trans>导入后会运行</Trans></h3>
                  <ul className="flex max-h-48 flex-col gap-1 overflow-y-auto rounded-lg bg-subtle p-2.5 shadow-[inset_0_0_0_1px_var(--line)]">
                    {preview.executables.map((item, index) => (
                      <li key={`${item.source}:${index}`} className="flex min-w-0 flex-col gap-0.5">
                        <code className="break-all font-mono text-xs text-fg select-text">{item.command}</code>
                        <span className="truncate text-2xs text-fg-4">{item.kind === 'mcp' ? 'MCP' : 'Hook'} · {item.source}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {names.length > 0 && (
                <section className="flex flex-col gap-2.5">
                  <h3 className="text-sm font-medium text-fg"><Trans>密钥</Trans></h3>
                  {names.map((name) => (
                    <Field key={name} label={<span className="font-mono text-xs">{name}</span>}>
                      <Input type="password" autoComplete="off" value={values[name] ?? ''} onChange={(event) => setValues((current) => ({ ...current, [name]: event.target.value }))} />
                    </Field>
                  ))}
                  <p className="text-xs text-fg-3"><Trans>留空的保留占位，之后在成员目录的配置里填。</Trans></p>
                </section>
              )}

              <section className="flex flex-col gap-2.5">
                <h3 className="text-sm font-medium text-fg"><Trans>作用范围</Trans></h3>
                <Segmented fill value={scopeKind} options={scopeOptions} ariaLabel={t`作用范围`} onChange={setScopeKind} />
                {scopeKind === 'project' && (
                  <Select label={t`绑定项目`} value={projectId} options={codeProjects.map((item) => ({ value: item.id, label: item.name }))} onChange={setProjectId} placeholder={t`选择项目`} />
                )}
              </section>

              {preview.dropped.length > 0 && (
                <Notice>
                  <span className="flex flex-col gap-1">
                    <Trans>以下内容不会导入：</Trans>
                    <span className="break-all font-mono text-xs">{preview.dropped.map((item) => item.name).join(', ')}</span>
                  </span>
                </Notice>
              )}
            </>
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={onClose}><Trans>取消</Trans></Button>
          <Button variant="primary" busy={busy} disabled={!preview || (scopeKind === 'project' && !projectId)} onClick={() => void submit()}><Trans>导入</Trans></Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
