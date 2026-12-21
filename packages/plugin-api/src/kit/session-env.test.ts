import { describe, expect, it } from 'vitest';
import { RIFFET_SESSION_ID_ENV, sessionIdEnv, withSessionIdEnv } from './session-env.js';

describe('session-env', () => {
  it('exposes the canonical variable name', () => {
    expect(RIFFET_SESSION_ID_ENV).toBe('RIFFET_SESSION_ID');
  });

  it('sets a trimmed id on a copy of the env', () => {
    const env = { PATH: '/bin', RIFFET_OTHER: '1' };
    expect(withSessionIdEnv(env, '  sess-1 ')).toEqual({ PATH: '/bin', RIFFET_OTHER: '1', RIFFET_SESSION_ID: 'sess-1' });
    // The input env is not mutated.
    expect(env).not.toHaveProperty('RIFFET_SESSION_ID');
  });

  it('leaves the env untouched for missing or blank ids', () => {
    const env = { PATH: '/bin' };
    expect(withSessionIdEnv(env, undefined)).toBe(env);
    expect(withSessionIdEnv(env, null)).toBe(env);
    expect(withSessionIdEnv(env, '   ')).toBe(env);
  });

  it('builds a standalone record or an empty one', () => {
    expect(sessionIdEnv('sess-2')).toEqual({ RIFFET_SESSION_ID: 'sess-2' });
    expect(sessionIdEnv(' ')).toEqual({});
  });
});
