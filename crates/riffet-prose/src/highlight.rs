//! Stateful 14-role syntax highlighter covering 45+ developer languages.
//! Pure Rust, zero regex dependency, O(n) linear time, wasm32 compatible.
//! Maps directly to `CODE_THEME_ROLES` in `packages/contracts/src/code-theme.ts`.

use crate::ir::{HighlightToken, HighlightedLines, SyntaxRole};

pub const MAX_HIGHLIGHT_BYTES: usize = 200_000;

/// Normalizes a Markdown fence info string to a canonical language id.
pub fn normalize_language(info: &str) -> String {
    let raw = info
        .trim()
        .split(|c: char| c.is_whitespace() || c == ',' || c == '{')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let token = raw.strip_prefix('.').unwrap_or(&raw);
    match token {
        "ts" | "typescript" | "mts" | "cts" => "typescript",
        "tsx" => "tsx",
        "js" | "javascript" | "mjs" | "cjs" => "javascript",
        "jsx" => "jsx",
        "json" | "jsonc" | "jsonl" => "json",
        "json5" => "json5",
        "yml" | "yaml" => "yaml",
        "toml" => "toml",
        "ini" | "cfg" | "conf" | "properties" | "env" | "dotenv" => "ini",
        "sh" | "bash" | "zsh" | "shell" | "console" | "shellscript" | "fish" => "bash",
        "ps1" | "powershell" | "pwsh" => "powershell",
        "py" | "python" | "python3" | "pyi" => "python",
        "go" | "golang" => "go",
        "rs" | "rust" => "rust",
        "java" => "java",
        "kt" | "kts" | "kotlin" => "kotlin",
        "swift" => "swift",
        "c" | "h" => "c",
        "cc" | "cpp" | "c++" | "cxx" | "hpp" | "hh" | "hxx" => "cpp",
        "cs" | "csharp" | "c#" => "csharp",
        "rb" | "ruby" => "ruby",
        "php" => "php",
        "dart" => "dart",
        "scala" | "sc" => "scala",
        "groovy" | "gradle" => "groovy",
        "lua" => "lua",
        "r" => "r",
        "pl" | "perl" | "pm" => "perl",
        "m" | "mm" | "objc" | "objectivec" | "objective-c" => "objectivec",
        "ex" | "exs" | "elixir" => "elixir",
        "erl" | "hrl" | "erlang" => "erlang",
        "hs" | "haskell" => "haskell",
        "ml" | "mli" | "ocaml" => "ocaml",
        "zig" => "zig",
        "nix" => "nix",
        "hcl" | "tf" | "terraform" => "hcl",
        "sql" | "mysql" | "postgres" | "postgresql" | "sqlite" | "plsql" => "sql",
        "html" | "htm" | "xml" | "svg" | "xhtml" | "markup" | "vue" | "svelte" | "astro" => "markup",
        "css" => "css",
        "scss" | "sass" => "scss",
        "less" => "less",
        "md" | "markdown" | "mdown" | "mkd" | "mdx" | "mdc" => "markdown",
        "diff" | "patch" | "udiff" => "diff",
        "dockerfile" | "docker" | "containerfile" => "dockerfile",
        "makefile" | "make" | "mk" | "just" | "justfile" => "makefile",
        "proto" | "protobuf" => "protobuf",
        "graphql" | "gql" => "graphql",
        "nginx" => "nginx",
        "latex" | "tex" => "latex",
        "text" | "txt" | "plain" | "plaintext" | "" => "text",
        _ => "text",
    }
    .to_string()
}

/// Infers a canonical language id from a file path.
pub fn language_for_path(path: &str) -> String {
    let file = path.rsplit('/').next().unwrap_or(path);
    let lower = file.to_ascii_lowercase();
    match lower.as_str() {
        "dockerfile" | "containerfile" => return "dockerfile".to_string(),
        "makefile" | "gnumakefile" | "justfile" => return "makefile".to_string(),
        "gemfile" | "rakefile" | "podfile" | "brewfile" => return "ruby".to_string(),
        "cmakelists.txt" => return "makefile".to_string(),
        _ => {}
    }
    if lower.starts_with("dockerfile.") {
        return "dockerfile".to_string();
    }
    if let Some((_, ext)) = lower.rsplit_once('.') {
        normalize_language(ext)
    } else {
        "text".to_string()
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Family {
    CStyle,
    Python,
    Shell,
    Sql,
    Markup,
    Css,
    Json,
    Yaml,
    TomlIni,
    Markdown,
    Diff,
    Dockerfile,
    Makefile,
    Plain,
}

#[derive(Clone, Copy)]
struct LangSpec {
    family: Family,
    slash_comment: bool,
    hash_comment: bool,
    dash_comment: bool,
    block_comment: bool,
    nested_block_comment: bool,
    backtick_template: bool,
    triple_quotes: bool,
    single_quote_string: bool,
    rust_raw_string: bool,
    jsx: bool,
    keywords: &'static [&'static str],
    types: &'static [&'static str],
    constants: &'static [&'static str],
}

const COMMON_CONSTS: &[&str] = &[
    "true", "false", "null", "nil", "None", "True", "False", "undefined", "NaN", "Infinity",
    "this", "self", "Self", "super",
];

const JS_KW: &[&str] = &[
    "async", "await", "break", "case", "catch", "class", "const", "continue", "debugger",
    "default", "delete", "do", "else", "enum", "export", "extends", "finally", "for", "from",
    "function", "get", "if", "implements", "import", "in", "instanceof", "interface", "let",
    "namespace", "new", "of", "override", "package", "private", "protected", "public", "readonly",
    "return", "satisfies", "set", "static", "switch", "throw", "try", "type", "typeof", "var",
    "void", "while", "with", "yield", "as", "is", "keyof", "infer", "declare", "abstract", "module",
];
const JS_TYPES: &[&str] = &[
    "any", "boolean", "never", "number", "object", "string", "symbol", "unknown", "bigint",
    "Array", "Promise", "Record", "Partial", "Required", "Readonly", "Map", "Set", "WeakMap",
    "Uint8Array", "Buffer", "Date", "Error", "RegExp", "HTMLElement",
];

const RUST_KW: &[&str] = &[
    "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum",
    "extern", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut",
    "pub", "ref", "return", "static", "struct", "trait", "type", "unsafe", "use", "where", "while",
    "macro_rules",
];
const RUST_TYPES: &[&str] = &[
    "bool", "char", "str", "u8", "u16", "u32", "u64", "u128", "usize", "i8", "i16", "i32", "i64",
    "i128", "isize", "f32", "f64", "String", "Vec", "Option", "Result", "Box", "Arc", "Rc",
    "HashMap", "HashSet", "BTreeMap", "Cow", "Pin", "Mutex", "RwLock", "Path", "PathBuf",
];

const PY_KW: &[&str] = &[
    "and", "as", "assert", "async", "await", "break", "case", "class", "continue", "def", "del",
    "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in", "is",
    "lambda", "match", "nonlocal", "not", "or", "pass", "raise", "return", "try", "while", "with",
    "yield",
];
const PY_TYPES: &[&str] = &[
    "int", "float", "str", "bool", "bytes", "list", "dict", "set", "tuple", "object", "type",
    "Any", "Optional", "Union", "List", "Dict", "Set", "Tuple", "Callable", "Sequence", "Mapping",
];

const GO_KW: &[&str] = &[
    "break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough", "for",
    "func", "go", "goto", "if", "import", "interface", "map", "package", "range", "return",
    "select", "struct", "switch", "type", "var",
];
const GO_TYPES: &[&str] = &[
    "any", "bool", "byte", "comparable", "complex64", "complex128", "error", "float32", "float64",
    "int", "int8", "int16", "int32", "int64", "rune", "string", "uint", "uint8", "uint16",
    "uint32", "uint64", "uintptr",
];

