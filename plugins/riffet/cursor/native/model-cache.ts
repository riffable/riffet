import type { AgentProjectView } from '@riffet/plugin-api/experimental/agent';
import { cursorApiUpstream, runCursor, type CursorLaunchProfile } from '../cli-driver.js';
import type { CursorParameterizedModel } from './model-parameters.js';
import { withAvailableModelsTap } from './model-tap.js';
import { describeModelListFailure, parseModelList } from './model-list.js';

type ModelEntry = { value: string; name: string };
interface ModelResource { models?: ModelEntry[]; parameterized?: CursorParameterizedModel[]; error?: string; expiresAt: number; request?: Promise<ModelEntry[]> }

/**
 * The model lists `cursor-agent --list-models` printed, per launcher, data directory and project
 * directory, with the parameter definitions the CLI's own catalog request carried.
 */
export class CursorModelCache {
  private readonly resources = new Map<string, ModelResource>();

  constructor(private readonly defaults: { cliPath: string; configDir: string; profile?: CursorLaunchProfile }) {}

  /** Native variants constrain capabilities advertised by the shared parameterized catalog. `launch` is the profile's own, the service's by default. */
  private key(project: Pick<AgentProjectView, 'cwd'>, launch = this.defaults.profile): string {
    return JSON.stringify([launch?.identityKey??this.defaults.cliPath, launch?.configDir ?? this.defaults.configDir, project.cwd]);
  }

  /** Why the latest model list for this project came back empty, if it did. */
  error(project: Pick<AgentProjectView, 'cwd'>, launch?: CursorLaunchProfile): string | undefined {
    return this.resources.get(this.key(project, launch))?.error;
  }

  /**
   * A list the same launcher and data directory read in another directory. `--list-models` takes
   * seconds and a projectless task is a new directory every time; a first launch there uses this
   * one while its own list is read behind it.
   */
  private siblingModels(key: string, launch?: CursorLaunchProfile): ModelEntry[] | undefined {
    // Keys are JSON arrays whose last item is the directory: the same launcher is the same prefix.
    const launcher = this.key({ cwd: '' }, launch).slice(0, -3);
    let best: { models: ModelEntry[]; expiresAt: number } | undefined;
    for (const [other, resource] of this.resources) {
      if (other === key || !other.startsWith(launcher) || !resource.models?.length) continue;
      if (!best || resource.expiresAt > best.expiresAt) best = { models: resource.models, expiresAt: resource.expiresAt };
    }
    return best?.models;
  }

  /** The models `launch` (a profile's own launch profile, the service's by default) lists in `project`. */
  async models(project: Pick<AgentProjectView, 'cwd'>, launch?: CursorLaunchProfile): Promise<ModelEntry[]> {
    const key = this.key(project, launch);
    let resource = this.resources.get(key);
    const stale = resource?.models?.length ? resource.models : resource ? undefined : this.siblingModels(key, launch);
    if (resource?.request) return stale ?? resource.request;
    if (resource && resource.expiresAt > Date.now()) return resource.models ?? [];
    // `--list-models` takes seconds; an expired list is still served while it refreshes behind.
    resource ??= { expiresAt: 0 };
    this.resources.set(key, resource);
    const current = resource;
    const request = (async () => {
      const timeoutMs = 20_000;
      const cli = launch ?? this.defaults.profile ?? this.defaults.cliPath;
      const list = (endpoint?: string) => runCursor(cli, ['--list-models'], { cwd: project.cwd, timeoutMs, maxOutputBytes: 512 * 1024, ...(endpoint ? { endpoint } : {}) }).catch(() => undefined);
      // The parameter definitions (context windows and their exact launch strings) only come with
      // the CLI's own catalog request; a front that cannot reach the API falls back to a plain run.
      const upstream = cursorApiUpstream(cli);
      const tapped = upstream ? await withAvailableModelsTap(upstream, list).catch(() => undefined) : undefined;
      const result = tapped && !tapped.unreachable ? tapped.result : await list();
      const listed = result?.code === 0 && result.stdout ? parseModelList(result.stdout) : [];
      const models = listed.length ? listed : current.models ?? [];
      // A run whose catalog request was not seen keeps the definitions read before.
      if (listed.length && tapped?.models) current.parameterized = tapped.models;
      current.models = models;
      current.error = listed.length ? undefined : describeModelListFailure(result, (launch ?? this.defaults.profile)?.executable ?? this.defaults.cliPath, timeoutMs);
      current.expiresAt = Date.now() + (listed.length ? 10 * 60_000 : 3000);
      return models;
    })().finally(() => { current.request = undefined; });
    current.request = request;
    return stale ?? request;
  }

  /** Cursor's parameter definitions read with the latest model list for this project, when the CLI's request was seen. */
  parameters(project: Pick<AgentProjectView, 'cwd'>, launch?: CursorLaunchProfile): CursorParameterizedModel[] {
    const key = this.key(project, launch);
    const own = this.resources.get(key)?.parameterized;
    if (own?.length) return own;
    // Like `siblingModels`: the same launcher and data directory describe the same models elsewhere.
    const launcher = this.key({ cwd: '' }, launch).slice(0, -3);
    for (const [other, resource] of this.resources) {
      if (other !== key && other.startsWith(launcher) && resource.parameterized?.length) return resource.parameterized;
    }
    return [];
  }
}
