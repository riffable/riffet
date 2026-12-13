// Runs against staged binaries, independent of a checkout or a TypeScript toolchain.
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const {
  accessSync,
  closeSync,
  constants,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { createServer } = require('node:net');
const { once } = require('node:events');
const { execFileSync, spawn } = require('node:child_process');

const suffix = process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime ? '-musl' : '';
const tag = `${process.platform}-${process.arch}${suffix}`;
const base = process.argv[2];
const taskBin = resolve(base, 'riffet-task-' + tag);
accessSync(taskBin, constants.X_OK);
const native = require(resolve(base, 'riffet-process-' + tag + '.node'));
const ask = async (op, args = {}) => JSON.parse((await native(JSON.stringify({op, limit: 65536, ...args}))) ?? 'null');

function readBytes(stream, needed) {
  return new Promise((resolveReady, rejectReady) => {
    const chunks = [];
    let total = 0;
    const cleanup = () => {
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onError);
    };
    const onData = chunk => {
      chunks.push(chunk);
      total += chunk.length;
      if (total >= needed) {
        cleanup();
        resolveReady(Buffer.concat(chunks, total).subarray(0, needed));
      }
    };
    const onEnd = () => {
      cleanup();
      rejectReady(new Error(`stream closed after ${total} of ${needed} bytes`));
    };
    const onError = err => {
      cleanup();
      rejectReady(err);
    };
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
  });
}

async function checkTaskHost() {
  const dir = mkdtempSync(join(tmpdir(), 'riffet-task-smoke-'));
  const logPath = join(dir, 'log');
  let logFd = null;
  let lifetimeFd = null;
  let host = null;
  try {
    logFd = openSync(logPath, 'w');
    host = spawn(taskBin, [dir, '100', '/bin/sh', '-c', 'echo ok'], {
      stdio: ['pipe', 'pipe', logFd],
    });
    closeSync(logFd);
    logFd = null;
    const exited = once(host, 'exit');
    const readyPromise = readBytes(host.stdout, 4);
    host.stdin.write(randomBytes(32));
    const ready = await readyPromise;
    assert.equal(ready.length, 4);
    assert(ready.readInt32LE(0) > 1);
    const cancelStat = lstatSync(join(dir, 'cancel'));
    assert(cancelStat.isFIFO());
    assert.equal(cancelStat.mode & 0o777, 0o600);
    lifetimeFd = openSync(join(dir, 'lifetime'), constants.O_RDONLY | constants.O_NONBLOCK);
    host.stdin.end(Buffer.from([1]));
    const [code, signal] = await exited;
    assert.equal(signal, null);
    assert.equal(code, 0);
    assert.equal(readFileSync(join(dir, 'exit'), 'utf8'), '0\n');
    assert(readFileSync(logPath, 'utf8').includes('ok'));
  } finally {
    if (logFd !== null) closeSync(logFd);
    if (lifetimeFd !== null) closeSync(lifetimeFd);
    if (host && host.exitCode === null && host.signalCode === null) host.kill();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function check() {
  assert.throws(() => native(123), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' });
  assert.match(native.buildHash, /^[0-9a-f]{64}$/);
  const info = await ask('info');
  assert.equal(typeof info.version, 'string');
  assert(info.version.length > 0);
  assert.equal(info.buildHash, native.buildHash);
  const taskInfo = JSON.parse(execFileSync(taskBin, ['version', '--json'], { encoding: 'utf8' }));
  assert.equal(taskInfo.version, info.version);
  assert.equal(taskInfo.buildHash, native.buildHash);
  const pid = process.pid;
  const row = await ask('probe', {pid});
  assert.equal(row.pid, pid);
  assert.equal(row.ppid, process.ppid);
  const snapNoLimit = JSON.parse((await native(JSON.stringify({op: 'snapshot'}))) ?? 'null');
  assert.equal(snapNoLimit.rows.find(x => x.pid === pid).start, row.start);
  assert.equal((await ask('snapshot')).rows.find(x => x.pid === pid).start, row.start);
  const ref = {pid, start: row.start};
  assert.equal(await ask('details', {...ref, start:'stale', cwd:true}), null);
  const {cwd, argv, exe} = await ask('details', {...ref, cwd:true, argv:true, exe:true});
  assert.equal(cwd, process.cwd());
  assert.equal(realpathSync(exe), realpathSync(process.execPath));
  assert(argv.includes(process.argv[1]) || argv.some(x => x.endsWith('smoke.cjs')));
  if (process.platform === 'darwin') {
    const pressure = await ask('memoryPressure');
    assert(pressure === null || typeof pressure === 'number');
  }
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  try {
    const port = listener.address().port;
    assert((await ask('ports', ref)).includes(port));
    assert((await ask('listeners', {port})).some(x => x.pid === pid && x.start === ref.start));
  } finally { listener.close(); }

  const supported = await ask('supported');
  assert.equal(native.canSignal, supported);
  if (process.platform !== 'darwin') assert.equal(supported, true);

  const marker = randomUUID();
  const otherMarker = randomUUID();
  const child = spawn(
    process.execPath,
    ['-e', 'process.stdout.write("ready\\n"); setTimeout(() => {}, 15000)'],
    {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, RIFFET_APP_SERVER_LAUNCH: marker },
    },
  );
  const exited = once(child, 'exit');
  try {
    await readBytes(child.stdout, 6);
    const target = await ask('probe', {pid: child.pid});
    assert.equal(await ask('launchMarker', {pid: child.pid, start: target.start, token: marker}), true);
    assert.equal(await ask('launchMarker', {pid: child.pid, start: target.start, token: otherMarker}), false);
    assert.equal(await ask('waitExit', {pid: child.pid, start: target.start, timeoutMs: 30}), 'timeout');

    if (supported) {
      const pin = {pid: child.pid, pgid: target.pgid, start: target.start, token: 'smoke'};
      assert.equal(await ask('pin', pin), true);
      assert.equal(await ask('signal', {...pin, signal: 15, token: 'missing'}), false);
      assert.equal(await ask('signal', {...pin, pgid: 0, keep: false, signal: 15}), false);
      const waitStarted = Date.now();
      const waiting = ask('waitExit', {pid: child.pid, start: target.start, timeoutMs: 5000});
      assert.equal(await ask('signal', {...pin, signal: 15, keep: true}), true);
      assert.equal(await waiting, 'exited');
      assert(Date.now() - waitStarted < 3000);
      assert.equal((await exited)[1], 'SIGTERM');
      assert.equal(await ask('probe', {pid: child.pid}), 'gone');
      assert.equal(await ask('signal', {...pin, signal: 9, keep: true}), false);
      assert.equal(await ask('release', pin), true);
    } else {
      const waitStarted = Date.now();
      const waiting = ask('waitExit', {pid: child.pid, start: target.start, timeoutMs: 5000});
      child.kill('SIGTERM');
      assert.equal(await waiting, 'exited');
      assert(Date.now() - waitStarted < 3000);
      assert.equal((await exited)[1], 'SIGTERM');
    }
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill(); }

  await checkTaskHost();
}
check().catch(error => { console.error(error); process.exitCode = 1; });
