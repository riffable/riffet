import { afterEach, describe, expect, it } from 'vitest';
import type { TerminalServerMessage } from '../../../../packages/contracts/src/index.js';
import { createMuxFixture, hasMuxBinary } from '../../../../tests/helpers/mux-sota-harness.js';

describe.skipIf(!hasMuxBinary)('device code detection through the mux stream', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup().catch(() => undefined);
  });

  it('emits a deviceAuth message for gh-style output', async () => {
    const script = [
      'process.stdout.write("\\r\\n! First copy your one-time code: 3A09-3929\\r\\n");',
      'process.stdout.write("Press Enter to open github.com in your browser...\\r\\nDONE\\r\\n");',
    ].join(' ');
    const fixture = await createMuxFixture(script, 80, 12);
    cleanups.push(fixture.cleanup);
    const { service, terminal } = fixture;

    const messages: TerminalServerMessage[] = [];
    service.subscribe(terminal.id, msg => messages.push(msg), {
      protocol: 5,
      sendBinarySnapshot: () => undefined,
      sendBinaryOutput: () => undefined,
    });

    await new Promise(resolve => setTimeout(resolve, 1500));
    const auth = messages.find(m => m.type === 'deviceAuth');
    expect(auth).toBeTruthy();
    if (auth?.type === 'deviceAuth') {
      expect(auth.code).toBe('3A09-3929');
      expect(auth.verificationUri).toBe('https://github.com/login/device');
    }
  });
});
