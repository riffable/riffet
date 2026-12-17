import { describe, expect, it } from 'vitest';
import { classifyFailure, describeFailure } from './failures.js';

describe('classifyFailure', () => {
  it('classifies upstream network and proxy failures', () => {
    expect(classifyFailure('workspace routing discovery failed')).toBe('network');
    expect(classifyFailure('workspace routing discovery timed out')).toBe('network');
    expect(classifyFailure('API Error: Connection refused — a firewall or proxy may be blocking requests')).toBe('network');
    expect(classifyFailure('API Error: Connection dropped (ECONNRESET). Check the gateway.')).toBe('network');
    expect(classifyFailure('stream disconnected before completion: stream closed before response.completed')).toBe('network');
    expect(classifyFailure("Network Error We're having trouble connecting to the model provider")).toBe('network');
    expect(classifyFailure('fetch failed')).toBe('network');
  });

  it('classifies upstream availability, rate limit, auth, endpoint and safety errors', () => {
    expect(classifyFailure('API Error: 503 no eligible upstream account is currently available')).toBe('upstream_unavailable');
    expect(classifyFailure('unexpected status 502 Bad Gateway: relay failed')).toBe('upstream_unavailable');
    expect(classifyFailure('API Error: Request rejected (503)')).toBe('upstream_unavailable');
    expect(classifyFailure('TLS handshake timeout while reaching endpoint')).toBe('network');
    expect(classifyFailure('Selected model is at capacity. Please try a different model.')).toBe('upstream_unavailable');
    expect(classifyFailure('exceeded retry limit, last status: 429 Too Many Requests')).toBe('rate_limit');
    expect(classifyFailure('API Error: Request rejected (429) · upstream account quota exhausted')).toBe('rate_limit');
    expect(classifyFailure('model returned HTTP 401: authentication failed')).toBe('auth');
    expect(classifyFailure("CLI exited with code 1: Error: Authentication required. Run 'agent login', pass --api-key/--auth-token/--api-key-file, or set CURSOR_API_KEY/CURSOR_AUTH_TOKEN/CURSOR_API_KEY_FILE.")).toBe('auth');
    expect(classifyFailure('unexpected status 404 Not Found: unknown path /responses')).toBe('endpoint_not_found');
    expect(classifyFailure('This request was blocked by our safety systems.')).toBe('safety');
    expect(classifyFailure('Unauthorized request. The provider refused to serve this request based on the content')).toBe('safety');
    expect(classifyFailure('model returned HTTP 403: content policy violation')).toBe('safety');
  });

  it('preserves human-written Chinese messages and unclassified diagnostics', () => {
    expect(classifyFailure('model returned HTTP 403: 该模型未在本人 AIME 模型目录中返回，请联系管理员重新拉取')).toBeUndefined();
    expect(classifyFailure('未能清空 CLI 恢复的草稿，请重试发送')).toBeUndefined();
    expect(classifyFailure('exit 1')).toBeUndefined();
    expect(classifyFailure('Codex app-server disposed')).toBeUndefined();
  });

  it('unwraps JSON envelopes before classifying', () => {
    const raw = 'unexpected status 409 Conflict: {"code":"PreviewServiceUnavailable","message":"Service temporarily unavailable"}';
    expect(classifyFailure(raw)).toBe('upstream_unavailable');
    expect(describeFailure(raw)).toEqual({ message: 'Service temporarily unavailable', detail: raw });
  });
});
