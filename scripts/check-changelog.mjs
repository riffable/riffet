#!/usr/bin/env node
// Changelog contract for CHANGELOG.md and CHANGELOG.zh-CN.md.
//
// The rules live in docs/RELEASE.md §2: version sections correspond one-to-one, and the Unreleased
// section (plus every stable >= 0.15.0 once the second cleanup lands) only uses the fixed section
// whitelist in fixed order, with matching EN/ZH section sequences and bullet counts. The Android
// section is parsed verbatim by scripts/build-appcast.ts to build the in-app update summary, so each
// Android item must be a single plain-text paragraph.
//
// Usage: node scripts/check-changelog.mjs [repo-root]
// Exit 1 on any finding; prints a short ok line otherwise.
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(process.argv[2] ?? resolve(dirname(fileURLToPath(import.meta.url)), '..'));

const CANONICAL = [
  { id: 'upgrade', en: 'Upgrade notes', zh: '升级须知' },
  { id: 'workbench', en: 'Workbench', zh: '工作台' },
  { id: 'mac', en: 'Mac', zh: 'Mac' },
  { id: 'iphone', en: 'iPhone', zh: 'iPhone' },
  { id: 'android', en: 'Android', zh: 'Android' },
  { id: 'fixes', en: 'Fixes', zh: '修复' },
];
const NAME_TO_ID = {
  en: new Map(CANONICAL.flatMap((s) => [[s.en, s.id]])),
  zh: new Map(CANONICAL.flatMap((s) => [[s.zh, s.id]])),
};
const ANDROID_LIMIT = { en: 100, zh: 50 };
const GATED_FLOOR = [0, 15, 0];

const cmpVersion = (a, b) => {
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
};

const problems = [];
const error = (file, line, message) => problems.push(`${file}:${line}: ${message}`);

function read(name) {
  const path = resolve(root, name);
  if (!existsSync(path)) {
    error(name, 1, 'file is missing');
    return null;
  }
  return readFileSync(path, 'utf8');
}

/** Line-based parse: version (`##`) sections containing `###` sections and `- ` items. */
function parse(text) {
  const lines = text.split('\n');
  const versions = [];
  let version = null;
  let section = null;
  lines.forEach((raw, index) => {
    const line = index + 1;
    const h2 = /^##\s+(.+?)\s*$/.exec(raw);
    if (h2) {
      version = { title: h2[1], line, sections: [], orphanLines: [] };
      versions.push(version);
      section = null;
      return;
    }
    const h3 = /^###\s+(.+?)\s*$/.exec(raw);
    if (h3 && version) {
      section = { name: h3[1], line, items: [], body: [] };
      version.sections.push(section);
      return;
    }
    if (section) {
      section.body.push({ line, text: raw });
      const item = /^- (.*\S)\s*$/.exec(raw);
      if (item) section.items.push({ line, text: item[1] });
    } else if (version && raw.trim() !== '') {
      version.orphanLines.push({ line, text: raw });
    }
  });
  return { lines, versions };
}

function compareVersion(title) {
  if (title === 'Unreleased' || title === '未发布') return { gated: true };
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(title);
  if (!match) return { gated: false, unknown: true };
  const value = [Number(match[1]), Number(match[2]), Number(match[3])];
  // The structural contract starts at 0.15.0; every 0.14.x section stays exempt until the
  // historical cleanup pass.
  return { gated: cmpVersion(value, GATED_FLOOR) >= 0 };
}

/** Inline markdown that would make build-appcast's remark parse drop the item from mobileNotes. */
function androidPlainText(text) {
  const reasons = [];
  if (text.includes('`')) reasons.push('backticks');
  if (text.includes('*')) reasons.push('emphasis/bold asterisks');
  if (/\[[^\]]*\]\([^)]*\)/.test(text)) reasons.push('markdown link');
  if (/!\[[^\]]*\]\([^)]*\)/.test(text)) reasons.push('image link');
  if (/\[[^\]]+\]/.test(text)) reasons.push('square brackets');
  if (/(^|\s)_+[^_\s][^_]*_+(\s|$)/.test(text)) reasons.push('underscore emphasis');
  if (/<\/?[a-zA-Z][^>]*>/.test(text)) reasons.push('HTML tag');
  return reasons;
}

