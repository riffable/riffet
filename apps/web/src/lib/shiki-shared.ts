import { createHighlighterCore, type HighlighterCore, type LanguageRegistration, type ThemeRegistration } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';

/** Load each grammar on demand, including any embedded grammars shipped with it. */
type Grammar = { default: LanguageRegistration[] };
const LANGUAGES: Record<string, () => Promise<Grammar>> = {
  kotlin: () => import('shiki/langs/kotlin.mjs'), java: () => import('shiki/langs/java.mjs'), groovy: () => import('shiki/langs/groovy.mjs'),
  xml: () => import('shiki/langs/xml.mjs'), properties: () => import('shiki/langs/properties.mjs'), proto: () => import('shiki/langs/proto.mjs'),
  typescript: () => import('shiki/langs/typescript.mjs'), tsx: () => import('shiki/langs/tsx.mjs'), javascript: () => import('shiki/langs/javascript.mjs'), jsx: () => import('shiki/langs/jsx.mjs'),
  json: () => import('shiki/langs/json.mjs'), jsonc: () => import('shiki/langs/jsonc.mjs'), yaml: () => import('shiki/langs/yaml.mjs'), toml: () => import('shiki/langs/toml.mjs'), ini: () => import('shiki/langs/ini.mjs'),
  html: () => import('shiki/langs/html.mjs'), css: () => import('shiki/langs/css.mjs'), scss: () => import('shiki/langs/scss.mjs'), less: () => import('shiki/langs/less.mjs'), vue: () => import('shiki/langs/vue.mjs'), svelte: () => import('shiki/langs/svelte.mjs'),
  shellscript: () => import('shiki/langs/shellscript.mjs'), python: () => import('shiki/langs/python.mjs'), go: () => import('shiki/langs/go.mjs'), rust: () => import('shiki/langs/rust.mjs'), swift: () => import('shiki/langs/swift.mjs'),
  c: () => import('shiki/langs/c.mjs'), cpp: () => import('shiki/langs/cpp.mjs'), 'objective-c': () => import('shiki/langs/objective-c.mjs'), 'objective-cpp': () => import('shiki/langs/objective-cpp.mjs'),
  csharp: () => import('shiki/langs/csharp.mjs'), ruby: () => import('shiki/langs/ruby.mjs'), php: () => import('shiki/langs/php.mjs'), dart: () => import('shiki/langs/dart.mjs'), scala: () => import('shiki/langs/scala.mjs'), lua: () => import('shiki/langs/lua.mjs'),
  sql: () => import('shiki/langs/sql.mjs'), markdown: () => import('shiki/langs/markdown.mjs'), graphql: () => import('shiki/langs/graphql.mjs'), docker: () => import('shiki/langs/docker.mjs'),
  makefile: () => import('shiki/langs/makefile.mjs'), cmake: () => import('shiki/langs/cmake.mjs'), diff: () => import('shiki/langs/diff.mjs'),
  json5: () => import('shiki/langs/json5.mjs'), powershell: () => import('shiki/langs/powershell.mjs'),
  r: () => import('shiki/langs/r.mjs'), perl: () => import('shiki/langs/perl.mjs'), elixir: () => import('shiki/langs/elixir.mjs'), erlang: () => import('shiki/langs/erlang.mjs'),
  haskell: () => import('shiki/langs/haskell.mjs'), clojure: () => import('shiki/langs/clojure.mjs'), hcl: () => import('shiki/langs/hcl.mjs'),
  nginx: () => import('shiki/langs/nginx.mjs'), apache: () => import('shiki/langs/apache.mjs'), regexp: () => import('shiki/langs/regexp.mjs'),
};

// Keep the IDs returned by the existing path and fence lookups.
const LANGUAGE_ALIASES: Record<string, string> = {
  markup: 'html', bash: 'shellscript', objectivec: 'objective-c',
  protobuf: 'proto', dockerfile: 'docker', apacheconf: 'apache', regex: 'regexp',
};

export function supportsCodeLanguage(language: string): boolean {
  return Object.hasOwn(LANGUAGES, language) || Object.hasOwn(LANGUAGE_ALIASES, language);
}

