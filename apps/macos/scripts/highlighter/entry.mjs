// Bundled into Riffet/Resources/highlight.js by build-highlighter.sh; run by JavaScriptCore.
import { refractor } from 'refractor/core';
import markup from 'refractor/markup';
import css from 'refractor/css';
import less from 'refractor/less';
import scss from 'refractor/scss';
import javascript from 'refractor/javascript';
import jsx from 'refractor/jsx';
import typescript from 'refractor/typescript';
import tsx from 'refractor/tsx';
import json from 'refractor/json';
import json5 from 'refractor/json5';
import yaml from 'refractor/yaml';
import toml from 'refractor/toml';
import ini from 'refractor/ini';
import bash from 'refractor/bash';
import powershell from 'refractor/powershell';
import sql from 'refractor/sql';
import markdown from 'refractor/markdown';
import python from 'refractor/python';
import go from 'refractor/go';
import rust from 'refractor/rust';
import java from 'refractor/java';
import kotlin from 'refractor/kotlin';
import swift from 'refractor/swift';
import c from 'refractor/c';
import cpp from 'refractor/cpp';
import csharp from 'refractor/csharp';
import ruby from 'refractor/ruby';
import php from 'refractor/php';
import dart from 'refractor/dart';
import scala from 'refractor/scala';
import lua from 'refractor/lua';
import r from 'refractor/r';
import perl from 'refractor/perl';
import objectivec from 'refractor/objectivec';
import elixir from 'refractor/elixir';
import erlang from 'refractor/erlang';
import haskell from 'refractor/haskell';
import clojure from 'refractor/clojure';
import graphql from 'refractor/graphql';
import protobuf from 'refractor/protobuf';
import docker from 'refractor/docker';
import makefile from 'refractor/makefile';
import nginx from 'refractor/nginx';
import apacheconf from 'refractor/apacheconf';
import diff from 'refractor/diff';
import regex from 'refractor/regex';
refractor.register(markup);
refractor.register(css);
refractor.register(less);
refractor.register(scss);
refractor.register(javascript);
refractor.register(jsx);
refractor.register(typescript);
refractor.register(tsx);
refractor.register(json);
refractor.register(json5);
refractor.register(yaml);
refractor.register(toml);
refractor.register(ini);
refractor.register(bash);
refractor.register(powershell);
refractor.register(sql);
refractor.register(markdown);
refractor.register(python);
refractor.register(go);
refractor.register(rust);
refractor.register(java);
refractor.register(kotlin);
refractor.register(swift);
refractor.register(c);
refractor.register(cpp);
refractor.register(csharp);
refractor.register(ruby);
refractor.register(php);
refractor.register(dart);
refractor.register(scala);
refractor.register(lua);
refractor.register(r);
refractor.register(perl);
refractor.register(objectivec);
refractor.register(elixir);
refractor.register(erlang);
refractor.register(haskell);
refractor.register(clojure);
refractor.register(graphql);
refractor.register(protobuf);
refractor.register(docker);
refractor.register(makefile);
refractor.register(nginx);
refractor.register(apacheconf);
refractor.register(diff);
refractor.register(regex);

// Flat [text, classes] runs, or null when the language is unknown.
function walk(nodes, classes, out, start = 0) {
  for (const node of nodes) {
    if (node.type === 'text') {
      out.push([node.value, classes]);
      start += node.value.length;
    } else if (node.type === 'element') {
      const own = (node.properties && node.properties.className) || [];
      start = walk(
        node.children,
        own.length ? classes.concat(own.filter((name) => name !== 'token')) : classes,
        out,
        start,
      );
    }
  }
  return start;
}

// --- Embedded languages in JS/TS template literals -------------------------------------------
//
// Mirrors the web worker's `code-highlight.worker.ts`: a comment naming the embedded language
// immediately before a template (`/* html */ \`…\``, `/* css */ \`…\``, `/* sql */ \`…\``, and
// the web's `/* language=html */ String.raw\`…\`` spelling) colors the template's static parts
// with that grammar. `${…}` interpolations stay in the host language. The marker must be a real
// host comment, so the host token stream is checked before injecting.

const TEMPLATE_HOSTS = new Set(['javascript', 'jsx', 'typescript', 'tsx']);
const TEMPLATE_MARKER_SOURCE = String.raw`/\*\s*(?:language\s*=\s*)?([a-z][a-z0-9-]*)\s*\*/[ \t]*(?:String\.raw[ \t]*)?\``;
const TEMPLATE_MARKER = new RegExp(TEMPLATE_MARKER_SOURCE, 'g');
const TEMPLATE_MARKER_PRESENT = new RegExp(TEMPLATE_MARKER_SOURCE);
const LANGUAGE_ALIASES = {
  html: 'markup',
  xml: 'markup',
  svg: 'markup',
  js: 'javascript',
  javascript: 'javascript',
  ts: 'typescript',
  typescript: 'typescript',
};

