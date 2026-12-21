/**
 * Cross-platform feature parity list helper (`docs/PARITY.md`).
 *
 *   pnpm parity                        validate docs/PARITY.md and print per-platform todo counts
 *   pnpm parity check                  same validation, exit non-zero on error
 *   pnpm parity --web|--mac|--ios|--android   list todo items for one platform
 *   pnpm parity scan [--days 14]       find recent feat/perf commits that touched only 1-3 client UIs
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PARITY_DOC = 'docs/PARITY.md';

export const PLATFORMS = ['web', 'mac', 'ios', 'android'] as const;
export type Platform = (typeof PLATFORMS)[number];

const VALID_STATUSES = new Set(['done', 'todo', 'web', 'n/a']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const PLATFORM_UI_PATTERNS: Record<Platform, RegExp[]> = {
  web: [/^apps\/web\/src\/(?:app|components)\//],
  mac: [/^apps\/macos\/Riffet\/(?:Features|App)\//],
  ios: [/^apps\/mobile\/iosApp\/Riffet\/(?:Features|App)\//],
  android: [/^apps\/mobile\/shared\/src\/(?:commonMain|androidMain)\/kotlin\/riffet\/ui\//],
};

export interface ParityRow {
  line: number;
  feature: string;
  status: Record<Platform, string>;
  reference: string;
  addedAt: string;
}

export function touchedUiPlatforms(files: string[]): Platform[] {
  return PLATFORMS.filter((platform) =>
    files.some((file) => PLATFORM_UI_PATTERNS[platform].some((re) => re.test(file))),
  );
}

export function parseParityDoc(text: string): { rows: ParityRow[]; problems: string[] } {
  const lines = text.split(/\r?\n/);
  const rows: ParityRow[] = [];
  const problems: string[] = [];

  let headerLine = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (trimmed.startsWith('|') && trimmed.includes('Web') && trimmed.includes('Mac') && trimmed.includes('iOS') && trimmed.includes('Android')) {
      headerLine = i;
      break;
    }
  }
  if (headerLine < 0) {
    return { rows, problems: [`${PARITY_DOC}: 找不到包含 Web / Mac / iOS / Android 列的表格。`] };
  }

  const seenFeatures = new Set<string>();
  for (let i = headerLine + 2; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) break;
    if (!trimmed.startsWith('|')) break;

    const cells = trimmed
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((cell) => cell.trim());

    const lineNo = i + 1;
    if (cells.length !== 7) {
      problems.push(`${PARITY_DOC}:${lineNo}: 应有 7 列（功能、Web、Mac、iOS、Android、参考位置、登记日期），实际为 ${cells.length} 列。`);
      continue;
    }

    const [feature, web, mac, ios, android, reference, addedAt] = cells as [
      string, string, string, string, string, string, string,
    ];

    if (!feature) problems.push(`${PARITY_DOC}:${lineNo}: 功能描述不能为空。`);
    if (seenFeatures.has(feature)) problems.push(`${PARITY_DOC}:${lineNo}: 功能「${feature}」重复。`);
    seenFeatures.add(feature);

    const status: Record<Platform, string> = { web, mac, ios, android };
    for (const platform of PLATFORMS) {
      if (!VALID_STATUSES.has(status[platform])) {
        problems.push(`${PARITY_DOC}:${lineNo}: ${platform} 状态「${status[platform]}」无效，只允许 done / todo / web / n/a。`);
      }
    }

    if (!PLATFORMS.some((platform) => status[platform] === 'todo')) {
      problems.push(`${PARITY_DOC}:${lineNo}: 「${feature}」已没有 todo 项，请直接删掉这一行。`);
    }

    if (!DATE_RE.test(addedAt)) {
      problems.push(`${PARITY_DOC}:${lineNo}: 登记日期「${addedAt}」应为 YYYY-MM-DD 格式。`);
    }

    for (const match of reference.matchAll(/`([^`]+)`/g)) {
      const ref = match[1]!.split('#')[0]!.split(':')[0]!;
      if (ref.includes('/') && !existsSync(join(root, ref))) {
        problems.push(`${PARITY_DOC}:${lineNo}: 参考路径「${ref}」不存在。`);
      }
    }

    rows.push({ line: lineNo, feature, status, reference, addedAt });
  }

  return { rows, problems };
}

function daysSince(isoDate: string): number {
  const ts = Date.parse(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(ts)) return 0;
  return Math.max(0, Math.floor((Date.now() - ts) / 86_400_000));
}

function listForPlatform(rows: ParityRow[], platform: Platform): void {
  const todos = rows.filter((row) => row.status[platform] === 'todo');
  if (!todos.length) {
    console.log(`${platform}: 当前没有待同步项。`);
    return;
  }
  console.log(`${platform} 待同步（${todos.length} 项）：`);
  for (let i = 0; i < todos.length; i++) {
    const row = todos[i]!;
    const days = daysSince(row.addedAt);
    const doneOn = PLATFORMS.filter((p) => row.status[p] === 'done').join('/');
    const age = days > 0 ? `${days} 天前` : '今天';
    console.log(`  ${i + 1}. ${row.feature}`);
    console.log(`     已有：${doneOn || '—'} · 参考：${row.reference} · 登记：${row.addedAt}（${age}）`);
  }
}

export interface ParityScanCandidate {
  sha: string;
  date: string;
  subject: string;
  /** Client UIs the commit touched. */
  platforms: Platform[];
  /** Client UIs it did not touch (the likely sync gap). */
  missing: Platform[];
}

