import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ASSISTANT_PACK_NAME, type AssistantPack, type PromptLanguage } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { assistantPackFile } from '../prompts/index.js';
import { SERVER_VERSION } from '../version.js';
import { commitAssistantHome } from './home.js';

/*
 * The 助理's capability packs (docs/ASSISTANT.md §8.2). A pack is a Claude Code plugin folder under `packs/`: its
 * skills, its `memory.md` (the topic file it keeps, seeded once), and its `.mcp.json`. Riffet's own file `pack.json`
 * names it for the owner and says which command starts its work. Riffet ships some packs; adding one writes its
 * folder, and removing it deletes the folder, which the directory's history keeps. The memory topic stays.
 */

const PACKS_DIR = 'packs';
const MANIFEST = 'pack.json';
/** A pack's folder name. */
export const PACK_ID = ASSISTANT_PACK_NAME;
const ID = PACK_ID;
/** The folder marker of a pack a plugin installed (`plugin-packs.ts`). */
const PLUGIN_MARKER = '.riffet-plugin.json';

export const builtInPackIds = (): string[] => BUILT_IN.map(pack => pack.id);

interface PackManifest { title: string; description?: string; entry?: string }

interface BuiltInPack {
  id: string;
  entry?: string;
  labels: Record<PromptLanguage, { title: string; description: string }>;
  /** Files of the folder, by path inside it. */
  files: (lang: PromptLanguage) => Record<string, string>;
}

const BUILT_IN: readonly BuiltInPack[] = [
  {
    id: 'travel',
    entry: 'plan',
    labels: {
      en: { title: 'Travel', description: 'Plan trips and remember travel preferences' },
      zh: { title: '旅行', description: '规划行程，记住出行偏好' },
    },
    files: lang => ({
      'skills/plan/SKILL.md': assistantPackFile('pack.travel.skill'),
      'memory.md': assistantPackFile(`pack.travel.memory.${lang}`),
    }),
  },
];

function manifestOf(dir: string): PackManifest | undefined {
  try {
    const value = JSON.parse(readFileSync(join(dir, MANIFEST), 'utf8')) as Partial<PackManifest>;
    if (typeof value.title !== 'string' || !value.title.trim()) return undefined;
    return {
      title: value.title.trim().slice(0, 40),
      ...(typeof value.description === 'string' && value.description.trim() ? { description: value.description.trim().slice(0, 200) } : {}),
      ...(typeof value.entry === 'string' && /^[\w-]+$/.test(value.entry) ? { entry: value.entry } : {}),
    };
  } catch { return undefined; }
}

/** The plugin that installed the pack in [dir], when it did. */
function providerOf(dir: string): string | undefined {
  try { const value = JSON.parse(readFileSync(join(dir, PLUGIN_MARKER), 'utf8')) as { pluginId?: unknown }; return typeof value.pluginId === 'string' ? value.pluginId : undefined; } catch { return undefined; }
}

function isPlugin(dir: string): boolean {
  try { return lstatSync(dir).isDirectory() && lstatSync(join(dir, '.claude-plugin', 'plugin.json')).isFile(); } catch { return false; }
}

/** Riffet's packs, added or not, then the owner's own, by name. */
export function listAssistantPacks(cwd: string, lang: PromptLanguage = 'en'): AssistantPack[] {
  const root = join(cwd, PACKS_DIR);
  let names: string[] = [];
  try { if (lstatSync(root).isDirectory()) names = readdirSync(root).filter(name => !name.startsWith('.')).sort(); } catch { /* none yet */ }
  const entry = (id: string, name?: string) => name ? `/${id}:${name}` : undefined;
  const builtIn = BUILT_IN.map((pack): AssistantPack => {
    const installed = isPlugin(join(root, pack.id));
    const label = pack.labels[lang];
    const command = entry(pack.id, (installed ? manifestOf(join(root, pack.id))?.entry : undefined) ?? pack.entry);
    return { id: pack.id, title: label.title, description: label.description, ...(command ? { entry: command } : {}), installed, builtIn: true };
  });
  const own = names.filter(name => !BUILT_IN.some(pack => pack.id === name) && isPlugin(join(root, name))).map((name): AssistantPack => {
    const manifest = manifestOf(join(root, name));
    const command = entry(name, manifest?.entry);
    const providedBy = providerOf(join(root, name));
    return { id: name, title: manifest?.title ?? name, ...(manifest?.description ? { description: manifest.description } : {}), ...(command ? { entry: command } : {}), installed: true, builtIn: false, ...(providedBy ? { providedBy } : {}) };
  });
  return [...builtIn, ...own];
}

/** Writes one of Riffet's packs into the directory, replacing an earlier copy of it, and commits it. */
export async function addAssistantPack(cwd: string, id: string, lang: PromptLanguage = 'en'): Promise<AssistantPack[]> {
  const pack = BUILT_IN.find(item => item.id === id);
  if (!pack) throw new AppError('NOT_FOUND', 'No such pack', 404);
  const dir = join(cwd, PACKS_DIR, pack.id);
  if (providerOf(dir)) throw new AppError('PACK_PROVIDED_BY_PLUGIN', `packs/${pack.id} is provided by a plugin`, 409);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, '.claude-plugin'), { recursive: true, mode: 0o700 });
  const label = pack.labels[lang];
  writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), `${JSON.stringify({ name: pack.id, version: SERVER_VERSION, description: label.description ?? label.title }, null, 2)}\n`, { mode: 0o600 });
  const manifest: PackManifest = { title: label.title, description: label.description, ...(pack.entry ? { entry: pack.entry } : {}) };
  writeFileSync(join(dir, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  for (const [path, text] of Object.entries(pack.files(lang))) {
    const file = join(dir, path);
    mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
    writeFileSync(file, text.endsWith('\n') ? text : `${text}\n`, { mode: 0o600 });
  }
  await commitAssistantHome(cwd);
  return listAssistantPacks(cwd, lang);
}

/** Removes a pack's folder; its memory topic file stays, and the history keeps the folder. */
export async function removeAssistantPack(cwd: string, id: string, lang: PromptLanguage = 'en'): Promise<AssistantPack[]> {
  if (!ID.test(id)) throw new AppError('INVALID_ARGUMENT', 'Invalid pack id', 400);
  const dir = join(cwd, PACKS_DIR, id);
  if (!isPlugin(dir)) throw new AppError('NOT_FOUND', 'No such pack', 404);
  if (providerOf(dir)) throw new AppError('PACK_PROVIDED_BY_PLUGIN', 'A plugin provides this pack; turn the plugin off to remove it', 409);
  rmSync(dir, { recursive: true, force: true });
  await commitAssistantHome(cwd);
  return listAssistantPacks(cwd, lang);
}
