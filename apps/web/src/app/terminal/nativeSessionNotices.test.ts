import type { NativeStatus } from '@contracts';
import { describe, expect, it } from 'vitest';
import { isTranscriptUnparsedDegraded } from './nativeSessionNotices';

describe('isTranscriptUnparsedDegraded', () => {
  const unparsed: NativeStatus = { phase: 'idle', transcript: 'unparsed' };

  it('reports degraded only when status is known, steady-state, and no explicit history state exists', () => {
    expect(isTranscriptUnparsedDegraded({ status: unparsed, statusKnown: true, starting: false, sendingInitial: false })).toBe(true);
    expect(isTranscriptUnparsedDegraded({ status: { phase: 'idle', transcript: 'ok' }, statusKnown: true, starting: false, sendingInitial: false })).toBe(false);
    expect(isTranscriptUnparsedDegraded({ status: { phase: 'idle', transcript: 'unparsed', history: { state: 'ready' } }, statusKnown: true, starting: false, sendingInitial: false })).toBe(false);
  });

  it('suppresses transient unparsed notices while starting, sending the initial prompt, or before status is known', () => {
    expect(isTranscriptUnparsedDegraded({ status: unparsed, statusKnown: true, starting: true, sendingInitial: false })).toBe(false);
    expect(isTranscriptUnparsedDegraded({ status: unparsed, statusKnown: true, starting: false, sendingInitial: true })).toBe(false);
    expect(isTranscriptUnparsedDegraded({ status: unparsed, statusKnown: false, starting: false, sendingInitial: false })).toBe(false);
  });
});
