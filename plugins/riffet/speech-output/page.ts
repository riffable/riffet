import { PLUGIN_PAGE_BUDGET, SPEECH_OUTPUT_BUDGET } from '@contracts';
import type { LinkInfo, PluginPage, PluginPageItem, PluginPageSection } from '@riffet/plugin-api';
import { online, pairing, type Target, type Voice } from './engine.js';
import type { Catalog } from './catalog.js';

interface PageState {
  zh: boolean;
  admin: boolean;
  path?: string;
  catalog: Catalog;
  installing?: { model: string; startedAt: number };
  failed?: string;
  selected?: Target;
  allowed: string[];
  peers: LinkInfo[];
  found: Map<string, Voice[]>;
}

export function modelPage(state: PageState): PluginPage {
  const { zh, admin, catalog, installing, selected, peers, found } = state;
  const t = (cn: string, en: string) => zh ? cn : en;
  const peerName = (link: LinkInfo) => peers.some(it => it.serverId !== link.serverId && it.name === link.name)
    ? link.name + ' (' + link.alias + ')' : link.name;
  const current = t('使用中', 'In use');
  const use = t('使用', 'Use');
  const device = t('设备音色', 'Device voice');
  const otherVoices = t('其他服务器的音色', 'Voices on other servers');
  const shareModels = t('共享模型', 'Share models');
  const external = t('外部服务', 'External service');
  const peer = peers.find(it => pairing(it) === selected?.peer);
  const local = selected && !selected.peer ? catalog.get(selected.voice) : undefined;
  const ready = !selected || (selected.peer ? peer && online(peer) && (found.get(selected.peer)?.some(it => it.id === selected.voice) ?? true)
    : local?.capabilities.processing === selected.processing);
  const selectedRow: PluginPageItem = {
    kind: 'row', id: 'current', label: selected?.title ?? device,
    detail: peer ? peerName(peer) : selected?.processing === 'external' ? external
      : local ? t('当前服务器', 'This server') : undefined,
    value: ready ? current : t('模型不可用', 'Model unavailable'), tone: ready ? undefined : 'warning',
  };
  const title = t('朗读音色', 'Reading voice');
  if (!admin) return { sections: [{ id: 'voices', title, items: [selectedRow] }] };

  function voiceRow(preset: Voice, id: string, link?: LinkInfo): PluginPageItem {
    const key = link && pairing(link);
    const processing = preset.capabilities.processing;
    const active = selected && key === selected.peer && preset.id === selected.voice && processing === selected.processing;
    const source = link && peerName(link);
    const entry = link ? undefined : catalog.get(preset.id);
    const voice = entry?.provider.voices.find(it => entry.id + '/' + it.id === preset.id);
    const label = voice?.title && voice.title !== 'default' ? voice.title : preset.title;
    const destination = source ?? (processing === 'external' ? external : undefined);
    const model = label !== preset.title ? entry?.provider.title : undefined;
    const row = { id, label, detail: [model, destination].filter(Boolean).join(' · ') || undefined };
    if (active) return { ...row, kind: 'row', value: current };
    return {
      ...row, kind: 'row',
      buttons: [{ action: 'select', item: (key ?? '') + '|' + preset.id + '|' + processing, label: use,
        confirm: t('改用「' + label + '」朗读？', 'Switch to ' + label + '?'),
        confirmDetail: destination
          ? t('连接此服务器的所有客户端都会将朗读文字发送到「' + destination + '」。',
            'Text from all clients connected to this server will be sent to ' + destination + ' for speech.')
          : t('当前服务器将为所有连接的客户端合成语音。', 'This server will generate speech for all connected clients.') }],
    };
  }

  const outbound = peers.filter(link => link.outbound);
  const inbound = peers.filter(link => link.inbound || state.allowed.includes(pairing(link)));
  if (state.path === 'remote') {
    const voices: PluginPageItem[] = [];
    const servers: PluginPageItem[] = [];
    for (const link of outbound) {
      const key = pairing(link);
      const available = online(link) ? found.get(key) : undefined;
      for (const preset of available ?? []) voices.push(voiceRow(preset, 'remote-' + voices.length, link));
      servers.push({
        kind: 'row', id: 'peer-' + servers.length, label: peerName(link),
        value: !online(link) ? t('离线', 'Offline') : available?.length === 0 ? t('无可用音色', 'No voices available') : undefined,
        buttons: online(link) ? [{ action: 'find', item: key, label: available ? t('刷新', 'Refresh') : t('查找音色', 'Find voices') }] : [],
      });
    }
    const sections: PluginPageSection[] = [];
    if (voices.length) sections.push({ id: 'voices', title, items: voices });
    if (servers.length) sections.push({ id: 'servers', title: t('互联服务器', 'Linked servers'), items: servers });
    if (sections.length) return { title: otherVoices, sections };
  }
  if (state.path === 'sharing' && inbound.length) {
    const items: PluginPageItem[] = inbound.map((link, index) => {
      const key = pairing(link);
      const name = peerName(link);
      const allowed = state.allowed.includes(key);
      return {
        kind: 'row', id: 'share-' + index, label: name, value: allowed ? t('已允许', 'Allowed') : undefined,
        buttons: [allowed ? { action: 'revoke', item: key, label: t('撤销', 'Revoke') }
          : { action: 'allow', item: key, label: t('允许', 'Allow'),
            confirm: t('允许「' + name + '」使用当前服务器的语音合成模型？', 'Allow ' + name + ' to use speech models on this server?') }],
      };
    });
    return { title: shareModels, sections: [{ id: 'sharing', title: t('访问权限', 'Access'), items }] };
  }

  const items: PluginPageItem[] = [{
    kind: 'row', id: 'device', label: device, value: selected ? undefined : current,
    buttons: selected ? [{ action: 'device', label: use }] : [],
  }];
  if (selected && (selected.peer || !ready)) items.push(selectedRow);
  for (const preset of catalog.voices()) items.push(voiceRow(preset, 'voice-' + items.length));
  const sections: PluginPageSection[] = [{ id: 'voices', title, items }];
  const deployments: PluginPageItem[] = [];
  for (const [key, { provider, available: done }] of catalog.entries) {
    if (!provider.runtime) continue;
    const { downloadBytes } = provider.runtime;
    const mib = 1024 * 1024;
    const size = Math.ceil(downloadBytes / mib) + ' MiB';
    const inUse = local?.provider === provider && ready;
    const row = { id: 'deployment-' + deployments.length, label: provider.title };
    if (installing?.model === key) {
      const progress = provider.runtime.installProgress;
      const buttons = [{ action: 'cancel', item: key, label: t('取消', 'Cancel') }];
      if (progress?.phase === 'downloading' && downloadBytes > 0) {
        const received = progress.receivedBytes;
        const amount = received > 0 && received < mib
          ? Math.ceil(received / 1024) + ' KiB' : Math.floor(received / mib);
        deployments.push({
          ...row, kind: 'meter', sense: 'progress', percent: received / downloadBytes * 100, buttons,
          value: `${amount} / ${size}`,
        });
      } else {
        const phase = progress?.phase;
        const status = phase === 'preparing' ? t('准备运行环境', 'Preparing runtime')
          : phase === 'dependencies' ? t('安装依赖', 'Installing dependencies')
          : phase === 'verifying' ? t('验证模型', 'Verifying model') : t('部署中', 'Deploying');
        const seconds = Math.max(0, Math.floor((Date.now() - installing.startedAt) / 1000));
        const elapsed = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
        deployments.push({ ...row, kind: 'row', value: `${status} · ${elapsed}`, buttons });
      }
      continue;
    }
    deployments.push({
      ...row, kind: 'row', value: done ? t('已部署', 'Deployed') : size,
      detail: state.failed === key ? t('部署失败，请检查插件配置、网络和可用空间。', 'Deployment failed. Check plugin settings, network and free space.')
        : done ? undefined : provider.voices.length > PLUGIN_PAGE_BUDGET.summaryRows
          ? t(provider.voices.length + ' 种音色', provider.voices.length + ' voices') : provider.voices.filter(it => it.title !== 'default').map(it => it.title).join(zh ? '、' : ', '),
      buttons: [done ? { action: 'remove', item: key, label: t('删除', 'Delete'), destructive: true, disabled: !!installing,
          confirm: t('删除 ' + provider.title + ' 和运行环境？', 'Delete ' + provider.title + ' and its runtime?'),
          confirmDetail: inUse ? t('所有连接的客户端将改用设备音色。', 'All connected clients will switch to their device voice.') : undefined }
        : { action: 'install', item: key, label: t('部署', 'Deploy'), disabled: !!installing,
          confirm: t('在当前服务器下载 ' + provider.title + '？', 'Download ' + provider.title + ' on this server?'),
          confirmDetail: t('模型约 ' + size + '，另需安装运行环境。', 'The model uses about ' + size + ', plus its runtime.') }],
    });
  }
  if (deployments.length) sections.push({ id: 'models', title: t('当前服务器上的模型', 'Models on this server'), items: deployments });
  const links: PluginPageItem[] = [];
  if (outbound.length) links.push({ kind: 'link', id: 'remote', label: otherVoices, page: 'remote' });
  if (inbound.length) {
    const count = inbound.filter(link => state.allowed.includes(pairing(link))).length;
    links.push({ kind: 'link', id: 'sharing', label: shareModels, page: 'sharing',
      value: count ? t('已允许 ' + count + ' 台服务器', count + (count === 1 ? ' server allowed' : ' servers allowed')) : undefined });
  }
  if (links.length) sections.push({ id: 'links', items: links });
  return { sections, refreshMs: installing ? SPEECH_OUTPUT_BUDGET.deploymentRefreshMs : undefined };
}
