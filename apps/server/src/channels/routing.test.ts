import { describe, expect, it } from 'vitest';
import type { ChannelRoute } from '../../../../packages/contracts/src/channels.js';
import { matchChannelRoute, mergeChannelRoutes, routePrefixKey, routeSlotKey, validateRoutePrefix } from './routing.js';

describe('channel trigger routing', () => {
  it('matches longest prefix first with strict word boundaries and symbol guards', () => {
    const routes: ChannelRoute[] = [
      { prefix: '/dev', handler: { kind: 'member', memberId: 'm-dev' } },
      { prefix: '/dev-ops', handler: { kind: 'member', memberId: 'm-ops' } },
      { prefix: '!', handler: { kind: 'agent', backendId: 'codex' } },
      { prefix: '研发：', handler: { kind: 'agent', backendId: 'claude' } },
    ];

    expect(matchChannelRoute('/dev-ops 检查磁盘', routes)).toEqual({ route: routes[1], rest: '检查磁盘' });
    expect(matchChannelRoute('/DEV 查下报错', routes)).toEqual({ route: routes[0], rest: '查下报错' });
    expect(matchChannelRoute('/device 查下报错', routes)).toBeUndefined();
    expect(matchChannelRoute('/dev/null 忽略', routes)).toBeUndefined();
    expect(matchChannelRoute('!写个正则', routes)).toEqual({ route: routes[2], rest: '写个正则' });
    expect(matchChannelRoute('!!!太强了', routes)).toBeUndefined();
    expect(matchChannelRoute('研发：看这个 PR', routes)).toEqual({ route: routes[3], rest: '看这个 PR' });
  });

  it('rejects empty, whitespace, slash-only, and built-in command prefixes', () => {
    expect(() => validateRoutePrefix('')).toThrow();
    expect(() => validateRoutePrefix('/dev ops')).toThrow();
    expect(() => validateRoutePrefix('/')).toThrow();
    for (const reserved of ['/new', '/NEW', '/stop', '/model', '/status', '/help', '/bind']) {
      expect(() => validateRoutePrefix(reserved)).toThrow(/reserved/i);
    }
    expect(validateRoutePrefix(' /dev ')).toBe('/dev');
  });

  it('merges chat routes over bot routes by normalized prefix key', () => {
    const bot: ChannelRoute[] = [
      { prefix: '/dev', handler: { kind: 'agent', backendId: 'claude' } },
      { prefix: '/ops', handler: { kind: 'member', memberId: 'm-ops' } },
    ];
    const chat: ChannelRoute[] = [
      { prefix: '/DEV', handler: { kind: 'member', memberId: 'm-dev-custom' } },
      { prefix: '/qa', handler: { kind: 'agent', backendId: 'codex' } },
    ];
    const merged = mergeChannelRoutes(bot, chat);
    expect(merged.map(item => routePrefixKey(item.prefix))).toEqual(['/dev', '/ops', '/qa']);
    expect(merged[0]?.handler).toEqual({ kind: 'member', memberId: 'm-dev-custom' });
    expect(routeSlotKey(bot[0]!)).not.toBe(routeSlotKey(chat[0]!));
  });
});
