import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { AppSettings } from '@contracts';
import { IconArrowLeft, IconChevronRight, IconMaximize, IconMinimize } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/controls';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { SearchField } from '@/components/ui/search-field';
import { Tip } from '@/components/ui/tooltip';
import type { ProjectRecord } from '@/lib/api';
import type { SettingsPresentation } from '@/lib/display-settings';
import { useDiscardGuard } from '@/lib/dialogs';
import { OverlayScopeContext, useOverlayState } from '@/lib/overlay-navigation';
import { cn } from '@/lib/utils';
import { cancelSettingsTransition, runSettingsTransition, SETTINGS_LIST_LEVEL, viewTransitionsSupported } from '@/lib/view-transition';
import { PageScaffold } from '../PageScaffold';
import { shortcutsSuspended } from '../shortcuts';
import { useNav, useStores } from '../state/stores';
import type { ProviderSettingsTarget } from '../state/uiStore';

import { ProfileSection } from './ProfileSection';
import { VoiceInputSection } from './VoiceInputSection';
import { AboutSection, AppIconSection, ConnectionSection, FilesSettingsSection, GeneralSection, InteractionSection, NotificationsSection, ReclaimSection, TerminalSettingsSection, ThemeSection, TypographySection } from './PreferencesSections';
import { BackupSection, DiagnosticsSection } from './SupportSections';
import { SharesSection } from '../shares/SharesSection';
import { ChannelsSection } from './ChannelsSection';
import { DevicesSection } from './DevicesSection';
import { LinksSection } from './LinksSection';
import { WebhooksSection } from './WebhooksSection';
import { TabsSection } from './TabsSection';
import { ShortcutSettings } from './ShortcutSettings';
import { ViewsSection } from './ViewsSection';
import { SessionViewSection } from './SessionViewSection';
import { SidebarSection } from './SidebarSection';
import { SettingsSidebar } from './SettingsSidebar';
import { SettingsPinnedSlot } from './SettingsLayout';
import { DEFAULT_SETTINGS_SECTION, filterSettingsNavigation, settingsGroupTitle, settingsSections, type SettingsSection, type SettingsSectionGroup } from './settingsSections';

export type { SettingsSection } from './settingsSections';

// The heavier sections load when first opened: the service charts share the statistics chunk.
const AgentSettingsSection = lazy(() => import('./AgentSettingsSection').then((module) => ({ default: module.AgentSettingsSection })));
const BackendProfilesSection = lazy(() => import('./BackendProfilesSection').then((module) => ({ default: module.BackendProfilesSection })));
const AuxiliaryModelsSection = lazy(() => import('./AuxiliaryModelsSection').then((module) => ({ default: module.AuxiliaryModelsSection })));
const WorkItemSettingsSection = lazy(() => import('./WorkItemSettingsSection').then((module) => ({ default: module.WorkItemSettingsSection })));
const AssistantSettingsSection = lazy(() => import('./AssistantSettingsSection').then((module) => ({ default: module.AssistantSettingsSection })));
const QuickChatSection = lazy(() => import('./QuickChatSection').then((module) => ({ default: module.QuickChatSection })));
const TitleRulesSection = lazy(() => import('./TitleRulesSection').then((module) => ({ default: module.TitleRulesSection })));
const ConversationRulesSection = lazy(() => import('./ConversationRulesSection').then((module) => ({ default: module.ConversationRulesSection })));
const ServiceStatusSection = lazy(() => import('./ServiceStatusSection').then((module) => ({ default: module.ServiceStatusSection })));
const StorageSection = lazy(() => import('./StorageSection').then((module) => ({ default: module.StorageSection })));
const sectionFallback = <div className="flex justify-center py-10"><Spinner /></div>;
const SETTINGS_DIALOG_CLASS = 'h-[min(820px,calc(var(--app-height,100dvh)-32px))] flex-col overflow-hidden p-0 md:flex-row';

export interface SettingsSurfaceProps {
  project?: ProjectRecord;
  settings: AppSettings;
  onClose: () => void;
  onSelectSection: (section: SettingsSection) => Promise<void>;
  onSwitchPresentation: (presentation: SettingsPresentation) => void;
  onRefreshBackends: () => Promise<void>;
  onSettingsChanged: (settings: AppSettings, patch: Partial<AppSettings>) => void;
  onLogout?: () => void;
  onError: (message: string) => void;
  providerTarget?: ProviderSettingsTarget;
  onProviderTargetHandled?: (token: number) => void;
  onNewSessionOnServer?: (serverId: string) => void;
  onOpenTerminalOnServer?: (serverId: string) => void;
}