const KT_KW: &[&str] = &[
    "abstract", "actual", "annotation", "as", "break", "by", "catch", "class", "companion",
    "const", "constructor", "continue", "crossinline", "data", "do", "else", "enum", "expect",
    "external", "final", "finally", "for", "fun", "get", "if", "import", "in", "infix", "init",
    "inline", "inner", "interface", "internal", "is", "lateinit", "noinline", "object", "open",
    "operator", "out", "override", "package", "private", "protected", "public", "reified",
    "return", "sealed", "set", "suspend", "tailrec", "throw", "try", "typealias", "val", "var",
    "vararg", "when", "where", "while",
];
const KT_TYPES: &[&str] = &[
    "Any", "Unit", "Nothing", "Boolean", "Byte", "Short", "Int", "Long", "Float", "Double",
    "Char", "String", "ByteArray", "IntArray", "List", "MutableList", "Map", "MutableMap", "Set",
    "Flow", "StateFlow", "Sequence",
];

const JAVA_KW: &[&str] = &[
    "abstract", "assert", "break", "case", "catch", "class", "const", "continue", "default", "do",
    "else", "enum", "extends", "final", "finally", "for", "if", "implements", "import",
    "instanceof", "interface", "native", "new", "non-sealed", "package", "permits", "private",
    "protected", "public", "record", "return", "sealed", "static", "strictfp", "switch",
    "synchronized", "throw", "throws", "transient", "try", "var", "void", "volatile", "while",
    "yield",
];
const JAVA_TYPES: &[&str] = &[
    "boolean", "byte", "char", "double", "float", "int", "long", "short", "String", "Object",
    "Integer", "Long", "List", "Map", "Set", "Optional", "Stream", "CompletableFuture",
];

const SWIFT_KW: &[&str] = &[
    "actor", "as", "associatedtype", "async", "await", "break", "case", "catch", "class",
    "continue", "convenience", "default", "defer", "deinit", "do", "else", "enum", "extension",
    "fallthrough", "fileprivate", "final", "for", "func", "get", "guard", "if", "import", "in",
    "indirect", "infix", "init", "inout", "internal", "is", "isolated", "lazy", "let", "mutating",
    "nonisolated", "nonmutating", "open", "operator", "optional", "override", "private",
    "protocol", "public", "repeat", "required", "rethrows", "return", "set", "some", "any",
    "static", "struct", "subscript", "switch", "throw", "throws", "try", "typealias", "unowned",
    "var", "weak", "where", "while",
];
const SWIFT_TYPES: &[&str] = &[
    "Any", "AnyObject", "Bool", "Character", "Data", "Date", "Dictionary", "Double", "Float",
    "Int", "Int32", "Int64", "UInt", "UInt8", "UInt16", "UInt32", "UInt64", "Optional", "Result",
    "Sendable", "Set", "String", "Substring", "URL", "UUID", "Void", "Array",
];

const C_KW: &[&str] = &[
    "alignas", "alignof", "auto", "break", "case", "catch", "class", "concept", "const",
    "consteval", "constexpr", "constinit", "continue", "co_await", "co_return", "co_yield",
    "decltype", "default", "delete", "do", "else", "enum", "explicit", "export", "extern",
    "final", "for", "friend", "goto", "if", "inline", "mutable", "namespace", "new", "noexcept",
    "nullptr", "operator", "override", "private", "protected", "public", "register", "requires",
    "restrict", "return", "sizeof", "static", "static_assert", "static_cast", "dynamic_cast",
    "reinterpret_cast", "const_cast", "struct", "switch", "template", "throw", "try", "typedef",
    "typeid", "typename", "union", "using", "virtual", "volatile", "while",
];
const C_TYPES: &[&str] = &[
    "void", "bool", "char", "short", "int", "long", "float", "double", "signed", "unsigned",
    "size_t", "ssize_t", "ptrdiff_t", "int8_t", "int16_t", "int32_t", "int64_t", "uint8_t",
    "uint16_t", "uint32_t", "uint64_t", "uintptr_t", "FILE", "string", "vector", "map", "unique_ptr",
];

const SHELL_KW: &[&str] = &[
    "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "until", "case",
    "esac", "function", "select", "return", "exit", "export", "local", "readonly", "declare",
    "typeset", "unset", "shift", "source", "eval", "exec", "trap", "set", "break", "continue",
];

const SQL_KW: &[&str] = &[
    "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "CREATE",
    "ALTER", "DROP", "TABLE", "INDEX", "VIEW", "TRIGGER", "JOIN", "INNER", "LEFT", "RIGHT",
    "FULL", "OUTER", "CROSS", "ON", "AS", "AND", "OR", "NOT", "IN", "IS", "NULL", "LIKE",
    "ILIKE", "BETWEEN", "EXISTS", "CASE", "WHEN", "THEN", "ELSE", "END", "GROUP", "BY", "HAVING",
    "ORDER", "ASC", "DESC", "LIMIT", "OFFSET", "UNION", "ALL", "DISTINCT", "WITH", "RECURSIVE",
    "PRIMARY", "KEY", "FOREIGN", "REFERENCES", "UNIQUE", "CHECK", "DEFAULT", "CONSTRAINT",
    "BEGIN", "COMMIT", "ROLLBACK", "TRANSACTION", "PRAGMA", "EXPLAIN", "VACUUM",
    "select", "from", "where", "insert", "into", "values", "update", "set", "delete", "create",
    "alter", "drop", "table", "index", "view", "join", "inner", "left", "right", "outer", "on",
    "as", "and", "or", "not", "in", "is", "null", "like", "between", "exists", "case", "when",
    "then", "else", "end", "group", "by", "having", "order", "asc", "desc", "limit", "offset",
    "union", "all", "distinct", "with", "primary", "key", "foreign", "references", "unique",
    "default", "begin", "commit", "rollback", "pragma", "explain",
];
const SQL_TYPES: &[&str] = &[
    "INT", "INTEGER", "BIGINT", "SMALLINT", "TEXT", "VARCHAR", "CHAR", "BLOB", "REAL", "FLOAT",
    "DOUBLE", "NUMERIC", "DECIMAL", "BOOLEAN", "BOOL", "DATE", "TIMESTAMP", "UUID", "JSON", "JSONB",
    "int", "integer", "bigint", "text", "varchar", "blob", "real", "float", "boolean", "json", "jsonb",
];

const RUBY_KW: &[&str] = &[
    "alias", "and", "begin", "break", "case", "class", "def", "defined?", "do", "else", "elsif",
    "end", "ensure", "for", "if", "in", "module", "next", "not", "or", "redo", "rescue", "retry",
    "return", "super", "then", "undef", "unless", "until", "when", "while", "yield", "require",
    "require_relative", "include", "extend", "attr_reader", "attr_writer", "attr_accessor",
];

const ZIG_KW: &[&str] = &[
    "addrspace", "align", "and", "anyframe", "anytype", "asm", "async", "await", "break", "catch",
    "comptime", "const", "continue", "defer", "else", "enum", "errdefer", "error", "export",
    "extern", "fn", "for", "if", "inline", "noalias", "nosuspend", "opaque", "or", "orelse",
    "packed", "pub", "resume", "return", "struct", "suspend", "switch", "test", "threadlocal",
    "try", "union", "unreachable", "var", "volatile", "while",
];

const PROTO_KW: &[&str] = &[
    "syntax", "edition", "package", "import", "public", "weak", "option", "message", "enum",
    "service", "rpc", "returns", "stream", "oneof", "map", "reserved", "extensions", "extend",
    "repeated", "optional", "required",
];

const GQL_KW: &[&str] = &[
    "query", "mutation", "subscription", "fragment", "on", "type", "interface", "union", "enum",
    "input", "scalar", "schema", "extend", "directive", "implements", "repeatable",
];

const DOCKER_KW: &[&str] = &[
    "FROM", "AS", "RUN", "CMD", "LABEL", "EXPOSE", "ENV", "ADD", "COPY", "ENTRYPOINT", "VOLUME",
    "USER", "WORKDIR", "ARG", "ONBUILD", "STOPSIGNAL", "HEALTHCHECK", "SHELL",
    "from", "as", "run", "cmd", "label", "expose", "env", "add", "copy", "entrypoint", "volume",
    "user", "workdir", "arg", "shell",
];

