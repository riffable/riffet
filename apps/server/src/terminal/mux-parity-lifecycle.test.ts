import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TerminalAppearance, TerminalServerMessage } from '../../../../packages/contracts/src/index.js';
import { Store } from '../store.js';
import { muxRequestOnce, muxSocketPath } from './mux-client.js';
import type { MuxStatus } from './mux-host.js';
import { TerminalService, type TerminalBehaviour } from './service.js';
import { muxAvailable, attachHeadlessViewer, createMuxEnv } from '../../../../tests/helpers/mux-parity-harness.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

function createEnv(prefix: string, options: Parameters<typeof createMuxEnv>[2] = {}) {
  return createMuxEnv(cleanups, prefix, options);
}

describe.skipIf(!muxAvailable)('riffet-mux real-binary E2E parity & screen-reader suite', () => {
  // =========================================================================
  // TEST GROUP 3: survivesRestart Takeover + protocol=4/5 Mixed Query Reply
  // =========================================================================
  describe('Group 3: survivesRestart daemon takeover & protocol=4/5 mixed unique query replies', () => {
    it('3A: survivesRestart keeps riffet-mux daemon & child PID alive across closeAll() and seamlessly reattaches', async () => {
      vi.stubEnv('RIFFET_TERMINAL_BACKEND', 'mux');
      const dir = mkdtempSync(join('/tmp', 'rmp-3a-'));
      const stateDir = join(dir, 's');
      const store = new Store(join(dir, 'db.sqlite'));
      let serviceB: TerminalService | undefined;
      let termId: string | undefined;

      const serviceA = new TerminalService(store, { stateDir, ephemeral: false });
      cleanups.push(async () => {
        if (termId) {
          if (serviceB) {
            await serviceB.stop(termId).catch(() => undefined);
          } else {
            const sock = muxSocketPath(serviceA.socketDir, termId);
            await muxRequestOnce(sock, 'kill', { signal: 'SIGKILL', graceMs: 0 }, 2_000).catch(() => undefined);
            await muxRequestOnce(sock, 'ack_destroy', {}, 2_000).catch(() => undefined);
          }
        }
        await serviceB?.closeAll().catch(() => undefined);
        await serviceA.closeAll().catch(() => undefined);
        store.close();
        rmSync(dir, { recursive: true, force: true });
      });

      const project = store.createProject(dir, 'restart-test');
      const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex' });

      const script = `
        const readline = require('node:readline');
        console.log('BEFORE_RESTART_MARKER');
        const rl = readline.createInterface({ input: process.stdin });
        rl.on('line', line => { console.log('ECHO:' + line.trim()); });
        setInterval(() => {}, 1000);
      `;

      const created = await serviceA.create(project, {
        kind: 'native',
        sessionId: session.id,
        cols: 100,
        rows: 40,
        launchSpec: { command: process.execPath, args: ['-e', script], cwd: dir },
      });
      termId = created.id;
      expect(created.host).toBe('mux');

      await vi.waitFor(
        async () => expect((await serviceA.surfaceFrame(created.id, { fresh: true }))?.grid.plainText()).toContain('BEFORE_RESTART_MARKER'),
        { timeout: 8_000, interval: 25 },
      );

      const pidBefore = await serviceA.panePid(created.id);
      expect(pidBefore).toBeGreaterThan(0);

      // Shut down TerminalService A (non-ephemeral -> daemon and child MUST survive!).
      await serviceA.closeAll();

      // Verify child process and riffet-mux daemon are still alive!
      expect(() => process.kill(pidBefore!, 0)).not.toThrow();
      const sockPath = muxSocketPath(serviceA.socketDir, created.id);
      const statusWhileDetached = await muxRequestOnce<MuxStatus>(sockPath, 'status', {}, 3_000);
      expect(statusWhileDetached.alive).toBe(true);
      expect(statusWhileDetached.childPid).toBe(pidBefore);

      // Boot TerminalService B pointing at the SAME store & stateDir -> seamless takeover!
      serviceB = new TerminalService(store, { stateDir, ephemeral: false });
      const reattached = await serviceB.get(created.id);
      expect(reattached.state).toBe('running');
      expect(reattached.host).toBe('mux');
      expect(await serviceB.panePid(created.id)).toBe(pidBefore);

      const frameAfterRestart = (await serviceB.surfaceFrame(created.id, { fresh: true }))!;
      expect(frameAfterRestart.grid.plainText()).toContain('BEFORE_RESTART_MARKER');

      const viewer = attachHeadlessViewer(serviceB, created.id, 100, 40, cleanups, 5);
      const snap = await viewer.waitSnapshot();
      expect(snap.type === 'snapshot' && snap.data).toContain('BEFORE_RESTART_MARKER');

      await serviceB.paste(created.id, 'AFTER_RESTART_PING', true);
      await vi.waitFor(
        async () => expect((await serviceB!.surfaceFrame(created.id, { fresh: true }))?.grid.plainText()).toContain('ECHO:AFTER_RESTART_PING'),
        { timeout: 5_000, interval: 25 },
      );
      await vi.waitFor(
        () => expect(viewer.messages.some(m => m.type === 'output' && m.data.includes('ECHO:AFTER_RESTART_PING'))).toBe(true),
        { timeout: 5_000, interval: 25 },
      );

      // Explicit stop() must terminate BOTH child and riffet-mux daemon (no 5-minute dead-retention leak).
      const daemonPid = statusWhileDetached.daemonPid;
      expect(daemonPid).toBeGreaterThan(0);
      await serviceB.stop(created.id);
      termId = undefined;
      await vi.waitFor(() => {
        let alive = true;
        try { process.kill(daemonPid!, 0); } catch { alive = false; }
        expect(alive, `riffet-mux daemon ${daemonPid} should exit on stop()`).toBe(false);
      }, { timeout: 3_000, interval: 25 });
    }, 25_000);

    it('3B: simultaneous protocol=4 (QueryStripper) and protocol=5 (passthrough) viewers + exactly-once host query replies matching appearance', async () => {
      vi.stubEnv('RIFFET_TERMINAL_BACKEND', 'mux');
      const env = createEnv('rmp-3b-');
      const appearance: TerminalAppearance = { foreground: '#123456', background: '#fedcba' };
      const session = env.store.createSession({
        projectId: env.project.id,
        kind: 'native',
        backendId: 'codex',
        terminalAppearance: appearance,
      });

      const repliesFile = join(env.dir, 'replies.json');
      const osc8 = '\x1b]8;;https://example.com\x07link\x1b]8;;\x07';
      const osc133A = '\x1b]133;A\x07';
      const osc133C = '\x1b]133;C\x07';
      const osc7 = '\x1b]7;file://localhost/tmp/test-dir\x1b\\';

      const payload =
        osc8 +
        osc133A +
        osc7 +
        '\x1b[6n' +        // CPR query
        '\x1b[c' +         // DA1 query
        '\x1b]10;?\x07' +  // OSC 10 fg color query
        '\x1b]11;?\x07' +  // OSC 11 bg color query
        osc133C +
        'QUERY_EMIT_DONE';

      const script = `
        const fs = require('node:fs');
        const { execFileSync } = require('node:child_process');
        try { execFileSync('/bin/stty', ['raw', '-echo', '-opost'], { stdio: [0, 1, 2] }); } catch {}
        process.stdin.setRawMode(true);
        process.stdin.resume();
        let triggered = false;
        let replies = '';
        process.stdin.on('data', chunk => {
          const text = chunk.toString('latin1');
          if (!triggered && text.includes('q')) {
            triggered = true;
            const after = text.slice(text.indexOf('q') + 1);
            if (after) replies += after;
            process.stdout.write(${JSON.stringify(payload)});
            setTimeout(() => {
              fs.writeFileSync(${JSON.stringify(repliesFile)}, JSON.stringify({ replies }));
            }, 350);
          } else if (triggered) {
            replies += text;
          }
        });
        process.stdout.write('QUERY_READY');
        setInterval(() => {}, 1000);
      `;

      const term = await env.service.create(env.project, {
        kind: 'native',
        sessionId: session.id,
        cols: 100,
        rows: 40,
        appearance,
        launchSpec: { command: process.execPath, args: ['-e', script], cwd: env.dir },
      });

      await vi.waitFor(
        async () => expect((await env.service.surfaceFrame(term.id, { fresh: true }))?.grid.plainText()).toContain('QUERY_READY'),
        { timeout: 8_000, interval: 20 },
      );

      // Attach BOTH protocol=4 (stripped) and protocol=5 (raw passthrough) simultaneously!
      const p4Outputs: string[] = [];
      const p5Outputs: string[] = [];
      let p4Snap = false;
      let p5Snap = false;

      const sub4 = env.service.subscribe(term.id, msg => {
        if (msg.type === 'snapshot') { p4Snap = true; sub4.ack(msg.data.length); }
        else if (msg.type === 'output') { p4Outputs.push(msg.data); sub4.ack(msg.data.length); }
      }, { protocol: 4 });
      cleanups.push(sub4);

      const sub5 = env.service.subscribe(term.id, msg => {
        if (msg.type === 'snapshot') { p5Snap = true; sub5.ack(msg.data.length); }
        else if (msg.type === 'output') { p5Outputs.push(msg.data); sub5.ack(msg.data.length); }
      }, { protocol: 5 });
      cleanups.push(sub5);

      await vi.waitFor(() => expect(p4Snap && p5Snap).toBe(true), { timeout: 5_000 });

      const lease = await env.service.claim(term.id, 'trigger', true);
      await env.service.input(term.id, 'trigger', lease.epoch, 'q');

      await vi.waitFor(() => {
        expect(p4Outputs.join('')).toContain('QUERY_EMIT_DONE');
        expect(p5Outputs.join('')).toContain('QUERY_EMIT_DONE');
        expect(existsSync(repliesFile)).toBe(true);
      }, { timeout: 5_000, interval: 20 });

      const stream4 = p4Outputs.join('');
      const stream5 = p5Outputs.join('');

      // Protocol 4: queries stripped, OSC 8 / 133 / 7 preserved verbatim!
      expect(stream4).not.toContain('\x1b[6n');
      expect(stream4).not.toContain('\x1b[c');
      expect(stream4).not.toContain('\x1b]10;?');
      expect(stream4).not.toContain('\x1b]11;?');
      expect(stream4).toContain(osc8);
      expect(stream4).toContain(osc133A);
      expect(stream4).toContain(osc133C);
      expect(stream4).toContain(osc7);

      // Protocol 5: zero filtering passthrough (queries AND OSC 8/133/7 all present)!
      expect(stream5).toContain('\x1b[6n');
      expect(stream5).toContain('\x1b[c');
      expect(stream5).toContain('\x1b]10;?\x07');
      expect(stream5).toContain('\x1b]11;?\x07');
      expect(stream5).toContain(osc8);
      expect(stream5).toContain(osc133A);
      expect(stream5).toContain(osc133C);
      expect(stream5).toContain(osc7);

      // PTY child received EXACTLY 1 valid reply per query, matching appearance RGB!
      const { replies } = JSON.parse(readFileSync(repliesFile, 'utf8')) as { replies: string };
      const cprReplies = replies.match(/\x1b\[\d+;\d+R/g) ?? [];
      const da1Replies = replies.match(/\x1b\[\?[\d;]+c/g) ?? [];
      const osc10Replies = replies.match(/\x1b\]10;rgb:[0-9a-f]{4}\/[0-9a-f]{4}\/[0-9a-f]{4}(?:\x07|\x1b\\)/gi) ?? [];
      const osc11Replies = replies.match(/\x1b\]11;rgb:[0-9a-f]{4}\/[0-9a-f]{4}\/[0-9a-f]{4}(?:\x07|\x1b\\)/gi) ?? [];

      expect(cprReplies, `CPR replies in ${JSON.stringify(replies)}`).toHaveLength(1);
      expect(da1Replies, `DA1 replies in ${JSON.stringify(replies)}`).toHaveLength(1);
      expect(osc10Replies, `OSC 10 replies in ${JSON.stringify(replies)}`).toHaveLength(1);
      expect(osc11Replies, `OSC 11 replies in ${JSON.stringify(replies)}`).toHaveLength(1);
      expect(osc10Replies[0]!.toLowerCase()).toContain('rgb:1212/3434/5656');
      expect(osc11Replies[0]!.toLowerCase()).toContain('rgb:fefe/dcdc/baba');
    }, 20_000);

    it('3C: OSC 133 command_mark events update TerminalInfo.commandRunning even without active viewers', async () => {
      vi.stubEnv('RIFFET_TERMINAL_BACKEND', 'mux');
      const env = createEnv('rmp-3c-');
      const gateDone = join(env.dir, 'done');
      const script = `
        const fs = require('node:fs');
        const { execFileSync } = require('node:child_process');
        try { execFileSync('/bin/stty', ['raw', '-echo', '-opost'], { stdio: [0, 1, 2] }); } catch {}
        // Wait briefly for detached/unsubscribed state, then emit OSC 133;C (command start)
        setTimeout(() => {
          process.stdout.write('\\x1b]133;A\\x07$ cmd\\r\\n\\x1b]133;C\\x07RUNNING_CMD\\r\\n');
        }, 120);
        const poll = setInterval(() => {
          if (fs.existsSync(${JSON.stringify(gateDone)})) {
            clearInterval(poll);
            process.stdout.write('\\x1b]133;D;0\\x07\\x1b]133;A\\x07$ ');
          }
        }, 15);
        setInterval(() => {}, 1000);
      `;

      const term = await env.service.create(env.project, {
        kind: 'native',
        sessionId: env.store.createSession({ projectId: env.project.id, kind: 'native', backendId: 'codex' }).id,
        cols: 100,
        rows: 40,
        launchSpec: { command: process.execPath, args: ['-e', script], cwd: env.dir },
      });
      // Immediately attach and unsubscribe a viewer so maybePauseMuxOutput pauses raw EVT_OUTPUT
      // while the persistent mux client still receives EVT_JSON command_mark events!
      const unsub = env.service.subscribe(term.id, () => {}, { protocol: 5 });
      unsub();

      await vi.waitFor(
        () => expect(env.store.getTerminal(term.id).commandRunning).toBe(true),
        { timeout: 6_000, interval: 25 },
      );

      writeFileSync(gateDone, '1');
      await vi.waitFor(
        () => expect(env.store.getTerminal(term.id).commandRunning).toBe(false),
        { timeout: 6_000, interval: 25 },
      );
    }, 20_000);
  });

  // =========================================================================
  // TEST GROUP 4: Real PTY Atomic Paste, Strong Key Names, and Exit Retention
  // =========================================================================
  describe('Group 4: real PTY bracketed paste, DECCKM strong keys & exit 17 retention', () => {
    it('4A: bracketed paste (?2004h) strips embedded ESC/markers & maps LF->CR, and sendKeys honors DECCKM (?1h)', async () => {
      vi.stubEnv('RIFFET_TERMINAL_BACKEND', 'mux');
      const env = createEnv('rmp-4a-');
      const session = env.store.createSession({ projectId: env.project.id, kind: 'native', backendId: 'codex' });
      const rxFile = join(env.dir, 'stdin-hex.log');

      const script = `
        const fs = require('node:fs');
        process.stdin.setRawMode(true);
        process.stdin.resume();
        process.stdin.on('data', chunk => {
          fs.appendFileSync(${JSON.stringify(rxFile)}, chunk.toString('hex'));
        });
        process.stdout.write('\\x1b[?2004h\\x1b[?1hMODES_READY');
        setInterval(() => {}, 1000);
      `;

      const term = await env.service.create(env.project, {
        kind: 'native',
        sessionId: session.id,
        cols: 100,
        rows: 40,
        launchSpec: { command: process.execPath, args: ['-e', script], cwd: env.dir },
      });

      await vi.waitFor(
        async () => expect((await env.service.surfaceFrame(term.id, { fresh: true }))?.grid.plainText()).toContain('MODES_READY'),
        { timeout: 8_000, interval: 20 },
      );

      const readStdin = () => (existsSync(rxFile) ? Buffer.from(readFileSync(rxFile, 'utf8'), 'hex').toString('latin1') : '');

      // 1. Atomic paste with multiline LF, malicious embedded ESC[201~/ESC[200~, and stray ESC!
      await env.service.paste(term.id, 'line1\nline2\x1b[201~evil\x1b[200~raw\x1bXend', false);
      const expectedPaste = '\x1b[200~line1\rline2evilrawXend\x1b[201~';
      await vi.waitFor(() => expect(readStdin()).toBe(expectedPaste), { timeout: 5_000, interval: 20 });

      // 2. Strong key enumeration under DECCKM (?1h) application cursor mode!
      const offsetAfterPaste = readStdin().length;
      await env.service.sendKeys(term.id, ['Up', 'Down', 'BTab', 'S-Tab', 'Enter', 'Escape', 'C-c']);
      const expectedKeys = '\x1bOA\x1bOB\x1b[Z\x1b[Z\r\x1b\x03';
      await vi.waitFor(
        () => expect(readStdin().slice(offsetAfterPaste)).toBe(expectedKeys),
        { timeout: 5_000, interval: 20 },
      );
    }, 20_000);

    it('4B: captures exitCode === 17, preserves tail screen & startup error on both live exit and detached dead pane', async () => {
      vi.stubEnv('RIFFET_TERMINAL_BACKEND', 'mux');
      const behaviour: TerminalBehaviour = {
        title: 'Test Agent',
        ready: text => /AGENT_READY_PROMPT/.test(text),
        startupError: text => {
          const line = text.split('\n').map(l => l.trim()).find(l => /^Error:/.test(l));
          return line ? `启动失败：${line}` : undefined;
        },
      };

      // Subcase 1: live terminal with subscribed viewer exits with code 17 after printing startup error
      {
        const env = createEnv('rmp-4b-live-', {
          behaviour: { resolve: () => behaviour, launchEnv: () => ({ managed: [], secrets: [] }) },
        });
        const session = env.store.createSession({ projectId: env.project.id, kind: 'native', backendId: 'codex' });
        const gate = join(env.dir, 'go');
        const script = `
          const fs = require('node:fs');
          const t = setInterval(() => {
            if (fs.existsSync(${JSON.stringify(gate)})) {
              clearInterval(t);
              process.stdout.write('\\x1b[31mError: missing runtime token\\x1b[0m\\r\\nTAIL_DIAGNOSTIC_LINE_17\\r\\n');
              setTimeout(() => process.exit(17), 30);
            }
          }, 15);
        `;

        const term = await env.service.create(env.project, {
          kind: 'native',
          sessionId: session.id,
          cols: 100,
          rows: 40,
          launchSpec: { command: process.execPath, args: ['-e', script], cwd: env.dir },
        });

        const messages: TerminalServerMessage[] = [];
        const sub = env.service.subscribe(term.id, msg => {
          messages.push(msg);
          if (msg.type === 'snapshot' || msg.type === 'output') sub.ack(msg.data.length);
        }, { protocol: 5 });
        cleanups.push(sub);
        await vi.waitFor(() => expect(messages.some(m => m.type === 'snapshot')).toBe(true), { timeout: 5_000 });

        writeFileSync(gate, '1');

        await vi.waitFor(() => expect(messages.some(m => m.type === 'exit')).toBe(true), { timeout: 8_000, interval: 25 });
        const exitIdx = messages.findIndex(m => m.type === 'exit');
        expect(messages[exitIdx]).toMatchObject({ type: 'exit', exitCode: 17 });

        // Viewer received final snapshot containing tail screen BEFORE the exit message!
        const finalSnapIdx = messages.findLastIndex(m => m.type === 'snapshot' && m.data.includes('TAIL_DIAGNOSTIC_LINE_17'));
        expect(finalSnapIdx).toBeGreaterThanOrEqual(0);
        expect(finalSnapIdx).toBeLessThan(exitIdx);

        expect((await env.service.get(term.id)).exitCode).toBe(17);
        expect(env.store.getTerminal(term.id).state).toBe('exited');
        const savedSession = env.store.getSession(session.id);
        expect(savedSession.state).toBe('failed');
        expect(savedSession.error).toContain('Error: missing runtime token');
      }

      // Subcase 2: child exits with 17 while detached -> dead pane retains tail screen for surfaceFrame & restart takeover!
      {
        const dir = mkdtempSync(join('/tmp', 'rmp-4b-dead-'));
        const stateDir = join(dir, 's');
        const store = new Store(join(dir, 'db.sqlite'));
        const behaviourSource = { resolve: () => behaviour, launchEnv: () => ({ managed: [], secrets: [] }) };
        const serviceA = new TerminalService(store, { stateDir, ephemeral: false, behaviour: behaviourSource });
        let serviceB: TerminalService | undefined;
        let termId: string | undefined;

        cleanups.push(async () => {
          if (termId) {
            const sock = muxSocketPath(serviceA.socketDir, termId);
            await muxRequestOnce(sock, 'ack_destroy', {}, 2_000).catch(() => undefined);
          }
          await serviceB?.closeAll().catch(() => undefined);
          await serviceA.closeAll().catch(() => undefined);
          store.close();
          rmSync(dir, { recursive: true, force: true });
        });

        const project = store.createProject(dir, 'dead-retain');
        const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex' });
        const gate = join(dir, 'exit-now');
        const script = `
          const fs = require('node:fs');
          process.stdout.write('BOOTING_DETACHED\\r\\n');
          const t = setInterval(() => {
            if (fs.existsSync(${JSON.stringify(gate)})) {
              clearInterval(t);
              process.stdout.write('\\x1b[31mError: detached crash detail\\x1b[0m\\r\\nRETAINED_DEAD_TAIL_17\\r\\n');
              setTimeout(() => process.exit(17), 30);
            }
          }, 15);
        `;

        const term = await serviceA.create(project, {
          kind: 'native',
          sessionId: session.id,
          cols: 100,
          rows: 40,
          launchSpec: { command: process.execPath, args: ['-e', script], cwd: dir },
        });
        termId = term.id;

        await vi.waitFor(
          async () => expect((await serviceA.surfaceFrame(term.id, { fresh: true }))?.grid.plainText()).toContain('BOOTING_DETACHED'),
          { timeout: 8_000, interval: 20 },
        );

        // Detach service A before child exits.
        await serviceA.closeAll();
        writeFileSync(gate, '1');

        const sock = muxSocketPath(serviceA.socketDir, term.id);
        await vi.waitFor(async () => {
          const st = await muxRequestOnce<MuxStatus>(sock, 'status', {}, 2_000);
          expect(st.paneDead).toBe(true);
          expect(st.exitCode).toBe(17);
        }, { timeout: 8_000, interval: 25 });

        // Read retained surfaceFrame directly while dead before ack_destroy!
        serviceB = new TerminalService(store, { stateDir, ephemeral: false, behaviour: behaviourSource });
        const deadFrame = await serviceB.surfaceFrame(term.id, { fresh: true });
        expect(deadFrame?.paneDead).toBe(true);
        expect(deadFrame?.grid.plainText()).toContain('RETAINED_DEAD_TAIL_17');

        // Restoring via get() reads retained startup error, records exitCode 17, and marks session failed!
        const finalInfo = await serviceB.get(term.id);
        expect(finalInfo.state).toBe('exited');
        expect(finalInfo.exitCode).toBe(17);
        expect(store.getSession(session.id).state).toBe('failed');
        expect(store.getSession(session.id).error).toContain('Error: detached crash detail');
      }
    }, 25_000);
  });
});
