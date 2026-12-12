// Runs against staged binaries, independent of a checkout or a TypeScript toolchain.
const assert = require('node:assert/strict');
const { accessSync, constants } = require('node:fs');
const { resolve } = require('node:path');
const { createServer } = require('node:net');
const { once } = require('node:events');
const { spawn } = require('node:child_process');

const suffix = process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime ? '-musl' : '';
const tag = `${process.platform}-${process.arch}${suffix}`;
const base = process.argv[2];
accessSync(resolve(base, 'riffet-task-' + tag), constants.X_OK);
const native = require(resolve(base, 'riffet-process-' + tag + '.node'));
const ask = async (op, args = {}) => JSON.parse((await native(JSON.stringify({op, limit: 65536, ...args}))) ?? 'null');

async function check() {
  const pid = process.pid;
  const row = await ask('probe', {pid});
  assert.equal(row.pid, pid);
  assert.equal(row.ppid, process.ppid);
  assert.equal((await ask('snapshot')).rows.find(x => x.pid === pid).start, row.start);
  const ref = {pid, start: row.start};
  assert.equal(await ask('details', {...ref, start:'stale', cwd:true}), null);
  const {cwd, argv} = await ask('details', {...ref, cwd:true, argv:true});
  assert.equal(cwd, process.cwd());
  assert(argv.includes(process.argv[1]) || argv.some(x => x.endsWith('smoke.cjs')));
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
  if (process.platform === 'darwin' && !supported) return;
  assert.equal(supported, true);
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)']);
  const exited = once(child, 'exit');
  try {
    const target = await ask('probe', {pid:child.pid});
    const pin = {pid:child.pid, pgid:target.pgid, start:target.start, token:'smoke'};
    assert.equal(await ask('pin', pin), true);
    assert.equal(await ask('signal', {...pin, signal:15, token:'missing'}), false);
    assert.equal(await ask('signal', {...pin, pgid:0, keep:true, signal:15}), false);
    assert.equal(await ask('signal', {...pin, signal:15, keep:true}), true);
    assert.equal((await exited)[1], 'SIGTERM');
    assert.equal(await ask('probe', {pid:child.pid}), 'gone');
    assert.equal(await ask('signal', {...pin, signal:9, keep:true}), false);
    assert.equal(await ask('release', pin), true);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill(); }
}
check().catch(error => { console.error(error); process.exitCode = 1; });