fn spec_for(lang: &str) -> LangSpec {
    match lang {
        "typescript" | "javascript" | "tsx" | "jsx" => LangSpec {
            family: Family::CStyle,
            slash_comment: true,
            hash_comment: false,
            dash_comment: false,
            block_comment: true,
            nested_block_comment: false,
            backtick_template: true,
            triple_quotes: false,
            single_quote_string: true,
            rust_raw_string: false,
            jsx: matches!(lang, "tsx" | "jsx"),
            keywords: JS_KW,
            types: JS_TYPES,
            constants: COMMON_CONSTS,
        },
        "rust" => LangSpec {
            family: Family::CStyle,
            slash_comment: true,
            hash_comment: false,
            dash_comment: false,
            block_comment: true,
            nested_block_comment: true,
            backtick_template: false,
            triple_quotes: false,
            single_quote_string: false,
            rust_raw_string: true,
            jsx: false,
            keywords: RUST_KW,
            types: RUST_TYPES,
            constants: COMMON_CONSTS,
        },
        "python" => LangSpec {
            family: Family::Python,
            slash_comment: false,
            hash_comment: true,
            dash_comment: false,
            block_comment: false,
            nested_block_comment: false,
            backtick_template: false,
            triple_quotes: true,
            single_quote_string: true,
            rust_raw_string: false,
            jsx: false,
            keywords: PY_KW,
            types: PY_TYPES,
            constants: COMMON_CONSTS,
        },
        "go" => LangSpec {
            family: Family::CStyle,
            slash_comment: true,
            hash_comment: false,
            dash_comment: false,
            block_comment: true,
            nested_block_comment: false,
            backtick_template: true,
            triple_quotes: false,
            single_quote_string: true,
            rust_raw_string: false,
            jsx: false,
            keywords: GO_KW,
            types: GO_TYPES,
            constants: COMMON_CONSTS,
        },
        "kotlin" => LangSpec {
            family: Family::CStyle,
            slash_comment: true,
            hash_comment: false,
            dash_comment: false,
            block_comment: true,
            nested_block_comment: true,
            backtick_template: false,
            triple_quotes: true,
            single_quote_string: true,
            rust_raw_string: false,
            jsx: false,
            keywords: KT_KW,
            types: KT_TYPES,
            constants: COMMON_CONSTS,
        },
        "java" | "scala" | "groovy" | "csharp" | "dart" | "php" => LangSpec {
            family: Family::CStyle,
            slash_comment: true,
            hash_comment: lang == "php",
            dash_comment: false,
            block_comment: true,
            nested_block_comment: false,
            backtick_template: false,
            triple_quotes: true,
            single_quote_string: true,
            rust_raw_string: false,
            jsx: false,
            keywords: JAVA_KW,
            types: JAVA_TYPES,
            constants: COMMON_CONSTS,
        },
        "swift" => LangSpec {
            family: Family::CStyle,
            slash_comment: true,
            hash_comment: false,
            dash_comment: false,
            block_comment: true,
            nested_block_comment: true,
            backtick_template: false,
            triple_quotes: true,
            single_quote_string: false,
            rust_raw_string: false,
            jsx: false,
            keywords: SWIFT_KW,
            types: SWIFT_TYPES,
            constants: COMMON_CONSTS,
        },
        "c" | "cpp" | "objectivec" => LangSpec {
            family: Family::CStyle,
            slash_comment: true,
            hash_comment: false,
            dash_comment: false,
            block_comment: true,
            nested_block_comment: false,
            backtick_template: false,
            triple_quotes: false,
            single_quote_string: true,
            rust_raw_string: false,
            jsx: false,
            keywords: C_KW,
            types: C_TYPES,
            constants: COMMON_CONSTS,
        },
        "zig" => LangSpec {
            family: Family::CStyle,
            slash_comment: true,
            hash_comment: false,
            dash_comment: false,
            block_comment: false,
            nested_block_comment: false,
            backtick_template: false,
            triple_quotes: false,
            single_quote_string: true,
            rust_raw_string: false,
            jsx: false,
            keywords: ZIG_KW,
            types: RUST_TYPES,
            constants: COMMON_CONSTS,
        },
        "ruby" | "elixir" | "perl" | "r" | "nix" | "hcl" => LangSpec {
            family: Family::CStyle,
            slash_comment: lang == "hcl",
            hash_comment: true,
            dash_comment: false,
            block_comment: lang == "hcl",
            nested_block_comment: false,
            backtick_template: false,
            triple_quotes: false,
            single_quote_string: true,
            rust_raw_string: false,
            jsx: false,
            keywords: RUBY_KW,
            types: &[],
            constants: COMMON_CONSTS,
        },
        "lua" | "haskell" | "ocaml" | "erlang" => LangSpec {
            family: Family::CStyle,
            slash_comment: false,
            hash_comment: false,
            dash_comment: true,
            block_comment: false,
            nested_block_comment: false,
            backtick_template: false,
            triple_quotes: false,
            single_quote_string: true,
            rust_raw_string: false,
            jsx: false,
            keywords: PY_KW,
            types: &[],
            constants: COMMON_CONSTS,
        },
        "protobuf" => LangSpec {
            family: Family::CStyle,
            slash_comment: true,
            hash_comment: false,
            dash_comment: false,
            block_comment: true,
            nested_block_comment: false,
            backtick_template: false,
            triple_quotes: false,
            single_quote_string: true,
            rust_raw_string: false,
            jsx: false,
            keywords: PROTO_KW,
            types: GO_TYPES,
            constants: COMMON_CONSTS,
        },
        "graphql" => LangSpec {
            family: Family::CStyle,
            slash_comment: false,
            hash_comment: true,
            dash_comment: false,
            block_comment: false,
            nested_block_comment: false,
            backtick_template: false,
            triple_quotes: true,
            single_quote_string: false,
            rust_raw_string: false,
            jsx: false,
            keywords: GQL_KW,
            types: &["ID", "Int", "Float", "String", "Boolean"],
            constants: COMMON_CONSTS,
        },
        "bash" | "powershell" | "nginx" => LangSpec {
            family: Family::Shell,
            slash_comment: false,
            hash_comment: true,
            dash_comment: false,
            block_comment: false,
            nested_block_comment: false,
            backtick_template: true,
            triple_quotes: false,
            single_quote_string: true,
            rust_raw_string: false,
            jsx: false,
            keywords: SHELL_KW,
            types: &[],
            constants: COMMON_CONSTS,
        },
        "sql" => LangSpec {
            family: Family::Sql,
            slash_comment: false,
            hash_comment: false,
            dash_comment: true,
            block_comment: true,
            nested_block_comment: false,
            backtick_template: false,
            triple_quotes: false,
            single_quote_string: true,
            rust_raw_string: false,
            jsx: false,
            keywords: SQL_KW,
            types: SQL_TYPES,
            constants: COMMON_CONSTS,
        },
        "markup" => LangSpec {
            family: Family::Markup,
            slash_comment: false,
            hash_comment: false,
            dash_comment: false,
            block_comment: false,
            nested_block_comment: false,
            backtick_template: false,
            triple_quotes: false,
            single_quote_string: true,
            rust_raw_string: false,
            jsx: false,
            keywords: &[],
            types: &[],
            constants: &[],
        },
        "css" | "scss" | "less" => LangSpec {
            family: Family::Css,
            slash_comment: lang != "css",
            hash_comment: false,
            dash_comment: false,
            block_comment: true,
            nested_block_comment: false,
            backtick_template: false,
            triple_quotes: false,
            single_quote_string: true,
            rust_raw_string: false,
            jsx: false,
            keywords: &[
                "important", "from", "to", "and", "or", "not", "only", "none", "auto", "inherit",
                "initial", "unset", "block", "inline", "flex", "grid", "absolute", "relative",
                "fixed", "sticky", "solid", "dashed", "dotted",
            ],
            types: &[],
            constants: &[],
        },
        "json" | "json5" => LangSpec {
            family: Family::Json,
            slash_comment: true,
            hash_comment: false,
            dash_comment: false,
            block_comment: true,
            nested_block_comment: false,
            backtick_template: false,
            triple_quotes: false,
            single_quote_string: lang == "json5",
            rust_raw_string: false,
            jsx: false,
            keywords: &[],
            types: &[],
            constants: &["true", "false", "null"],
        },
        "yaml" => LangSpec {
            family: Family::Yaml,
            slash_comment: false,
            hash_comment: true,
            dash_comment: false,
            block_comment: false,
            nested_block_comment: false,
            backtick_template: false,
            triple_quotes: false,
            single_quote_string: true,
            rust_raw_string: false,
            jsx: false,
            keywords: &[],
            types: &[],
            constants: &["true", "false", "null", "yes", "no", "on", "off"],
        },
        "toml" | "ini" => LangSpec {
            family: Family::TomlIni,
            slash_comment: false,
            hash_comment: true,
            dash_comment: false,
            block_comment: false,
            nested_block_comment: false,
            backtick_template: false,
            triple_quotes: true,
            single_quote_string: true,
            rust_raw_string: false,
            jsx: false,
            keywords: &[],
            types: &[],
            constants: &["true", "false"],
        },
        "markdown" => LangSpec {
            family: Family::Markdown,
            slash_comment: false,
            hash_comment: false,
            dash_comment: false,
            block_comment: false,
            nested_block_comment: false,
            backtick_template: false,
            triple_quotes: false,
            single_quote_string: false,
            rust_raw_string: false,
            jsx: false,
            keywords: &[],
            types: &[],
            constants: &[],
        },
        "diff" => LangSpec {
            family: Family::Diff,
            slash_comment: false,
            hash_comment: false,
            dash_comment: false,
            block_comment: false,
            nested_block_comment: false,
            backtick_template: false,
            triple_quotes: false,
            single_quote_string: false,
            rust_raw_string: false,
            jsx: false,
            keywords: &[],
            types: &[],
            constants: &[],
        },
        "dockerfile" => LangSpec {
            family: Family::Dockerfile,
            slash_comment: false,
            hash_comment: true,
            dash_comment: false,
            block_comment: false,
            nested_block_comment: false,
            backtick_template: false,
            triple_quotes: false,
            single_quote_string: true,
            rust_raw_string: false,
            jsx: false,
            keywords: DOCKER_KW,
            types: &[],
            constants: COMMON_CONSTS,
        },
        "makefile" => LangSpec {
            family: Family::Makefile,
            slash_comment: false,
            hash_comment: true,
            dash_comment: false,
            block_comment: false,
            nested_block_comment: false,
            backtick_template: false,
            triple_quotes: false,
            single_quote_string: true,
            rust_raw_string: false,
            jsx: false,
            keywords: &["if", "ifeq", "ifneq", "ifdef", "ifndef", "else", "endif", "include", "export", "define", "endef"],
            types: &[],
            constants: &[],
        },
        _ => LangSpec {
            family: Family::Plain,
            slash_comment: false,
            hash_comment: false,
            dash_comment: false,
            block_comment: false,
            nested_block_comment: false,
            backtick_template: false,
            triple_quotes: false,
            single_quote_string: false,
            rust_raw_string: false,
            jsx: false,
            keywords: &[],
            types: &[],
            constants: &[],
        },
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum MultilineState {
    Normal,
    BlockComment { depth: u16 },
    HtmlComment,
    TripleQuote { quote: u8 },
    Backtick,
    RustRawString { hashes: u8 },
}

fn push_token(out: &mut Vec<HighlightToken>, mut len: usize, role: SyntaxRole, italic: bool) {
    while len > 0 {
        let chunk = len.min(u16::MAX as usize) as u16;
        if let Some(last) = out.last_mut() {
            if last.role == role
                && last.italic == italic
                && (last.byte_len as usize) + (chunk as usize) <= u16::MAX as usize
            {
                last.byte_len += chunk;
                len -= chunk as usize;
                continue;
            }
        }
        out.push(HighlightToken {
            byte_len: chunk,
            role,
            italic,
        });
        len -= chunk as usize;
    }
}

fn plain_line(line: &str) -> Vec<HighlightToken> {
    let mut out = Vec::new();
    push_token(&mut out, line.len(), SyntaxRole::Plain, false);
    out
}

pub fn highlight_doc(lang: &str, code: &str) -> HighlightedLines {
    let canonical = normalize_language(lang);
    let lines = highlight_lines(&canonical, code);
    HighlightedLines {
        language: canonical,
        lines,
    }
}

pub fn highlight_lines(lang: &str, code: &str) -> Vec<Vec<HighlightToken>> {
    let canonical = normalize_language(lang);
    let raw_lines: Vec<&str> = code.split('\n').collect();
    if code.len() > MAX_HIGHLIGHT_BYTES {
        return raw_lines.into_iter().map(plain_line).collect();
    }

    let spec = spec_for(&canonical);
    if spec.family == Family::Plain {
        return raw_lines.into_iter().map(plain_line).collect();
    }

    let mut state = MultilineState::Normal;
    let mut out = Vec::with_capacity(raw_lines.len());
    for line in raw_lines {
        let tokens = match spec.family {
            Family::Diff => highlight_diff_line(line),
            Family::Markdown => highlight_markdown_line(line, &mut state),
            Family::Markup => highlight_markup_line(line, &mut state),
            Family::Yaml => highlight_yaml_line(line),
            Family::TomlIni => highlight_toml_ini_line(line, &mut state),
            Family::Makefile => highlight_makefile_line(line, &spec),
            _ => highlight_code_line(line, &spec, &mut state),
        };
        let tokens = if tokens.len() > u16::MAX as usize {
            plain_line(line)
        } else {
            tokens
        };
        debug_assert_eq!(
            tokens.iter().map(|t| t.byte_len as usize).sum::<usize>(),
            line.len()
        );
        out.push(tokens);
    }
    out
}

fn highlight_diff_line(line: &str) -> Vec<HighlightToken> {
    let mut out = Vec::new();
    if line.starts_with("@@") {
        push_token(&mut out, line.len(), SyntaxRole::Tag, false);
    } else if line.starts_with("diff ") || line.starts_with("index ") || line.starts_with("--- ") || line.starts_with("+++ ") {
        push_token(&mut out, line.len(), SyntaxRole::Heading, false);
    } else if line.starts_with('+') {
        push_token(&mut out, line.len(), SyntaxRole::String, false);
    } else if line.starts_with('-') {
        push_token(&mut out, line.len(), SyntaxRole::Tag, false);
    } else {
        push_token(&mut out, line.len(), SyntaxRole::Plain, false);
    }
    out
}

fn highlight_markdown_line(line: &str, state: &mut MultilineState) -> Vec<HighlightToken> {
    let mut out = Vec::new();
    let trimmed = line.trim_start();
    if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
        *state = if *state == MultilineState::Backtick {
            MultilineState::Normal
        } else {
            MultilineState::Backtick
        };
        push_token(&mut out, line.len(), SyntaxRole::Keyword, false);
        return out;
    }
    if *state == MultilineState::Backtick {
        push_token(&mut out, line.len(), SyntaxRole::String, false);
        return out;
    }
    if trimmed.starts_with('#') {
        push_token(&mut out, line.len(), SyntaxRole::Heading, false);
        return out;
    }
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'`' {
            let start = i;
            i += 1;
            while i < bytes.len() && bytes[i] != b'`' {
                i += 1;
            }
            if i < bytes.len() {
                i += 1;
            }
            push_token(&mut out, i - start, SyntaxRole::String, false);
        } else if line[i..].starts_with("http://") || line[i..].starts_with("https://") {
            let start = i;
            while i < bytes.len() && !bytes[i].is_ascii_whitespace() && !matches!(bytes[i], b')' | b'>' | b']') {
                i += 1;
            }
            push_token(&mut out, i - start, SyntaxRole::Link, false);
        } else if matches!(bytes[i], b'*' | b'_' | b'[' | b']' | b'(' | b')' | b'>') {
            push_token(&mut out, 1, SyntaxRole::Punctuation, false);
            i += 1;
        } else {
            let ch_len = line[i..].chars().next().map_or(1, |c| c.len_utf8());
            push_token(&mut out, ch_len, SyntaxRole::Plain, false);
            i += ch_len;
        }
    }
    out
}