interface PageProps extends SettingsSurfaceProps {
  desktop: boolean;
  sidebarCollapsed: boolean;
  onExpandSidebar: () => void;
  onOpenSidebar: () => void;
}

interface DialogProps extends SettingsSurfaceProps {
  open: boolean;
}

function useSettingsSession(active: boolean) {
  const { nav } = useStores();
  const section = useNav((state) => state.settingsSection);
  const sectionVisit = useNav((state) => state.settingsVisit);
  const [sectionBusy, setSectionBusy] = useState(false);
  const [backendsDirty, setBackendsDirty] = useState(false);
  const [filesDirty, setFilesDirty] = useState(false);

  const clearDirty = useCallback(() => {
    setBackendsDirty(false);
    setFilesDirty(false);
    setSectionBusy(false);
  }, []);

  useEffect(() => {
    if (!active) clearDirty();
  }, [active, clearDirty]);

  /**
   * Guards moving between sections, closing Settings, switching presentation, and closing the tab.
   * Only the active section reports dirty (each clears its flag as it unmounts).
   */
  const { confirm: confirmLeave } = useDiscardGuard(active && (backendsDirty || filesDirty), active && sectionBusy);

  useEffect(() => {
    if (!active) return;
    return nav.registerSettingsBeforeLeave(async () => {
      if (!(await confirmLeave())) return false;
      clearDirty();
      return true;
    }, () => backendsDirty || filesDirty || sectionBusy);
  }, [active, nav, confirmLeave, clearDirty, backendsDirty, filesDirty, sectionBusy]);

  const known = settingsSections.some((item) => item.id === section);
  const current = settingsSections.find((item) => item.id === (known ? section : DEFAULT_SETTINGS_SECTION))!;
  useEffect(() => {
    if (active && !known) nav.setSettingsSection(DEFAULT_SETTINGS_SECTION);
  }, [active, known, nav]);

  const parent = current.parent ? settingsSections.find((item) => item.id === current.parent) : undefined;
  const groupTitle = settingsGroupTitle(current.group);

  const openPluginPage = useCallback(async (id: string) => {
    await nav.navigate(() => nav.openPlugins(id.split('/')[0], id), { history: 'push' });
  }, [nav]);

  /** A plugin's own page, where a recognizer's models are installed. */
  const openPluginDetails = useCallback(async (id: string) => {
    await nav.navigate(() => nav.openPlugins(id, '', 'page'), { history: 'push' });
  }, [nav]);

  const sectionEnter = viewTransitionsSupported() ? '' : 'animate-in fade-in-0 duration-[var(--duration-base)] ease-[var(--ease-decelerate)]';

  return {
    nav,
    section,
    sectionVisit,
    current,
    parent,
    groupTitle,
    sectionEnter,
    openPluginPage,
    openPluginDetails,
    setBackendsDirty,
    setFilesDirty,
    setSectionBusy,
  };
}

