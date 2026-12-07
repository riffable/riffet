import { describe, expect, it } from 'vitest';
import { activeTurnOf, initialState, phaseOf, reduce } from './session-state.js';

describe('Claude hook state', () => {
  it('keeps a named end from an older hook from closing the live turn', () => {
    const { state } = reduce(initialState('alive'), { type: 'prompt', promptId: 'current' });
    const later = reduce(state, { type: 'turn_end', source: 'hook', reason: 'stop', promptId: 'previous' });
    expect(later.ended).toBeUndefined();
    expect(activeTurnOf(later.state.mainTurn)?.promptId).toBe('current');
  });

  it('restores the live main turn after its participating request is answered', () => {
    const { state } = reduce(initialState('alive'), { type: 'prompt', promptId: 'current' });
    const waiting = reduce(state, { type: 'attention', requestId: 'main' }).state;
    expect(phaseOf(waiting)).toBe('attention');
    expect(reduce(waiting, { type: 'attention' }).state).toEqual(state);
  });

  it('accepts a child agent request without inventing a foreground turn', () => {
    const state = initialState('alive');
    const waiting = reduce(state, { type: 'attention', requestId: 'child', mainThread: false }).state;
    expect(phaseOf(waiting)).toBe('attention');
    expect(activeTurnOf(waiting.mainTurn)).toBeUndefined();
    expect(reduce(waiting, { type: 'attention' }).state).toEqual(state);
  });
});