fn highlight_markup_line(line: &str, state: &mut MultilineState) -> Vec<HighlightToken> {
    let mut out = Vec::new();
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if *state == MultilineState::HtmlComment {
            if let Some(pos) = line[i..].find("-->") {
                let end = i + pos + 3;
                push_token(&mut out, end - i, SyntaxRole::Comment, false);
                i = end;
                *state = MultilineState::Normal;
            } else {
                push_token(&mut out, bytes.len() - i, SyntaxRole::Comment, false);
                return out;
            }
            continue;
        }
        if line[i..].starts_with("<!--") {
            *state = MultilineState::HtmlComment;
            push_token(&mut out, 4, SyntaxRole::Comment, false);
            i += 4;
            continue;
        }
        if bytes[i] == b'<' {
            let start = i;
            i += 1;
            if i < bytes.len() && matches!(bytes[i], b'/' | b'!' | b'?') {
                i += 1;
            }
            let name_start = i;
            while i < bytes.len()
                && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'-' | b'_' | b':'))
            {
                i += 1;
            }
            if i > name_start {
                push_token(&mut out, i - start, SyntaxRole::Tag, false);
                // Scan attributes until `>`
                while i < bytes.len() && bytes[i] != b'>' {
                    if bytes[i].is_ascii_whitespace() {
                        let ws = i;
                        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                            i += 1;
                        }
                        push_token(&mut out, i - ws, SyntaxRole::Plain, false);
                    } else if bytes[i] == b'/' || bytes[i] == b'=' {
                        push_token(&mut out, 1, SyntaxRole::Punctuation, false);
                        i += 1;
                    } else if bytes[i] == b'"' || bytes[i] == b'\'' {
                        let q = bytes[i];
                        let qs = i;
                        i += 1;
                        while i < bytes.len() && bytes[i] != q {
                            if bytes[i] == b'\\' && i + 1 < bytes.len() {
                                i += 2;
                            } else {
                                i += 1;
                            }
                        }
                        if i < bytes.len() {
                            i += 1;
                        }
                        push_token(&mut out, i - qs, SyntaxRole::String, false);
                    } else {
                        let a_start = i;
                        while i < bytes.len()
                            && !bytes[i].is_ascii_whitespace()
                            && !matches!(bytes[i], b'=' | b'>' | b'/' | b'"' | b'\'')
                        {
                            i += 1;
                        }
                        if i > a_start {
                            push_token(&mut out, i - a_start, SyntaxRole::Attribute, false);
                        } else {
                            push_token(&mut out, 1, SyntaxRole::Plain, false);
                            i += 1;
                        }
                    }
                }
                if i < bytes.len() && bytes[i] == b'>' {
                    push_token(&mut out, 1, SyntaxRole::Tag, false);
                    i += 1;
                }
                continue;
            }
            push_token(&mut out, i - start, SyntaxRole::Punctuation, false);
            continue;
        }
        let ch_len = line[i..].chars().next().map_or(1, |c| c.len_utf8());
        push_token(&mut out, ch_len, SyntaxRole::Plain, false);
        i += ch_len;
    }
    out
}