function SettingsSectionBody({
  section,
  sectionVisit,
  sectionEnter,
  project,
  settings,
  onSelectSection,
  onRefreshBackends,
  onSettingsChanged,
  onLogout,
  onError,
  providerTarget,
  onProviderTargetHandled,
  onOpenPluginPage,
  onOpenPluginDetails,
  onBackendsDirtyChange,
  onFilesDirtyChange,
  onBusyChange,
  onNewSessionOnServer,
  onOpenTerminalOnServer,
}: {
  section: SettingsSection;
  sectionVisit: number;
  sectionEnter: string;
  project?: ProjectRecord;
  settings: AppSettings;
  onSelectSection: (section: SettingsSection) => Promise<void>;
  onRefreshBackends: () => Promise<void>;
  onSettingsChanged: (settings: AppSettings, patch: Partial<AppSettings>) => void;
  onLogout?: () => void;
  onError: (message: string) => void;
  providerTarget?: ProviderSettingsTarget;
  onProviderTargetHandled?: (token: number) => void;
  onOpenPluginPage: (id: string) => Promise<void>;
  onOpenPluginDetails: (id: string) => Promise<void>;
  onBackendsDirtyChange: (dirty: boolean) => void;
  onFilesDirtyChange: (dirty: boolean) => void;
  onBusyChange: (busy: boolean) => void;
  onNewSessionOnServer?: (serverId: string) => void;
  onOpenTerminalOnServer?: (serverId: string) => void;
}) {
  return (
    <div key={`${section}:${sectionVisit}`} className={sectionEnter}>
      {section === 'profile' && <ProfileSection onError={onError} />}
      {section === 'general' && <GeneralSection />}
      {section === 'appearance' && <ThemeSection />}
      {section === 'typography' && <TypographySection />}
      {section === 'sidebar' && <SidebarSection onError={onError} />}
      {section === 'tabs' && <TabsSection />}
      {section === 'shortcuts' && <ShortcutSettings />}
      {section === 'views' && <ViewsSection />}
      {section === 'session-view' && <SessionViewSection settings={settings} onSaved={onSettingsChanged} onError={onError} />}
      {section === 'terminal' && <TerminalSettingsSection settings={settings} onSaved={onSettingsChanged} onError={onError} />}
      {section === 'appicon' && <AppIconSection />}
      {section === 'notifications' && <NotificationsSection settings={settings} onSaved={onSettingsChanged} onError={onError} />}
      {section === 'backends' && <Suspense fallback={sectionFallback}><AgentSettingsSection settings={settings} onRefresh={onRefreshBackends} onDirtyChange={onBackendsDirtyChange} onBusyChange={onBusyChange} onOpenPage={(id) => void onOpenPluginPage(id)} onError={onError} /></Suspense>}
      {section === 'providers' && <Suspense fallback={sectionFallback}><div className="flex flex-col gap-6">
        <BackendProfilesSection settings={settings} project={project} initialTarget={providerTarget} onTargetHandled={onProviderTargetHandled} onRefresh={onRefreshBackends} onDirtyChange={onBackendsDirtyChange} onBusyChange={onBusyChange} onOpenPage={(id) => void onOpenPluginPage(id)} onError={onError} />
      </div></Suspense>}
      {section === 'auxiliary' && <Suspense fallback={sectionFallback}><AuxiliaryModelsSection settings={settings} onSaved={onSettingsChanged} onError={onError} onOpenTitleRules={() => void onSelectSection('titles')} /></Suspense>}
      {section === 'quickchat' && <Suspense fallback={sectionFallback}><QuickChatSection settings={settings} onSaved={onSettingsChanged} onError={onError} /></Suspense>}
      {section === 'assistant' && <Suspense fallback={sectionFallback}><AssistantSettingsSection /></Suspense>}
      {section === 'workitems' && <Suspense fallback={sectionFallback}><WorkItemSettingsSection /></Suspense>}
      {section === 'interaction' && <div className="flex flex-col gap-6">
        <InteractionSection settings={settings} onSaved={onSettingsChanged} onError={onError} />
        <VoiceInputSection
          settings={settings}
          onSaved={onSettingsChanged}
          onError={onError}
          onOpenPlugin={(id) => void onOpenPluginDetails(id)}
          onOpenPluginPage={(id) => void onOpenPluginPage(id)}
        />
      </div>}
      {section === 'titles' && <Suspense fallback={sectionFallback}><TitleRulesSection settings={settings} onSaved={onSettingsChanged} onError={onError} /></Suspense>}
      {section === 'rules' && <Suspense fallback={sectionFallback}><ConversationRulesSection settings={settings} onSaved={onSettingsChanged} onError={onError} /></Suspense>}
      {section === 'files' && <FilesSettingsSection settings={settings} onSaved={onSettingsChanged} onError={onError} onDirtyChange={onFilesDirtyChange} onBusyChange={onBusyChange} />}
      {section === 'connection' && <ConnectionSection onLogout={onLogout} onOpenShares={() => void onSelectSection('shares')} />}
      {section === 'shares' && <SharesSection />}
      {section === 'devices' && <DevicesSection settings={settings} onSaved={onSettingsChanged} />}
      {section === 'links' && (
        <LinksSection
          onOpenServiceStatus={() => void onSelectSection('service')}
          onNewSessionOnServer={onNewSessionOnServer}
          onOpenTerminalOnServer={onOpenTerminalOnServer}
        />
      )}
      {section === 'webhooks' && <WebhooksSection />}
      {section === 'channels' && <ChannelsSection />}
      {section === 'service' && <div className="flex flex-col gap-6"><ReclaimSection settings={settings} onSaved={onSettingsChanged} onError={onError} /><Suspense fallback={sectionFallback}><ServiceStatusSection /></Suspense></div>}
      {section === 'storage' && <Suspense fallback={sectionFallback}><StorageSection /></Suspense>}
      {section === 'backup' && <BackupSection onError={onError} />}
      {section === 'diagnostics' && <DiagnosticsSection settings={settings} />}
      {section === 'about' && <AboutSection />}
    </div>
  );
}