/**
 * Read-only parity scan: recent feat/perf commits that touched 1-3 client UIs without updating
 * `docs/PARITY.md`. Shared by `pnpm parity scan` and `pnpm aif report` so the weekly report surfaces
 * the same drift candidates. Never mutates anything.
 */
export function scanParityCandidates(days: number): ParityScanCandidate[] {
  const raw = execFileSync(
    'git',
    ['log', `--since=${days} days ago`, '--no-merges', '--name-only', '--format=COMMIT\t%h\t%ad\t%s', '--date=short'],
    { cwd: root, encoding: 'utf8', maxBuffer: 16 << 20 },
  );

  const candidates: ParityScanCandidate[] = [];
  let current: { sha: string; date: string; subject: string; files: string[] } | null = null;
  const flush = () => {
    if (!current) return;
    if (/^(feat|perf)(?:\([^)]*\))?:/.test(current.subject)) {
      const touchedParity = current.files.includes(PARITY_DOC);
      const platforms = touchedUiPlatforms(current.files);
      if (!touchedParity && platforms.length >= 1 && platforms.length < PLATFORMS.length) {
        candidates.push({
          sha: current.sha,
          date: current.date,
          subject: current.subject,
          platforms,
          missing: PLATFORMS.filter((platform) => !platforms.includes(platform)),
        });
      }
    }
  };

  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('COMMIT\t')) {
      flush();
      const [, sha, date, subject] = line.split('\t');
      current = { sha: sha!, date: date!, subject: subject!, files: [] };
    } else if (line.trim() && current) {
      current.files.push(line.trim());
    }
  }
  flush();
  return candidates;
}

function scanCommits(days: number): void {
  const candidates = scanParityCandidates(days);

  if (!candidates.length) {
    console.log(`最近 ${days} 天没有只改部分端界面且未登记的 feat/perf 提交。`);
    return;
  }

  console.log(`最近 ${days} 天只改了部分端界面、且未动 ${PARITY_DOC} 的提交（${candidates.length} 条）：`);
  for (const item of candidates) {
    console.log(`  ${item.sha}  ${item.date}  [改了 ${item.platforms.join(',')}｜未动 ${item.missing.join(',')}]  ${item.subject}`);
  }
}

function main(): void {
  const args = process.argv.slice(2);
  if (args[0] === 'scan') {
    const daysFlag = args.indexOf('--days');
    const days = daysFlag >= 0 && args[daysFlag + 1] ? Number(args[daysFlag + 1]) : 14;
    scanCommits(Number.isFinite(days) && days > 0 ? days : 14);
    return;
  }

  const docPath = join(root, PARITY_DOC);
  if (!existsSync(docPath)) {
    console.error(`缺少 ${PARITY_DOC}`);
    process.exit(1);
  }
  const { rows, problems } = parseParityDoc(readFileSync(docPath, 'utf8'));
  if (problems.length) {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }

  const targetFlag = args.find((arg) => ['--web', '--mac', '--ios', '--android'].includes(arg));
  const targetIdx = args.indexOf('--target');
  const target = (targetFlag ? targetFlag.slice(2) : targetIdx >= 0 ? args[targetIdx + 1] : undefined) as Platform | undefined;

  if (target) {
    if (!PLATFORMS.includes(target)) {
      console.error(`不支持的平台「${target}」，可选：${PLATFORMS.join(' / ')}`);
      process.exit(1);
    }
    listForPlatform(rows, target);
    return;
  }

  const summary = PLATFORMS.map((p) => `${p}=${rows.filter((r) => r.status[p] === 'todo').length}`).join('  ');
  console.log(`parity: ok（${rows.length} 条未对齐｜${summary}）`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
