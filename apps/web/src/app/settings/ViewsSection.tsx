import { Trans, useLingui } from '@lingui/react/macro';
import { Segmented, Switch } from '@/components/ui/controls';
import { SortableList, SortHandle } from '@/components/ui/sortable-list';
import type { ViewEntry } from '@/plugins/catalog';
import { SessionSideSetting } from '../session/SessionSideSetting';
import { setChapterNavigation, setProcessFoldTiming, setViewOrder, setViewPlacement, setViewVisible, useSessionViews, useSidebarOrder, useViewPrefs, type ProcessFoldTiming, type ViewList, type ViewSwitchPlacement } from '../session/viewPrefs';
import { SettingsGroup as Group, SettingsRow as Row } from './SettingsLayout';

/** Settings list the views of a conversation, whichever one is open. */
const SETTINGS_FACTS = { hasProject: true, hasSession: true, capabilities: new Set<string>() };

/** The views of one list with their order and visibility controls; 对话 cannot be turned off. */
function ViewRows({ list, views, hidden }: { list: ViewList; views: readonly ViewEntry[]; hidden: readonly string[] }) {
  const { t } = useLingui();
  const titles = new Map(views.map((view) => [view.id, view.title]));
  const name = (id: string) => titles.get(id) ?? id;
  return (
    <SortableList ids={views.map((view) => view.id)} onReorder={(ids) => setViewOrder(ids, list)} label={name}>
      {(view) => (
        <Row title={<span className="-ml-1.5 flex items-center gap-1"><SortHandle label={t`调整${name(view)}的顺序`} />{name(view)}</span>}>
          <Switch aria-label={name(view)} checked={!hidden.includes(view)} disabled={list === 'session' && view === 'chat'} onCheckedChange={(visible) => setViewVisible(view, visible, list)} />
        </Row>
      )}
    </SortableList>
  );
}

/** 视图: what a wide session shows on its right, how its rail marks prompts, and the switch between the views the catalog offers (对话, 终端, 画布...). */
export function ViewsSection() {
  const { t } = useLingui();
  const placement = useViewPrefs((state) => state.placement);
  const chapterNavigation = useViewPrefs((state) => state.chapterNavigation);
  const processFoldTiming = useViewPrefs((state) => state.processFoldTiming);
  const hidden = useViewPrefs((state) => state.hidden);
  const sidebarHidden = useViewPrefs((state) => state.sidebarHidden);
  const offered = useSessionViews(SETTINGS_FACTS);
  const sidebar = useSidebarOrder();
  return <div className="flex flex-col gap-6">
    <Group title={t`会话右侧`} action={<span className="text-2xs text-fg-4"><Trans>仅保存在这台设备</Trans></span>}>
      <SessionSideSetting />
    </Group>
    <Group>
      <Row title={t`过程自动收起`}>
        <Segmented<ProcessFoldTiming> size="xs" value={processFoldTiming} onChange={setProcessFoldTiming} ariaLabel={t`过程自动收起`} options={[
          { value: 'turn-end', label: t`回合结束时` },
          { value: 'next-input', label: t`发送下一条时` },
        ]} />
      </Row>
      <Row title={t`章节导航`}>
        <Switch aria-label={t`章节导航`} checked={chapterNavigation} onCheckedChange={setChapterNavigation} />
      </Row>
      <Row title={t`视图切换`}>
        <Segmented<ViewSwitchPlacement> size="xs" value={placement} onChange={setViewPlacement} ariaLabel={t`视图切换`} options={[{ value: 'dots', label: t`底部圆点` }, { value: 'header', label: t`标题栏图标` }]} />
      </Row>
    </Group>
    <Group title={t`显示的视图`}>
      <ViewRows list="session" views={offered} hidden={hidden} />
    </Group>
    <Group title={t`侧板视图`}>
      <ViewRows list="sidebar" views={sidebar} hidden={sidebarHidden} />
    </Group>
  </div>;
}