function validateGatedVersion(file, lang, parsed, version, counterpart, counterpartFile) {
  for (const orphan of version.orphanLines) {
    error(file, orphan.line, 'content under a version heading must belong to a "###" section');
  }
  const ids = [];
  let lastOrder = -1;
  for (const section of version.sections) {
    const id = NAME_TO_ID[lang].get(section.name);
    if (!id) {
      error(file, section.line, `unknown section "### ${section.name}"; allowed: ${CANONICAL.map((s) => s[lang]).join(', ')}`);
      continue;
    }
    const order = CANONICAL.findIndex((s) => s.id === id);
    if (order === lastOrder) error(file, section.line, `duplicate "### ${section.name}" section`);
    if (order < lastOrder) {
      error(file, section.line, `"### ${section.name}" is out of order; fixed order is ${CANONICAL.map((s) => s[lang]).join(' → ')}`);
    }
    lastOrder = order;
    ids.push(id);

    if (section.items.length === 0) error(file, section.line, `"### ${section.name}" is empty; omit empty sections`);

    // Heading must be surrounded by blank lines and the section may only contain compact `- ` items.
    const before = parsed.lines[section.line - 2];
    if (before !== undefined && before !== '') error(file, section.line, 'section heading must be preceded by a blank line');
    let sawItem = false;
    let blankAfterItem = false;
    section.body.forEach(({ line, text }) => {
      if (text === '') {
        if (sawItem) blankAfterItem = true;
        return;
      }
      if (/^- /.test(text)) {
        if (blankAfterItem) error(file, line, 'blank line between list items; keep adjacent items compact');
        sawItem = true;
        blankAfterItem = false;
      } else {
        error(file, line, 'section body may only contain single-line "- " items; no paragraphs or continuation lines');
      }
    });
    if (section.body[0]?.text !== '') error(file, section.line, 'section heading must be followed by a blank line');

    if (id === 'android') {
      const limit = ANDROID_LIMIT[lang];
      let shortCount = 0;
      for (const item of section.items) {
        const reasons = androidPlainText(item.text);
        if (reasons.length) error(file, item.line, `Android item must be plain text (${reasons.join(', ')}): ${item.text.slice(0, 40)}…`);
        if (item.text.length <= limit) shortCount += 1;
      }
      if (section.items.length > 0 && shortCount === 0) {
        error(file, section.line, `Android needs at least one item of ${limit} characters or fewer for the update dialog summary`);
      }
      section.shortCount = shortCount;
    }
  }

  // 1:1 section sequence and per-section item counts against the other language.
  if (counterpart) {
    const otherIds = counterpart.sections
      .map((s) => NAME_TO_ID[lang === 'en' ? 'zh' : 'en'].get(s.name))
      .filter(Boolean);
    if (ids.join('|') !== otherIds.join('|')) {
      error(file, version.line, `section sequence does not match ${counterpartFile}: ${ids.join(',') || '∅'} vs ${otherIds.join(',') || '∅'}`);
    }
    for (const id of ids) {
      const a = version.sections.find((s) => NAME_TO_ID[lang].get(s.name) === id);
      const b = counterpart.sections.find((s) => NAME_TO_ID[lang === 'en' ? 'zh' : 'en'].get(s.name) === id);
      if (a && b && a.items.length !== b.items.length) {
        error(file, a.line, `"### ${CANONICAL.find((s) => s.id === id)[lang]}" has ${a.items.length} items but ${counterpartFile} has ${b.items.length}; the two languages must match one-to-one`);
      }
    }
  }
  return ids;
}

const enText = read('CHANGELOG.md');
const zhText = read('CHANGELOG.zh-CN.md');
if (!enText || !zhText) {
  console.error(problems.join('\n'));
  process.exit(1);
}
const en = parse(enText);
const zh = parse(zhText);

// Version heading order: Unreleased ↔ 未发布, then identical version + date titles.
if (en.versions.length !== zh.versions.length) {
  error('CHANGELOG.md', 1, `has ${en.versions.length} version sections but CHANGELOG.zh-CN.md has ${zh.versions.length}`);
}
const count = Math.min(en.versions.length, zh.versions.length);
for (let i = 0; i < count; i += 1) {
  const a = en.versions[i];
  const b = zh.versions[i];
  const expectedFirst = i === 0;
  if (expectedFirst) {
    if (a.title !== 'Unreleased') error('CHANGELOG.md', a.line, `first section must be "Unreleased", found "## ${a.title}"`);
    if (b.title !== '未发布') error('CHANGELOG.zh-CN.md', b.line, `first section must be "未发布", found "## ${b.title}"`);
  } else if (a.title !== b.title) {
    error('CHANGELOG.md', a.line, `version heading "## ${a.title}" does not match CHANGELOG.zh-CN.md "## ${b.title}" (version and date must be identical)`);
  }
}

// Structural contract for Unreleased and stable versions >= 0.15.0; older releases stay exempt
// until the historical-section cleanup lands.
for (let i = 0; i < count; i += 1) {
  const enVersion = en.versions[i];
  const zhVersion = zh.versions[i];
  const gate = compareVersion(enVersion.title);
  if (!gate.gated) continue;
  validateGatedVersion('CHANGELOG.md', 'en', en, enVersion, zhVersion, 'CHANGELOG.zh-CN.md');
  validateGatedVersion('CHANGELOG.zh-CN.md', 'zh', zh, zhVersion, enVersion, 'CHANGELOG.md');
}

if (problems.length) {
  console.error(`changelog: ${problems.length} problem(s):`);
  console.error(problems.join('\n'));
  process.exit(1);
}

const unreleased = en.versions[0];
const sections = unreleased?.sections.length ?? 0;
const items = unreleased?.sections.reduce((n, s) => n + s.items.length, 0) ?? 0;
const android = unreleased?.sections.find((s) => NAME_TO_ID.en.get(s.name) === 'android');
const zhAndroid = zh.versions[0]?.sections.find((s) => NAME_TO_ID.zh.get(s.name) === 'android');
const summary = android ? `; Android summary candidates en=${android.shortCount}/${android.items.length} zh=${zhAndroid?.shortCount ?? 0}/${zhAndroid?.items.length ?? 0}` : '';
console.log(`changelog: ok (Unreleased: ${sections} sections, ${items} items${summary})`);
