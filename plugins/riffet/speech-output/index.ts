import { PLUGIN_API_VERSION, type Plugin } from '@riffet/plugin-api';

export const speechOutput: Plugin = {
  manifest: {
    id: 'riffet.speech-output', vendor: 'riffet', name: 'speech-output',
    apiVersion: PLUGIN_API_VERSION, defaultEnabled: false, version: '1.4.0',
    title: { 'zh-Hans': '语音输出', en: 'Speech output' },
    description: { 'zh-Hans': '用设备音色或选定的语音服务朗读回答。', en: 'Read answers aloud with a device voice or a selected speech service.' },
    contributes: {
      speechOutput: { engine: 'adaptive' },
      page: { title: { 'zh-Hans': '音色与模型', en: 'Voices and models' } },
      queries: [{ id: 'riffet.speech-output/synthesize', title: { 'zh-Hans': '朗读', en: 'Read aloud' } }],
    },
  },
  async activate(host, scope) {
    const [root, { providers }] = await Promise.all([host.stateDir(), import('./providers.js')]);
    return providers(root, scope, host.links);
  },
};
