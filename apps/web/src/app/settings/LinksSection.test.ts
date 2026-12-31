import { describe, expect, it } from 'vitest';
import type { LinkInfo } from '@contracts';
import { HttpError } from '@/lib/api';
import { canReadMachineTelemetry, isTelemetryEndpointUnsupported, resolveSelectedMachineKey, SELF_MACHINE_KEY } from './LinksSection';
import { resolveLevel } from './links/MachineOverview';

function makeLink(overrides: Partial<LinkInfo> & { serverId: string; name: string }): LinkInfo {
  return {
    alias: overrides.name.toLowerCase(),
    transport: 'direct',
    address: 'http://192.0.2.10:4337',
    dialer: true,
    inbound: false,
    outbound: true,
    state: 'online',
    verificationCode: '123 456',
    createdAt: '2026-12-30T00:00:00.000Z',
    ...overrides,
  };
}

describe('LinksSection machine selection and telemetry gating', () => {
  it('defaults to the first online peer and falls back to self when no peers exist', () => {
    expect(resolveSelectedMachineKey(undefined, [])).toBe(SELF_MACHINE_KEY);
    const offline = makeLink({ serverId: 'peer-off', name: 'Offline', state: 'offline' });
    const online = makeLink({ serverId: 'peer-on', name: 'Online', state: 'online' });
    expect(resolveSelectedMachineKey(undefined, [offline, online])).toBe('peer-on');
    expect(resolveSelectedMachineKey(undefined, [offline])).toBe('peer-off');
  });

  it('keeps explicit self or peer selection until that peer disappears', () => {
    const a = makeLink({ serverId: 'a', name: 'A' });
    const b = makeLink({ serverId: 'b', name: 'B' });
    expect(resolveSelectedMachineKey(SELF_MACHINE_KEY, [a, b])).toBe(SELF_MACHINE_KEY);
    expect(resolveSelectedMachineKey('b', [a, b])).toBe('b');
    expect(resolveSelectedMachineKey('b', [a])).toBe('a');
    expect(resolveSelectedMachineKey('b', [])).toBe(SELF_MACHINE_KEY);
  });

  it('gates telemetry requests on online status and non-off outbound level', () => {
    const readable = makeLink({ serverId: 'read', name: 'Read', state: 'online', outbound: true, outboundLevel: 'read' });
    const legacy = makeLink({ serverId: 'legacy', name: 'Legacy', state: 'online', outbound: true });
    const denied = makeLink({ serverId: 'denied', name: 'Denied', state: 'online', outbound: false, outboundLevel: 'off' });
    const offline = makeLink({ serverId: 'off', name: 'Off', state: 'offline', outbound: true, outboundLevel: 'full' });
    const removed = makeLink({ serverId: 'rm', name: 'Rm', state: 'removed', outbound: true, outboundLevel: 'full' });
    const list = [readable, legacy, denied, offline, removed];

    expect(canReadMachineTelemetry(SELF_MACHINE_KEY, list)).toBe(true);
    expect(canReadMachineTelemetry('read', list)).toBe(true);
    expect(canReadMachineTelemetry('legacy', list)).toBe(true);
    expect(canReadMachineTelemetry('denied', list)).toBe(false);
    expect(canReadMachineTelemetry('off', list)).toBe(false);
    expect(canReadMachineTelemetry('rm', list)).toBe(false);
    expect(canReadMachineTelemetry('missing', list)).toBe(false);
  });

  it('maps legacy boolean flags to granular inbound levels when level is absent', () => {
    expect(resolveLevel(undefined, true)).toBe('full');
    expect(resolveLevel(undefined, false)).toBe('off');
    expect(resolveLevel('chat', true)).toBe('chat');
    expect(resolveLevel('read', false)).toBe('read');
  });

  it('classifies 404 and LINK_FORBIDDEN from older peers as unsupported rather than transient errors', () => {
    expect(isTelemetryEndpointUnsupported(new HttpError(404, 'Not found'))).toBe(true);
    expect(isTelemetryEndpointUnsupported(new HttpError(403, 'Denied', 'LINK_FORBIDDEN'))).toBe(true);
    expect(isTelemetryEndpointUnsupported(new HttpError(502, 'Bad gateway', 'LINK_OFFLINE'))).toBe(false);
    expect(isTelemetryEndpointUnsupported(new Error('network down'))).toBe(false);
  });
});
