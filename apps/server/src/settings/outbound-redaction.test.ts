import { describe, expect, it } from 'vitest';
import { redactOutbound, redactionCount } from './outbound-redaction.js';

describe('redactOutbound', () => {
  it('replaces credentials with a typed marker and counts them', () => {
    const github = `ghp_${'a1B2'.repeat(9)}`;
    const input = [
      `export GITHUB_TOKEN=${github}`,
      'curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345" https://user:hunter22@example.com/x?token=abcdefgh1234',
      '"api_key": "qwertyuiopasdf"',
      '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----', // privacy: allow fake key the redaction must catch
      'AKIAABCDEFGHIJKLMNOP', // privacy: allow fake key the redaction must catch
    ].join('\n');
    const { text, hits } = redactOutbound(input);
    expect(text).not.toContain(github);
    expect(text).toContain('GITHUB_TOKEN=[REDACTED:github-token]');
    expect(text).toContain('Bearer [REDACTED:bearer]');
    expect(text).toContain('https://[REDACTED:url-credentials]@example.com');
    expect(text).toContain('?token=[REDACTED:url-secret]');
    expect(text).toContain('"api_key": "[REDACTED:secret]"');
    expect(text).toContain('[REDACTED:private-key]');
    expect(text).not.toContain('b3BlbnNzaC1rZXktdjEAAAAA');
    expect(text).toContain('[REDACTED:aws-key]');
    expect(redactionCount(hits)).toBe(7);
  });

  it('leaves ordinary prose and placeholders alone', () => {
    const input = [
      'Set max_tokens: 4096 and tokenizer=cl100k_base.',
      'The password field is required; use a Bearer token from the settings page.',
      'api_key: ${OPENAI_API_KEY}',
      'secret: <your secret here>',
      'task-runner and risk-free sk-short',
    ].join('\n');
    expect(redactOutbound(input)).toEqual({ text: input, hits: {} });
  });
});
