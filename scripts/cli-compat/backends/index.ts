import { BUILTIN_CLI_BACKENDS, type BuiltinCliBackendId } from '../manifest.js';
import {
  BUILTIN_BACKEND_SPECS,
  createExternalPluginBackendSpec,
  type BackendCompatSpec,
  type BackendProtocol,
  type BackendToolArgProfile,
  type BackendToolMap,
  type BuildProfileInput,
  type BuiltProfileSpec,
  type ExternalPluginBackendOptions,
} from './adapters.js';

export {
  BUILTIN_BACKEND_SPECS,
  createExternalPluginBackendSpec,
  type BackendCompatSpec,
  type BackendProtocol,
  type BackendToolArgProfile,
  type BackendToolMap,
  type BuildProfileInput,
  type BuiltProfileSpec,
  type ExternalPluginBackendOptions,
};

export function isBuiltinBackendId(id: string): id is BuiltinCliBackendId {
  return (BUILTIN_CLI_BACKENDS as readonly string[]).includes(id);
}

const grokPlugin = createExternalPluginBackendSpec('riffet.grok', {
  label: 'Grok Build', command: 'grok', protocol: 'anthropic-messages', requiresPlugin: 'riffet.grok', supportsRestartTakeover: true,
  toolMap: { read: 'Read', write: 'Write', bash: 'Shell', subagent: 'Task', subagentType: 'generalPurpose', argProfile: 'generic' },
});
const grok: BackendCompatSpec = {
  ...grokPlugin,
  pasteNormalization: { tabs: { spaces: 4 } },
  extraEnv({ sandbox, live }): Record<string, string> {
    // Unified Grok also discovers skills and sessions in the user's other CLI homes.
    return live ? {} : { HOME: sandbox.cliHome };
  },
  mockNotApplicable: { 'image-attachment': 'Grok Build does not accept media attachments in this integration' },
  buildProfilePayload(input) {
    const result = grokPlugin.buildProfilePayload(input);
    const { configDir: _managedByPlugin, ...payload } = result.payload;
    return { ...result, payload };
  },
};

export function listBackendCompatSpecs(): BackendCompatSpec[] {
  return [...BUILTIN_CLI_BACKENDS.map(id => BUILTIN_BACKEND_SPECS[id]), grok];
}

export function getBackendCompatSpec(
  backendId: string,
  externalOptions?: ExternalPluginBackendOptions,
): BackendCompatSpec {
  if (isBuiltinBackendId(backendId) && !externalOptions?.pluginDir) {
    return BUILTIN_BACKEND_SPECS[backendId];
  }
  if (externalOptions?.pluginDir) {
    return createExternalPluginBackendSpec(backendId, externalOptions);
  }
  if (backendId === 'grok' || backendId === grok.id) return grok;
  throw new Error(
    `Unknown CLI backend "${backendId}". Pass one of [${BUILTIN_CLI_BACKENDS.join(', ')}] or provide --plugin-dir <path> for an external plugin.`,
  );
}