fn highlight_yaml_line(line: &str) -> Vec<HighlightToken> {
    let mut out = Vec::new();
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    if i > 0 {
        push_token(&mut out, i, SyntaxRole::Plain, false);
    }
    if i < bytes.len() && bytes[i] == b'#' {
        push_token(&mut out, bytes.len() - i, SyntaxRole::Comment, false);
        return out;
    }
    if i < bytes.len() && bytes[i] == b'-' && bytes.get(i + 1).map_or(true, |b| b.is_ascii_whitespace()) {
        push_token(&mut out, 1, SyntaxRole::Punctuation, false);
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            push_token(&mut out, 1, SyntaxRole::Plain, false);
            i += 1;
        }
    }
    // Check key: value
    if let Some(colon_rel) = line[i..].find(':') {
        let key_slice = &line[i..i + colon_rel];
        let after_colon = i + colon_rel + 1;
        let is_key = !key_slice.is_empty()
            && !key_slice.contains('#')
            && !key_slice.starts_with('"')
            && !key_slice.starts_with('\'')
            && bytes.get(after_colon).map_or(true, |b| b.is_ascii_whitespace() || *b == b'\r');
        if is_key {
            push_token(&mut out, colon_rel, SyntaxRole::Attribute, false);
            push_token(&mut out, 1, SyntaxRole::Punctuation, false);
            i = after_colon;
        }
    }
    let spec = spec_for("yaml");
    let mut dummy = MultilineState::Normal;
    let tail = highlight_code_line(&line[i..], &spec, &mut dummy);
    for t in tail {
        push_token(&mut out, t.byte_len as usize, t.role, t.italic);
    }
    out
}

fn highlight_toml_ini_line(line: &str, state: &mut MultilineState) -> Vec<HighlightToken> {
    let mut out = Vec::new();
    let trimmed = line.trim_start();
    if *state == MultilineState::Normal && trimmed.starts_with('[') && trimmed.trim_end().ends_with(']') {
        push_token(&mut out, line.len(), SyntaxRole::Heading, false);
        return out;
    }
    let bytes = line.as_bytes();
    let mut i = 0;
    if *state == MultilineState::Normal {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i > 0 {
            push_token(&mut out, i, SyntaxRole::Plain, false);
        }
        if i < bytes.len() && (bytes[i] == b'#' || bytes[i] == b';') {
            push_token(&mut out, bytes.len() - i, SyntaxRole::Comment, false);
            return out;
        }
        if let Some(eq_rel) = line[i..].find('=') {
            push_token(&mut out, eq_rel, SyntaxRole::Attribute, false);
            push_token(&mut out, 1, SyntaxRole::Punctuation, false);
            i += eq_rel + 1;
        }
    }
    let spec = spec_for("toml");
    let tail = highlight_code_line(&line[i..], &spec, state);
    for t in tail {
        push_token(&mut out, t.byte_len as usize, t.role, t.italic);
    }
    out
}

fn highlight_makefile_line(line: &str, spec: &LangSpec) -> Vec<HighlightToken> {
    let mut out = Vec::new();
    if !line.starts_with('\t') && !line.starts_with(' ') && !line.starts_with('#') {
        if let Some(colon) = line.find(':') {
            if !line[..colon].contains('=') {
                push_token(&mut out, colon, SyntaxRole::Heading, false);
                push_token(&mut out, 1, SyntaxRole::Punctuation, false);
                let mut dummy = MultilineState::Normal;
                for t in highlight_code_line(&line[colon + 1..], spec, &mut dummy) {
                    push_token(&mut out, t.byte_len as usize, t.role, t.italic);
                }
                return out;
            }
        }
    }
    let mut dummy = MultilineState::Normal;
    highlight_code_line(line, spec, &mut dummy)
}

