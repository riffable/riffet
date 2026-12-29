import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { useBackendLabel } from '@/lib/backends';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Field, Input, Select, Textarea } from '@/components/ui/controls';
import { SearchField } from '@/components/ui/search-field';
import type { ShareMessage, ShareSource, ShareTurn } from './ShareImage';
import {
  contentBlocks, exportContent, MASK, maskDraft, maskText, PAGE_SEPARATOR, privateFields, shareDraft,
  type PrivateField, type ShareDraft,
} from './shareContent';

type Roles = Record<ShareMessage['role'], string>;

function MessagePicker({ draft, roles, change }: { draft: ShareDraft; roles: Roles; change: (rows: ShareDraft['rows']) => void }) {
  const { t } = useLingui();
  const [filter, setFilter] = useState('');
  const term = filter.trim().toLowerCase();
  const count = draft.rows.filter(row => row.selected).length;
  return <div className="flex flex-col gap-2">
    <SearchField aria-label={t`搜索已加载的消息`} placeholder={t`搜索已加载的消息`} value={filter} onChange={setFilter} />
    <div className="flex max-h-56 flex-col gap-1 overflow-y-auto">
      {draft.rows.map((row, index) => term && !row.text.toLowerCase().includes(term) ? null :
        <label key={index} className="flex cursor-pointer items-center gap-2 rounded-small px-1 py-1 hover:bg-hover">
          <Checkbox checked={row.selected} disabled={row.selected && count === 1} onCheckedChange={checked =>
            change(draft.rows.with(index, { ...row, selected: checked === true }))} />
          <span className="min-w-0">
            <span className="text-xs text-fg-3">{index + 1} · {roles[row.role]}</span>
            <span className="block truncate text-sm text-fg">{row.text}</span>
          </span>
        </label>)}
    </div>
  </div>;
}

function ParagraphPicker({ text, change }: { text: string; change: (text: string) => void }) {
  const [blocks] = useState(() => contentBlocks(text));
  const [selected, setSelected] = useState(() => blocks.map(() => true));
  const all = selected.every(Boolean);
  return <div className="flex flex-col gap-2">
    <div className="flex max-h-60 flex-col gap-1 overflow-y-auto">
      {blocks.map((block, index) =>
        <label key={index} className="flex cursor-pointer items-center gap-2 rounded-small px-1 py-1 hover:bg-hover">
          <Checkbox checked={selected[index]} onCheckedChange={checked => setSelected(selected.with(index, checked === true))} />
          <span className="line-clamp-2 min-w-0 break-all text-sm text-fg-2">{block}</span>
        </label>)}
    </div>
    <div className="flex flex-wrap justify-between gap-1">
      <Button size="xs" variant="ghost" onClick={() => setSelected(blocks.map(() => !all))}>{all ? <Trans>全不选</Trans> : <Trans>全选</Trans>}</Button>
      <Button size="xs" disabled={all || !selected.some(Boolean)} onClick={() => change(blocks.filter((_, index) => selected[index]).join('\n\n'))}><Trans>仅保留所选段落</Trans></Button>
    </div>
  </div>;
}

function PrivacyPicker({ apply }: { apply: (checked: Set<PrivateField>) => void }) {
  const { t } = useLingui();
  const [chosen, setChosen] = useState(() => new Set<PrivateField>(['email', 'phone', 'ip', 'path', 'credential']));
  const names: Record<PrivateField, string> = {
    email: t({ message: '邮箱', context: 'share-image-meta' }), phone: t`手机号`, ip: 'IPv4', path: t`文件路径`, credential: t`密钥`, link: t`链接`, image: t`图片`,
  };
  return <div className="flex flex-col gap-2">
    <div className="grid grid-cols-2 gap-1">
      {privateFields.map(field => <label key={field} className="flex min-h-6 cursor-pointer items-center gap-2 text-sm text-fg-2">
        <Checkbox checked={chosen.has(field)} onCheckedChange={checked => {
          const next = new Set(chosen);
          if (checked) next.add(field); else next.delete(field);
          setChosen(next);
        }} />
        {names[field]}
      </label>)}
    </div>
    <p className="text-xs text-fg-3"><Trans>仅匹配常见格式，导出前请检查预览。</Trans></p>
    <Button size="sm" disabled={!chosen.size} onClick={() => apply(chosen)}><Trans>批量遮盖</Trans></Button>
  </div>;
}

type ContentField = 'prompt' | 'note' | 'projectName' | 'model' | `row-${number}`;
type Panel = 'messages' | 'blocks' | 'privacy';

