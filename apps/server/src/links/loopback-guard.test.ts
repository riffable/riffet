import { afterEach, describe, expect, it, vi } from 'vitest';
import { grantsForLink } from '../access/grants.js';
import { checkLoopbackTarget, jitteredPingIntervalMs, parseLoopbackDenyPorts } from './loopback-guard.js';
import { resolveInboundLevel, resolveOutboundLevel } from './store.js';
import { parseHello } from './wire.js';

describe('loopback-guard', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  describe('checkLoopbackTarget', () => {
    it('allows normal developer loopback ports when full and compatible', () => {
      for (const port of [3000, 5173, 8080, 9229]) {
        expect(checkLoopbackTarget(port, {
          selfPorts: new Set([4337]),
          blockedPorts: new Set(),
          inboundLevel: 'full',
          compatible: true,
        })).toEqual({ allowed: true });
      }
    });

    it('rejects invalid port numbers with 400', () => {
      for (const port of [0, -1, 65_536, 1.5, Number.NaN]) {
        expect(checkLoopbackTarget(port, { inboundLevel: 'full', compatible: true })).toMatchObject({
          allowed: false,
          status: 400,
        });
      }
    });

    it('rejects incompatible protocol peers with 409', () => {
      expect(checkLoopbackTarget(3000, { inboundLevel: 'full', compatible: false })).toMatchObject({
        allowed: false,
        status: 409,
      });
    });

    it('requires full inbound level and rejects off/read/chat with 403', () => {
      for (const inboundLevel of ['off', 'read', 'chat'] as const) {
        expect(checkLoopbackTarget(3000, { inboundLevel, compatible: true })).toMatchObject({
          allowed: false,
          status: 403,
        });
      }
    });

    it('rejects the server\'s own listening port(s) with 403', () => {
      const selfPorts = new Set([4337, 14337]);
      expect(checkLoopbackTarget(4337, { selfPorts, blockedPorts: new Set(), inboundLevel: 'full', compatible: true })).toMatchObject({
        allowed: false,
        status: 403,
      });
      expect(checkLoopbackTarget(14337, { selfPorts, blockedPorts: new Set(), inboundLevel: 'full', compatible: true })).toMatchObject({
        allowed: false,
        status: 403,
      });
      expect(checkLoopbackTarget(3000, { selfPorts, blockedPorts: new Set(), inboundLevel: 'full', compatible: true })).toEqual({
        allowed: true,
      });
    });

    it('rejects explicitly blocked ports and RIFFET_LINK_LOOPBACK_DENY_PORTS entries with 403', () => {
      expect(checkLoopbackTarget(6379, { blockedPorts: new Set([6379, 5432]), inboundLevel: 'full', compatible: true })).toMatchObject({
        allowed: false,
        status: 403,
      });

      vi.stubEnv('RIFFET_LINK_LOOPBACK_DENY_PORTS', '22, 6379, invalid, 70000, 5432');
      expect([...parseLoopbackDenyPorts()].sort((a, b) => a - b)).toEqual([22, 5432, 6379]);
      expect(checkLoopbackTarget(22, { inboundLevel: 'full', compatible: true })).toMatchObject({
        allowed: false,
        status: 403,
      });
      expect(checkLoopbackTarget(3000, { inboundLevel: 'full', compatible: true })).toEqual({ allowed: true });
    });

    it('defaults RIFFET_LINK_LOOPBACK_DENY_PORTS to empty', () => {
      vi.stubEnv('RIFFET_LINK_LOOPBACK_DENY_PORTS', '');
      expect(parseLoopbackDenyPorts().size).toBe(0);
    });
  });

  describe('jitteredPingIntervalMs', () => {
    it('applies ±20% uniform jitter around baseMs', () => {
      expect(jitteredPingIntervalMs(15_000, () => 0)).toBe(12_000);
      expect(jitteredPingIntervalMs(15_000, () => 0.5)).toBe(15_000);
      expect(jitteredPingIntervalMs(15_000, () => 1)).toBe(18_000);
    });

    it('clamps results to at least 1000ms and guards extreme random inputs', () => {
      expect(jitteredPingIntervalMs(500, () => 0)).toBe(1000);
      expect(jitteredPingIntervalMs(0, () => 0.5)).toBe(1000);
      expect(jitteredPingIntervalMs(-5000, () => 1)).toBe(1000);
      expect(jitteredPingIntervalMs(10_000, () => -5)).toBe(8_000);
      expect(jitteredPingIntervalMs(10_000, () => 5)).toBe(12_000);
    });
  });

  describe('granular inbound tiers', () => {
    it('maps each LinkInboundLevel to exact capabilities and never grants admin', () => {
      expect([...grantsForLink('off')]).toEqual([]);
      expect([...grantsForLink('read')]).toEqual(['read']);
      expect([...grantsForLink('chat')]).toEqual(['read', 'chat']);
      expect([...grantsForLink('full')]).toEqual(['read', 'chat', 'exec']);
      expect(grantsForLink('full').has('admin')).toBe(false);
    });

    it('resolves legacy boolean records transparently to full or off', () => {
      expect(resolveInboundLevel({ inbound: true })).toBe('full');
      expect(resolveInboundLevel({ inbound: false })).toBe('off');
      expect(resolveInboundLevel({ inbound: true, inboundLevel: 'read' })).toBe('read');
      expect(resolveInboundLevel({ inbound: false, inboundLevel: 'chat' })).toBe('chat');
      expect(resolveOutboundLevel({ outbound: true })).toBe('full');
      expect(resolveOutboundLevel({ outbound: false })).toBe('off');
      expect(resolveOutboundLevel({ outbound: false, outboundLevel: 'full' })).toBe('off');
      expect(resolveOutboundLevel({ outbound: true, outboundLevel: 'read' })).toBe('read');
    });

    it('parses optional inboundLevel in Hello while ignoring invalid values', () => {
      const base = {
        serverId: '00000000-0000-0000-0000-000000000001',
        name: 'Peer',
        inbound: true,
        version: '0.17.0',
        protocol: { version: 1, features: [] },
      };
      expect(parseHello(base).inboundLevel).toBeUndefined();
      expect(parseHello({ ...base, inboundLevel: 'read' }).inboundLevel).toBe('read');
      expect(parseHello({ ...base, inboundLevel: 'chat' }).inboundLevel).toBe('chat');
      expect(parseHello({ ...base, inboundLevel: 'full' }).inboundLevel).toBe('full');
      expect(parseHello({ ...base, inboundLevel: 'off' }).inboundLevel).toBe('off');
      expect(parseHello({ ...base, inboundLevel: 'admin' }).inboundLevel).toBeUndefined();
    });
  });
});