// Offset-aware walk: each run records its start in the source it was tokenized from.
function walkRuns(nodes, classes, out, start = 0) {
  for (const node of nodes) {
    if (node.type === 'text') {
      out.push({ text: node.value, classes, start });
      start += node.value.length;
    } else if (node.type === 'element') {
      const own = (node.properties && node.properties.className) || [];
      start = walkRuns(
        node.children,
        own.length ? classes.concat(own.filter((name) => name !== 'token')) : classes,
        out,
        start,
      );
    }
  }
  return start;
}

function hostRuns(code, language) {
  const runs = [];
  walkRuns(refractor.highlight(code, language).children, [], runs);
  return runs;
}

/// The matching closing backtick and the static parts (everything outside `${…}`), with nested
/// templates inside interpolations skipped whole.
function scanTemplate(code, openIndex) {
  let i = openIndex + 1;
  let partStart = i;
  const parts = [];
  let braceDepth = 0;
  while (i < code.length) {
    const ch = code[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (braceDepth === 0) {
      if (ch === '`') {
        parts.push([partStart, i]);
        return { close: i, parts };
      }
      if (ch === '$' && code[i + 1] === '{') {
        parts.push([partStart, i]);
        braceDepth = 1;
        i += 2;
        continue;
      }
      i += 1;
    } else if (ch === '{') {
      braceDepth += 1;
      i += 1;
    } else if (ch === '}') {
      braceDepth -= 1;
      i += 1;
      if (braceDepth === 0) partStart = i;
    } else if (ch === '`') {
      const nested = scanTemplate(code, i);
      i = nested ? nested.close + 1 : i + 1;
    } else {
      i += 1;
    }
  }
  return null;
}

function embeddedRuns(code, hostLanguage) {
  const markers = [...code.matchAll(TEMPLATE_MARKER)];
  if (!markers.length) return null;
  const host = hostRuns(code, hostLanguage);
  const runAt = (index) => host.find((run) => index >= run.start && index < run.start + run.text.length);
  const overrides = [];
  for (const match of markers) {
    const named = LANGUAGE_ALIASES[match[1]] ?? match[1];
    if (!refractor.registered(named)) continue;
    const opener = match.index + match[0].length - 1;
    // The `/*` at match.index + 2 sits inside the comment run only when the marker is a comment.
    const comment = runAt(match.index + 2);
    if (!comment || !comment.classes.includes('comment')) continue;
    const template = scanTemplate(code, opener);
    if (!template || !template.parts.length) continue;
    // Keep offsets global while blanking the gaps (interpolations and the opener) with spaces,
    // preserving newlines so the embedded grammar keeps multi-line token state.
    let padded = code.slice(0, opener + 1).replace(/[^\n]/g, ' ');
    let cursor = opener + 1;
    for (const [from, to] of template.parts) {
      padded += code.slice(cursor, from).replace(/[^\n]/g, ' ');
      padded += code.slice(from, to);
      cursor = to;
    }
    const runs = [];
    walkRuns(refractor.highlight(padded, named).children, [], runs);
    for (const [from, to] of template.parts) {
      const partRuns = runs
        .filter((run) => run.start + run.text.length > from && run.start < to)
        .map((run) => {
          const left = Math.max(run.start, from);
          const right = Math.min(run.start + run.text.length, to);
          return {
            text: run.text.slice(left - run.start, right - run.start),
            classes: run.classes,
          };
        })
        .filter((run) => run.text.length);
      if (partRuns.length) overrides.push({ from, to, runs: partRuns });
    }
  }
  if (!overrides.length) return null;
  overrides.sort((a, b) => a.from - b.from);
  const boundaries = [...new Set([0, code.length, ...overrides.flatMap((o) => [o.from, o.to])])].sort(
    (a, b) => a - b,
  );
  const merged = [];
  for (let i = 0; i < boundaries.length - 1; i += 1) {
    const from = boundaries[i];
    const to = boundaries[i + 1];
    if (to <= from) continue;
    const override = overrides.find((o) => from >= o.from && to <= o.to);
    if (override) {
      for (const run of override.runs) merged.push([run.text, run.classes]);
      continue;
    }
    for (const run of host) {
      const runStart = run.start;
      const runEnd = run.start + run.text.length;
      if (runEnd <= from || runStart >= to) continue;
      const left = Math.max(runStart, from);
      const right = Math.min(runEnd, to);
      merged.push([run.text.slice(left - runStart, right - runStart), run.classes]);
    }
  }
  return merged;
}

// Flat [text, classes] runs, or null when the language is unknown.
globalThis.riffetHighlight = (code, language) => {
  if (!refractor.registered(language)) return null;
  let out;
  if (TEMPLATE_HOSTS.has(language) && TEMPLATE_MARKER_PRESENT.test(code)) {
    out = embeddedRuns(code, language) ?? [];
    if (!out.length) {
      out = [];
      walk(refractor.highlight(code, language).children, [], out);
    }
  } else {
    out = [];
    walk(refractor.highlight(code, language).children, [], out);
  }
  return JSON.stringify(out);
};
