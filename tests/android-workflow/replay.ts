import { calculator, type ProbeDevice } from '../../scripts/probe-android-device.js';

// Simulate transport faults independently of the phone. Nothing here is reachable from the executor.
export function replay(fault: string, data = { id: 'K17', units: 7, rate: 12, paid: 32 }) {
  const { id, units, rate, paid } = data;
  const desk = 'org.riffet.offline';
  let pkg = desk, screen = 'orders', revision = 0, writes = 0;
  let value = '', stored = '', formula = '', display = '';
  const calls: string[] = [];
  function snapshot() {
    const node = (resourceId: string, text = '', clickable = false) => ({
      resourceId, text, clickable, ref: '@' + resourceId, bounds: [0, 0, 50, 50] as [number, number, number, number],
    });
    const card = node('card', `${id} | Units ${units} | Rate ${rate} | Paid ${paid}`);
    const rows = {
      orders: [node('second', 'Atlas / K71', true), node('first', 'Atlas / ' + id, true)],
      detail: [card, node('edit', 'Local draft', true)],
      editor: [card, { ...node('amount', value), editable: true }, node('keep', 'Keep ' + id + ' = ' + value, true)],
      receipt: [node('heading', 'Stored ' + id + ' = ' + value), node('records', 'Drafts', true)],
      archive: [node('heading', 'Drafts'), node('first', id + ' = ' + stored), node('second', 'K71 = 41')],
      calc: [node('input', formula), node('resultDisplay', display),
        ...[...'0123456789+−×÷'].map(key => node('key' + key, key, true))],
    };
    const nodes = rows[screen as keyof typeof rows];
    if (screen === 'orders' && fault === 'duplicate') nodes.push(node('duplicate', 'Atlas / ' + id, true));
    if (screen === 'archive' && fault === 'reuse' && calls.at(-1) === 'observe') revision--;
    return { package: pkg, snapshotId: String(++revision),
      windows: [{ id: 1, active: true, type: 'app', package: pkg, nodes }] };
  }
  const request: ProbeDevice['request'] = async (name, args) => {
    const device = { id: 'lab' };
    const { package: target, snapshotId, steps } = args as {
      package: string; snapshotId: string; steps: { action: string; ref?: string; text?: string; target?: { label?: string } }[];
    };
    if (name === 'device_launch_app') {
      pkg = target;
      screen = pkg === calculator ? 'calc' : 'orders';
      return { structuredContent: { device, result: { package: pkg, foreground: true } } };
    }
    if (name === 'device_observe') {
      calls.push('observe');
      return { structuredContent: { device, result: snapshot() } };
    }
    if (name !== 'device_act' || snapshotId !== String(revision)) throw Error('Unexpected dispatch');
    const first = steps[0];
    calls.push(first.ref ?? first.action);
    if (pkg === calculator) {
      formula = steps.filter(s => s.action === 'tap_when').map(s => s.target?.label).join('');
      const operands = /^(\d+)([+−×÷])(\d+)$/.exec(formula);
      if (!operands) throw Error('Unexpected keypad sequence');
      const a = Number(operands[1]), b = Number(operands[3]);
      display = String(({ '+': a + b, '−': a - b, '×': a * b, '÷': a / b } as Record<string, number>)[operands[2]]);
      formula = formula.replace('−', '-');
    } else if (first.ref === '@first') screen = 'detail';
    else if (first.ref === '@edit') screen = 'editor';
    else if (first.ref === '@records') screen = 'archive';
    else if (steps.some(s => s.action === 'type_when')) value = steps.find(s => s.action === 'type_when')!.text!;
    else if (first.action === 'tap_when' && screen === 'editor') {
      writes++;
      screen = 'receipt';
      if (fault !== 'phantom') stored = value;
      if (fault === 'after-tap') return { isError: true, structuredContent: { device, result: {
        stoppedAt: 1, steps: [{ ok: true }, { ok: false, code: 'SCREEN_CHANGED' }],
      } } };
      if (fault === 'lost') return { isError: true, content: [{ text: 'DEVICE_RESULT_UNKNOWN: lost reply' }] };
      if (fault === 'foreign') device.id = 'other';
      if (fault === 'stop') return { isError: true, content: [{ text: 'DEVICE_STOPPED: owner' }] };
    } else throw Error('Unexpected write or navigation');
    const observation = snapshot();
    return { structuredContent: { device, result: { package: pkg, snapshotId: observation.snapshotId, observation,
      steps: steps.map(step => ({ ok: true, verified: step.action === 'type_when' && fault !== 'unverified' ? 'match' : undefined })) } } };
  };
  return { request, calls, audit: () => ({ writes, stored, screen }) };
}