/**
 * Desktop workspace-dialog settings surface (default presentation): keeps the underlying
 * conversation and sidebar visible and supports quick close via scrim click or Escape.
 */
export function SettingsDialog({
  open,
  project,
  settings,
  onClose,
  onSelectSection,
  onSwitchPresentation,
  onRefreshBackends,
  onSettingsChanged,
  onLogout,
  onError,
  providerTarget,
  onProviderTargetHandled,
  onNewSessionOnServer,
  onOpenTerminalOnServer,
}: DialogProps) {
  const { t } = useLingui();
  const {
    nav,
    section,
    sectionVisit,
    current,
    parent,
    groupTitle,
    sectionEnter,
    openPluginPage,
    openPluginDetails,
    setBackendsDirty,
    setFilesDirty,
    setSectionBusy,
  } = useSettingsSession(open);
  const [pinnedSlot, setPinnedSlot] = useState<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    return () => { cancelSettingsTransition(); };
  }, [open]);

  return (
    <Dialog open={open} routeManaged onOpenChange={(next) => { if (!next) onClose(); }}>
      {/* During a section's View Transition the pseudo-element tree covers the page and a click
          resolves to <html>, which Radix reads as outside the dialog. A real outside click lands on
          the overlay, never on <html>, so only that target is ignored. */}
      <DialogContent
        size="workspace"
        // Opening settings is not a search: the dialog takes the focus itself, so nothing is ringed and the first Tab
        // reaches the search field (DialogContent would otherwise hand a leading text field the focus).
        onOpenAutoFocus={(event) => { event.preventDefault(); (event.currentTarget as HTMLElement | null)?.focus({ preventScroll: true }); }}
        onEscapeKeyDown={(event) => { if (shortcutsSuspended()) event.preventDefault(); }}
        onInteractOutside={(event) => { if (event.target === document.documentElement) event.preventDefault(); }}
        className={SETTINGS_DIALOG_CLASS}
      >
        <DialogTitle className="sr-only"><Trans>设置</Trans></DialogTitle>
        <SettingsSidebar
          variant="dialog"
          section={section}
          onSelect={(next) => void onSelectSection(next)}
          onClose={onClose}
        />
        <div
          style={open ? { viewTransitionName: 'settings-panel' } : undefined}
          className="flex min-h-0 min-w-0 flex-1 flex-col bg-grouped"
        >
          <header className="flex h-13 shrink-0 items-center gap-2 px-6 pr-12 edge-b">
            {parent && (
              <Button size="icon-xs" variant="quiet" aria-label={t`返回${parent.label}`} onClick={() => nav.back(() => nav.setSettingsSection(parent.id, { mobileDetail: true }))}>
                <IconArrowLeft />
              </Button>
            )}
            <h2 className="min-w-0 truncate text-sm font-medium text-fg">{current.label}</h2>
            {groupTitle && <span className="truncate text-xs text-fg-4">{groupTitle}</span>}
            <div className="ml-auto flex shrink-0 items-center">
              <Tip label={t`以整页打开`}>
                <Button size="icon-sm" variant="quiet" aria-label={t`以整页打开`} onClick={() => onSwitchPresentation('page')}>
                  <IconMaximize />
                </Button>
              </Tip>
            </div>
          </header>
          {/* Empty unless the page puts something here; the settings scroll below it, not under it. */}
          <div ref={setPinnedSlot} className="shrink-0 px-6 pt-5 empty:hidden" />
          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
            <div className="@container flex flex-col gap-6">
              <SettingsPinnedSlot.Provider value={pinnedSlot}>
              <SettingsSectionBody
                section={section}
                sectionVisit={sectionVisit}
                sectionEnter={sectionEnter}
                project={project}
                settings={settings}
                onSelectSection={onSelectSection}
                onRefreshBackends={onRefreshBackends}
                onSettingsChanged={onSettingsChanged}
                onLogout={onLogout}
                onError={onError}
                providerTarget={providerTarget}
                onProviderTargetHandled={onProviderTargetHandled}
                onOpenPluginPage={openPluginPage}
                onOpenPluginDetails={openPluginDetails}
                onBackendsDirtyChange={setBackendsDirty}
                onFilesDirtyChange={setFilesDirty}
                onBusyChange={setSectionBusy}
                onNewSessionOnServer={onNewSessionOnServer}
                onOpenTerminalOnServer={onOpenTerminalOnServer}
              />
              </SettingsPinnedSlot.Provider>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Full-page settings surface: desktop uses `PageScaffold` with the main sidebar swapped to
 * `SettingsSidebar`; phones use two-level drill-down (category list -> section page).
 */
export function SettingsPage({
  project,
  settings,
  desktop,
  sidebarCollapsed,
  onExpandSidebar,
  onOpenSidebar,
  onClose,
  onSelectSection,
  onSwitchPresentation,
  onRefreshBackends,
  onSettingsChanged,
  onLogout,
  onError,
  providerTarget,
  onProviderTargetHandled,
  onNewSessionOnServer,
  onOpenTerminalOnServer,
}: PageProps) {
  const { t } = useLingui();
  const {
    nav,
    section,
    sectionVisit,
    current,
    parent,
    groupTitle,
    sectionEnter,
    openPluginPage,
    openPluginDetails,
    setBackendsDirty,
    setFilesDirty,
    setSectionBusy,
  } = useSettingsSession(true);
  const mobileDetail = useNav((state) => state.settingsMobileDetail);
  const detail = useNav((state) => state.settingsDetail);
  const mobileQuery = useNav((state) => state.visit.state.settingsQuery) ?? '';

  useLayoutEffect(() => () => cancelSettingsTransition(), []);

  const selectMobileSection = async (next: SettingsSection) => {
    if (next === 'design') {
      await nav.navigate(() => nav.openPage('design'), { history: 'push' });
      return;
    }
    await nav.navigate(() => nav.setSettingsSection(next, { mobileDetail: true }), {
      history: 'push',
      keepUnderlying: true,
      transition: (commit) => runSettingsTransition({ from: mobileDetail ? section : SETTINGS_LIST_LEVEL, to: next, mobile: true }, commit),
    });
  };

  const backFromMobileDetail = () => nav.back(() => {
    if (detail) nav.setSettingsDetail(detail.kind === 'channel' && (detail.card || detail.chat) ? { kind: 'channel', accountId: detail.accountId } : undefined);
    else nav.setSettingsSection(parent?.id ?? section, { mobileDetail: Boolean(parent), bumpVisit: true });
  });

  const handleClose = () => {
    if (shortcutsSuspended()) return;
    if (!desktop && mobileDetail) {
      backFromMobileDetail();
      return;
    }
    onClose();
  };

  const mobileGrouped = useMemo(() => {
    const matched = filterSettingsNavigation(mobileQuery);
    const groups = [...new Set(matched.map((item) => item.group))];
    return groups.map((group: SettingsSectionGroup) => ({
      group,
      title: settingsGroupTitle(group),
      items: matched.filter((item) => item.group === group),
    }));
  }, [mobileQuery]);

  const body = (
    <SettingsSectionBody
      section={section}
      sectionVisit={sectionVisit}
      sectionEnter={sectionEnter}
      project={project}
      settings={settings}
      onSelectSection={desktop ? onSelectSection : selectMobileSection}
      onRefreshBackends={onRefreshBackends}
      onSettingsChanged={onSettingsChanged}
      onLogout={onLogout}
      onError={onError}
      providerTarget={providerTarget}
      onProviderTargetHandled={onProviderTargetHandled}
      onOpenPluginPage={openPluginPage}
      onOpenPluginDetails={openPluginDetails}
      onBackendsDirtyChange={setBackendsDirty}
      onFilesDirtyChange={setFilesDirty}
      onBusyChange={setSectionBusy}
      onNewSessionOnServer={onNewSessionOnServer}
      onOpenTerminalOnServer={onOpenTerminalOnServer}
    />
  );

  // Mobile: two-level full-screen drill-down (category list -> section detail) matching mobile.md §10.
  const mobileOverlay = useOverlayState({ open: !desktop, escapeOnly: true, onOpenChange: (next) => { if (!next) handleClose(); } });
  if (!desktop) {
    return (
      <OverlayScopeContext.Provider value={mobileOverlay.scope}>
        <div className="flex h-full min-h-0 flex-col bg-grouped">
          {!mobileDetail ? (
            <div style={{ viewTransitionName: 'settings-list' }} className="flex min-h-0 flex-1 flex-col">
              <header className="flex h-12 shrink-0 items-center gap-2 px-1.5 edge-b">
                <Button size="icon-sm" variant="quiet" className="-mr-2 size-11" aria-label={t`返回`} onClick={onClose}><IconArrowLeft /></Button>
                <h1 className="min-w-0 truncate text-sm font-medium text-fg"><Trans>设置</Trans></h1>
              </header>
              <nav className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pb-12 pt-4" aria-label={t`设置分区`}>
                <SearchField
                  value={mobileQuery}
                  onChange={(settingsQuery) => nav.updateVisit({ settingsQuery })}
                  placeholder={t`搜索设置`}
                  aria-label={t`搜索设置`}
                />
                {mobileGrouped.length === 0 ? (
                  <p className="py-8 text-center text-sm text-fg-3"><Trans>没有匹配的设置</Trans></p>
                ) : (
                  mobileGrouped.map(({ group, title, items }) => (
                    <section key={group} className="flex flex-col gap-1">
                      {title && <h2 className="px-1 pb-1 text-xs font-medium text-fg-3">{title}</h2>}
                      <div className="group-card flex flex-col overflow-hidden rounded-card bg-elevated [&>*+*]:edge-t">
                        {items.map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => void selectMobileSection(item.id)}
                            className="card-row flex min-h-12 items-center gap-3 px-3 text-left text-fg outline-none"
                          >
                            <item.icon className="size-4 shrink-0 text-fg-3" />
                            <span className="min-w-0 flex-1 text-sm">{item.label}</span>
                            <IconChevronRight className="size-4 shrink-0 text-fg-4" />
                          </button>
                        ))}
                      </div>
                    </section>
                  ))
                )}
              </nav>
            </div>
          ) : (
            <div style={{ viewTransitionName: 'settings-panel' }} className="flex min-h-0 flex-1 flex-col">
              <header className="flex h-12 shrink-0 items-center gap-2 px-1.5 edge-b">
                <Button size="icon-sm" variant="quiet" className="-mr-2 size-11" aria-label={detail ? t`返回` : parent ? t`返回${parent.label}` : t`返回设置分区`} onClick={backFromMobileDetail}><IconArrowLeft /></Button>
                <h1 className="min-w-0 truncate text-sm font-medium text-fg">{current.label}</h1>
              </header>
              <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-16 pt-6">
                <div className="@container flex flex-col gap-6">
                  {body}
                </div>
              </div>
            </div>
          )}
        </div>
      </OverlayScopeContext.Provider>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-grouped">
    <PageScaffold
      title={
        parent ? (
          <span className="inline-flex items-center gap-1.5">
            <Button size="icon-xs" variant="quiet" aria-label={t`返回${parent.label}`} onClick={() => nav.back(() => nav.setSettingsSection(parent.id, { mobileDetail: true }))}><IconArrowLeft /></Button>
            <span>{current.label}</span>
          </span>
        ) : current.label
      }
      meta={groupTitle ? <span className="truncate text-xs text-fg-4">{groupTitle}</span> : undefined}
      actions={
        <Tip label={t`以弹窗打开`}>
          <Button size="icon-sm" variant="quiet" aria-label={t`以弹窗打开`} onClick={() => onSwitchPresentation('modal')}>
            <IconMinimize />
          </Button>
        </Tip>
      }
      column="board"
      sidebarCollapsed={sidebarCollapsed}
      onClose={handleClose}
      onOpenSidebar={onOpenSidebar}
      onExpandSidebar={onExpandSidebar}
    >
      <div style={{ viewTransitionName: 'settings-panel' }} className={cn('@container flex flex-col gap-6')}>
        {body}
      </div>
    </PageScaffold>
    </div>
  );
}
