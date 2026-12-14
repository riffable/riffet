import { useEffect, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { TEAM_BUDGET, type AssistantPack } from '@contracts';
import { Button } from '@/components/ui/button';
import { Switch, Textarea } from '@/components/ui/controls';
import { api } from '@/lib/api';
import { confirmDialog } from '@/lib/dialogs';
import { toast } from '@/lib/toast';
import { errorMessage } from '@/lib/utils';
import { useStores } from '../state/stores';
import { SettingsGroup, SettingsRow } from './SettingsLayout';
import { Tip } from '@/components/ui/tooltip';

/**
 * 团队 (docs/TEAM.md §3.2): what every member shares, the owner's `USER.md`, and the capability packs. What each
 * member runs on and does in the background is in that member's own settings.
 */
export function AssistantSettingsSection() {
  const { t } = useLingui();
  const { nav } = useStores();
  const [profile, setProfile] = useState<string>();
  const [profileBaseline, setProfileBaseline] = useState('');
  const [savingProfile, setSavingProfile] = useState(false);
  const [packs, setPacks] = useState<AssistantPack[]>();
  const [packBusy, setPackBusy] = useState<string>();

  useEffect(() => {
    let live = true;
    api.teamUserProfile().then((value) => { if (live) { setProfile(value.text); setProfileBaseline(value.text); } }, () => undefined);
    api.assistantPacks().then((value) => { if (live) setPacks(value.packs); }, () => undefined);
    return () => { live = false; };
  }, []);

  const saveProfile = async () => {
    if (profile === undefined) return;
    setSavingProfile(true);
    try {
      const saved = await api.saveTeamUserProfile(profile);
      setProfile(saved.text);
      setProfileBaseline(saved.text);
    } catch (error) { toast.error(errorMessage(error, t`无法保存`)); }
    finally { setSavingProfile(false); }
  };

  // A pack of Riffet's can be added again; one the owner put there is gone with its folder, so that one asks first.
  const togglePack = async (pack: AssistantPack, on: boolean) => {
    if (!on && !pack.builtIn && !await confirmDialog({ title: t`去掉「${pack.title}」？`, detail: t`它的文件夹会删除，可以从成员目录的提交历史找回`, confirmLabel: t`去掉`, destructive: true })) return;
    setPackBusy(pack.id);
    try { setPacks((on ? await api.addAssistantPack(pack.id) : await api.removeAssistantPack(pack.id)).packs); }
    catch (error) { toast.error(errorMessage(error, t`无法保存`)); }
    finally { setPackBusy(undefined); }
  };

  const length = profile?.trim().length ?? 0;
  return <div className="flex flex-col gap-6">
    <SettingsGroup
      title={t`关于我（USER.md）`}
      note={t`仅团队成员只读，最多 ${TEAM_BUDGET.globalUserProfileChars} 字；跨 Agent 的通用指令可配置在「对话规则」`}
      action={<Button size="xs" variant="ghost" onClick={() => nav.openSettings('rules')}><Trans>管理对话规则</Trans></Button>}
    >
      <div className="flex flex-col gap-2 py-3">
        <Textarea
          value={profile ?? ''}
          disabled={profile === undefined}
          spellCheck={false}
          aria-label={t`关于我（USER.md）`}
          onChange={(event) => setProfile(event.target.value)}
          className="min-h-40 resize-y font-mono text-xs leading-relaxed"
        />
        <div className="flex items-center justify-end gap-3">
          <span className="text-2xs tabular-nums text-fg-4">{length}/{TEAM_BUDGET.globalUserProfileChars}</span>
          <Button size="sm" variant="secondary" busy={savingProfile} disabled={profile === undefined || profile === profileBaseline} onClick={() => void saveProfile()}>
            <Trans>保存</Trans>
          </Button>
        </div>
      </div>
    </SettingsGroup>
    {packs && packs.length > 0 && <SettingsGroup title={t`能力包`} note={t`团队成员空闲时生效；去掉后记忆保留`}>
      {packs.map((pack) => (
        <SettingsRow key={pack.id} title={pack.title} description={pack.description}>
          {pack.providedBy
            ? <Tip label={pack.providedBy}><span className="text-xs text-fg-3">{t`随插件启停`}</span></Tip>
            : <Switch aria-label={pack.title} checked={pack.installed} disabled={packBusy === pack.id} onCheckedChange={(value) => void togglePack(pack, value)} />}
        </SettingsRow>
      ))}
    </SettingsGroup>}
  </div>;
}
