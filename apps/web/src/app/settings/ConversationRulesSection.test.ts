import type { NativeBackendCatalogEntry, NativeBackendId } from '@contracts';
import { describe, expect, it } from 'vitest';
import { ruleModelTargets } from './ConversationRulesSection';

type TestBackend = Pick<NativeBackendCatalogEntry, 'backendId' | 'available' | 'profiles'>;

function backend(
  backendId: NativeBackendId,
  profiles: Array<{ id: string; isDefault?: boolean }>,
  available = true,
): TestBackend {
  return {
    backendId,
    available,
    profiles: profiles.map((profile) => ({ ...profile, backendId, name: profile.id })),
  };
}

describe('ruleModelTargets', () => {
  const catalog: TestBackend[] = [
    backend('claude', [{ id: 'aiden-remote' }, { id: 'local', isDefault: true }]),
    backend('codex', [{ id: 'codex-default', isDefault: true }, { id: 'codex-alt' }]),
    backend('cursor', [{ id: 'cursor-default', isDefault: true }]),
    backend('dsh', [{ id: 'dsh-default', isDefault: true }]),
    backend('pi', [{ id: 'pi-default', isDefault: true }, { id: 'pi-custom' }]),
    backend('droid', [{ id: 'droid-default', isDefault: true }, { id: 'droid-remote' }], false),
    backend('antigravity', [{ id: 'agy-default', isDefault: true }], false),
    backend('chat', [{ id: 'chat-default', isDefault: true }]),
  ];

  it('includes non-default profiles, all available backends beyond 4, and custom-profile backends while skipping chat', () => {
    expect(ruleModelTargets(catalog, [], [])).toEqual([
      { backendId: 'claude', profileIds: ['local', 'aiden-remote'] },
      { backendId: 'codex', profileIds: ['codex-default', 'codex-alt'] },
      { backendId: 'cursor', profileIds: ['cursor-default'] },
      { backendId: 'dsh', profileIds: ['dsh-default'] },
      { backendId: 'pi', profileIds: ['pi-default', 'pi-custom'] },
      { backendId: 'droid', profileIds: ['droid-default', 'droid-remote'] },
    ]);
  });

  it('narrows to every selected profile across one or more backends', () => {
    expect(ruleModelTargets(catalog, [], ['aiden-remote', 'codex-alt', 'codex-default'])).toEqual([
      { backendId: 'claude', profileIds: ['aiden-remote'] },
      { backendId: 'codex', profileIds: ['codex-default', 'codex-alt'] },
    ]);
  });

  it('intersects selected agents and selected profiles without polling non-matching agents', () => {
    expect(ruleModelTargets(catalog, ['claude', 'codex'], ['aiden-remote'])).toEqual([
      { backendId: 'claude', profileIds: ['aiden-remote'] },
    ]);
  });
});
