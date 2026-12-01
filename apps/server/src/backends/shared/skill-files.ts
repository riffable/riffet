export * from '../../../../../packages/plugin-api/src/kit/skill-files.js';

export const PI_SKILL_DIRECTORIES = { user: 'skills', project: '.pi/skills', shared: '.agents/skills' };

// DSH and Droid enumerate the slash menu through native RPC. These are their default file-provider
// layouts for callers that must inspect even disabled manifests without starting either CLI.
export const DSH_SKILL_DIRECTORIES = { project: ['.dsh/skills', '.agents/skills'], user: 'skills' };
export const DROID_SKILL_DIRECTORIES = { project: '.factory/skills', shared: ['.agents/skills', '.agent/skills'], user: 'skills' };
