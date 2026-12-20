import { useLingui } from '@lingui/react/macro';
import { SYNC_BUDGET, type TurnOutlineV3 } from '@contracts';
import { IconChevronDown } from '@/components/icons';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem,
  DropdownMenuSeparator, DropdownMenuTrigger, MenuSub,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';

/** Show the file count in the aside. Keep prompts in the menu, including for long sessions. */
export function OutputTurnMenu({ turns, value, onChange, count }: {
  turns: readonly TurnOutlineV3[]; value: string; onChange: (turn: string) => void; count?: number | null;
}) {
  const { t } = useLingui();
  const number = value ? turns.findIndex(item => item.turn === value) + 1 : 0;
  const all = t`全部回合`;
  const summary = count == null ? undefined : t`${count} 个文件`;
  const scope = number ? t`第 ${number} 回合` : all;
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button size="xs" variant="quiet" aria-label={summary ? `${scope} · ${summary}` : scope}
        className={cn('gap-1 px-1.5 tabular-nums no-hover:h-11', count !== undefined && '-mr-1.5 text-2xs', summary && !number && 'text-fg-4')}>
        {summary ? <>{number > 0 && <span className="text-fg-2">#{number} ·</span>}{summary}</> : scope}
        <IconChevronDown className="size-3" />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align={count !== undefined ? 'end' : 'start'} className="w-80">
      <TurnChoices turns={turns} value={value} onChange={onChange} />
    </DropdownMenuContent>
  </DropdownMenu>;
}

function TurnChoices({ turns, value, onChange }: {
  turns: readonly TurnOutlineV3[]; value: string; onChange: (turn: string) => void;
}) {
  const { t } = useLingui();
  const size = SYNC_BUDGET.outlineTurns;
  const earlier = [];
  for (let end = turns.length - size; end > 0; end -= size) {
    earlier.push(<MenuSub key={end} label={`#${Math.max(1, end - size + 1)} – #${end}`} className="max-w-80">
      <DropdownMenuRadioGroup value={value} onValueChange={onChange}><TurnPage turns={turns} end={end} /></DropdownMenuRadioGroup>
    </MenuSub>);
  }
  return <>
    <DropdownMenuRadioGroup value={value} onValueChange={onChange}>
      <DropdownMenuRadioItem value="">{t`全部回合`}</DropdownMenuRadioItem>
      <DropdownMenuSeparator />
      <TurnPage turns={turns} end={turns.length} />
    </DropdownMenuRadioGroup>
    {earlier}
  </>;
}

function TurnPage({ turns, end }: { turns: readonly TurnOutlineV3[]; end: number }) {
  return turns.slice(Math.max(0, end - SYNC_BUDGET.outlineTurns), end).reverse().map((item, index) => {
    const preview = item.preview?.trim() || new Date(item.at).toLocaleString();
    return <DropdownMenuRadioItem key={item.turn} value={item.turn} textValue={preview}>
      <span className="shrink-0 text-xs tabular-nums text-fg-4">#{end - index}</span>
      <span className="min-w-0 truncate">{preview}</span>
    </DropdownMenuRadioItem>;
  });
}
