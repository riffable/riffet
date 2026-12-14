import { writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pb, pbAllBytes, pbDecode, pbNumber, pbPath, pbString, type PbField } from './cli-compat/mock-llm/protocols/cursor-agent-wire.js';

const FILE_EDIT = 'type.googleapis.com/exa.cortex.core.tools.FileEdit';

export function recordFileEdit(args: string[], destination: string): void {
  const [file, index, cliVersion] = args;
  if (args.length !== 3 || !file || !/^\d+$/.test(index) || !Number.isSafeInteger(Number(index)) || !/^\d+\.\d+\.\d+$/.test(cliVersion)) {
    throw new Error('usage: pnpm record antigravity file-edit <conversation.db> <step-index> <cli-version>');
  }
  const db = new DatabaseSync(file, { readOnly: true });
  let payload: unknown;
  try {
    payload = db.prepare('SELECT step_payload FROM steps WHERE idx = ? AND step_type = 132 AND status = 3 AND step_format = 0')
      .get(Number(index))?.step_payload;
  } finally {
    db.close();
  }
  const result = payload instanceof Uint8Array ? pbPath(pbDecode(Buffer.from(payload)), 140, 2, 6) : undefined;
  const edit = result && pbString(result, 1) === FILE_EDIT ? pbPath(result, 2) : undefined;
  const action = edit && pbNumber(edit, 1);
  const diff = edit && pbPath(edit, 3);
  if (!edit || !diff || (action !== 1 && action !== 2 && action !== 3)) {
    throw new Error('The selected step has no completed FileEdit diff');
  }

  // Retain the wire fields replay needs. The path and every text line are synthetic.
  const labels = new Map<string, string>();
  const replace = (input: string) => {
    if (!input) return input;
    const label = labels.get(input) ?? `line ${labels.size + 1}`;
    labels.set(input, label);
    return label;
  };
  const scalar = (fields: PbField[], no: number) => {
    const value = pbNumber(fields, no);
    return value === undefined ? undefined : pb.varint(no, value);
  };
  const unified = pbPath(diff, 3);
  const lines = pbAllBytes(unified ?? [], 3).map(rawLine => {
    const line = pbDecode(rawLine);
    const contents = pbString(line, 1);
    return pb.msg(3, contents === undefined ? undefined : pb.bytes(1, replace(contents)), scalar(line, 2));
  });
  const counts = pbPath(edit, 4);
  const value = pb.concat(
    pb.varint(1, action),
    pb.bytes(2, '/workspace/project/notes.txt'),
    pb.msg(3, scalar(diff, 1), scalar(diff, 2), unified && pb.msg(3, ...lines)),
    counts && pb.msg(4, scalar(counts, 1), scalar(counts, 2)),
  );
  writeFileSync(destination, `${JSON.stringify({ cliVersion, value: value.toString('hex') }, null, 2)}\n`);
}