fn highlight_code_line(
    line: &str,
    spec: &LangSpec,
    state: &mut MultilineState,
) -> Vec<HighlightToken> {
    let mut out = Vec::new();
    let bytes = line.as_bytes();
    let mut i = 0;
    let mut expect_decl = false;
    let mut expect_type = false;
    let mut expect_namespace = false;
    let mut after_member_dot = false;

    while i < bytes.len() {
        // 1. Continue active multiline states
        match *state {
            MultilineState::BlockComment { mut depth } => {
                let start = i;
                while i < bytes.len() {
                    if spec.nested_block_comment
                        && i + 1 < bytes.len()
                        && bytes[i] == b'/'
                        && bytes[i + 1] == b'*'
                    {
                        depth = depth.saturating_add(1);
                        i += 2;
                    } else if i + 1 < bytes.len() && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                        depth = depth.saturating_sub(1);
                        i += 2;
                        if depth == 0 {
                            *state = MultilineState::Normal;
                            break;
                        }
                    } else {
                        i += 1;
                    }
                }
                if *state != MultilineState::Normal {
                    *state = MultilineState::BlockComment { depth };
                }
                push_token(&mut out, i - start, SyntaxRole::Comment, false);
                continue;
            }
            MultilineState::TripleQuote { quote } => {
                let mut seg = i;
                while i < bytes.len() {
                    if bytes[i] == b'\\' && i + 1 < bytes.len() {
                        if i > seg {
                            push_token(&mut out, i - seg, SyntaxRole::String, false);
                        }
                        let esc_len = 1 + line[i + 1..].chars().next().map_or(1, char::len_utf8);
                        push_token(&mut out, esc_len, SyntaxRole::Escape, false);
                        i += esc_len;
                        seg = i;
                        continue;
                    }
                    if i + 2 < bytes.len()
                        && bytes[i] == quote
                        && bytes[i + 1] == quote
                        && bytes[i + 2] == quote
                    {
                        i += 3;
                        *state = MultilineState::Normal;
                        break;
                    }
                    i += 1;
                }
                if i > seg {
                    push_token(&mut out, i - seg, SyntaxRole::String, false);
                }
                continue;
            }
            MultilineState::Backtick => {
                i = scan_template_string(line, i, state, &mut out);
                continue;
            }
            MultilineState::RustRawString { hashes } => {
                let start = i;
                while i < bytes.len() {
                    if bytes[i] == b'"' {
                        let mut h = 0u8;
                        while h < hashes
                            && i + 1 + (h as usize) < bytes.len()
                            && bytes[i + 1 + (h as usize)] == b'#'
                        {
                            h += 1;
                        }
                        if h == hashes {
                            i += 1 + (hashes as usize);
                            *state = MultilineState::Normal;
                            break;
                        }
                    }
                    i += 1;
                }
                push_token(&mut out, i - start, SyntaxRole::String, false);
                continue;
            }
            MultilineState::HtmlComment | MultilineState::Normal => {}
        }

        let b = bytes[i];

        // 2. Whitespace
        if b.is_ascii_whitespace() {
            let start = i;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            push_token(&mut out, i - start, SyntaxRole::Plain, false);
            continue;
        }

        // 3. Comments (with embedded URL link highlighting)
        if spec.slash_comment && i + 1 < bytes.len() && b == b'/' && bytes[i + 1] == b'/' {
            emit_comment_with_links(&line[i..], &mut out);
            break;
        }
        if spec.block_comment && i + 1 < bytes.len() && b == b'/' && bytes[i + 1] == b'*' {
            *state = MultilineState::BlockComment { depth: 1 };
            push_token(&mut out, 2, SyntaxRole::Comment, false);
            i += 2;
            continue;
        }
        if spec.hash_comment && b == b'#' {
            emit_comment_with_links(&line[i..], &mut out);
            break;
        }
        if spec.dash_comment && i + 1 < bytes.len() && b == b'-' && bytes[i + 1] == b'-' {
            emit_comment_with_links(&line[i..], &mut out);
            break;
        }

        // 4. Rust attributes `#[...]` / `#![...]` and C preprocessor `#include`
        if b == b'#' {
            if spec.rust_raw_string
                && (bytes.get(i + 1) == Some(&b'[')
                    || (bytes.get(i + 1) == Some(&b'!') && bytes.get(i + 2) == Some(&b'[')))
            {
                let start = i;
                let mut depth = 0usize;
                while i < bytes.len() {
                    if bytes[i] == b'[' {
                        depth += 1;
                    } else if bytes[i] == b']' {
                        depth = depth.saturating_sub(1);
                        i += 1;
                        if depth == 0 {
                            break;
                        }
                        continue;
                    }
                    i += 1;
                }
                push_token(&mut out, i - start, SyntaxRole::Annotation, false);
                continue;
            }
            if spec.family == Family::CStyle && bytes.get(i + 1).map_or(false, |c| c.is_ascii_alphabetic()) {
                let start = i;
                i += 1;
                while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                    i += 1;
                }
                push_token(&mut out, i - start, SyntaxRole::Annotation, false);
                continue;
            }
        }

        // 5. Annotations `@Decorator` / Shell `$VAR` `${VAR}`
        if b == b'@' && spec.family != Family::Shell {
            let start = i;
            i += 1;
            while i < bytes.len()
                && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'_' | b'-' | b'.'))
            {
                i += 1;
            }
            push_token(&mut out, i - start, SyntaxRole::Annotation, false);
            continue;
        }
        if b == b'$' && matches!(spec.family, Family::Shell | Family::Dockerfile | Family::Makefile) {
            let start = i;
            i += 1;
            if i < bytes.len() && matches!(bytes[i], b'{' | b'(') {
                let close = if bytes[i] == b'{' { b'}' } else { b')' };
                i += 1;
                while i < bytes.len() && bytes[i] != close {
                    i += 1;
                }
                if i < bytes.len() {
                    i += 1;
                }
            } else {
                while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                    i += 1;
                }
            }
            push_token(&mut out, i - start, SyntaxRole::Annotation, false);
            continue;
        }

        // 6. Rust raw strings `r#"..."#`
        if spec.rust_raw_string && b == b'r' {
            if let Some((open_end, hashes)) = check_rust_raw_string_open(bytes, i) {
                push_token(&mut out, open_end - i, SyntaxRole::String, false);
                i = open_end;
                *state = MultilineState::RustRawString { hashes };
                continue;
            }
        }

        // 7. Strings (triple quotes, backtick templates, regular single/double quotes)
        if spec.triple_quotes
            && (b == b'"' || (b == b'\'' && spec.single_quote_string))
            && i + 2 < bytes.len()
            && bytes[i + 1] == b
            && bytes[i + 2] == b
        {
            push_token(&mut out, 3, SyntaxRole::String, false);
            i += 3;
            *state = MultilineState::TripleQuote { quote: b };
            continue;
        }
        if spec.backtick_template && b == b'`' {
            push_token(&mut out, 1, SyntaxRole::String, false);
            i += 1;
            *state = MultilineState::Backtick;
            i = scan_template_string(line, i, state, &mut out);
            continue;
        }
        if b == b'"' || (b == b'\'' && spec.single_quote_string) {
            // Check JSON key `"foo":`
            let quote = b;
            let start = i;
            if spec.family == Family::Json && quote == b'"' {
                let mut scan = i + 1;
                while scan < bytes.len() && bytes[scan] != b'"' {
                    if bytes[scan] == b'\\' && scan + 1 < bytes.len() {
                        scan += 2;
                    } else {
                        scan += 1;
                    }
                }
                if scan < bytes.len() {
                    let end = scan + 1;
                    let mut after = end;
                    while after < bytes.len() && bytes[after].is_ascii_whitespace() {
                        after += 1;
                    }
                    if bytes.get(after) == Some(&b':') {
                        push_token(&mut out, end - start, SyntaxRole::Attribute, false);
                        i = end;
                        continue;
                    }
                }
            }
            i = scan_quoted_string(line, i, quote, &mut out);
            after_member_dot = false;
            continue;
        }

        // 8. JSX tags `<Component` / `</div`
        if spec.jsx && b == b'<' {
            let next_b = bytes.get(i + 1).copied();
            if next_b.map_or(false, |c| c.is_ascii_alphabetic() || c == b'/') {
                let start = i;
                i += 1;
                if bytes.get(i) == Some(&b'/') {
                    i += 1;
                }
                let name_start = i;
                while i < bytes.len()
                    && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'_' | b'-' | b'.'))
                {
                    i += 1;
                }
                if i > name_start {
                    let is_component = bytes[name_start].is_ascii_uppercase();
                    push_token(
                        &mut out,
                        i - start,
                        if is_component { SyntaxRole::Type } else { SyntaxRole::Tag },
                        false,
                    );
                    continue;
                }
                push_token(&mut out, i - start, SyntaxRole::Punctuation, false);
                continue;
            }
        }

        // 9. Numbers
        if b.is_ascii_digit()
            || (b == b'.' && bytes.get(i + 1).map_or(false, |c| c.is_ascii_digit()))
        {
            let start = i;
            if b == b'0' && matches!(bytes.get(i + 1), Some(b'x' | b'X' | b'b' | b'B' | b'o' | b'O')) {
                i += 2;
                while i < bytes.len() && (bytes[i].is_ascii_hexdigit() || bytes[i] == b'_') {
                    i += 1;
                }
            } else {
                while i < bytes.len()
                    && (bytes[i].is_ascii_digit() || matches!(bytes[i], b'_' | b'.'))
                {
                    i += 1;
                }
                if matches!(bytes.get(i), Some(b'e' | b'E')) {
                    i += 1;
                    if matches!(bytes.get(i), Some(b'+' | b'-')) {
                        i += 1;
                    }
                    while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'_') {
                        i += 1;
                    }
                }
            }
            // Numeric suffix like u32, f64, L, px, rem, em, ms
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'%') {
                i += 1;
            }
            push_token(&mut out, i - start, SyntaxRole::Number, false);
            after_member_dot = false;
            continue;
        }

        // 10. Identifiers, keywords, types, declarations, properties, namespaces, constants
        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            while i < bytes.len()
                && (bytes[i].is_ascii_alphanumeric()
                    || bytes[i] == b'_'
                    || (spec.family == Family::Css && bytes[i] == b'-'))
            {
                i += 1;
            }
            let word = &line[start..i];
            let mut look = i;
            while look < bytes.len() && bytes[look] == b' ' {
                look += 1;
            }
            let followed_by_paren = bytes.get(look) == Some(&b'(');
            let followed_by_colon = bytes.get(look) == Some(&b':')
                && bytes.get(look + 1) != Some(&b':');
            let followed_by_double_colon =
                bytes.get(i) == Some(&b':') && bytes.get(i + 1) == Some(&b':');

            let (role, italic) = if spec.keywords.contains(&word) {
                expect_decl = matches!(word, "fn" | "function" | "def" | "func" | "fun");
                expect_type = matches!(
                    word,
                    "struct" | "class" | "interface" | "enum" | "type" | "trait" | "protocol" | "actor" | "record"
                );
                expect_namespace = matches!(word, "import" | "package" | "use" | "mod" | "namespace" | "from");
                after_member_dot = false;
                (SyntaxRole::Keyword, false)
            } else if spec.constants.contains(&word) {
                expect_decl = false;
                expect_type = false;
                after_member_dot = false;
                (SyntaxRole::Constant, false)
            } else if expect_decl {
                expect_decl = false;
                after_member_dot = false;
                (SyntaxRole::Declaration, false)
            } else if expect_type {
                expect_type = false;
                after_member_dot = false;
                (SyntaxRole::Type, false)
            } else if followed_by_double_colon || (expect_namespace && !followed_by_paren) {
                after_member_dot = false;
                (SyntaxRole::Namespace, false)
            } else if spec.family == Family::Css && followed_by_colon {
                (SyntaxRole::Property, false)
            } else if followed_by_paren {
                after_member_dot = false;
                (SyntaxRole::Declaration, false)
            } else if after_member_dot {
                after_member_dot = false;
                if is_screaming_const(word) {
                    (SyntaxRole::Constant, true)
                } else {
                    (SyntaxRole::Property, false)
                }
            } else if spec.types.contains(&word) || is_pascal_type(word) {
                (SyntaxRole::Type, false)
            } else if is_screaming_const(word) {
                (SyntaxRole::Constant, true)
            } else if followed_by_colon && spec.family == Family::CStyle {
                (SyntaxRole::Property, false)
            } else {
                (SyntaxRole::Plain, false)
            };

            push_token(&mut out, i - start, role, italic);
            continue;
        }

        // 11. Punctuation / operators
        if b.is_ascii_punctuation() {
            if b == b'.' && bytes.get(i + 1) != Some(&b'.') {
                after_member_dot = true;
            } else if b == b'-' && bytes.get(i + 1) == Some(&b'>') {
                push_token(&mut out, 2, SyntaxRole::Punctuation, false);
                i += 2;
                after_member_dot = true;
                continue;
            } else if matches!(b, b';' | b'{' | b'}' | b'(' | b')' | b',') {
                expect_decl = false;
                expect_type = false;
                expect_namespace = false;
                after_member_dot = false;
            }
            push_token(&mut out, 1, SyntaxRole::Punctuation, false);
            i += 1;
            continue;
        }

        let ch_len = line[i..].chars().next().map_or(1, |c| c.len_utf8());
        push_token(&mut out, ch_len, SyntaxRole::Plain, false);
        i += ch_len;
    }

    out
}

