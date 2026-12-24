import { describe, expect, it } from 'vitest';
import { conversationSlashRoutes, nativeSlashRoutes } from './slashRouting';

// Deliberately no agent id. A newly installed provider has the same routing contract.
describe('slash command ownership', () => {
  it('keeps native commands and skills out of same-named workbench actions', () => {
    const provider = nativeSlashRoutes({
      inlineSkills: true,
      slashPolicy: { unknown: 'forward', result: 'terminal' },
      items: [
        { name: 'rename', kind: 'skill' },
        { name: 'fork', kind: 'command', result: 'conversation' },
        { name: 'goal', kind: 'command' },
      ],
    }, { interactionTransport: 'both', compactCommand: 'shrink' });
    const routes = conversationSlashRoutes(provider, [
      { name: 'rename', enabled: true }, { name: 'fork', enabled: true }, { name: 'goal', enabled: true },
      { name: 'plan', enabled: false },
    ]);
    expect(routes.resolve('/rename title')).toBeUndefined();
    expect(provider.result('/rename title')).toBeUndefined();
    expect(routes.resolve('/fork')).toBeUndefined();
    expect(provider.result('/fork')).toBe('conversation');
    expect(routes.resolve('/goal edit')).toBeUndefined();
    expect(provider.result('/goal edit')).toBe('terminal');
    expect(provider.result('/shrink')).toBe('conversation');
    expect(routes.resolve('/plan')).toMatchObject({ available: false });
    expect(routes.allowUnknown('plan')).toBe(false);
    expect(routes.resolve('/extension')).toBeUndefined();
    expect(provider.result('/extension')).toBe('terminal');
  });

  it('requires explicit delegation to edit a native goal and only rejects unknown names after discovery', () => {
    const policy = { unknown: 'reject' } as const;
    const initial = nativeSlashRoutes(undefined, { interactionTransport: 'both', slashPolicy: policy, slashCommands: [{ name: '/model', result: 'terminal' }] });
    expect(conversationSlashRoutes(initial, [{ name: 'model', enabled: true }]).resolve('/model')).toBeUndefined();
    expect(initial.result('/model')).toBe('terminal');
    const item = { name: 'mission', kind: 'command' as const, goal: { maxLength: 128 } };
    const provider = nativeSlashRoutes({ inlineSkills: false, items: [item], slashPolicy: policy });
    const edit = { ...item, enabled: true };
    const routes = conversationSlashRoutes(provider, [edit]);
    expect(routes.resolve('  /mission edit')?.action).toBe(edit);
    expect(routes.resolve('/unknown')).toMatchObject({ available: false });
    expect(routes.resolve('/usr/bin')).toBeUndefined();
    expect(routes.resolve('Explain /mission')).toBeUndefined();
    const partial = nativeSlashRoutes({ inlineSkills: false, items: [], slashPolicy: policy, reason: 'unavailable' });
    expect(partial.rejects('unknown')).toBe(false);
    expect(partial.allowUnknown).toBe(false);
    for (const listing of [initial, partial]) {
      expect(listing.result('/mission continue')).toBe('conversation');
      expect(listing.result('/usr/bin')).toBeUndefined();
      const unresolved = conversationSlashRoutes(listing, [
        { name: 'rename', enabled: true }, { name: 'help', enabled: true, query: true },
      ]);
      expect(unresolved.resolve('/rename new title')).toMatchObject({ available: false, pending: true });
      expect(unresolved.resolve('/help')).toMatchObject({ available: true });
      expect(unresolved.menu.some(command => command.name === 'rename')).toBe(false);
    }
  });

  it('only handles bare queries locally and preserves provider arguments, skills and project commands', () => {
    const provider = nativeSlashRoutes({ inlineSkills: true, slashPolicy: { unknown: 'forward' }, items: [
      { name: 'help', kind: 'command', hint: '[command]' },
      { name: 'skills', kind: 'skill' },
      { name: 'context', kind: 'command', path: 'commands/context.md' },
      { name: 'usage', kind: 'command' },
    ] });
    const routes = conversationSlashRoutes(provider, ['help', 'skills', 'context', 'usage', 'mcp'].map(name =>
      ({ name, enabled: name !== 'usage', query: true })));
    expect(routes.resolve(' /help ')).toMatchObject({ available: true, action: { query: true } });
    expect(routes.menu.filter(item => item.name === 'help')).toEqual([expect.objectContaining({ hint: '[command]' })]);
    for (const input of ['/help plan', '/skills', '/context', '/usage', '/mcp list']) {
      expect(routes.resolve(input)).toBeUndefined();
    }
    expect(routes.resolve('/mcp')).toMatchObject({ available: true });
  });

  it('edits the advertised window locally but leaves arguments and same-named skills with the provider', () => {
    const command = { name: 'window', kind: 'command', autoCompact: { minTokens: 100_000 } } as const;
    const provider = nativeSlashRoutes({ inlineSkills: true, items: [command], slashPolicy: { result: 'terminal' } });
    const edit = { ...command, enabled: true, query: true };
    const routes = conversationSlashRoutes(provider, [edit]);
    expect(provider.autoCompact).toEqual({ name: 'window', minTokens: 100_000 });
    expect(provider.result('/window')).toBe('terminal');
    expect(nativeSlashRoutes(undefined, { interactionTransport: 'both' }).result('/window 900k')).toBe('conversation');
    expect(routes.resolve('/window')?.action).toBe(edit);
    for (const text of ['/window 900k', '/window auto']) {
      expect(routes.resolve(text)).toBeUndefined();
      expect(provider.result(text)).toBe('conversation');
    }
    for (const item of [{ ...command, kind: 'skill' as const }, { ...command, path: 'commands/window.md' }]) {
      const shadowed = nativeSlashRoutes({ inlineSkills: true, items: [item] });
      expect(shadowed.autoCompact).toBeUndefined();
      expect(conversationSlashRoutes(shadowed, [edit]).resolve('/window')).toBeUndefined();
    }
  });

  it('yields a local query command when the provider declares result=conversation for it', () => {
    const provider = nativeSlashRoutes({
      inlineSkills: true,
      slashPolicy: { unknown: 'forward', result: 'terminal' },
      items: [
        { name: 'context', kind: 'command', description: 'Visualize context usage', result: 'conversation' },
        { name: 'usage', kind: 'command', description: 'Show usage' },
      ],
    }, { interactionTransport: 'both' });
    const routes = conversationSlashRoutes(provider, [
      { name: 'context', enabled: true, query: true },
      { name: 'usage', enabled: true, query: true },
    ]);
    // Provider owns /context and answers inline in the conversation without opening the terminal drawer.
    expect(routes.resolve('/context')).toBeUndefined();
    expect(provider.result('/context')).toBe('conversation');
    expect(routes.menu.filter(item => item.name === 'context')).toHaveLength(1);
    // Without result='conversation', the local query dialog still handles /usage.
    expect(routes.resolve('/usage')).toMatchObject({ available: true, action: { name: 'usage', query: true } });
    expect(provider.result('/usage')).toBe('terminal');
  });
});
