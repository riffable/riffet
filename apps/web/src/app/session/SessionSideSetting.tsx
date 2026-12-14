import { useLingui } from '@lingui/react/macro';
import { cn } from '@/lib/utils';
import { setSessionSide, useViewPrefs, type RailMark } from './viewPrefs';
import { SettingsThumbChoice, ThumbSidebar, thumbFrame } from '../settings/SettingsLayout';

type SessionSideOption = 'overview' | 'rail-line' | 'rail-dot';

/** One prompt's mark on the rail, as the miniature draws it. */
function Mark({ mark, active }: { mark: RailMark; active?: boolean }) {
  return mark === 'dot'
    ? <i className={cn('rounded-full bg-current', active ? 'size-[4px]' : 'size-[3px]')} />
    : <i className={cn('h-[2px] rounded-full bg-current', active ? 'w-[9px]' : 'w-[5px]')} />;
}

/** A miniature of a wide session: the reading column, and the overview column or either rail style beside it. */
function Thumb({ option, selected }: { option: SessionSideOption; selected: boolean }) {
  const mark: RailMark = option === 'rail-dot' ? 'dot' : 'line';
  return (
    <span className={thumbFrame(selected)}>
      <ThumbSidebar />
      <span className="relative flex flex-1 gap-[5px] rounded-control bg-bg p-[5px]">
        <span className="flex flex-1 flex-col items-center gap-1 pt-0.5">
          {['70%', '52%', '64%', '40%'].map((width, row) => <i key={row} className="h-[3px] rounded-xs bg-active" style={{ width }} />)}
        </span>
        {option === 'overview'
          ? (
            <span className="flex w-[28%] flex-col gap-[3px] pt-0.5">
              {[0, 1, 2].map((row) => <i key={row} className={cn('h-[3px] rounded-xs', row === 2 ? 'bg-fg-4' : 'bg-active')} />)}
              <i className="mt-1 h-[3px] w-3/4 rounded-xs bg-active" />
            </span>
          )
          : (
            <span className="absolute top-1/2 right-[3px] flex -translate-y-1/2 flex-col items-end gap-[3px]">
              {[0, 1, 2, 3, 4].map((row) => (
                <span key={row} className={cn('flex justify-center', mark === 'dot' && 'w-[4px]', row === 3 ? 'text-fg-4' : 'text-active')}>
                  <Mark mark={mark} active={row === 3} />
                </span>
              ))}
            </span>
          )}
      </span>
    </span>
  );
}

/** 会话右侧: the overview column or the rail in either mark style, three thumbnails. */
export function SessionSideSetting() {
  const { t } = useLingui();
  const side = useViewPrefs((state) => state.side);
  const mark = useViewPrefs((state) => state.mark);
  const value: SessionSideOption = side === 'overview' ? 'overview' : mark === 'dot' ? 'rail-dot' : 'rail-line';
  const select = (option: SessionSideOption) => {
    if (option === 'overview') setSessionSide('overview');
    else setSessionSide('rail', option === 'rail-dot' ? 'dot' : 'line');
  };
  return (
    <SettingsThumbChoice<SessionSideOption>
      label={t`会话右侧`}
      value={value}
      onChange={select}
      options={[
        { value: 'overview', label: t`会话概览` },
        { value: 'rail-line', label: t`线条导航条` },
        { value: 'rail-dot', label: t`圆点导航条` },
      ]}
      thumb={(option, selected) => <Thumb option={option} selected={selected} />}
    />
  );
}
