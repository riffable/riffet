import { describe, expect, it } from 'vitest';
import { DeviceCodeScanner, detectDeviceAuthInText } from './device-code.js';

const GH_OUTPUT = [
  '',
  '! First copy your one-time code: 3A09-3929',
  'Press Enter to open github.com in your browser...',
  '',
].join('\r\n');

describe('detectDeviceAuthInText', () => {
  it('detects the GitHub gh device code and maps the verification URI', () => {
    const found = detectDeviceAuthInText(GH_OUTPUT);
    expect(found).toHaveLength(1);
    expect(found[0].code).toBe('3A09-3929');
    expect(found[0].provider).toBe('github');
    expect(found[0].verificationUri).toBe('https://github.com/login/device');
  });

  it('extracts an explicit verification URL', () => {
    const text = 'To sign in, enter code ABCD-EFGH at https://microsoft.com/devicelogin now.';
    const found = detectDeviceAuthInText(text);
    expect(found[0]?.code).toBe('ABCD-EFGH');
    expect(found[0]?.verificationUri).toBe('https://microsoft.com/devicelogin');
    expect(found[0]?.provider).toBe('microsoft');
  });

  it('detects Chinese device-code wording', () => {
    const found = detectDeviceAuthInText('请在浏览器中输入设备码 7K2P-QR9X 完成授权');
    expect(found[0]?.code).toBe('7K2P-QR9X');
  });

  it('ignores code-shaped tokens without auth context', () => {
    expect(detectDeviceAuthInText('build id 9F3A-1C2D compiled successfully')).toEqual([]);
    expect(detectDeviceAuthInText('trace 4110-9345 and 7092-4494')).toEqual([]);
  });

  it('ignores hyphen-joined worktree paths and UUID fragments', () => {
    const releaseNotes = [
      'check:privacy：测试假 URL https://user@example.test/ 被误报为邮箱（verify.yml 扫工作树）。',
      '我已在独立 worktree /tmp/riffet-push-prep 启动修复。',
    ].join('\n');
    expect(detectDeviceAuthInText(releaseNotes)).toEqual([]);
    expect(detectDeviceAuthInText(
      '[claude-surface] {"session":"44e972ab-b3a4-474a-8654-a453d06f8b3d","op":"send"}',
    )).toEqual([]);
  });

  it('does not turn unrelated URLs into verification pages', () => {
    const found = detectDeviceAuthInText(
      'device code: ABCD-EFGH\nsee https://user@example.test/ and https://example.test/docs',
    );
    expect(found).toHaveLength(1);
    expect(found[0]?.code).toBe('ABCD-EFGH');
    expect(found[0]?.verificationUri).toBeUndefined();
  });

  it('accepts verification endpoints with query parameters', () => {
    const found = detectDeviceAuthInText(
      'Enter code ABCD-EFGH at https://login.example.test/device?user_code=ABCD-EFGH',
    );
    expect(found[0]?.verificationUri).toBe('https://login.example.test/device?user_code=ABCD-EFGH');
  });

  it('normalizes trailing punctuation before matching verification endpoints', () => {
    const ascii = detectDeviceAuthInText('ABCD-EFGH\nhttps://login.example.test/device.');
    expect(ascii[0]?.verificationUri).toBe('https://login.example.test/device');

    const cjk = detectDeviceAuthInText(
      'ABCD-EFGH\nhttps://login.example.test/device?user_code=ABCD-EFGH。',
    );
    expect(cjk[0]?.verificationUri).toBe('https://login.example.test/device?user_code=ABCD-EFGH');
  });

  it('accepts scheme-less device URLs and device-labeled hosts', () => {
    const bare = detectDeviceAuthInText('ABCD-EFGH\ngithub.com/login/device');
    expect(bare[0]?.verificationUri).toBe('https://github.com/login/device');

    const sso = detectDeviceAuthInText(
      'Then enter the code: ABCD-EFGH\nhttps://device.sso.us-east-1.amazonaws.com/',
    );
    expect(sso[0]?.verificationUri).toBe('https://device.sso.us-east-1.amazonaws.com/');

    const hyphenated = detectDeviceAuthInText(
      'Enter code ABCD-EFGH at https://login.example.test/verification-code',
    );
    expect(hyphenated[0]?.verificationUri).toBe('https://login.example.test/verification-code');
  });

  it('ignores the Riffet handoff OSC URL payload', () => {
    const osc = '\x1b]7777;riffet-open;https://github.com/login/device\x07';
    // The OSC itself carries no code; even with the device URL it must not invent one.
    expect(detectDeviceAuthInText(osc)).toEqual([]);
  });

  it('strips ANSI styling around the code', () => {
    const text = 'First copy your one-time code: \x1b[1m3A09-3929\x1b[0m now';
    expect(detectDeviceAuthInText(text)[0]?.code).toBe('3A09-3929');
  });
});

describe('DeviceCodeScanner', () => {
  it('recovers a code split across chunks and emits it once', () => {
    const scanner = new DeviceCodeScanner();
    expect(scanner.feed('! First copy your one-time code: 3A09-')).toEqual([]);
    const second = scanner.feed('3929\r\nPress Enter to open github.com...');
    expect(second.map(c => c.code)).toEqual(['3A09-3929']);
    // Same code re-scanned from the rolling buffer is not re-emitted.
    expect(scanner.feed('...one-time code: 3A09-3929 again...')).toEqual([]);
  });

  it('emits distinct rotating codes separately', () => {
    const scanner = new DeviceCodeScanner();
    const a = scanner.feed('one-time code: AAAA-1111');
    const b = scanner.feed('one-time code: BBBB-2222');
    expect(a.map(c => c.code)).toEqual(['AAAA-1111']);
    expect(b.map(c => c.code)).toEqual(['BBBB-2222']);
  });
});