const ContentEditor = memo(function ContentEditor({ draft, roles, update }: { draft: ShareDraft; roles: Roles; update: (draft: ShareDraft) => void }) {
  const { t } = useLingui();
  const [panel, setPanel] = useState<Panel>();
  const [field, setField] = useState<ContentField>(`row-${draft.origin}`);
  const [undo, setUndo] = useState<ShareDraft>();
  const [range, setRange] = useState({ start: 0, end: 0 });
  const input = useRef<HTMLTextAreaElement>(null);
  const fields = draft.rows.flatMap((row, i) => row.selected ? [{ value: `row-${i}` as const, label: `${i + 1} · ${roles[row.role]}` }] : []);
  const single = fields.length === 1 && draft.rows[draft.origin].selected;
  if (single) fields[0].label = t`正文`;
  const options: Array<{ value: ContentField; label: string }> = [
    ...fields,
    ...(single && draft.turn?.prompt !== undefined ? [{ value: 'prompt' as const, label: t`提问` }] : []),
    ...(draft.note !== undefined ? [{ value: 'note' as const, label: t`批注` }] : []),
    ...(draft.projectName !== undefined ? [{ value: 'projectName' as const, label: t`项目` }] : []),
    ...(single && draft.turn?.model !== undefined ? [{ value: 'model' as const, label: t`模型` }] : []),
  ];
  const current = options.find(item => item.value === field)?.value ?? fields[0].value;
  const row = current.startsWith('row-') ? Number(current.slice(4)) : undefined;
  const value = (current === 'prompt' || current === 'model' ? draft.turn?.[current] ?? ''
    : current === 'note' || current === 'projectName' ? draft[current] ?? '' : draft.rows[row!].text).replace(/\r\n?/g, '\n');
  const selected = value.slice(range.start, range.end);

  function save(patch: Partial<ShareDraft>, discrete = true) {
    // Keep only one undo snapshot for a bulk edit. Typing has native textarea undo.
    setUndo(discrete && draft.turn ? draft : undefined);
    setRange({ start: 0, end: 0 });
    update({ ...draft, ...patch });
  }
  function write(text: string, discrete = true) {
    if (current === 'prompt' || current === 'model') save({ turn: { ...draft.turn, [current]: text } }, discrete);
    else if (current === 'note' || current === 'projectName') save({ [current]: text }, discrete);
    else save({
      rows: draft.rows.with(row!, { ...draft.rows[row!], text }),
      answer: row === draft.origin ? undefined : draft.answer,
    }, discrete);
  }
  function toggle(id: Panel) {
    setPanel(panel === id ? undefined : id);
  }
  function insertBreak() {
    const at = input.current?.selectionStart ?? value.length;
    write(value.slice(0, at) + PAGE_SEPARATOR + value.slice(at));
  }
  return <div className="flex min-w-0 flex-col gap-3">
    <Field label={t({ message: '会话标题', context: 'share-image-meta' })}>
      <Input value={draft.title} onChange={event => save({ title: event.target.value }, false)} />
    </Field>
    {draft.rows.length > 1 && <Button size="sm" aria-expanded={panel === 'messages'} onClick={() => toggle('messages')}>
      <Trans>多轮对话</Trans> · {fields.length}
    </Button>}
    {panel === 'messages' && <MessagePicker draft={draft} roles={roles} change={rows => save({ rows })} />}
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-1">
        <Select<ContentField> appearance="inline" label={t`编辑内容`} options={options} value={current} onChange={next => {
          setField(next); setRange({ start: 0, end: 0 }); setPanel(undefined);
        }} />
        {row !== undefined && <Button variant="ghost" size="xs" disabled={!value.trim()} aria-expanded={panel === 'blocks'} onClick={() => toggle('blocks')}><Trans>筛选段落</Trans></Button>}
      </div>
      {panel === 'blocks'
        ? <ParagraphPicker text={value} change={text => { write(text); setPanel(undefined); }} />
        : <>
          <Textarea ref={input} key={current} aria-label={t`编辑内容`} rows={8} spellCheck={false} value={value} onChange={event => write(event.target.value, false)}
            onSelect={({ currentTarget }) => setRange({ start: currentTarget.selectionStart, end: currentTarget.selectionEnd })} />
          <div className="flex flex-wrap items-center gap-1">
            <Button size="xs" disabled={!selected.trim()} onClick={() => write(maskText(value.slice(0, range.start) + MASK + value.slice(range.end), new Set()))}><Trans>遮盖选区</Trans></Button>
            <Button size="xs" disabled={!selected.trim() || !draft.turn} onClick={() => save(maskDraft(draft, new Set(), selected))}><Trans>遮盖所有相同内容</Trans></Button>
            {row !== undefined && <Button size="xs" variant="ghost" onClick={insertBreak}><Trans>插入分页</Trans></Button>}
          </div>
        </>}
    </div>
    <Button size="sm" disabled={!draft.turn} aria-expanded={panel === 'privacy'} onClick={() => toggle('privacy')}><Trans>敏感信息</Trans></Button>
    {panel === 'privacy' && <PrivacyPicker apply={chosen => { save(maskDraft(draft, chosen)); setPanel(undefined); }} />}
    <Field label={t`署名`}>
      <Input maxLength={60} value={draft.signature} onChange={event => save({ signature: event.target.value }, false)} />
    </Field>
    {undo && <Button variant="ghost" size="sm" onClick={() => { update(undo); setUndo(undefined); setRange({ start: 0, end: 0 }); setPanel(undefined); }}><Trans>撤销上次编辑</Trans></Button>}
  </div>;
});

/** Freeze the export at open. Stream updates and late answers cannot replace the edited copy. */
export function useShareContent(source: ShareSource) {
  const { t } = useLingui();
  const label = useBackendLabel();
  const [input] = useState(source);
  const [draft, setDraft] = useState(() => shareDraft(input, input.backendId && label(input.backendId)));
  useEffect(() => {
    let live = true;
    const accept = (turn: ShareTurn) => {
      if (live) setDraft(current => ({ ...current, turn: { ...turn, prompt: turn.prompt?.trim() || undefined } }));
    };
    if (input.turn) void input.turn().then(accept, () => accept({})); else accept({});
    return () => { live = false; };
  }, [input]);
  const roles = useMemo(() => ({ user: t`提问`, assistant: t`回答` }), [t]);
  const content = useMemo(() => exportContent(input, draft, roles), [input, draft, roles]);
  return { ...content, editor: <ContentEditor draft={draft} roles={roles} update={setDraft} /> };
}