fn emit_comment_with_links(comment: &str, out: &mut Vec<HighlightToken>) {
    let mut i = 0;
    while i < comment.len() {
        let rest = &comment[i..];
        let next_url = rest
            .find("https://")
            .into_iter()
            .chain(rest.find("http://"))
            .min();
        match next_url {
            Some(rel) => {
                if rel > 0 {
                    push_token(out, rel, SyntaxRole::Comment, false);
                }
                let start = i + rel;
                let mut end = start;
                let bytes = comment.as_bytes();
                while end < bytes.len()
                    && !bytes[end].is_ascii_whitespace()
                    && !matches!(bytes[end], b')' | b'>' | b']' | b'"' | b'\'')
                {
                    end += 1;
                }
                push_token(out, end - start, SyntaxRole::Link, false);
                i = end;
            }
            None => {
                push_token(out, comment.len() - i, SyntaxRole::Comment, false);
                break;
            }
        }
    }
}

fn check_rust_raw_string_open(bytes: &[u8], start: usize) -> Option<(usize, u8)> {
    let mut i = start + 1;
    let mut hashes: u8 = 0;
    while i < bytes.len() && bytes[i] == b'#' && hashes < 16 {
        hashes += 1;
        i += 1;
    }
    if i < bytes.len() && bytes[i] == b'"' {
        Some((i + 1, hashes))
    } else {
        None
    }
}

fn scan_quoted_string(
    line: &str,
    start: usize,
    quote: u8,
    out: &mut Vec<HighlightToken>,
) -> usize {
    let bytes = line.as_bytes();
    let mut i = start + 1;
    let mut seg = start;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            if i > seg {
                push_token(out, i - seg, SyntaxRole::String, false);
            }
            let esc_len = escape_seq_len(line, i);
            push_token(out, esc_len, SyntaxRole::Escape, false);
            i += esc_len;
            seg = i;
            continue;
        }
        if bytes[i] == quote {
            i += 1;
            push_token(out, i - seg, SyntaxRole::String, false);
            return i;
        }
        i += 1;
    }
    push_token(out, i - seg, SyntaxRole::String, false);
    i
}

fn scan_template_string(
    line: &str,
    start: usize,
    state: &mut MultilineState,
    out: &mut Vec<HighlightToken>,
) -> usize {
    let bytes = line.as_bytes();
    let mut i = start;
    let mut seg = start;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            if i > seg {
                push_token(out, i - seg, SyntaxRole::String, false);
            }
            let esc_len = escape_seq_len(line, i);
            push_token(out, esc_len, SyntaxRole::Escape, false);
            i += esc_len;
            seg = i;
            continue;
        }
        if bytes[i] == b'$' && bytes.get(i + 1) == Some(&b'{') {
            if i > seg {
                push_token(out, i - seg, SyntaxRole::String, false);
            }
            push_token(out, 2, SyntaxRole::Escape, false);
            i += 2;
            let expr_start = i;
            let mut depth = 1usize;
            while i < bytes.len() && depth > 0 {
                if bytes[i] == b'{' {
                    depth = depth.saturating_add(1);
                } else if bytes[i] == b'}' {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        break;
                    }
                }
                i += 1;
            }
            if i > expr_start {
                push_token(out, i - expr_start, SyntaxRole::Plain, false);
            }
            if i < bytes.len() && bytes[i] == b'}' {
                push_token(out, 1, SyntaxRole::Escape, false);
                i += 1;
            }
            seg = i;
            continue;
        }
        if bytes[i] == b'`' {
            i += 1;
            push_token(out, i - seg, SyntaxRole::String, false);
            *state = MultilineState::Normal;
            return i;
        }
        i += 1;
    }
    if i > seg {
        push_token(out, i - seg, SyntaxRole::String, false);
    }
    i
}

