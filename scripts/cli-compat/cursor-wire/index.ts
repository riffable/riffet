import { cmdDecode } from './decode.js';
import { cmdRecord } from './record.js';
import { cmdDiff, cmdShape } from './shape.js';

export const CURSOR_WIRE_USAGE = [
  '  pnpm cli:compat cursor-wire record --listen <port> --upstream <url> --out <file.jsonl>',
  '  pnpm cli:compat cursor-wire decode <file.jsonl> [--shapes] [--rid <id>] [--control]',
  '  pnpm cli:compat cursor-wire shape <file.jsonl> [--out <shape.json>]',
  '  pnpm cli:compat cursor-wire diff <base.shape.json> <new.shape.json>   exit 1 on added/removed fields or message kinds',
];

export async function runCursorWire(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv;
  switch (sub) {
    case 'record': return cmdRecord(rest);
    case 'decode': return cmdDecode(rest);
    case 'shape': return cmdShape(rest);
    case 'diff': return cmdDiff(rest);
    default:
      console.error(['usage:', ...CURSOR_WIRE_USAGE].join('\n'));
      return sub ? 1 : 0;
  }
}
