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
