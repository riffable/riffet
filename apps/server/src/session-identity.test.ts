import { describe, expect, it } from 'vitest';
import { RIFFET_SESSION_ID_ENV, sessionIdEnv, withSessionIdEnv } from './session-identity.js';

describe('session launch environment', () => {
  it('exports the canonical env name', () => {
    expect(RIFFET_SESSION_ID_ENV).toBe('RIFFET_SESSION_ID');
  });

  it('adds the session id to an existing environment without dropping other names', () => {
    const env = withSessionIdEnv({ PATH: '/usr/bin', RIFFET_MCP_CREDENTIAL_FILE: '/x/c.json' }, 'sess-123');
    expect(env).toMatchObject({ PATH: '/usr/bin', RIFFET_SESSION_ID: 'sess-123' });
  });

  it('trims the id and ignores empty values', () => {
    expect(withSessionIdEnv({}, '  sess-9  ')[RIFFET_SESSION_ID_ENV]).toBe('sess-9');
    expect(withSessionIdEnv({ KEEP: '1' }, '   ')).toEqual({ KEEP: '1' });
    expect(withSessionIdEnv({}, undefined)).toEqual({});
    expect(withSessionIdEnv({}, null)).toEqual({});
  });

  it('builds a standalone record for launch specs', () => {
    expect(sessionIdEnv('sess-abc')).toEqual({ RIFFET_SESSION_ID: 'sess-abc' });
    expect(sessionIdEnv(undefined)).toEqual({});
  });
});
