import { describe, expect, it } from 'vitest';
import type { AgentExtensionLayout } from '@riffet/plugin-api/experimental/agent';
import type { NativeBackendProfileConfig } from '../backends/types.js';
import type { ExtensionContext } from './types.js';
import { userRootFor } from './discovery-paths.js';

function context(config: Record<string, unknown>, layout?: AgentExtensionLayout): ExtensionContext {
  const profile = { id: 'p', backendId: 'riffet.grok', name: 'Grok', config } as unknown as NativeBackendProfileConfig;
  return { backendId: 'riffet.grok', profile, ...(layout ? { layout } : {}) } as ExtensionContext;
}

describe('userRootFor layout requirement', () => {
  it('throws EXTENSION_BACKEND_UNSUPPORTED for a layout-less backend even when configDir is set', () => {
    const ctx = context({ configDir: '/home/u/.grok' });
    expect(() => userRootFor(ctx)).toThrowError(/does not describe where its extensions live/);
    try {
      userRootFor(ctx);
      throw new Error('expected userRootFor to throw');
    } catch (error) {
      expect((error as { code?: string }).code).toBe('EXTENSION_BACKEND_UNSUPPORTED');
      expect((error as { statusCode?: number }).statusCode).toBe(409);
    }
  });

  it('throws for a layout-less backend without configDir too', () => {
    const ctx = context({});
    expect(() => userRootFor(ctx)).toThrowError(/EXTENSION_BACKEND_UNSUPPORTED|does not describe/);
    try {
      userRootFor(ctx);
      throw new Error('expected userRootFor to throw');
    } catch (error) {
      expect((error as { code?: string }).code).toBe('EXTENSION_BACKEND_UNSUPPORTED');
    }
  });

  it('delegates to the layout when one is declared', () => {
    const layout = { userRoot: () => '/layout/root' } as unknown as AgentExtensionLayout;
    expect(userRootFor(context({ configDir: '/home/u/.grok' }, layout))).toBe('/layout/root');
  });
});