/** TextMate scopes by `--code-*` role; the first rule that matches a token's innermost scopes wins, as in VS Code. */
const ROLES: Array<[role: string, scopes: string[], italic?: boolean]> = [
  ['comment', ['comment', 'punctuation.definition.comment', 'string.comment'], true],
  ['annotation', ['entity.name.type.annotation', 'entity.name.type.annotation-site', 'storage.type.annotation', 'meta.annotation punctuation', 'punctuation.definition.annotation', 'meta.decorator', 'entity.name.function.decorator', 'punctuation.decorator']],
  ['escape', ['constant.character.escape', 'variable.string-escape', 'punctuation.definition.template-expression', 'punctuation.section.embedded']],
  ['string', ['string', 'markup.inline.raw', 'entity.other.attribute-value']],
  ['number', ['constant.numeric']],
  ['keyword', ['keyword', 'storage', 'constant.language', 'variable.language', 'support.type.primitive', 'keyword.type']],
  ['tag', ['entity.name.tag', 'punctuation.definition.tag']],
  ['attribute', ['entity.other.attribute-name', 'support.type.property-name', 'meta.object-literal.key']],
  // Package paths read as plain text; their own role keeps the member guess below off them.
  ['namespace', ['entity.name.package', 'entity.name.namespace', 'meta.import', 'meta.package', 'storage.modifier.import', 'storage.modifier.package', 'entity.name.type.package', 'support.other.namespace']],
  ['constant', ['variable.other.constant', 'variable.other.enummember', 'constant.other.enum', 'support.constant'], true],
  ['property', ['variable.other.property', 'variable.other.object.property', 'support.variable.property', 'variable.other.member', 'meta.object-literal.key entity.name']],
  // Java scopes reference types as `storage.type`; only primitives read as keywords there.
  ['type', ['storage.type.java', 'storage.type.generic.java', 'storage.type.object.array.java', 'storage.type.groovy', 'storage.type.cs', 'storage.type.dart']],
  ['keyword', ['storage.type.primitive', 'storage.type.primitive.array']],
  ['declaration', ['meta.method.identifier entity.name.function', 'entity.name.function.declaration', 'meta.definition.function entity.name.function', 'meta.definition.method entity.name.function', 'entity.name.function.member.definition']],
  ['type', ['entity.name.type.class', 'entity.name.type.interface', 'entity.name.type.enum', 'entity.name.type.object', 'entity.name.class', 'meta.class entity.name.type']],
  ['operator', ['keyword.operator', 'punctuation.separator', 'punctuation.terminator', 'punctuation.accessor', 'meta.brace', 'punctuation.section', 'punctuation.definition.block']],
  ['heading', ['markup.heading', 'entity.name.section']],
  ['link', ['markup.underline.link']],
];
// Operators and punctuation read as plain text in IDEs; their rule only keeps keywords' colour off `keyword.operator`.
export const CODE_THEME = 'riffet-code';
const theme: ThemeRegistration = {
  name: CODE_THEME, type: 'light',
  colors: { 'editor.foreground': 'var(--code-fg)', 'editor.background': 'transparent' },
  tokenColors: ROLES.map(([role, scope, italic]) => ({ scope, settings: { foreground: `var(--code-${role === 'operator' ? 'fg' : role})`, ...(italic ? { fontStyle: 'italic' } : {}) } })),
};

let highlighter: Promise<HighlighterCore> | undefined;
// perf-rules: allow one entry per grammar in the fixed LANGUAGES table, released with the highlighter
const grammarLoads = new Map<string, Promise<void>>();

/** The page and worker each own one highlighter and deduplicate concurrent grammar loads. */
export async function loadCodeHighlighter(language: string): Promise<HighlighterCore | undefined> {
  if (!supportsCodeLanguage(language)) return undefined;
  const name = LANGUAGE_ALIASES[language] ?? language;
  highlighter ??= createHighlighterCore({
    themes: [theme], langs: [], langAlias: { ...LANGUAGE_ALIASES },
    engine: createJavaScriptRegexEngine({ forgiving: true }),
  });
  const core = await highlighter;
  let pending = grammarLoads.get(name);
  if (!pending) {
    pending = LANGUAGES[name]!()
      .then((grammar) => core.loadLanguage(...grammar.default))
      .catch((error) => {
        grammarLoads.delete(name);
        throw error;
      });
    grammarLoads.set(name, pending);
  }
  await pending;
  return core;
}