fn escape_seq_len(line: &str, i: usize) -> usize {
    let bytes = line.as_bytes();
    if i + 1 >= bytes.len() {
        return 1;
    }
    match bytes[i + 1] {
        b'x' => {
            if bytes
                .get(i + 2..i + 4)
                .is_some_and(|h| h.iter().all(u8::is_ascii_hexdigit))
            {
                return 4;
            }
        }
        b'u' => {
            if bytes.get(i + 2) == Some(&b'{') {
                if let Some(rel) = bytes[i + 3..].iter().position(|&b| b == b'}') {
                    if (1..=6).contains(&rel)
                        && bytes[i + 3..i + 3 + rel]
                            .iter()
                            .all(u8::is_ascii_hexdigit)
                    {
                        return 4 + rel;
                    }
                }
            }
            if bytes
                .get(i + 2..i + 6)
                .is_some_and(|h| h.iter().all(u8::is_ascii_hexdigit))
            {
                return 6;
            }
        }
        _ => {}
    }
    1 + line[i + 1..].chars().next().map_or(1, char::len_utf8)
}

fn is_screaming_const(word: &str) -> bool {
    if word.len() < 2 {
        return false;
    }
    let bytes = word.as_bytes();
    if !bytes[0].is_ascii_uppercase() {
        return false;
    }
    let mut has_upper_or_underscore = false;
    for &b in &bytes[1..] {
        if b.is_ascii_uppercase() || b == b'_' {
            has_upper_or_underscore = true;
        } else if !b.is_ascii_digit() {
            return false;
        }
    }
    has_upper_or_underscore
}

fn is_pascal_type(word: &str) -> bool {
    let bytes = word.as_bytes();
    bytes.len() >= 2
        && bytes[0].is_ascii_uppercase()
        && bytes[1..].iter().any(|b| b.is_ascii_lowercase())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_aliases_and_prototype_keys_safely() {
        assert_eq!(normalize_language("ts"), "typescript");
        assert_eq!(normalize_language("py"), "python");
        assert_eq!(normalize_language("constructor"), "text");
        assert_eq!(language_for_path("src/main.rs"), "rust");
        assert_eq!(language_for_path("Makefile"), "makefile");
    }

    #[test]
    fn conserves_exact_line_byte_lengths_and_maps_roles() {
        let code = "\
// See https://example.com
#[derive(Debug)]
pub fn demo(cfg: UserConfig) -> usize {
    let msg = \"hi\\n\";
    std::cmp::max(cfg.count, MAX_LIMIT)
}";
        let lines = highlight_lines("rust", code);
        let raw: Vec<&str> = code.split('\n').collect();
        assert_eq!(lines.len(), raw.len());
        for (l, toks) in raw.iter().zip(lines.iter()) {
            let sum: usize = toks.iter().map(|t| t.byte_len as usize).sum();
            assert_eq!(sum, l.len(), "byte length mismatch on line: {l}");
        }
        assert!(lines[0].iter().any(|t| t.role == SyntaxRole::Comment));
        assert!(lines[0].iter().any(|t| t.role == SyntaxRole::Link));
        assert!(lines[1].iter().any(|t| t.role == SyntaxRole::Annotation));
        assert!(lines[2].iter().any(|t| t.role == SyntaxRole::Declaration));
        assert!(lines[2].iter().any(|t| t.role == SyntaxRole::Type));
        assert!(lines[3].iter().any(|t| t.role == SyntaxRole::Escape));
        assert!(lines[4].iter().any(|t| t.role == SyntaxRole::Namespace));
        assert!(lines[4].iter().any(|t| t.role == SyntaxRole::Property));
        assert!(lines[4]
            .iter()
            .any(|t| t.role == SyntaxRole::Constant && t.italic));
    }

    #[test]
    fn preserves_multiline_block_comments_and_templates() {
        let code = "/* line 1\nline 2 */\nconst s = `hi ${name}\\n`;";
        let lines = highlight_lines("ts", code);
        assert!(lines[1].iter().all(|t| t.role == SyntaxRole::Comment));
        assert!(lines[2].iter().any(|t| t.role == SyntaxRole::Escape));
        assert!(lines[2].iter().any(|t| t.role == SyntaxRole::String));
    }

    #[test]
    fn triple_quote_handles_multibyte_escape_and_50k_escapes_without_recursion() {
        // P0-3: multibyte UTF-8 right after `\` inside triple quotes must not panic or split UTF-8.
        let utf8_case = "\"\"\"\\中\"\"\"";
        let lines = highlight_lines("python", utf8_case);
        assert_eq!(lines.len(), 1);
        let mut off = 0usize;
        let mut saw_escape = false;
        for tok in &lines[0] {
            let next = off + tok.byte_len as usize;
            assert!(utf8_case.is_char_boundary(next), "token split UTF-8 at {next}");
            if tok.role == SyntaxRole::Escape {
                assert_eq!(&utf8_case[off..next], "\\中");
                saw_escape = true;
            }
            off = next;
        }
        assert_eq!(off, utf8_case.len());
        assert!(saw_escape);

        // P0-3: 50,000 escapes inside triple quotes must not overflow the stack.
        let massive = format!("\"\"\"{}\"\"\"", "\\\\".repeat(50_000));
        assert!(massive.len() <= MAX_HIGHLIGHT_BYTES);
        let massive_lines = highlight_lines("python", &massive);
        assert_eq!(massive_lines.len(), 1);
        let sum: usize = massive_lines[0].iter().map(|t| t.byte_len as usize).sum();
        assert_eq!(sum, massive.len());
    }

    #[test]
    fn escape_seq_len_validates_hex_and_preserves_multibyte_utf8() {
        // P1-3: invalid `\x中`, `\u中`, `\u{中}`, `\中` must never split UTF-8 characters.
        let code = r#"const a = "\x中 \u中 \u{中} \u{1F600} \x41 \u0041 \中"; const b = `\x中 \u{1234567} \中`;"#;
        let lines = highlight_lines("ts", code);
        assert_eq!(lines.len(), 1);
        let mut off = 0usize;
        let mut escapes = Vec::new();
        for tok in &lines[0] {
            let next = off + tok.byte_len as usize;
            assert!(code.is_char_boundary(off), "token start split UTF-8 at {off}");
            assert!(code.is_char_boundary(next), "token end split UTF-8 at {next}");
            if tok.role == SyntaxRole::Escape {
                escapes.push(&code[off..next]);
            }
            off = next;
        }
        assert_eq!(off, code.len());
        assert!(escapes.contains(&r"\x"));
        assert!(escapes.contains(&r"\u"));
        assert!(escapes.contains(&r"\u{1F600}"));
        assert!(escapes.contains(&r"\x41"));
        assert!(escapes.contains(&r"\u0041"));
        assert!(escapes.contains(&r"\中"));
    }

    #[test]
    fn nested_block_comment_depth_saturates_without_overflow() {
        // P2-3: > u16::MAX nested block comment openers must saturate instead of wrapping/panicking.
        let code = format!("{}*/", "/*".repeat(70_000));
        let lines = highlight_lines("rust", &code);
        assert_eq!(lines.len(), 1);
        let sum: usize = lines[0].iter().map(|t| t.byte_len as usize).sum();
        assert_eq!(sum, code.len());
    }

    #[test]
    fn single_line_exceeding_u16_max_tokens_downgrades_to_plain_line() {
        // P2-6: "(a)" * 40_000 is 120_000 bytes (<= MAX_HIGHLIGHT_BYTES) and would emit > u16::MAX tokens.
        let line = "(a)".repeat(40_000);
        assert!(line.len() <= MAX_HIGHLIGHT_BYTES);
        let lines = highlight_lines("js", &line);
        assert_eq!(lines.len(), 1);
        assert!(lines[0].len() <= u16::MAX as usize);
        let sum: usize = lines[0].iter().map(|t| t.byte_len as usize).sum();
        assert_eq!(sum, line.len());
        assert!(lines[0].iter().all(|t| t.role == SyntaxRole::Plain));
    }
}
