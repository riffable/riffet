//! Native multi-language symbol/outline/resource extraction (P3B).
//!
//! This is a faithful native port of the Kotlin/Java declaration and Android
//! resource rules in `apps/server/src/workspace/symbols/parse-worker.mjs`,
//! extended with TypeScript/TSX/JavaScript, Rust, Python and Go extractors.
//!
//! It provides:
//! * [`outline_file`] — parse one file on demand into a nested outline tree;
//! * [`SymbolIndex`] — a parallel-built, atomically persisted project index
//!   with the same `git-<common>` shared-base / `wt-<root>` overlay layout as
//!   [`crate::trigram::TrigramIndex`];
//! * exact 4-tier symbol ranking matching `symbols/indexes.ts#search` and
//!   `symbols/store.ts#candidates`.

use crate::paths::PathTable;
use crate::scope::{metadata_mtime_ns, normalize_rel, open_regular_within, read_regular_within};
use crate::trigram::{
    compute_shared_diff, detect_git_info, file_identity_key, git_status_paths, hash16_hex,
    TempFileGuard, SHARED_MOUNT_LIMIT,
};
use rayon::prelude::*;
use regex::Regex;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read as _, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock, Weak};
use tree_sitter::{Node, Parser};

pub const MAX_SYMBOL_FILE_BYTES: u64 = 1024 * 1024;
pub const OUTLINE_ITEM_CAP: usize = 2_000;
pub const SYMBOL_INDEX_SUBDIR: &str = "workspace-index";
pub const SYMBOL_INDEX_FILE: &str = "symbols.sidx";
const SIDX_MAGIC: &[u8; 4] = b"RSIX";
/// v3 adds a trailing 32-byte SHA-256 over the header + payload (verified
/// before decompression/allocation) and stores per-file `(size, mtime_ns)` in
/// the deduplicated file table for non-git reload reconciliation. Older files
/// are rejected as corrupt and rebuilt automatically.
const SIDX_VERSION: u32 = 3;
/// Header flag bit: the payload between the 9-byte header and 32-byte trailing
/// SHA-256 is miniz deflate-compressed.
const SIDX_FLAG_COMPRESSED: u8 = 0x1;
/// Fast deflate level for symbol/file tables: ~4x faster to build while keeping ~6-10x compression.
const SIDX_COMPRESS_LEVEL: u8 = 1;
/// Maximum accepted on-disk `symbols.sidx` size and inflated body size (512 MiB).
const MAX_SIDX_FILE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_SIDX_BODY_BYTES: usize = 512 * 1024 * 1024;
/// Max candidates read from one sorted index tier before ranking, matching
/// `CODE_INDEX_BUDGET.candidateRows`.
const CANDIDATE_ROWS: usize = 5_000;

static SIDX_GEN: AtomicU64 = AtomicU64::new(0);

// ── Kinds and wire types ────────────────────────────────────────────────────

/// Unified symbol kind matching `packages/contracts/src/workspace.ts#CodeSymbolKind`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SymbolKind {
    Class,
    Interface,
    Object,
    Enum,
    Annotation,
    Typealias,
    Function,
    Property,
    Constructor,
}

impl SymbolKind {
    pub fn as_str(self) -> &'static str {
        match self {
            SymbolKind::Class => "class",
            SymbolKind::Interface => "interface",
            SymbolKind::Object => "object",
            SymbolKind::Enum => "enum",
            SymbolKind::Annotation => "annotation",
            SymbolKind::Typealias => "typealias",
            SymbolKind::Function => "function",
            SymbolKind::Property => "property",
            SymbolKind::Constructor => "constructor",
        }
    }

    fn from_u8(v: u8) -> Option<Self> {
        Some(match v {
            0 => SymbolKind::Class,
            1 => SymbolKind::Interface,
            2 => SymbolKind::Object,
            3 => SymbolKind::Enum,
            4 => SymbolKind::Annotation,
            5 => SymbolKind::Typealias,
            6 => SymbolKind::Function,
            7 => SymbolKind::Property,
            8 => SymbolKind::Constructor,
            _ => return None,
        })
    }

    fn to_u8(self) -> u8 {
        match self {
            SymbolKind::Class => 0,
            SymbolKind::Interface => 1,
            SymbolKind::Object => 2,
            SymbolKind::Enum => 3,
            SymbolKind::Annotation => 4,
            SymbolKind::Typealias => 5,
            SymbolKind::Function => 6,
            SymbolKind::Property => 7,
            SymbolKind::Constructor => 8,
        }
    }

    pub fn is_type(self) -> bool {
        matches!(
            self,
            SymbolKind::Class
                | SymbolKind::Interface
                | SymbolKind::Object
                | SymbolKind::Enum
                | SymbolKind::Annotation
                | SymbolKind::Typealias
        )
    }
}

/// One extracted declaration in document order with nesting depth.
#[derive(Clone, Debug)]
pub(crate) struct RawSym {
    name: String,
    kind: SymbolKind,
    container: Option<String>,
    line: u32,
    column: u32,
    depth: u32,
    end_line: Option<u32>,
}

/// A nested outline node (wire shape uses `endLine`).
#[derive(Debug, Clone, Serialize)]
pub struct OutlineItem {
    pub name: String,
    pub kind: SymbolKind,
    pub line: u32,
    pub column: u32,
    #[serde(rename = "endLine", skip_serializing_if = "Option::is_none")]
    pub end_line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<OutlineItem>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CodeOutline {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package: Option<String>,
    pub items: Vec<OutlineItem>,
}

/// Flat symbol record used by the persistent index and ranking.
#[derive(Clone, Debug)]
pub struct SymbolRecord {
    pub name: String,
    pub kind: SymbolKind,
    pub container: Option<String>,
    /// Shared per-file path allocation (`Arc<str>`): every symbol of a file
    /// clones the cheap handle instead of its own `String`.
    pub path: Arc<str>,
    pub line: u32,
    pub column: u32,
    /// Shared per-file package allocation.
    pub package: Option<Arc<str>>,
    lower: String,
    initials: String,
    later: Vec<String>,
    is_type: bool,
}

/// Android resource location.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResourceRecord {
    pub rtype: String,
    pub name: String,
    pub path: String,
    pub line: u32,
}

/// Wire item for symbol search / declarations.
#[derive(Debug, Clone, Serialize)]
pub struct SymbolItem {
    pub name: String,
    pub kind: SymbolKind,
    pub path: String,
    pub line: u32,
    pub column: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub container: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package: Option<String>,
}

// ── Language detection / parser ──────────────────────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Lang {
    Kotlin,
    Java,
    TypeScript,
    Tsx,
    JavaScript,
    Rust,
    Python,
    Go,
}

pub(crate) fn language_of(rel: &str) -> Option<Lang> {
    let lower = rel.to_ascii_lowercase();
    let ext = lower.rsplit('.').next().unwrap_or("");
    Some(match ext {
        "kt" | "kts" => Lang::Kotlin,
        "java" => Lang::Java,
        "ts" | "mts" | "cts" => Lang::TypeScript,
        "tsx" => Lang::Tsx,
        "js" | "jsx" | "mjs" | "cjs" => Lang::JavaScript,
        "rs" => Lang::Rust,
        "py" => Lang::Python,
        "go" => Lang::Go,
        _ => return None,
    })
}

/// True for any source language this module extracts declarations from.
pub fn is_source_file(rel: &str) -> bool {
    language_of(rel).is_some()
}

/// `res/<dir>/<file>`: deeper paths are not resources (port of RESOURCE_PATH).
pub fn resource_path_match(rel: &str) -> Option<(&str, &str)> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re =
        RE.get_or_init(|| Regex::new(r"(?:^|/)res/([^/]+)/([^/.][^/]*)$").expect("resource regex"));
    let caps = re.captures(rel)?;
    let dir = caps.get(1)?.as_str();
    let file = caps.get(2)?.as_str();
    Some((dir, file))
}

fn apply_language(parser: &mut Parser, lang: Lang) -> Result<(), String> {
    let language: tree_sitter::Language = match lang {
        Lang::Kotlin => tree_sitter_kotlin_ng::LANGUAGE.into(),
        Lang::Java => tree_sitter_java::LANGUAGE.into(),
        Lang::TypeScript => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
        Lang::Tsx => tree_sitter_typescript::LANGUAGE_TSX.into(),
        Lang::JavaScript => tree_sitter_javascript::LANGUAGE.into(),
        Lang::Rust => tree_sitter_rust::LANGUAGE.into(),
        Lang::Python => tree_sitter_python::LANGUAGE.into(),
        Lang::Go => tree_sitter_go::LANGUAGE.into(),
    };
    parser
        .set_language(&language)
        .map_err(|e| format!("set language: {e}"))
}

fn new_parser(lang: Lang) -> Option<Parser> {
    let mut parser = Parser::new();
    set_timeout(&mut parser);
    apply_language(&mut parser, lang).ok()?;
    Some(parser)
}

/// Per-file parse budget (2 s). The 0.25 `set_timeout_micros` API is still the
/// straightforward knob; silence its deprecation note so `cargo test` stays
/// warning-free.
#[allow(deprecated)]
fn set_timeout(parser: &mut Parser) {
    parser.set_timeout_micros(2_000_000);
}

// ── Tree helpers ─────────────────────────────────────────────────────────────

const NAME_TYPES: &[&str] = &[
    "identifier",
    "type_identifier",
    "simple_identifier",
    "property_identifier",
    "field_identifier",
    "type_identifier",
];

fn text<'a>(node: Node<'a>, src: &'a [u8]) -> &'a str {
    node.utf8_text(src).unwrap_or("")
}

fn named_children(node: Node) -> impl Iterator<Item = Node> {
    let count = node.named_child_count();
    (0..count).filter_map(move |i| node.named_child(i))
}

fn all_children(node: Node) -> impl Iterator<Item = Node> {
    let count = node.child_count();
    (0..count).filter_map(move |i| node.child(i))
}

/// First named child that is a plain name; a recovered parse can leave an empty
/// one in its place.
fn name_of<'a>(node: Node<'a>, src: &[u8]) -> Option<Node<'a>> {
    named_children(node).find(|c| NAME_TYPES.contains(&c.kind()) && !text(*c, src).is_empty())
}

/// Java/Go-style `name` field first, then the plain-name child.
fn field_name<'a>(node: Node<'a>, src: &[u8]) -> Option<Node<'a>> {
    if let Some(n) = node.child_by_field_name("name") {
        if !text(n, src).is_empty() {
            return Some(n);
        }
    }
    name_of(node, src)
}

fn keyword_kinds(node: Node) -> Vec<String> {
    all_children(node)
        .filter(|c| !c.is_named())
        .map(|c| c.kind().to_string())
        .collect()
}

/// Build one `RawSym` at the node's position. `span` is the full declaration
/// node used for `endLine`; defaults to `at` when omitted.
fn make_entry(
    at: Node,
    kind: SymbolKind,
    container: Option<&str>,
    depth: u32,
    name_override: Option<&str>,
    span: Option<Node>,
    src: &[u8],
) -> RawSym {
    let start = at.start_position();
    let span = span.unwrap_or(at);
    let end = span.end_position();
    let end_line = if end.row > start.row {
        Some(end.row as u32 + 1)
    } else {
        None
    };
    RawSym {
        name: name_override
            .map(str::to_string)
            .unwrap_or_else(|| text(at, src).to_string()),
        kind,
        container: container.map(str::to_string),
        line: start.row as u32 + 1,
        column: start.column as u32 + 1,
        depth,
        end_line,
    }
}

// ── Kotlin (parity with parse-worker.mjs) ────────────────────────────────────

fn kotlin_kind(node: Node, src: &[u8]) -> SymbolKind {
    static ENUM_RE: OnceLock<Regex> = OnceLock::new();
    static ANNOTATION_RE: OnceLock<Regex> = OnceLock::new();

    let words = keyword_kinds(node);
    if words.iter().any(|w| w == "interface") {
        return SymbolKind::Interface;
    }
    let modifiers = named_children(node)
        .find(|c| c.kind() == "modifiers")
        .map(|m| text(m, src))
        .unwrap_or("");
    if ENUM_RE
        .get_or_init(|| Regex::new(r"\benum\b").expect("enum regex"))
        .is_match(modifiers)
    {
        return SymbolKind::Enum;
    }
    if ANNOTATION_RE
        .get_or_init(|| Regex::new(r"\bannotation\b").expect("annotation regex"))
        .is_match(modifiers)
    {
        return SymbolKind::Annotation;
    }
    SymbolKind::Class
}

/// `fun Receiver.name()` can parse receiver+name into one `user_type` on recovery.
fn kotlin_function_name<'a>(node: Node<'a>, src: &[u8]) -> Option<Node<'a>> {
    if let Some(direct) = name_of(node, src) {
        return Some(direct);
    }
    let type_node = named_children(node).find(|c| c.kind() == "user_type")?;
    named_children(type_node)
        .filter(|c| NAME_TYPES.contains(&c.kind()) && !text(*c, src).is_empty())
        .last()
}

fn kotlin_parameters(node: Node, depth: u32, container: &str, out: &mut Vec<RawSym>, src: &[u8]) {
    let list = named_children(node).find(|c| c.kind() == "class_parameters");
    let Some(list) = list else { return };
    for parameter in named_children(list) {
        if parameter.kind() != "class_parameter" {
            continue;
        }
        let is_val_var = keyword_kinds(parameter)
            .iter()
            .any(|w| w == "val" || w == "var");
        if !is_val_var {
            continue;
        }
        if let Some(name) = name_of(parameter, src) {
            out.push(make_entry(
                name,
                SymbolKind::Property,
                Some(container),
                depth,
                None,
                None,
                src,
            ));
        }
    }
}

fn kotlin_body(node: Node, depth: u32, container: Option<&str>, out: &mut Vec<RawSym>, src: &[u8]) {
    for member in named_children(node) {
        match member.kind() {
            "class_declaration" => {
                let Some(name) = name_of(member, src) else {
                    continue;
                };
                let kind = kotlin_kind(member, src);
                out.push(make_entry(
                    name,
                    kind,
                    container,
                    depth,
                    None,
                    Some(member),
                    src,
                ));
                for part in named_children(member) {
                    if part.kind() == "class_body" || part.kind() == "enum_class_body" {
                        kotlin_body(part, depth + 1, Some(text(name, src)), out, src);
                    } else if part.kind() == "primary_constructor" {
                        kotlin_parameters(part, depth + 1, text(name, src), out, src);
                    }
                }
            }
            "object_declaration" | "companion_object" => {
                let name = name_of(member, src);
                let label = name
                    .as_ref()
                    .map(|n| text(*n, src).to_string())
                    .unwrap_or_else(|| "Companion".to_string());
                let name_node = name.unwrap_or(member);
                out.push(make_entry(
                    name_node,
                    SymbolKind::Object,
                    container,
                    depth,
                    Some(&label),
                    Some(member),
                    src,
                ));
                if let Some(body) = named_children(member).find(|c| c.kind() == "class_body") {
                    kotlin_body(body, depth + 1, Some(&label), out, src);
                }
            }
            "function_declaration" => {
                if let Some(name) = kotlin_function_name(member, src) {
                    out.push(make_entry(
                        name,
                        SymbolKind::Function,
                        container,
                        depth,
                        None,
                        Some(member),
                        src,
                    ));
                }
            }
            "property_declaration" => {
                for part in named_children(member) {
                    if part.kind() == "variable_declaration" {
                        if let Some(name) = name_of(part, src) {
                            out.push(make_entry(
                                name,
                                SymbolKind::Property,
                                container,
                                depth,
                                None,
                                None,
                                src,
                            ));
                        }
                    } else if part.kind() == "multi_variable_declaration" {
                        for each in named_children(part) {
                            if each.kind() == "variable_declaration" {
                                if let Some(name) = name_of(each, src) {
                                    out.push(make_entry(
                                        name,
                                        SymbolKind::Property,
                                        container,
                                        depth,
                                        None,
                                        None,
                                        src,
                                    ));
                                }
                            }
                        }
                    }
                }
            }
            "type_alias" => {
                if let Some(name) = name_of(member, src) {
                    out.push(make_entry(
                        name,
                        SymbolKind::Typealias,
                        container,
                        depth,
                        None,
                        Some(member),
                        src,
                    ));
                }
            }
            "secondary_constructor" => {
                if container.is_some() {
                    out.push(make_entry(
                        member,
                        SymbolKind::Constructor,
                        container,
                        depth,
                        container,
                        Some(member),
                        src,
                    ));
                }
            }
            "enum_entry" => {
                let name = name_of(member, src);
                if let Some(n) = name {
                    out.push(make_entry(
                        n,
                        SymbolKind::Property,
                        container,
                        depth,
                        None,
                        None,
                        src,
                    ));
                }
                if let Some(body) = named_children(member).find(|c| c.kind() == "class_body") {
                    let label = name.map(|n| text(n, src).to_string()).unwrap_or_default();
                    kotlin_body(body, depth + 1, Some(&label), out, src);
                }
            }
            _ => {}
        }
    }
}

fn extract_kotlin(root: Node, src: &[u8]) -> (String, Vec<RawSym>) {
    let mut pkg = String::new();
    for node in named_children(root) {
        if node.kind() == "package_header" {
            if let Some(id) = named_children(node)
                .find(|c| c.kind() == "qualified_identifier" || c.kind() == "identifier")
            {
                pkg = text(id, src).to_string();
            }
            break;
        }
    }
    let mut syms = Vec::new();
    kotlin_body(root, 0, None, &mut syms, src);
    (pkg, syms)
}

// ── Java (parity with parse-worker.mjs) ──────────────────────────────────────

fn java_type_kind(kind: &str) -> Option<SymbolKind> {
    Some(match kind {
        "class_declaration" => SymbolKind::Class,
        "interface_declaration" => SymbolKind::Interface,
        "enum_declaration" => SymbolKind::Enum,
        "record_declaration" => SymbolKind::Class,
        "annotation_type_declaration" => SymbolKind::Annotation,
        _ => return None,
    })
}

fn java_body(node: Node, depth: u32, container: Option<&str>, out: &mut Vec<RawSym>, src: &[u8]) {
    for member in named_children(node) {
        let kind = member.kind();
        if let Some(sym_kind) = java_type_kind(kind) {
            let Some(name) = field_name(member, src) else {
                continue;
            };
            out.push(make_entry(
                name,
                sym_kind,
                container,
                depth,
                None,
                Some(member),
                src,
            ));
            for part in named_children(member) {
                if part.kind().ends_with("_body") {
                    java_body(part, depth + 1, Some(text(name, src)), out, src);
                }
            }
            continue;
        }
        match kind {
            "method_declaration" | "annotation_type_element_declaration" => {
                if let Some(name) = field_name(member, src) {
                    out.push(make_entry(
                        name,
                        SymbolKind::Function,
                        container,
                        depth,
                        None,
                        Some(member),
                        src,
                    ));
                }
            }
            "constructor_declaration" | "compact_constructor_declaration" => {
                if let Some(name) = field_name(member, src) {
                    out.push(make_entry(
                        name,
                        SymbolKind::Constructor,
                        container,
                        depth,
                        None,
                        Some(member),
                        src,
                    ));
                }
            }
            "field_declaration" | "constant_declaration" => {
                for part in named_children(member) {
                    if part.kind() == "variable_declarator" {
                        if let Some(name) = field_name(part, src) {
                            out.push(make_entry(
                                name,
                                SymbolKind::Property,
                                container,
                                depth,
                                None,
                                None,
                                src,
                            ));
                        }
                    }
                }
            }
            "enum_constant" => {
                if let Some(name) = field_name(member, src) {
                    out.push(make_entry(
                        name,
                        SymbolKind::Property,
                        container,
                        depth,
                        None,
                        None,
                        src,
                    ));
                }
            }
            "enum_body_declarations" => {
                java_body(member, depth, container, out, src);
            }
            _ => {}
        }
    }
}

fn extract_java(root: Node, src: &[u8]) -> (String, Vec<RawSym>) {
    let mut pkg = String::new();
    for node in named_children(root) {
        if node.kind() == "package_declaration" {
            if let Some(id) = named_children(node)
                .find(|c| c.kind() == "scoped_identifier" || c.kind() == "identifier")
            {
                pkg = text(id, src).to_string();
            }
            break;
        }
    }
    let mut syms = Vec::new();
    java_body(root, 0, None, &mut syms, src);
    (pkg, syms)
}

// ── TypeScript / JavaScript ──────────────────────────────────────────────────

/// Extract TypeScript constructor parameter properties (`public/private/
/// protected readonly id`) as class properties.
fn ts_parameter_properties(
    constructor: Node,
    container: &str,
    depth: u32,
    out: &mut Vec<RawSym>,
    src: &[u8],
) {
    let Some(params) = constructor.child_by_field_name("parameters") else {
        return;
    };
    for param in named_children(params) {
        if !matches!(param.kind(), "required_parameter" | "optional_parameter") {
            continue;
        }
        let has_access = keyword_kinds(param)
            .iter()
            .any(|k| matches!(k.as_str(), "public" | "private" | "protected" | "readonly"));
        // The `readonly` keyword alone also marks a parameter property; check
        // modifier nodes too (keywords may be named/anonymous depending on
        // grammar).
        let has_modifier = named_children(param).any(|c| c.kind() == "accessibility_modifier");
        if !has_access && !has_modifier {
            continue;
        }
        if let Some(name) = param
            .child_by_field_name("pattern")
            .or_else(|| param.child_by_field_name("name"))
            .and_then(|p| name_of(p, src).or(Some(p)))
        {
            if matches!(name.kind(), "identifier" | "property_identifier") {
                out.push(make_entry(
                    name,
                    SymbolKind::Property,
                    Some(container),
                    depth,
                    None,
                    None,
                    src,
                ));
            }
        }
    }
}

fn ts_class_body(node: Node, depth: u32, container: &str, out: &mut Vec<RawSym>, src: &[u8]) {
    let body = named_children(node).find(|c| c.kind() == "class_body");
    let Some(body) = body else { return };
    for member in named_children(body) {
        match member.kind() {
            "method_definition" | "abstract_method_signature" | "method_signature" => {
                let name = field_name(member, src).or_else(|| name_of(member, src));
                if let Some(n) = name {
                    let label = text(n, src);
                    let kind = if label == "constructor" {
                        SymbolKind::Constructor
                    } else {
                        SymbolKind::Function
                    };
                    out.push(make_entry(
                        n,
                        kind,
                        Some(container),
                        depth,
                        None,
                        Some(member),
                        src,
                    ));
                    // TypeScript parameter properties (`constructor(public id)`)
                    // declare a class property.
                    if label == "constructor" {
                        ts_parameter_properties(member, container, depth, out, src);
                    }
                }
            }
            "public_field_definition" | "field_definition" | "property_definition" => {
                if let Some(n) = field_name(member, src).or_else(|| name_of(member, src)) {
                    out.push(make_entry(
                        n,
                        SymbolKind::Property,
                        Some(container),
                        depth,
                        None,
                        Some(member),
                        src,
                    ));
                }
            }
            // Nested class/interface inside a class.
            "class_declaration" | "abstract_class_declaration" => {
                if let Some(n) = field_name(member, src) {
                    out.push(make_entry(
                        n,
                        SymbolKind::Class,
                        Some(container),
                        depth,
                        None,
                        Some(member),
                        src,
                    ));
                    ts_class_body(member, depth + 1, text(n, src), out, src);
                }
            }
            _ => {}
        }
    }
}

/// Whether a `lexical_declaration`/`variable_declaration` initializer is a
/// function expression/arrow, so `const f = () => {}` is a function.
fn declarator_is_function(decl: Node) -> bool {
    let value = decl.child_by_field_name("value").or_else(|| {
        named_children(decl).find(|c| {
            matches!(
                c.kind(),
                "arrow_function" | "function_expression" | "function"
            )
        })
    });
    match value {
        Some(v) => matches!(
            v.kind(),
            "arrow_function" | "function_expression" | "function"
        ),
        None => false,
    }
}

fn ts_top_level_declarations(root: Node, out: &mut Vec<RawSym>, src: &[u8]) {
    for node in named_children(root) {
        match node.kind() {
            // The TS grammar wraps `export class/function/const ...` in an
            // `export_statement`; unwrap to the declaration(s) inside.
            "export_statement" => {
                for child in named_children(node) {
                    match child.kind() {
                        "class_declaration"
                        | "abstract_class_declaration"
                        | "interface_declaration"
                        | "type_alias_declaration"
                        | "enum_declaration"
                        | "function_declaration"
                        | "generator_function_declaration"
                        | "lexical_declaration"
                        | "variable_declaration" => ts_declaration(child, out, src),
                        // `export { foo }` / `export * from` carry no declaration.
                        _ => {}
                    }
                }
            }
            "export_default_declaration" => {
                if let Some(inner) = named_children(node).find(|c| {
                    matches!(
                        c.kind(),
                        "class_declaration"
                            | "function_declaration"
                            | "generator_function_declaration"
                    )
                }) {
                    ts_declaration(inner, out, src);
                }
            }
            _ => ts_declaration(node, out, src),
        }
    }
}

fn ts_declaration(node: Node, out: &mut Vec<RawSym>, src: &[u8]) {
    match node.kind() {
        "class_declaration" | "abstract_class_declaration" => {
            if let Some(n) = field_name(node, src) {
                out.push(make_entry(
                    n,
                    SymbolKind::Class,
                    None,
                    0,
                    None,
                    Some(node),
                    src,
                ));
                ts_class_body(node, 1, text(n, src), out, src);
            }
        }
        "interface_declaration" => {
            if let Some(n) = field_name(node, src) {
                out.push(make_entry(
                    n,
                    SymbolKind::Interface,
                    None,
                    0,
                    None,
                    Some(node),
                    src,
                ));
                // Interface property and method signatures are outline members.
                if let Some(body) = named_children(node).find(|c| c.kind() == "interface_body") {
                    for member in named_children(body) {
                        let member_kind = match member.kind() {
                            "property_signature" => SymbolKind::Property,
                            "method_signature" => SymbolKind::Function,
                            _ => continue,
                        };
                        if let Some(pn) = field_name(member, src).or_else(|| name_of(member, src)) {
                            out.push(make_entry(
                                pn,
                                member_kind,
                                Some(text(n, src)),
                                1,
                                None,
                                Some(member),
                                src,
                            ));
                        }
                    }
                }
            }
        }
        "type_alias_declaration" => {
            if let Some(n) = field_name(node, src) {
                out.push(make_entry(
                    n,
                    SymbolKind::Typealias,
                    None,
                    0,
                    None,
                    Some(node),
                    src,
                ));
            }
        }
        "enum_declaration" => {
            if let Some(n) = field_name(node, src) {
                out.push(make_entry(
                    n,
                    SymbolKind::Enum,
                    None,
                    0,
                    None,
                    Some(node),
                    src,
                ));
                if let Some(body) = named_children(node).find(|c| c.kind() == "enum_body") {
                    for member in named_children(body) {
                        let en = if member.kind() == "property_identifier" {
                            Some(member)
                        } else if member.kind() == "enum_assignment" || member.kind() == "property"
                        {
                            field_name(member, src).or_else(|| name_of(member, src))
                        } else {
                            None
                        };
                        if let Some(en) = en {
                            if !text(en, src).is_empty() {
                                out.push(make_entry(
                                    en,
                                    SymbolKind::Property,
                                    Some(text(n, src)),
                                    1,
                                    None,
                                    None,
                                    src,
                                ));
                            }
                        }
                    }
                }
            }
        }
        "function_declaration" | "generator_function_declaration" => {
            if let Some(n) = field_name(node, src) {
                out.push(make_entry(
                    n,
                    SymbolKind::Function,
                    None,
                    0,
                    None,
                    Some(node),
                    src,
                ));
            }
        }
        "lexical_declaration" | "variable_declaration" => {
            // Only top-level declarations reach here.
            for decl in named_children(node) {
                if decl.kind() != "variable_declarator" {
                    continue;
                }
                let Some(n) = decl.child_by_field_name("name") else {
                    continue;
                };
                if !matches!(n.kind(), "identifier" | "property_identifier") {
                    continue;
                }
                let kind = if declarator_is_function(decl) {
                    SymbolKind::Function
                } else {
                    SymbolKind::Property
                };
                out.push(make_entry(n, kind, None, 0, None, Some(node), src));
            }
        }
        _ => {}
    }
}

fn extract_ts(root: Node, src: &[u8]) -> (String, Vec<RawSym>) {
    let mut syms = Vec::new();
    ts_top_level_declarations(root, &mut syms, src);
    (String::new(), syms)
}

// ── Rust ─────────────────────────────────────────────────────────────────────

fn rust_items(node: Node, depth: u32, container: Option<&str>, out: &mut Vec<RawSym>, src: &[u8]) {
    for item in named_children(node) {
        match item.kind() {
            "struct_item" | "union_item" => {
                if let Some(n) = field_name(item, src) {
                    out.push(make_entry(
                        n,
                        SymbolKind::Class,
                        container,
                        depth,
                        None,
                        Some(item),
                        src,
                    ));
                }
            }
            "enum_item" => {
                if let Some(n) = field_name(item, src) {
                    out.push(make_entry(
                        n,
                        SymbolKind::Enum,
                        container,
                        depth,
                        None,
                        Some(item),
                        src,
                    ));
                    if let Some(body) =
                        named_children(item).find(|c| c.kind() == "enum_variant_list")
                    {
                        for variant in named_children(body) {
                            if variant.kind() == "enum_variant" {
                                if let Some(vn) = field_name(variant, src) {
                                    out.push(make_entry(
                                        vn,
                                        SymbolKind::Property,
                                        Some(text(n, src)),
                                        depth + 1,
                                        None,
                                        None,
                                        src,
                                    ));
                                }
                            }
                        }
                    }
                }
            }
            "trait_item" => {
                if let Some(n) = field_name(item, src) {
                    out.push(make_entry(
                        n,
                        SymbolKind::Interface,
                        container,
                        depth,
                        None,
                        Some(item),
                        src,
                    ));
                    if let Some(body) = item
                        .child_by_field_name("body")
                        .or_else(|| named_children(item).find(|c| c.kind() == "declaration_list"))
                    {
                        rust_items(body, depth + 1, Some(text(n, src)), out, src);
                    }
                }
            }
            "type_item" => {
                if let Some(n) = field_name(item, src) {
                    out.push(make_entry(
                        n,
                        SymbolKind::Typealias,
                        container,
                        depth,
                        None,
                        Some(item),
                        src,
                    ));
                }
            }
            "mod_item" => {
                if let Some(n) = field_name(item, src) {
                    out.push(make_entry(
                        n,
                        SymbolKind::Object,
                        container,
                        depth,
                        None,
                        Some(item),
                        src,
                    ));
                    if let Some(body) =
                        named_children(item).find(|c| c.kind() == "declaration_list")
                    {
                        rust_items(body, depth + 1, Some(text(n, src)), out, src);
                    }
                }
            }
            "function_item" | "function_signature_item" => {
                if let Some(n) = field_name(item, src) {
                    out.push(make_entry(
                        n,
                        SymbolKind::Function,
                        container,
                        depth,
                        None,
                        Some(item),
                        src,
                    ));
                }
            }
            "const_item" | "static_item" => {
                if let Some(n) = field_name(item, src) {
                    out.push(make_entry(
                        n,
                        SymbolKind::Property,
                        container,
                        depth,
                        None,
                        Some(item),
                        src,
                    ));
                }
            }
            "impl_item" => {
                // Methods inside `impl Type { ... }` and `impl Trait for Type { ... }`
                // belong to `Type` (`type` field takes precedence over `trait`).
                let type_node = item
                    .child_by_field_name("type")
                    .or_else(|| item.child_by_field_name("trait"))
                    .or_else(|| {
                        named_children(item).find(|c| {
                            matches!(
                                c.kind(),
                                "type_identifier" | "generic_type" | "scoped_type_identifier"
                            )
                        })
                    });
                let container_name = type_node.map(|t| rust_type_leaf_name(t, src));
                if let Some(body) = named_children(item).find(|c| c.kind() == "declaration_list") {
                    // `impl` is not itself an outline node, so its members stay
                    // at the current depth (their `container` carries the type).
                    rust_items(body, depth, container_name.as_deref(), out, src);
                }
            }
            _ => {}
        }
    }
}

fn rust_type_leaf_name(mut node: Node, src: &[u8]) -> String {
    // Unwrap `generic_type` (`Foo<T>` -> `Foo`, `a::Foo<T>` -> `a::Foo`).
    if node.kind() == "generic_type" {
        if let Some(inner) = node.child_by_field_name("type") {
            node = inner;
        }
    }
    if node.kind() == "scoped_type_identifier" {
        if let Some(name) = node.child_by_field_name("name") {
            return text(name, src).to_string();
        }
    }
    if node.kind() == "type_identifier" || node.kind() == "identifier" {
        return text(node, src).to_string();
    }
    if let Some(last) = named_children(node)
        .filter(|c| c.kind() == "type_identifier" || c.kind() == "identifier")
        .last()
    {
        return text(last, src).to_string();
    }
    let raw = text(node, src);
    if let Some(pos) = raw.rfind("::") {
        raw[pos + 2..].to_string()
    } else {
        raw.to_string()
    }
}

fn extract_rust(root: Node, src: &[u8]) -> (String, Vec<RawSym>) {
    let mut syms = Vec::new();
    rust_items(root, 0, None, &mut syms, src);
    (String::new(), syms)
}

// ── Python ──────────────────────────────────────────────────────────────────

fn python_item(item: Node, depth: u32, container: Option<&str>, out: &mut Vec<RawSym>, src: &[u8]) {
    match item.kind() {
        "decorated_definition" => {
            if let Some(def) = item.child_by_field_name("definition") {
                python_item(def, depth, container, out, src);
            } else {
                for child in named_children(item) {
                    if matches!(
                        child.kind(),
                        "class_definition" | "function_definition" | "decorated_definition"
                    ) {
                        python_item(child, depth, container, out, src);
                    }
                }
            }
        }
        "class_definition" => {
            if let Some(n) = field_name(item, src) {
                out.push(make_entry(
                    n,
                    SymbolKind::Class,
                    container,
                    depth,
                    None,
                    Some(item),
                    src,
                ));
                python_block(item, depth + 1, Some(text(n, src)), out, src);
            }
        }
        "function_definition" => {
            if let Some(n) = field_name(item, src) {
                let label = text(n, src);
                let kind = if label == "__init__" {
                    SymbolKind::Constructor
                } else {
                    SymbolKind::Function
                };
                out.push(make_entry(n, kind, container, depth, None, Some(item), src));
            }
        }
        _ => {}
    }
}

fn python_block(
    node: Node,
    depth: u32,
    container: Option<&str>,
    out: &mut Vec<RawSym>,
    src: &[u8],
) {
    let body = named_children(node)
        .find(|c| c.kind() == "block")
        .unwrap_or(node);
    for item in named_children(body) {
        python_item(item, depth, container, out, src);
    }
}

fn extract_python(root: Node, src: &[u8]) -> (String, Vec<RawSym>) {
    let mut syms = Vec::new();
    python_block(root, 0, None, &mut syms, src);
    (String::new(), syms)
}

// ── Go ────────────────────────────────────────────────────────────────────────

fn go_type_spec(spec: Node, depth: u32, out: &mut Vec<RawSym>, src: &[u8]) {
    let Some(n) = field_name(spec, src) else {
        return;
    };
    let type_node = spec.child_by_field_name("type");
    let kind = if spec.kind() == "type_alias" {
        SymbolKind::Typealias
    } else {
        match type_node.map(|t| t.kind()) {
            Some("struct_type") => SymbolKind::Class,
            Some("interface_type") => SymbolKind::Interface,
            _ => SymbolKind::Typealias,
        }
    };
    out.push(make_entry(n, kind, None, depth, None, Some(spec), src));
}

fn go_decl(root: Node, out: &mut Vec<RawSym>, src: &[u8]) {
    for decl in named_children(root) {
        match decl.kind() {
            "package_clause" => {}
            "type_declaration" => {
                for spec in named_children(decl) {
                    if spec.kind() == "type_spec" || spec.kind() == "type_alias" {
                        go_type_spec(spec, 0, out, src);
                    }
                }
            }
            "function_declaration" => {
                if let Some(n) = field_name(decl, src) {
                    out.push(make_entry(
                        n,
                        SymbolKind::Function,
                        None,
                        0,
                        None,
                        Some(decl),
                        src,
                    ));
                }
            }
            "method_declaration" => {
                // In tree-sitter-go, `receiver` is directly a `parameter_list`.
                let receiver = decl
                    .child_by_field_name("receiver")
                    .and_then(|r| {
                        if r.kind() == "parameter_list" {
                            Some(r)
                        } else {
                            named_children(r).find(|c| c.kind() == "parameter_list")
                        }
                    })
                    .and_then(|pl| {
                        named_children(pl)
                            .find(|c| c.kind() == "parameter_declaration")
                            .or_else(|| named_children(pl).next())
                    })
                    .and_then(|p| p.child_by_field_name("type"))
                    .map(|t| {
                        let s = text(t, src).trim().trim_start_matches('*');
                        s.split('[').next().unwrap_or(s).trim().to_string()
                    })
                    .filter(|s| !s.is_empty());
                if let Some(n) = field_name(decl, src) {
                    out.push(make_entry(
                        n,
                        SymbolKind::Function,
                        receiver.as_deref(),
                        0,
                        None,
                        Some(decl),
                        src,
                    ));
                }
            }
            "const_declaration" | "var_declaration" => {
                for spec in named_children(decl) {
                    if spec.kind() == "const_spec" || spec.kind() == "var_spec" {
                        let mut cursor = spec.walk();
                        for c in spec.children_by_field_name("name", &mut cursor) {
                            if c.kind() == "identifier_list" {
                                for n in named_children(c) {
                                    out.push(make_entry(
                                        n,
                                        SymbolKind::Property,
                                        None,
                                        0,
                                        None,
                                        None,
                                        src,
                                    ));
                                }
                            } else {
                                out.push(make_entry(
                                    c,
                                    SymbolKind::Property,
                                    None,
                                    0,
                                    None,
                                    None,
                                    src,
                                ));
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
}

fn extract_go(root: Node, src: &[u8]) -> (String, Vec<RawSym>) {
    let mut pkg = String::new();
    for node in named_children(root) {
        if node.kind() == "package_clause" {
            if let Some(id) = named_children(node).find(|c| c.kind() == "package_identifier") {
                pkg = text(id, src).to_string();
            }
            break;
        }
    }
    let mut syms = Vec::new();
    go_decl(root, &mut syms, src);
    (pkg, syms)
}

// ── Top-level parse dispatch ─────────────────────────────────────────────────

fn extract_with(parser: &mut Parser, lang: Lang, src: &[u8]) -> Option<(String, Vec<RawSym>)> {
    if apply_language(parser, lang).is_err() {
        return None;
    }
    set_timeout(parser);
    let tree = parser.parse(src, None)?;
    let root = tree.root_node();
    let result = match lang {
        Lang::Kotlin => extract_kotlin(root, src),
        Lang::Java => extract_java(root, src),
        Lang::TypeScript | Lang::Tsx | Lang::JavaScript => extract_ts(root, src),
        Lang::Rust => extract_rust(root, src),
        Lang::Python => extract_python(root, src),
        Lang::Go => extract_go(root, src),
    };
    drop(tree);
    Some(result)
}

/// Parse a single source file's bytes into package + raw symbols.
pub(crate) fn parse_source(rel: &str, src: &[u8]) -> Option<(String, Vec<RawSym>)> {
    let lang = language_of(rel)?;
    let mut parser = new_parser(lang)?;
    extract_with(&mut parser, lang, src)
}

// ── Outline tree ─────────────────────────────────────────────────────────────

/// Port of `outlineTree`: flat depth-ordered symbols -> nested tree.
pub(crate) fn outline_tree(symbols: &[RawSym]) -> Vec<OutlineItem> {
    // Build items in a flat arena and attach children through parent pointers.
    let mut stack: Vec<(u32, usize)> = Vec::new(); // (depth, arena index)
    let mut arena: Vec<OutlineItem> = Vec::new();
    let mut parent_of: Vec<Option<usize>> = Vec::new();

    for sym in symbols.iter().take(OUTLINE_ITEM_CAP) {
        let idx = arena.len();
        arena.push(OutlineItem {
            name: sym.name.clone(),
            kind: sym.kind,
            line: sym.line,
            column: sym.column,
            end_line: sym.end_line,
            children: None,
        });
        while let Some(&(depth, _)) = stack.last() {
            if depth >= sym.depth {
                stack.pop();
            } else {
                break;
            }
        }
        let parent_idx = stack.last().map(|&(_, pi)| pi);
        parent_of.push(parent_idx);
        stack.push((sym.depth, idx));
    }

    // Build child lists from parent pointers.
    let mut children: Vec<Vec<usize>> = vec![Vec::new(); arena.len()];
    let mut roots_idx: Vec<usize> = Vec::new();
    for (i, p) in parent_of.iter().enumerate() {
        match p {
            Some(pi) => children[*pi].push(i),
            None => roots_idx.push(i),
        }
    }

    fn build(arena: &[OutlineItem], children: &[Vec<usize>], i: usize) -> OutlineItem {
        let mut item = arena[i].clone();
        if !children[i].is_empty() {
            item.children = Some(
                children[i]
                    .iter()
                    .map(|&c| build(arena, children, c))
                    .collect(),
            );
        }
        item
    }
    roots_idx
        .into_iter()
        .map(|i| build(&arena, &children, i))
        .collect()
}

fn empty_outline(path: &str) -> CodeOutline {
    CodeOutline {
        path: path.to_owned(),
        package: None,
        items: Vec::new(),
    }
}

fn outline_source(path: &str, bytes: &[u8]) -> Option<CodeOutline> {
    if memchr::memchr(0, &bytes[..bytes.len().min(8192)]).is_some() {
        return None;
    }
    let (package, symbols) = parse_source(path, bytes)?;
    Some(CodeOutline {
        path: path.to_owned(),
        package: (!package.is_empty()).then_some(package),
        items: outline_tree(&symbols),
    })
}

/// Outline supplied historical text without accessing the filesystem or search index.
pub(crate) fn outline_text(rel: &str, text: &str) -> Result<CodeOutline, crate::AppError> {
    let norm = normalize_rel(rel)
        .filter(|_| rel.len() <= 4096 && !rel.contains('\\'))
        .ok_or_else(|| {
            crate::AppError::new("PATH_DENIED", "Outline path must be workspace-relative")
        })?;
    if text.len() as u64 > MAX_SYMBOL_FILE_BYTES {
        return Err(crate::AppError::new(
            "OUTLINE_LIMIT",
            "Source text exceeds the outline byte limit",
        ));
    }
    if text.contains('\0') {
        return Err(crate::AppError::invalid_request(
            "Outline source must be UTF-8 text without NUL bytes",
        ));
    }
    Ok(outline_source(norm, text.as_bytes()).unwrap_or_else(|| empty_outline(rel)))
}

/// On-demand single-file outline (no index needed).
pub fn outline_file(root: &Path, rel: &str) -> CodeOutline {
    let Some(norm) = normalize_rel(rel).filter(|path| is_source_file(path)) else {
        return empty_outline(rel);
    };
    let Ok(Some((bytes, _meta))) = read_regular_within(root, norm, MAX_SYMBOL_FILE_BYTES) else {
        return empty_outline(rel);
    };
    outline_source(norm, &bytes).unwrap_or_else(|| empty_outline(rel))
}

// ── Naming / ranking derivations (port of parse-worker initials/laterWords) ──

fn is_upper(c: char) -> bool {
    c.is_ascii_uppercase()
}
fn is_lower(c: char) -> bool {
    c.is_ascii_lowercase()
}
fn is_digit(c: char) -> bool {
    c.is_ascii_digit()
}
fn is_separator(c: char) -> bool {
    matches!(c, '/' | '_' | '-' | '.' | ' ')
}

/// Lower-case first letters of word starts (`FeedFragment` -> `ff`), port of
/// `parse-worker.mjs#initialsOf`.
fn initials_of(name: &str) -> String {
    let chars: Vec<char> = name.chars().collect();
    let mut out = String::new();
    for (index, &ch) in chars.iter().enumerate() {
        let prev = if index == 0 {
            None
        } else {
            Some(chars[index - 1])
        };
        let start = index == 0
            || prev.is_some_and(is_separator)
            || (is_upper(ch) && prev.is_some_and(|p| is_lower(p) || is_digit(p)))
            || (is_digit(ch) && prev.is_some_and(|p| !is_digit(p)));
        if start && (ch.is_ascii_alphanumeric() || ch == '$') {
            out.push(ch.to_ascii_lowercase());
        }
    }
    out
}

/// Lower-case tails from each later word start (`FeedFragment` -> [`fragment`]).
fn later_words(name: &str) -> Vec<String> {
    let chars: Vec<char> = name.chars().collect();
    let mut tails = Vec::new();
    for i in 1..chars.len() {
        let ch = chars[i];
        let prev = chars[i - 1];
        let start = is_separator(prev)
            || (is_upper(ch) && (is_lower(prev) || is_digit(prev)))
            || (is_digit(ch) && !is_digit(prev));
        if start {
            tails.push(chars[i..].iter().collect::<String>().to_ascii_lowercase());
        }
    }
    tails
}

// ── Android resources (port of resourcesOf / xmlResources) ───────────────────

#[derive(Clone, Debug)]
struct RawResource {
    rtype: String,
    name: String,
    line: u32,
}

fn r_name(name: &str) -> String {
    name.replace(['.', ':'], "_")
}

struct ResourceCollector {
    found: HashSet<(String, String)>,
    out: Vec<RawResource>,
}

impl ResourceCollector {
    fn add(&mut self, rtype: &str, name: &str, line: u32) {
        let key = (rtype.to_string(), name.to_string());
        if self.found.insert(key) {
            self.out.push(RawResource {
                rtype: rtype.to_string(),
                name: name.to_string(),
                line,
            });
        }
    }
}

fn name_attr(attrs: &str) -> Option<String> {
    static NAME_RE: OnceLock<Regex> = OnceLock::new();
    let re = NAME_RE.get_or_init(|| Regex::new(r#"\bname\s*=\s*"([^"]*)""#).unwrap());
    re.captures(attrs).map(|c| c[1].to_string())
}

/// All XML-scanning regexes compiled once per process (never per line/file).
struct XmlRegexes {
    comment: Regex,
    id: Regex,
    tag: Regex,
    item_type: Regex,
    format: Regex,
}

impl XmlRegexes {
    fn get() -> &'static XmlRegexes {
        static RE: OnceLock<XmlRegexes> = OnceLock::new();
        RE.get_or_init(|| XmlRegexes {
            comment: Regex::new(r"<!--.*?-->").unwrap(),
            id: Regex::new(r"@\+id\/([\w.]+)").unwrap(),
            tag: Regex::new(r#"<(/)?([\w-]+)([^>]*)(>)?"#).unwrap(),
            item_type: Regex::new(r#"\btype\s*=\s*"([\w-]+)""#).unwrap(),
            format: Regex::new(r"\bformat\s*=").unwrap(),
        })
    }
}

fn xml_resources(text: &str, values: bool, add: &mut ResourceCollector) {
    let rx = XmlRegexes::get();

    let value_types: HashMap<&str, &str> = [
        ("string", "string"),
        ("color", "color"),
        ("dimen", "dimen"),
        ("style", "style"),
        ("integer", "integer"),
        ("bool", "bool"),
        ("array", "array"),
        ("string-array", "array"),
        ("integer-array", "array"),
        ("plurals", "plurals"),
        ("attr", "attr"),
        ("declare-styleable", "styleable"),
        ("drawable", "drawable"),
        ("fraction", "fraction"),
    ]
    .into_iter()
    .collect();
    let containers: HashSet<&str> = [
        "style",
        "array",
        "string-array",
        "integer-array",
        "plurals",
        "declare-styleable",
    ]
    .into_iter()
    .collect();

    let mut comment = false;
    let mut container: Option<String> = None;
    let mut styleable = String::new();
    // pending multi-line tag: (tag, attrs, line)
    let mut pending: Option<(String, String, u32)> = None;

    let finish = |tag: &str,
                  attrs: &str,
                  line: u32,
                  container: &mut Option<String>,
                  styleable: &mut String,
                  add: &mut ResourceCollector| {
        let self_closing = attrs.trim_end().ends_with('/');
        let name = name_attr(attrs);
        if container.as_deref() == Some("declare-styleable") {
            if tag == "attr" {
                if let Some(n) = &name {
                    add.add("styleable", &format!("{styleable}_{}", r_name(n)), line);
                    if rx.format.is_match(attrs) && !n.contains(':') {
                        add.add("attr", &r_name(n), line);
                    }
                }
            }
            return;
        }
        if container.is_some()
            || (tag != "item" && !value_types.contains_key(tag))
            || name.is_none()
        {
            return;
        }
        let name = name.unwrap();
        let rtype = if tag == "item" {
            rx.item_type.captures(attrs).map(|c| c[1].to_string())
        } else {
            Some(value_types[tag].to_string())
        };
        if let Some(t) = rtype {
            add.add(&t, &r_name(&name), line);
        }
        if containers.contains(tag) && !self_closing {
            *container = Some(tag.to_string());
            *styleable = r_name(&name);
        }
    };

    for (index, raw_line) in text.split('\n').enumerate() {
        let line_no = (index + 1) as u32;
        let mut line = raw_line.to_string();
        if comment {
            if let Some(end) = line.find("-->") {
                line = line[end + 3..].to_string();
                comment = false;
            } else {
                continue;
            }
        }
        // Remove inline `<!-- ... -->`.
        line = rx.comment.replace_all(&line, "").to_string();
        if let Some(open) = line.find("<!--") {
            comment = true;
            line = line[..open].to_string();
        }
        for cap in rx.id.captures_iter(&line) {
            add.add("id", &r_name(&cap[1]), line_no);
        }
        if !values {
            continue;
        }
        if let Some((tag, mut attrs, pline)) = pending.take() {
            if let Some(end) = line.find('>') {
                attrs.push(' ');
                attrs.push_str(&line[..end]);
                finish(&tag, &attrs, pline, &mut container, &mut styleable, add);
                line = line[end + 1..].to_string();
            } else {
                attrs.push(' ');
                attrs.push_str(&line);
                pending = Some((tag, attrs, pline));
                continue;
            }
        }
        for cap in rx.tag.captures_iter(&line) {
            let closing = cap.get(1).is_some();
            let tag = cap[2].to_string();
            let attrs = cap[3].to_string();
            let has_gt = cap.get(4).is_some();
            if closing {
                if container.as_deref() == Some(tag.as_str()) {
                    container = None;
                }
                continue;
            }
            if has_gt {
                finish(&tag, &attrs, line_no, &mut container, &mut styleable, add);
            } else {
                pending = Some((tag, attrs, line_no));
            }
        }
    }
}

/// Resources one file under `res/` defines (port of `resourcesOf`).
pub fn resources_for_file(root: &Path, rel: &str) -> Vec<ResourceRecord> {
    let Some(norm) = normalize_rel(rel) else {
        return Vec::new();
    };
    let Some((dir, file)) = resource_path_match(norm) else {
        return Vec::new();
    };
    let rtype = dir.split('-').next().unwrap_or(dir);
    let mut collector = ResourceCollector {
        found: HashSet::new(),
        out: Vec::new(),
    };
    if file.ends_with(".xml") {
        let Ok(Some((bytes, _meta))) = read_regular_within(root, norm, MAX_SYMBOL_FILE_BYTES)
        else {
            return Vec::new();
        };
        if rtype != "values" {
            let stem = file.split('.').next().unwrap_or(file);
            collector.add(rtype, stem, 1);
        }
        if let Ok(text) = String::from_utf8(bytes) {
            xml_resources(&text, rtype == "values", &mut collector);
        }
    } else {
        // Reject symlinks/intermediate symlink directories even for non-XML resources.
        if !matches!(open_regular_within(root, norm, u64::MAX), Ok(Some(_))) {
            return Vec::new();
        }
        if rtype != "values" {
            let stem = file.split('.').next().unwrap_or(file);
            collector.add(rtype, stem, 1);
        }
    }
    collector
        .out
        .into_iter()
        .map(|r| ResourceRecord {
            rtype: r.rtype,
            name: r.name,
            path: norm.to_string(),
            line: r.line,
        })
        .collect()
}
// ── Compact indexed base: file table + flat arena + sorted indexes ───────────

/// One deduplicated source file. Path/package are stored exactly once per
/// `file_id`; every symbol references its file by id.
struct SymFile {
    path: String,
    package: String,
    size: u64,
    mtime_ns: u64,
    /// Number of entries appended for this file (entries are grouped per file).
    sym_count: u32,
}

struct ParsedSourceFile {
    path: String,
    package: Option<String>,
    size: u64,
    mtime_ns: u64,
    syms: Vec<RawSym>,
}

/// Fixed-size symbol descriptor. All variable-length strings live in
/// [`SymbolBase::arena`]; the entry is roughly 36 bytes versus several heap
/// `String` allocations per symbol in the old `SymbolRecord`.
struct SymEntry {
    file_id: u32,
    name_off: u32,
    container_off: u32,
    lower_off: u32,
    initials_off: u32,
    line: u32,
    name_len: u16,
    container_len: u16,
    initials_len: u16,
    column: u16,
    kind: u8,
}

/// One later-word posting for a type symbol (`fragment -> FeedFragment`).
struct TypeWordEntry {
    word_off: u32,
    sym_idx: u32,
    word_len: u16,
}

/// Compact, immutable symbol base. Built once per publish and shared across
/// `SymbolIndex` instances of the same git common directory via a process-wide
/// `Weak` cache. Queries borrow its arenas and never deep-clone records.
struct SymbolBase {
    files: Vec<SymFile>,
    arena: Vec<u8>,
    word_arena: Vec<u8>,
    entries: Vec<SymEntry>,
    /// Entry indices sorted by `lower` name (Tier 4 exact + Tier 3 prefix).
    by_lower: Vec<u32>,
    /// Entry indices sorted by `initials` (Tier 2 camelCase initials).
    by_initials: Vec<u32>,
    /// Later-word postings sorted by word (Tier 1 contains).
    type_words: Vec<TypeWordEntry>,
    /// Resources sorted by `(rtype, name, path, line)` for O(log N) lookup.
    resources: Vec<ResourceRecord>,
    languages: Vec<String>,
    built_at_ms: u64,
    head_oid: String,
    base_root: String,
    base_dirty: Vec<String>,
}

/// Truncate `s` to at most `max_bytes` on a valid UTF-8 character boundary.
fn truncate_utf8(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

fn arena_push(arena: &mut Vec<u8>, s: &str) -> (u32, u16) {
    let s = truncate_utf8(s, u16::MAX as usize);
    let off = arena.len() as u32;
    arena.extend_from_slice(s.as_bytes());
    (off, s.len() as u16)
}

fn arena_slice<'a>(arena: &'a [u8], off: u32, len: u16) -> &'a str {
    let start = off as usize;
    let end = start + len as usize;
    std::str::from_utf8(&arena[start..end]).expect("symbol arena is valid UTF-8")
}

fn entry_name<'a>(arena: &'a [u8], e: &SymEntry) -> &'a str {
    arena_slice(arena, e.name_off, e.name_len)
}
fn entry_lower<'a>(arena: &'a [u8], e: &SymEntry) -> &'a [u8] {
    // ASCII lower-casing is a byte-wise 1:1 mapping, so `lower` has the same
    // byte length as `name`.
    let start = e.lower_off as usize;
    let end = start + e.name_len as usize;
    &arena[start..end]
}
fn entry_initials<'a>(arena: &'a [u8], e: &SymEntry) -> &'a [u8] {
    let start = e.initials_off as usize;
    &arena[start..start + e.initials_len as usize]
}

impl SymbolBase {
    fn kind_of(&self, e: &SymEntry) -> SymbolKind {
        SymbolKind::from_u8(e.kind).unwrap_or(SymbolKind::Class)
    }

    fn name(&self, e: &SymEntry) -> &str {
        entry_name(&self.arena, e)
    }
    fn lower_bytes(&self, idx: u32) -> &[u8] {
        entry_lower(&self.arena, &self.entries[idx as usize])
    }
    fn initials_bytes(&self, idx: u32) -> &[u8] {
        entry_initials(&self.arena, &self.entries[idx as usize])
    }
    fn container(&self, e: &SymEntry) -> &str {
        arena_slice(&self.arena, e.container_off, e.container_len)
    }
    fn word(&self, w: &TypeWordEntry) -> &str {
        arena_slice(&self.word_arena, w.word_off, w.word_len)
    }
    fn file_path(&self, e: &SymEntry) -> &str {
        &self.files[e.file_id as usize].path
    }
    fn package(&self, e: &SymEntry) -> Option<&str> {
        let p = &self.files[e.file_id as usize].package;
        if p.is_empty() {
            None
        } else {
            Some(p.as_str())
        }
    }

    /// Sorted file table → O(log F) path lookup.
    fn file_id_for_path(&self, path: &str) -> Option<u32> {
        self.files
            .binary_search_by(|f| f.path.as_str().cmp(path))
            .ok()
            .map(|i| i as u32)
    }

    /// Materialize a bounded candidate view borrowing the arena.
    fn cand<'a>(&'a self, idx: u32, tier: u8, q: &str) -> Cand<'a> {
        let e = &self.entries[idx as usize];
        let kind = self.kind_of(e);
        let name = self.name(e);
        Cand {
            name,
            container: if e.container_len == 0 {
                None
            } else {
                Some(self.container(e))
            },
            path: &self.files[e.file_id as usize].path,
            package: self.package(e),
            line: e.line,
            column: e.column as u32,
            kind,
            is_type: kind.is_type(),
            tier,
            exact_case: u8::from(name.starts_with(q)),
        }
    }

    fn finalize_indexes(&mut self) {
        let n = self.entries.len() as u32;
        self.by_lower = (0..n).collect();
        let arena = &self.arena;
        let entries = &self.entries;
        self.by_lower.par_sort_unstable_by(|&a, &b| {
            entry_lower(arena, &entries[a as usize])
                .cmp(entry_lower(arena, &entries[b as usize]))
                .then(a.cmp(&b))
        });
        self.by_initials = (0..n).collect();
        self.by_initials.par_sort_unstable_by(|&a, &b| {
            entry_initials(arena, &entries[a as usize])
                .cmp(entry_initials(arena, &entries[b as usize]))
                .then(a.cmp(&b))
        });
        let word_arena = &self.word_arena;
        self.type_words.par_sort_unstable_by(|a, b| {
            arena_slice(word_arena, a.word_off, a.word_len)
                .cmp(arena_slice(word_arena, b.word_off, b.word_len))
                .then(a.sym_idx.cmp(&b.sym_idx))
        });
        self.resources.par_sort_unstable_by(|a, b| {
            a.rtype
                .cmp(&b.rtype)
                .then(a.name.cmp(&b.name))
                .then(a.path.cmp(&b.path))
                .then(a.line.cmp(&b.line))
        });
        // The arenas/indexes are immutable after build/load: drop doubling slack
        // so the steady-state footprint tracks the actual bytes.
        self.arena.shrink_to_fit();
        self.word_arena.shrink_to_fit();
        self.entries.shrink_to_fit();
        self.by_lower.shrink_to_fit();
        self.by_initials.shrink_to_fit();
        self.type_words.shrink_to_fit();
        self.resources.shrink_to_fit();
        for f in &mut self.files {
            f.path.shrink_to_fit();
            f.package.shrink_to_fit();
        }
        self.files.shrink_to_fit();
    }

    /// Build the compact base from parallel extraction output. `parsed` is
    /// sorted by path first so the file table is sorted and `file_id` groups a
    /// file's entries contiguously.
    fn from_extraction(
        mut parsed: Vec<ParsedSourceFile>,
        resources: Vec<ResourceRecord>,
        languages: Vec<String>,
        built_at_ms: u64,
        head_oid: String,
        base_root: String,
        base_dirty: Vec<String>,
    ) -> Self {
        parsed.sort_by(|a, b| a.path.cmp(&b.path));

        let mut files: Vec<SymFile> = Vec::with_capacity(parsed.len());
        let mut arena: Vec<u8> = Vec::new();
        let mut word_arena: Vec<u8> = Vec::new();
        let mut entries: Vec<SymEntry> = Vec::new();
        let mut type_words: Vec<TypeWordEntry> = Vec::new();

        for pf in parsed {
            let file_id = files.len() as u32;
            let mut sym_count = 0u32;
            for s in pf.syms {
                let name = truncate_utf8(s.name.as_str(), u16::MAX as usize);
                let lower = name.to_ascii_lowercase();
                let initials = initials_of(name);

                let (name_off, name_len) = arena_push(&mut arena, name);
                let (container_off, container_len) = match s.container.as_deref() {
                    Some(c) => arena_push(&mut arena, c),
                    None => (0, 0),
                };
                let (lower_off, _) = arena_push(&mut arena, &lower);
                let (initials_off, initials_len) = arena_push(&mut arena, &initials);

                let kind = s.kind;
                let sym_idx = entries.len() as u32;
                entries.push(SymEntry {
                    file_id,
                    name_off,
                    container_off,
                    lower_off,
                    initials_off,
                    line: s.line,
                    name_len,
                    container_len,
                    initials_len,
                    column: s.column.min(u16::MAX as u32) as u16,
                    kind: kind.to_u8(),
                });
                sym_count += 1;

                if kind.is_type() {
                    for word in later_words(name) {
                        let (word_off, word_len) = arena_push(&mut word_arena, &word);
                        type_words.push(TypeWordEntry {
                            word_off,
                            sym_idx,
                            word_len,
                        });
                    }
                }
            }
            files.push(SymFile {
                path: pf.path,
                package: pf.package.unwrap_or_default(),
                size: pf.size,
                mtime_ns: pf.mtime_ns,
                sym_count,
            });
        }

        let mut base = SymbolBase {
            files,
            arena,
            word_arena,
            entries,
            by_lower: Vec::new(),
            by_initials: Vec::new(),
            type_words,
            resources,
            languages,
            built_at_ms,
            head_oid,
            base_root,
            base_dirty,
        };
        base.finalize_indexes();
        base
    }
}

/// Borrowed candidate view used only while ranking one query.
struct Cand<'a> {
    name: &'a str,
    container: Option<&'a str>,
    path: &'a str,
    package: Option<&'a str>,
    line: u32,
    column: u32,
    kind: SymbolKind,
    is_type: bool,
    tier: u8,
    exact_case: u8,
}

fn overlay_cand<'a>(r: &'a SymbolRecord, tier: u8, q: &str) -> Cand<'a> {
    Cand {
        name: &r.name,
        container: r.container.as_deref(),
        path: &r.path,
        package: r.package.as_deref(),
        line: r.line,
        column: r.column,
        kind: r.kind,
        is_type: r.is_type,
        tier,
        exact_case: u8::from(r.name.starts_with(q)),
    }
}

#[derive(Default)]
struct FileDelta {
    symbols: Vec<SymbolRecord>,
    resources: Vec<ResourceRecord>,
    present: bool,
    size: u64,
    mtime_ns: u64,
}

enum SymbolLoadError {
    Io(io::Error),
    Corrupt(String),
}

impl std::fmt::Display for SymbolLoadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SymbolLoadError::Io(e) => write!(f, "io error: {e}"),
            SymbolLoadError::Corrupt(m) => write!(f, "corrupt symbols index: {m}"),
        }
    }
}

struct SymbolState {
    base: Option<Arc<SymbolBase>>,
    active_path: PathBuf,
    overlay: HashMap<String, FileDelta>,
    shared_base: bool,
}

type FailedSymbolLoadStamp = (Option<(u64, u64)>, Option<(u64, u64)>, Option<String>, u64);

fn file_stamp(path: &Path) -> Option<(u64, u64)> {
    let md = fs::metadata(path).ok()?;
    Some((md.len(), metadata_mtime_ns(&md)))
}

pub struct SymbolIndex {
    root: PathBuf,
    wt_dir: PathBuf,
    wt_path: PathBuf,
    shared_dir: Option<PathBuf>,
    shared_path: Option<PathBuf>,
    /// Consolidated base + overlay state so readers never observe a newly
    /// installed base paired with an unbuilt or stale overlay.
    state: RwLock<SymbolState>,
    git: RwLock<crate::trigram::GitInfo>,
    /// Serializes cold `load_if_exists` attempts so concurrent RPCs never
    /// decompress and diff `symbols.sidx` in parallel.
    load_lock: Mutex<()>,
    /// Remembers `(wt_stamp, shared_stamp, head_oid, index_mtime_ns)` of a
    /// failed `load_if_exists` so `index_status` polls do not repeatedly
    /// decompress a diverged segment before a rebuild replaces it.
    last_failed_load: Mutex<Option<FailedSymbolLoadStamp>>,
    diverged: AtomicBool,
}

// ── In-process shared-base cache ────────────────────────────────────────────
//
// Keyed by `(canonical_path, dev, ino, len, mtime_ns)`. A `Weak` value means
// the cache never owns the base: once every workspace drops its `Arc`, the
// memory is freed immediately.

type SymbolCacheKey = (PathBuf, u64, u64, u64, u64);

static SHARED_SYMBOL_BASES: OnceLock<Mutex<HashMap<SymbolCacheKey, Weak<SymbolBase>>>> =
    OnceLock::new();

/// Load a shared `symbols.sidx`, reusing a live in-process `Arc` when the
/// file identity matches.
fn load_shared_symbol_base(path: &Path) -> Result<Arc<SymbolBase>, SymbolLoadError> {
    let key = file_identity_key(path).ok_or_else(|| {
        SymbolLoadError::Io(io::Error::new(
            io::ErrorKind::NotFound,
            format!("stat symbols index {}", path.display()),
        ))
    })?;
    let cache = SHARED_SYMBOL_BASES.get_or_init(|| Mutex::new(HashMap::new()));
    {
        let mut map = cache.lock().unwrap();
        if let Some(weak) = map.get(&key) {
            if let Some(arc) = weak.upgrade() {
                return Ok(arc);
            }
        }
        // Drop dead entries so the map cannot grow with stale worktrees.
        map.retain(|_, weak| weak.strong_count() > 0);
    }
    let base = SymbolBase::load(path)?;
    let arc = Arc::new(base);
    cache.lock().unwrap().insert(key, Arc::downgrade(&arc));
    Ok(arc)
}

pub fn symbol_dirs(
    root: &Path,
    state_dir: &Path,
) -> (PathBuf, PathBuf, Option<PathBuf>, Option<PathBuf>) {
    let canonical_root =
        fs::canonicalize(root).unwrap_or_else(|_| crate::paths::absolute_normalize(root));
    let wt_dir = state_dir.join(SYMBOL_INDEX_SUBDIR).join(format!(
        "wt-{}",
        hash16_hex(canonical_root.to_string_lossy().as_bytes())
    ));
    let wt_path = wt_dir.join(SYMBOL_INDEX_FILE);
    let git = detect_git_info(root);
    let (shared_dir, shared_path) = match git.common_dir.as_deref() {
        Some(c) if !c.is_empty() => {
            let d = state_dir
                .join(SYMBOL_INDEX_SUBDIR)
                .join(format!("git-{}", hash16_hex(c.as_bytes())));
            (Some(d.clone()), Some(d.join(SYMBOL_INDEX_FILE)))
        }
        _ => (None, None),
    };
    (wt_dir, wt_path, shared_dir, shared_path)
}

fn parse_file_delta(root: &Path, norm: &str) -> FileDelta {
    let mut delta = FileDelta::default();
    let is_res = resource_path_match(norm).is_some();
    let is_src = is_source_file(norm);
    if !is_src && !is_res {
        // Still record presence accurately if it's a regular file (for status counts).
        if let Ok(Some((_f, md))) = open_regular_within(root, norm, u64::MAX) {
            delta.present = true;
            delta.size = md.len();
            delta.mtime_ns = metadata_mtime_ns(&md);
        }
        return delta;
    }
    // Non-XML resources (e.g. PNG drawables) may exceed MAX_SYMBOL_FILE_BYTES.
    if !is_src && is_res && !norm.ends_with(".xml") {
        if let Ok(Some((_f, md))) = open_regular_within(root, norm, u64::MAX) {
            delta.present = true;
            delta.size = md.len();
            delta.mtime_ns = metadata_mtime_ns(&md);
            delta.resources = resources_for_file(root, norm);
        }
        return delta;
    }

    if let Ok(Some((bytes, md))) = read_regular_within(root, norm, MAX_SYMBOL_FILE_BYTES) {
        delta.present = true;
        delta.size = md.len();
        delta.mtime_ns = metadata_mtime_ns(&md);
        let is_binary = memchr::memchr(0, &bytes[..bytes.len().min(8192)]).is_some();
        if !is_binary {
            if is_src {
                if let Some((pkg, syms)) = parse_source(norm, &bytes) {
                    let path_arc: Arc<str> = Arc::from(norm);
                    let pkg_arc: Option<Arc<str>> =
                        (!pkg.is_empty()).then(|| Arc::from(pkg.as_str()));
                    for s in syms {
                        let lower = s.name.to_ascii_lowercase();
                        let initials = initials_of(&s.name);
                        let later = if s.kind.is_type() {
                            later_words(&s.name)
                        } else {
                            Vec::new()
                        };
                        delta.symbols.push(SymbolRecord {
                            name: s.name,
                            kind: s.kind,
                            container: s.container,
                            path: Arc::clone(&path_arc),
                            line: s.line,
                            column: s.column,
                            package: pkg_arc.clone(),
                            lower,
                            initials,
                            later,
                            is_type: s.kind.is_type(),
                        });
                    }
                }
            }
            if is_res {
                delta.resources = resources_for_file(root, norm);
            }
        }
    }
    delta
}

/// Build an overlay map outside any state lock so it can be published
/// atomically with `base`.
fn build_overlay_for_paths(root: &Path, rel_paths: &[String]) -> HashMap<String, FileDelta> {
    build_overlay_for_paths_with_table(root, rel_paths, None)
}

fn build_overlay_for_paths_with_table(
    root: &Path,
    rel_paths: &[String],
    table: Option<&PathTable>,
) -> HashMap<String, FileDelta> {
    let mut normalized: Vec<String> = rel_paths
        .iter()
        .filter_map(|p| {
            let cleaned = p.replace('\\', "/");
            normalize_rel(&cleaned).map(str::to_string)
        })
        .collect();
    normalized.sort_unstable();
    normalized.dedup();

    normalized
        .par_iter()
        .map(|rel| {
            let allowed = table.is_none_or(|t| t.contains_file(rel));
            let delta = if allowed {
                parse_file_delta(root, rel)
            } else {
                FileDelta::default()
            };
            (rel.clone(), delta)
        })
        .collect()
}

/// Stat-check source files (and resource paths) recorded in `base` for non-git
/// reload reconciliation.
fn stat_dirty_against_symbol_base(root: &Path, base: &SymbolBase) -> Vec<String> {
    let mut dirty: Vec<String> = base
        .files
        .par_iter()
        .filter_map(|f| match open_regular_within(root, &f.path, u64::MAX) {
            Ok(Some((_file, md))) => {
                if md.len() != f.size || metadata_mtime_ns(&md) != f.mtime_ns {
                    Some(f.path.clone())
                } else {
                    None
                }
            }
            _ => Some(f.path.clone()),
        })
        .collect();

    // Also reconcile resource paths stored in `base.resources` (usually small).
    let mut res_paths: Vec<&str> = base.resources.iter().map(|r| r.path.as_str()).collect();
    res_paths.sort_unstable();
    res_paths.dedup();
    for rp in res_paths {
        if base.file_id_for_path(rp).is_none() {
            dirty.push(rp.to_string());
        }
    }
    dirty
}

impl SymbolIndex {
    pub fn new(root: &Path, state_dir: &Path) -> Self {
        let (wt_dir, wt_path, shared_dir, shared_path) = symbol_dirs(root, state_dir);
        let git = detect_git_info(root);
        let initial_path = if wt_path.exists() {
            wt_path.clone()
        } else if let Some(sp) = shared_path.as_ref().filter(|p| p.exists()) {
            sp.clone()
        } else {
            wt_path.clone()
        };
        Self {
            root: root.to_path_buf(),
            wt_dir,
            wt_path,
            shared_dir,
            shared_path,
            state: RwLock::new(SymbolState {
                base: None,
                active_path: initial_path,
                overlay: HashMap::new(),
                shared_base: false,
            }),
            git: RwLock::new(git),
            load_lock: Mutex::new(()),
            last_failed_load: Mutex::new(None),
            diverged: AtomicBool::new(false),
        }
    }

    pub fn is_ready(&self) -> bool {
        self.state.read().unwrap().base.is_some()
    }

    pub fn is_shared_base(&self) -> bool {
        self.state.read().unwrap().shared_base
    }

    pub fn active_path(&self) -> PathBuf {
        self.state.read().unwrap().active_path.clone()
    }

    pub fn symbol_bytes(&self) -> u64 {
        let active = self.state.read().unwrap().active_path.clone();
        if let Ok(m) = fs::metadata(&active) {
            return m.len();
        }
        if let Ok(m) = fs::metadata(&self.wt_path) {
            return m.len();
        }
        if let Some(sp) = &self.shared_path {
            if let Ok(m) = fs::metadata(sp) {
                return m.len();
            }
        }
        0
    }

    /// Snapshot of relative paths currently in the symbol overlay.
    pub fn overlay_paths(&self) -> Vec<String> {
        self.state.read().unwrap().overlay.keys().cloned().collect()
    }

    /// Base commit OID of the mounted symbol base, if any.
    pub fn base_head_oid(&self) -> Option<String> {
        let st = self.state.read().unwrap();
        let base = st.base.as_ref()?;
        (!base.head_oid.is_empty()).then(|| base.head_oid.clone())
    }

    /// Dirty paths recorded when the mounted symbol base was built.
    pub fn base_dirty_paths(&self) -> Vec<String> {
        self.state
            .read()
            .unwrap()
            .base
            .as_ref()
            .map(|b| b.base_dirty.clone())
            .unwrap_or_default()
    }

    fn build_target(&self) -> (PathBuf, PathBuf, bool) {
        if self.diverged.load(Ordering::SeqCst) {
            return (self.wt_dir.clone(), self.wt_path.clone(), false);
        }
        let git = self.git.read().unwrap().clone();
        let linked = match (&git.git_dir, &git.common_dir) {
            (Some(gd), Some(cd)) => gd != cd,
            _ => false,
        };
        if let (Some(dir), Some(path)) = (&self.shared_dir, &self.shared_path) {
            // The main/common checkout owns the shared base; a linked worktree
            // only builds shared when none exists yet (bootstrap).
            if !linked || !path.exists() {
                return (dir.clone(), path.clone(), true);
            }
        }
        (self.wt_dir.clone(), self.wt_path.clone(), false)
    }

    /// Load an existing `symbols.sidx` (wt first, then shared), reconciling
    /// any diffs into an overlay BEFORE publishing `base`. Only removes on-disk
    /// files on actual format/checksum corruption (never on transient I/O).
    pub fn load_if_exists(&self) -> bool {
        if self.state.read().unwrap().base.is_some() {
            return true;
        }
        let _load_guard = self.load_lock.lock().unwrap();
        if self.state.read().unwrap().base.is_some() {
            return true;
        }

        let current = detect_git_info(&self.root);
        let load_stamp: FailedSymbolLoadStamp = (
            file_stamp(&self.wt_path),
            self.shared_path.as_deref().and_then(file_stamp),
            current.head_oid.clone(),
            current.index_mtime_ns,
        );
        if load_stamp.0.is_none() && load_stamp.1.is_none() {
            return false;
        }
        if self.last_failed_load.lock().unwrap().as_ref() == Some(&load_stamp) {
            return false;
        }

        let mut wt_was_stale = false;
        if self.wt_path.exists() {
            match SymbolBase::load(&self.wt_path) {
                Ok(base) => {
                    *self.git.write().unwrap() = current.clone();
                    let reconciled = if current.git_dir.is_some() {
                        let base_oid = (!base.head_oid.is_empty()).then(|| base.head_oid.clone());
                        if base_oid.is_none() && current.head_oid.is_some() {
                            None
                        } else {
                            compute_shared_diff(&self.root, base_oid.as_deref(), &base.base_dirty)
                        }
                    } else {
                        Some(stat_dirty_against_symbol_base(&self.root, &base))
                    };
                    if let Some(diffs) = reconciled {
                        let overlay = if diffs.is_empty() {
                            HashMap::new()
                        } else {
                            build_overlay_for_paths(&self.root, &diffs)
                        };
                        let mut st = self.state.write().unwrap();
                        if st.base.is_some() {
                            return true;
                        }
                        st.base = Some(Arc::new(base));
                        st.active_path = self.wt_path.clone();
                        st.overlay = overlay;
                        st.shared_base = false;
                        *self.last_failed_load.lock().unwrap() = None;
                        return true;
                    }
                    // Private `wt-*` base diverged past SHARED_MOUNT_LIMIT:
                    // fall through to try `shared_path` before forcing a rebuild.
                    wt_was_stale = true;
                }
                Err(SymbolLoadError::Corrupt(_)) => {
                    let _ = fs::remove_file(&self.wt_path);
                }
                Err(SymbolLoadError::Io(_)) => {
                    *self.last_failed_load.lock().unwrap() = Some(load_stamp);
                    return false;
                }
            }
        }

        let Some(shared_path) = self.shared_path.clone().filter(|p| p.exists()) else {
            *self.last_failed_load.lock().unwrap() = Some(load_stamp);
            return false;
        };
        let base = match load_shared_symbol_base(&shared_path) {
            Ok(b) => b,
            Err(SymbolLoadError::Corrupt(_)) => {
                let _ = fs::remove_file(&shared_path);
                *self.last_failed_load.lock().unwrap() = Some(load_stamp);
                return false;
            }
            Err(SymbolLoadError::Io(_)) => {
                *self.last_failed_load.lock().unwrap() = Some(load_stamp);
                return false;
            }
        };
        *self.git.write().unwrap() = current.clone();

        // Canonicalize both roots so a symlinked checkout alias (e.g.
        // `/home/<user>` -> `/data00/home/<user>`) compares equal.
        let base_canon = fs::canonicalize(Path::new(&base.base_root))
            .unwrap_or_else(|_| PathBuf::from(&base.base_root));
        let root_canon = fs::canonicalize(&self.root)
            .unwrap_or_else(|_| crate::paths::absolute_normalize(&self.root));
        let root_differs = !base.base_root.is_empty() && base_canon != root_canon;
        let base_oid = (!base.head_oid.is_empty()).then(|| base.head_oid.clone());
        let head_differs = match (&base_oid, &current.head_oid) {
            (Some(b), Some(c)) => b != c,
            (None, None) => false,
            _ => true,
        };

        // Cannot safely diff from an unborn HEAD base to a real commit.
        if base_oid.is_none() && current.head_oid.is_some() {
            if root_differs {
                self.diverged.store(true, Ordering::SeqCst);
            }
            *self.last_failed_load.lock().unwrap() = Some(load_stamp);
            return false;
        }

        let is_overlay_mount = root_differs || head_differs;

        // Reconcile BOTH owner reload (edits/reverts while exited/evicted) AND
        // cross-root/cross-commit mounts BEFORE installing `base`.
        match compute_shared_diff(&self.root, base_oid.as_deref(), &base.base_dirty) {
            Some(diffs) if diffs.len() <= SHARED_MOUNT_LIMIT => {
                let overlay = if diffs.is_empty() {
                    HashMap::new()
                } else {
                    build_overlay_for_paths(&self.root, &diffs)
                };
                let mut st = self.state.write().unwrap();
                if st.base.is_some() {
                    return true;
                }
                st.base = Some(base);
                st.active_path = shared_path;
                st.overlay = overlay;
                st.shared_base = is_overlay_mount;
                let active_path = st.active_path.clone();
                drop(st);
                *self.last_failed_load.lock().unwrap() = None;
                if wt_was_stale && self.wt_path != active_path {
                    let _ = fs::remove_file(&self.wt_path);
                }
                true
            }
            _ => {
                if is_overlay_mount {
                    self.diverged.store(true, Ordering::SeqCst);
                }
                *self.last_failed_load.lock().unwrap() = Some(load_stamp);
                false
            }
        }
    }

    /// Re-diff any mounted git symbol base (primary checkout or linked worktree)
    /// against the current working tree and swap in a fresh overlay without
    /// rewriting `symbols.sidx`. Respects `table` so newly ignored files are
    /// tombstoned instead of re-indexed. Returns `false` if not ready, not a
    /// git repo, or diverged past [`SHARED_MOUNT_LIMIT`].
    pub fn refresh_git_overlay(&self, table: &PathTable) -> bool {
        let (base_arc, is_shared) = {
            let st = self.state.read().unwrap();
            match st.base.as_ref() {
                Some(b) => (Arc::clone(b), st.shared_base),
                None => return false,
            }
        };
        let current = detect_git_info(&self.root);
        *self.git.write().unwrap() = current.clone();
        if current.git_dir.is_none() {
            return false;
        }
        let base_oid = (!base_arc.head_oid.is_empty()).then(|| base_arc.head_oid.clone());
        if base_oid.is_none() && current.head_oid.is_some() {
            if is_shared {
                self.diverged.store(true, Ordering::SeqCst);
            }
            return false;
        }
        match compute_shared_diff(&self.root, base_oid.as_deref(), &base_arc.base_dirty) {
            Some(diffs) if diffs.len() <= SHARED_MOUNT_LIMIT => {
                let overlay = if diffs.is_empty() {
                    HashMap::new()
                } else {
                    build_overlay_for_paths_with_table(&self.root, &diffs, Some(table))
                };
                let mut st = self.state.write().unwrap();
                if st
                    .base
                    .as_ref()
                    .is_some_and(|cur| Arc::ptr_eq(cur, &base_arc))
                {
                    st.overlay = overlay;
                    return true;
                }
                false
            }
            _ => {
                if is_shared {
                    self.diverged.store(true, Ordering::SeqCst);
                }
                false
            }
        }
    }

    /// Re-diff a mounted shared symbol base against the current working tree
    /// and swap in a fresh overlay without writing a duplicate private `wt-*`
    /// file. Returns `false` if not a shared base or if diverged past
    /// [`SHARED_MOUNT_LIMIT`].
    pub fn refresh_shared_overlay(&self) -> bool {
        let base_arc = {
            let st = self.state.read().unwrap();
            if !st.shared_base {
                return false;
            }
            match st.base.as_ref() {
                Some(b) => Arc::clone(b),
                None => return false,
            }
        };
        let current = detect_git_info(&self.root);
        *self.git.write().unwrap() = current.clone();
        let base_oid = (!base_arc.head_oid.is_empty()).then(|| base_arc.head_oid.clone());
        if base_oid.is_none() && current.head_oid.is_some() {
            self.diverged.store(true, Ordering::SeqCst);
            return false;
        }
        match compute_shared_diff(&self.root, base_oid.as_deref(), &base_arc.base_dirty) {
            Some(diffs) if diffs.len() <= SHARED_MOUNT_LIMIT => {
                let overlay = if diffs.is_empty() {
                    HashMap::new()
                } else {
                    build_overlay_for_paths(&self.root, &diffs)
                };
                let mut st = self.state.write().unwrap();
                if st
                    .base
                    .as_ref()
                    .is_some_and(|cur| Arc::ptr_eq(cur, &base_arc))
                {
                    st.overlay = overlay;
                    return true;
                }
                false
            }
            _ => {
                self.diverged.store(true, Ordering::SeqCst);
                false
            }
        }
    }

    /// Reconcile modified, added, and deleted source/resource files in small
    /// non-git workspaces against `overlay` (when present) or `base.files`.
    pub fn reconcile_small_stat_with_table(&self, table: &PathTable) -> usize {
        let (base_arc, overlay_meta) = {
            let st = self.state.read().unwrap();
            let Some(b) = st.base.as_ref() else {
                return 0;
            };
            let om: HashMap<String, (bool, u64, u64)> = st
                .overlay
                .iter()
                .map(|(k, v)| (k.clone(), (v.present, v.size, v.mtime_ns)))
                .collect();
            (Arc::clone(b), om)
        };

        let mut dirty: Vec<String> = (0..table.file_count())
            .into_par_iter()
            .filter_map(|i| {
                let rel = table.file_path(i);
                let is_src = is_source_file(rel);
                let is_res = resource_path_match(rel).is_some();
                if !is_src && !is_res {
                    return None;
                }
                let expected = if let Some(&(present, sz, mt)) = overlay_meta.get(rel) {
                    if present {
                        Some((sz, mt))
                    } else {
                        None
                    }
                } else if let Some(fid) = base_arc.file_id_for_path(rel) {
                    let f = &base_arc.files[fid as usize];
                    Some((f.size, f.mtime_ns))
                } else {
                    None
                };
                match open_regular_within(&self.root, rel, u64::MAX) {
                    Ok(Some((_f, md))) => match expected {
                        Some((sz, mt)) if md.len() == sz && metadata_mtime_ns(&md) == mt => None,
                        _ => Some(rel.to_string()),
                    },
                    _ => Some(rel.to_string()),
                }
            })
            .collect();

        // Detect deleted source files from base or overlay.
        for f in &base_arc.files {
            if !table.contains_file(&f.path) {
                let still_present = overlay_meta
                    .get(&f.path)
                    .map(|(p, _, _)| *p)
                    .unwrap_or(true);
                if still_present {
                    dirty.push(f.path.clone());
                }
            }
        }
        for (rel, &(present, _, _)) in &overlay_meta {
            if present && !table.contains_file(rel) {
                dirty.push(rel.clone());
            }
        }
        for r in &base_arc.resources {
            if !table.contains_file(&r.path) {
                let still_present = overlay_meta
                    .get(&r.path)
                    .map(|(p, _, _)| *p)
                    .unwrap_or(true);
                if still_present {
                    dirty.push(r.path.clone());
                }
            }
        }

        if dirty.is_empty() {
            0
        } else {
            dirty.sort_unstable();
            dirty.dedup();
            self.apply_dirty_files(&self.root, &dirty)
        }
    }

    /// Build (or load) the symbol index for the given path table.
    pub fn ensure_built(&self, table: &PathTable) -> Result<SymbolStatus, String> {
        if self.is_ready() {
            return Ok(self.status());
        }
        if self.load_if_exists() {
            if self.git.read().unwrap().git_dir.is_none() {
                self.reconcile_small_stat_with_table(table);
            }
            return Ok(self.status());
        }
        self.build(table)
    }

    /// Force rebuild (resets divergence latch).
    pub fn rebuild(&self, table: &PathTable) -> Result<SymbolStatus, String> {
        self.diverged.store(false, Ordering::SeqCst);
        self.build(table)
    }

    /// Rebuild after a rescan fallback without clearing `diverged`, so a
    /// diverged linked worktree publishes to its private `wt-*` path.
    pub fn rebuild_for_rescan(&self, table: &PathTable) -> Result<SymbolStatus, String> {
        self.build(table)
    }

    fn build(&self, table: &PathTable) -> Result<SymbolStatus, String> {
        let git = detect_git_info(&self.root);
        *self.git.write().unwrap() = git.clone();
        let (mut target_dir, mut target_path, mut target_shared) = self.build_target();

        // When publishing a shared base, require a real commit OID and an exact
        // dirty-path list within SHARED_MOUNT_LIMIT; otherwise fall back to the
        // private `wt-*` segment instead of writing `base_dirty = []`.
        let base_dirty = if target_shared {
            match (git.head_oid.as_ref(), git_status_paths(&self.root)) {
                (Some(_), Some(paths)) if paths.len() <= SHARED_MOUNT_LIMIT => paths,
                _ => {
                    target_dir = self.wt_dir.clone();
                    target_path = self.wt_path.clone();
                    target_shared = false;
                    Vec::new()
                }
            }
        } else if git.common_dir.is_some() {
            git_status_paths(&self.root)
                .filter(|paths| paths.len() <= SHARED_MOUNT_LIMIT)
                .unwrap_or_default()
        } else {
            Vec::new()
        };

        // Gather supported source + resource files.
        let mut source_files: Vec<String> = Vec::new();
        let mut resource_files: Vec<String> = Vec::new();
        for i in 0..table.file_count() {
            let rel = table.file_path(i);
            if is_source_file(rel) {
                source_files.push(rel.to_string());
            }
            if resource_path_match(rel).is_some() {
                resource_files.push(rel.to_string());
            }
        }

        // Parallel AST extraction with one Parser per rayon thread.
        let root = self.root.clone();
        let parsed: Vec<ParsedSourceFile> = source_files
            .par_iter()
            .map_init(
                || Parser::new(),
                |parser, rel| {
                    let Ok(Some((bytes, md))) =
                        read_regular_within(&root, rel, MAX_SYMBOL_FILE_BYTES)
                    else {
                        return ParsedSourceFile {
                            path: rel.clone(),
                            package: None,
                            size: 0,
                            mtime_ns: 0,
                            syms: Vec::new(),
                        };
                    };
                    let size = md.len();
                    let mtime_ns = metadata_mtime_ns(&md);
                    if memchr::memchr(0, &bytes[..bytes.len().min(8192)]).is_some() {
                        return ParsedSourceFile {
                            path: rel.clone(),
                            package: None,
                            size,
                            mtime_ns,
                            syms: Vec::new(),
                        };
                    }
                    let Some(lang) = language_of(rel) else {
                        return ParsedSourceFile {
                            path: rel.clone(),
                            package: None,
                            size,
                            mtime_ns,
                            syms: Vec::new(),
                        };
                    };
                    if apply_language(parser, lang).is_err() {
                        return ParsedSourceFile {
                            path: rel.clone(),
                            package: None,
                            size,
                            mtime_ns,
                            syms: Vec::new(),
                        };
                    }
                    set_timeout(parser);
                    let Some(tree) = parser.parse(&bytes, None) else {
                        return ParsedSourceFile {
                            path: rel.clone(),
                            package: None,
                            size,
                            mtime_ns,
                            syms: Vec::new(),
                        };
                    };
                    let (pkg, syms) = match lang {
                        Lang::Kotlin => extract_kotlin(tree.root_node(), &bytes),
                        Lang::Java => extract_java(tree.root_node(), &bytes),
                        Lang::TypeScript | Lang::Tsx | Lang::JavaScript => {
                            extract_ts(tree.root_node(), &bytes)
                        }
                        Lang::Rust => extract_rust(tree.root_node(), &bytes),
                        Lang::Python => extract_python(tree.root_node(), &bytes),
                        Lang::Go => extract_go(tree.root_node(), &bytes),
                    };
                    drop(tree);
                    ParsedSourceFile {
                        path: rel.clone(),
                        package: Some(pkg),
                        size,
                        mtime_ns,
                        syms,
                    }
                },
            )
            .collect();

        let mut languages: HashSet<String> = HashSet::new();
        for pf in &parsed {
            if let Some(lang) = language_of(&pf.path) {
                languages.insert(language_name(lang).to_string());
            }
        }

        // Parallel Android resource extraction.
        let resources: Vec<ResourceRecord> = resource_files
            .par_iter()
            .flat_map(|rel| resources_for_file(&self.root, rel))
            .collect();

        let base_root = fs::canonicalize(&self.root)
            .unwrap_or_else(|_| crate::paths::absolute_normalize(&self.root));
        let base = SymbolBase::from_extraction(
            parsed,
            resources,
            languages.into_iter().collect(),
            crate::paths::now_ms(),
            git.head_oid.clone().unwrap_or_default(),
            base_root.to_string_lossy().to_string(),
            base_dirty,
        );

        // Persist atomically; unlink `.tmp` on any failure.
        fs::create_dir_all(&target_dir).map_err(|e| format!("create symbol dir: {e}"))?;
        let gen = SIDX_GEN.fetch_add(1, Ordering::Relaxed);
        let tmp = target_dir.join(format!("symbols.sidx.{}.{gen}.tmp", std::process::id()));
        let mut tmp_guard = TempFileGuard::new(tmp.clone());
        let blob = base.serialize();
        {
            let mut f = OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .open(&tmp)
                .map_err(|e| format!("open symbols tmp: {e}"))?;
            f.write_all(&blob)
                .map_err(|e| format!("write symbols: {e}"))?;
            f.sync_all().map_err(|e| format!("sync symbols: {e}"))?;
        }
        fs::rename(&tmp, &target_path).map_err(|e| format!("rename symbols: {e}"))?;
        tmp_guard.disarm();
        if let Ok(d) = File::open(&target_dir) {
            let _ = d.sync_all();
        }

        // A freshly built base is this root's own content; the `shared_base`
        // flag means a cross-root overlay mount only (mirrors trigram).
        let arc = Arc::new(base);
        if target_shared {
            if let Some(key) = file_identity_key(&target_path) {
                SHARED_SYMBOL_BASES
                    .get_or_init(|| Mutex::new(HashMap::new()))
                    .lock()
                    .unwrap()
                    .insert(key, Arc::downgrade(&arc));
            }
        }
        let remove_stale_wt = target_shared && self.wt_path != target_path;
        {
            let mut st = self.state.write().unwrap();
            st.base = Some(arc);
            st.active_path = target_path;
            st.overlay.clear();
            st.shared_base = false;
        }
        if remove_stale_wt {
            let _ = fs::remove_file(&self.wt_path);
        }
        *self.last_failed_load.lock().unwrap() = None;
        self.diverged.store(false, Ordering::SeqCst);
        let status = self.status();
        // Return the large temporary AST/parse arenas to the OS.
        crate::trigram::release_allocator_memory();
        Ok(status)
    }

    /// Re-parse only modified/added/deleted files into the overlay.
    pub fn apply_dirty_files(&self, root: &Path, rel_paths: &[String]) -> usize {
        let mut updates: Vec<(String, FileDelta)> = Vec::with_capacity(rel_paths.len());
        for raw in rel_paths {
            let cleaned = raw.replace('\\', "/");
            let Some(norm) = normalize_rel(&cleaned) else {
                continue;
            };
            let delta = parse_file_delta(root, norm);
            updates.push((norm.to_string(), delta));
        }
        let changed = updates.len();
        if changed > 0 {
            let mut st = self.state.write().unwrap();
            for (rel, delta) in updates {
                st.overlay.insert(rel, delta);
            }
        }
        changed
    }

    // ── Queries ──────────────────────────────────────────────────────────────

    /// 4-tier ranking search backed by the sorted indexes.
    pub fn search(&self, query: &str, types_only: bool, limit: usize) -> Vec<SymbolItem> {
        let q = query.trim();
        if q.is_empty() || limit == 0 {
            return Vec::new();
        }
        let ql = q.to_ascii_lowercase();
        let qb = ql.as_bytes();
        let st = self.state.read().unwrap();
        let Some(base) = st.base.as_deref() else {
            return Vec::new();
        };
        let overlay = &st.overlay;

        let mut cands: Vec<Cand<'_>> = Vec::new();

        // Tier 4: exact `lower == ql`.
        let exact_lo = base.by_lower.partition_point(|&i| base.lower_bytes(i) < qb);
        let exact_hi = base
            .by_lower
            .partition_point(|&i| base.lower_bytes(i) <= qb);
        let mut scanned = 0usize;
        for &idx in &base.by_lower[exact_lo..exact_hi] {
            let e = &base.entries[idx as usize];
            if types_only && !base.kind_of(e).is_type() {
                continue;
            }
            if overlay.contains_key(base.file_path(e)) {
                continue;
            }
            cands.push(base.cand(idx, 4, q));
            scanned += 1;
            if scanned >= CANDIDATE_ROWS {
                break;
            }
        }

        // Tier 3: `lower` prefix strictly longer than `ql`; the exact block was
        // already captured as tier 4, so start at `exact_hi`.
        let prefix_hi = base.by_lower.partition_point(|&i| {
            let l = base.lower_bytes(i);
            l < qb || l.starts_with(qb)
        });
        scanned = 0;
        for &idx in &base.by_lower[exact_hi..prefix_hi] {
            let e = &base.entries[idx as usize];
            if types_only && !base.kind_of(e).is_type() {
                continue;
            }
            if overlay.contains_key(base.file_path(e)) {
                continue;
            }
            cands.push(base.cand(idx, 3, q));
            scanned += 1;
            if scanned >= CANDIDATE_ROWS {
                break;
            }
        }

        // Tier 2: camelCase initials. Only for `[a-z0-9$]+` queries > 1 char.
        let initials_query = ql.len() > 1
            && ql
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'$');
        if initials_query {
            let i_lo = base
                .by_initials
                .partition_point(|&i| base.initials_bytes(i) < qb);
            let i_hi = base.by_initials.partition_point(|&i| {
                let s = base.initials_bytes(i);
                s < qb || s.starts_with(qb)
            });
            scanned = 0;
            for &idx in &base.by_initials[i_lo..i_hi] {
                let initials = base.initials_bytes(idx);
                if !initials.starts_with(qb) {
                    continue;
                }
                let e = &base.entries[idx as usize];
                if types_only && !base.kind_of(e).is_type() {
                    continue;
                }
                if overlay.contains_key(base.file_path(e)) {
                    continue;
                }
                cands.push(base.cand(idx, 2, q));
                scanned += 1;
                if scanned >= CANDIDATE_ROWS {
                    break;
                }
            }
        }

        // Overlay deltas are small: classify each with its highest matching
        // tier using the exact same predicate chain as the brute-force path.
        for delta in overlay.values() {
            if !delta.present {
                continue;
            }
            for r in &delta.symbols {
                if types_only && !r.is_type {
                    continue;
                }
                let tier = if r.lower == ql {
                    4
                } else if r.lower.starts_with(&ql) {
                    3
                } else if initials_query && r.initials.starts_with(&ql) {
                    2
                } else if ql.len() > 1 && r.later.iter().any(|w| w.starts_with(&ql)) {
                    1
                } else {
                    continue;
                };
                cands.push(overlay_cand(r, tier, q));
            }
        }

        // Tier 1 (later type word) is only worth probing when the higher tiers
        // did not already fill the requested result count, and only for
        // multi-character queries (same guard as the brute-force predicate).
        let high_unique: HashSet<(&str, u32, u32, &str)> = cands
            .iter()
            .filter(|c| c.tier >= 2)
            .map(|c| (c.path, c.line, c.column, c.name))
            .collect();
        if ql.len() > 1 && high_unique.len() < limit {
            let w_lo = base
                .type_words
                .partition_point(|w| base.word(w) < ql.as_str());
            let w_hi = base.type_words.partition_point(|w| {
                let word = base.word(w);
                word < ql.as_str() || word.starts_with(ql.as_str())
            });
            scanned = 0;
            for w in &base.type_words[w_lo..w_hi] {
                let e = &base.entries[w.sym_idx as usize];
                if types_only && !base.kind_of(e).is_type() {
                    continue;
                }
                if overlay.contains_key(base.file_path(e)) {
                    continue;
                }
                cands.push(base.cand(w.sym_idx, 1, q));
                scanned += 1;
                if scanned >= CANDIDATE_ROWS {
                    break;
                }
            }
        }

        // Exact same comparator as the historical full-scan ranking.
        cands.sort_by(|a, b| {
            b.tier
                .cmp(&a.tier)
                .then(b.exact_case.cmp(&a.exact_case))
                .then(a.name.len().cmp(&b.name.len()))
                .then(b.is_type.cmp(&a.is_type))
                .then(a.path.cmp(b.path))
                .then(a.line.cmp(&b.line))
                .then(a.column.cmp(&b.column))
        });

        let mut seen: HashSet<(&str, u32, u32, &str)> = HashSet::new();
        let mut items = Vec::with_capacity(limit.min(cands.len()));
        for c in &cands {
            let key = (c.path, c.line, c.column, c.name);
            if !seen.insert(key) {
                continue;
            }
            items.push(SymbolItem {
                name: c.name.to_string(),
                kind: c.kind,
                path: c.path.to_string(),
                line: c.line,
                column: c.column,
                container: c.container.map(str::to_string),
                package: c.package.map(str::to_string),
            });
            if items.len() >= limit {
                break;
            }
        }
        items
    }

    /// Exact case-sensitive declarations, constructors excluded.
    pub fn declarations(&self, name: &str, limit: usize) -> Vec<SymbolItem> {
        let lower = name.to_ascii_lowercase();
        let lb = lower.as_bytes();
        let st = self.state.read().unwrap();
        let Some(base) = st.base.as_deref() else {
            return Vec::new();
        };
        let overlay = &st.overlay;

        let mut rows: Vec<Cand<'_>> = Vec::new();
        let lo = base.by_lower.partition_point(|&i| base.lower_bytes(i) < lb);
        let hi = base
            .by_lower
            .partition_point(|&i| base.lower_bytes(i) <= lb);
        for &idx in &base.by_lower[lo..hi] {
            let e = &base.entries[idx as usize];
            if base.name(e) != name || base.kind_of(e) == SymbolKind::Constructor {
                continue;
            }
            if overlay.contains_key(base.file_path(e)) {
                continue;
            }
            rows.push(base.cand(idx, 4, name));
        }
        for delta in overlay.values() {
            if !delta.present {
                continue;
            }
            for r in &delta.symbols {
                if r.name == name && r.kind != SymbolKind::Constructor {
                    rows.push(overlay_cand(r, 4, name));
                }
            }
        }

        rows.sort_by(|a, b| {
            a.path
                .cmp(b.path)
                .then(a.line.cmp(&b.line))
                .then(a.column.cmp(&b.column))
        });
        rows.into_iter()
            .take(limit)
            .map(|c| SymbolItem {
                name: c.name.to_string(),
                kind: c.kind,
                path: c.path.to_string(),
                line: c.line,
                column: c.column,
                container: c.container.map(str::to_string),
                package: c.package.map(str::to_string),
            })
            .collect()
    }

    /// Android resource locations.
    pub fn resources(&self, rtype: &str, name: &str, limit: usize) -> Vec<ResourceRecord> {
        let st = self.state.read().unwrap();
        let Some(base) = st.base.as_deref() else {
            return Vec::new();
        };
        let overlay = &st.overlay;

        let mut out: Vec<ResourceRecord> = Vec::new();
        let lo = base
            .resources
            .partition_point(|r| (r.rtype.as_str(), r.name.as_str()) < (rtype, name));
        let hi = base
            .resources
            .partition_point(|r| (r.rtype.as_str(), r.name.as_str()) <= (rtype, name));
        for r in &base.resources[lo..hi] {
            if !overlay.contains_key(r.path.as_str()) {
                out.push(r.clone());
            }
        }
        for delta in overlay.values() {
            if delta.present {
                out.extend(
                    delta
                        .resources
                        .iter()
                        .filter(|r| r.rtype == rtype && r.name == name)
                        .cloned(),
                );
            }
        }
        out.sort_by(|a, b| a.path.cmp(&b.path).then(a.line.cmp(&b.line)));
        out.truncate(limit);
        out
    }

    pub fn status(&self) -> SymbolStatus {
        let st = self.state.read().unwrap();
        let overlay = &st.overlay;
        let (symbols, resources, files, built_at, languages) = match st.base.as_deref() {
            Some(b) => {
                // Effective symbol/file counts: the file table gives O(1) per
                // overlaid file, so a large base is never scanned here.
                let overlaid: HashSet<&str> = overlay.keys().map(String::as_str).collect();
                let mut base_sym = b.entries.len() as i64;
                let mut base_files = b.files.len() as i64;
                for (path, delta) in overlay.iter() {
                    if let Some(fid) = b.file_id_for_path(path) {
                        let file = &b.files[fid as usize];
                        base_sym -= file.sym_count as i64;
                        if !delta.present {
                            base_files -= 1;
                        }
                    } else if delta.present && is_source_file(path) {
                        // A brand-new source file not present in the base table.
                        base_files += 1;
                    }
                    if delta.present {
                        base_sym += delta.symbols.len() as i64;
                    }
                }
                // Resources live in their own table (XML/PNG paths are often not
                // source files), so subtract every overlaid resource path in one
                // pass rather than via the source file table.
                let base_res = b
                    .resources
                    .iter()
                    .filter(|r| !overlaid.contains(r.path.as_str()))
                    .count();
                let overlay_res: usize = overlay
                    .values()
                    .filter(|d| d.present)
                    .map(|d| d.resources.len())
                    .sum();
                (
                    base_sym.max(0) as usize,
                    base_res + overlay_res,
                    base_files.max(0) as usize,
                    b.built_at_ms,
                    b.languages.clone(),
                )
            }
            None => (0, 0, 0, 0, Vec::new()),
        };
        let state_str = if st.base.is_some() { "ready" } else { "idle" };
        let shared_base = st.shared_base;
        let active = st.active_path.clone();
        drop(st);
        let bytes = fs::metadata(&active)
            .or_else(|_| fs::metadata(&self.wt_path))
            .or_else(|_| {
                self.shared_path
                    .as_ref()
                    .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "no shared path"))
                    .and_then(fs::metadata)
            })
            .map(|m| m.len())
            .unwrap_or(0);
        SymbolStatus {
            state: state_str.to_string(),
            // `files`/`done` are indexed SOURCE file counts, not symbol rows.
            files,
            done: files,
            symbols,
            resources,
            built_at: if built_at > 0 { Some(built_at) } else { None },
            shared_base,
            languages,
            bytes,
        }
    }
}

fn language_name(lang: Lang) -> &'static str {
    match lang {
        Lang::Kotlin => "kotlin",
        Lang::Java => "java",
        Lang::TypeScript => "typescript",
        Lang::Tsx => "tsx",
        Lang::JavaScript => "javascript",
        Lang::Rust => "rust",
        Lang::Python => "python",
        Lang::Go => "go",
    }
}

// ── Status wire shape ────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolStatus {
    pub state: String,
    pub files: usize,
    pub done: usize,
    pub symbols: usize,
    pub resources: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub built_at: Option<u64>,
    pub shared_base: bool,
    pub languages: Vec<String>,
    #[serde(skip)]
    pub bytes: u64,
}

// ── Persistence (v2: deduplicated file table) ────────────────────────────────

struct Writer {
    buf: Vec<u8>,
}
impl Writer {
    fn new() -> Self {
        Self { buf: Vec::new() }
    }
    fn u8(&mut self, v: u8) {
        self.buf.push(v);
    }
    fn u32(&mut self, v: u32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }
    fn u64(&mut self, v: u64) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }
    fn str(&mut self, s: &str) {
        self.u32(s.len() as u32);
        self.buf.extend_from_slice(s.as_bytes());
    }
    fn opt_str(&mut self, s: Option<&str>) {
        match s {
            Some(v) => {
                self.u8(1);
                self.str(v);
            }
            None => self.u8(0),
        }
    }
}

struct Reader<'a> {
    data: &'a [u8],
    pos: usize,
}
impl<'a> Reader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }
    fn remaining(&self) -> usize {
        self.data.len().saturating_sub(self.pos)
    }
    fn take(&mut self, n: usize) -> Result<&'a [u8], SymbolLoadError> {
        let end = self
            .pos
            .checked_add(n)
            .filter(|&e| e <= self.data.len())
            .ok_or_else(|| SymbolLoadError::Corrupt("truncated symbols index".into()))?;
        let s = &self.data[self.pos..end];
        self.pos = end;
        Ok(s)
    }
    fn u8(&mut self) -> Result<u8, SymbolLoadError> {
        Ok(self.take(1)?[0])
    }
    fn u32(&mut self) -> Result<u32, SymbolLoadError> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
    fn u64(&mut self) -> Result<u64, SymbolLoadError> {
        Ok(u64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }
    fn str(&mut self) -> Result<String, SymbolLoadError> {
        let n = self.u32()? as usize;
        let b = self.take(n)?;
        String::from_utf8(b.to_vec()).map_err(|e| SymbolLoadError::Corrupt(e.to_string()))
    }
    fn opt_str(&mut self) -> Result<Option<String>, SymbolLoadError> {
        match self.u8()? {
            1 => Ok(Some(self.str()?)),
            0 => Ok(None),
            other => Err(SymbolLoadError::Corrupt(format!("bad opt_str tag {other}"))),
        }
    }
}

impl SymbolBase {
    fn serialize(&self) -> Vec<u8> {
        let mut body = Writer::new();
        self.write_body(&mut body);
        let compressed = miniz_oxide::deflate::compress_to_vec(&body.buf, SIDX_COMPRESS_LEVEL);
        let mut out = Vec::with_capacity(9 + compressed.len() + 32);
        out.extend_from_slice(SIDX_MAGIC);
        out.extend_from_slice(&SIDX_VERSION.to_le_bytes());
        out.push(SIDX_FLAG_COMPRESSED);
        out.extend_from_slice(&compressed);
        let digest = Sha256::digest(&out);
        out.extend_from_slice(&digest);
        out
    }

    fn write_body(&self, w: &mut Writer) {
        w.u64(self.built_at_ms);
        w.str(&self.head_oid);
        w.str(&self.base_root);
        w.u32(self.base_dirty.len() as u32);
        for d in &self.base_dirty {
            w.str(d);
        }
        w.u32(self.languages.len() as u32);
        for l in &self.languages {
            w.str(l);
        }

        // Deduplicated file table: path/package/size/mtime_ns written once per file.
        w.u32(self.files.len() as u32);
        for f in &self.files {
            w.str(&f.path);
            w.str(&f.package);
            w.u64(f.size);
            w.u64(f.mtime_ns);
        }

        w.u32(self.entries.len() as u32);
        for e in &self.entries {
            w.u32(e.file_id);
            w.u8(e.kind);
            w.str(self.name(e));
            w.opt_str(if e.container_len == 0 {
                None
            } else {
                Some(self.container(e))
            });
            w.u32(e.line);
            w.u32(e.column as u32);
        }

        w.u32(self.resources.len() as u32);
        for r in &self.resources {
            w.str(&r.rtype);
            w.str(&r.name);
            w.u32(r.line);
            // Reference the file table when the resource path is a source file;
            // otherwise inline the path (most Android resources are XML/PNG).
            match self.file_id_for_path(&r.path) {
                Some(file_id) => {
                    w.u8(0);
                    w.u32(file_id);
                }
                None => {
                    w.u8(1);
                    w.str(&r.path);
                }
            }
        }
    }

    fn load(path: &Path) -> Result<Self, SymbolLoadError> {
        let file = File::open(path).map_err(SymbolLoadError::Io)?;
        let meta = file.metadata().map_err(SymbolLoadError::Io)?;
        if meta.len() > MAX_SIDX_FILE_BYTES {
            return Err(SymbolLoadError::Corrupt(format!(
                "symbols index exceeds max size ({})",
                meta.len()
            )));
        }
        let mut bytes = Vec::with_capacity((meta.len() as usize).min(4 * 1024 * 1024));
        file.take(MAX_SIDX_FILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(SymbolLoadError::Io)?;
        if bytes.len() as u64 > MAX_SIDX_FILE_BYTES {
            return Err(SymbolLoadError::Corrupt(
                "symbols index grew past max size".into(),
            ));
        }
        if bytes.len() < 9 + 32 || &bytes[0..4] != SIDX_MAGIC {
            return Err(SymbolLoadError::Corrupt("bad symbols magic".into()));
        }
        let version = u32::from_le_bytes(bytes[4..8].try_into().unwrap());
        if version != SIDX_VERSION {
            return Err(SymbolLoadError::Corrupt(format!(
                "unsupported symbols version {version}"
            )));
        }
        // Verify trailing 32-byte SHA-256 BEFORE decompressing or allocating!
        let payload_end = bytes.len() - 32;
        let expected_digest = &bytes[payload_end..];
        let actual_digest = Sha256::digest(&bytes[..payload_end]);
        if actual_digest.as_slice() != expected_digest {
            return Err(SymbolLoadError::Corrupt(
                "symbols index checksum mismatch".into(),
            ));
        }

        let flags = bytes[8];
        let body: Vec<u8> = if flags & SIDX_FLAG_COMPRESSED != 0 {
            miniz_oxide::inflate::decompress_to_vec_with_limit(
                &bytes[9..payload_end],
                MAX_SIDX_BODY_BYTES,
            )
            .map_err(|e| SymbolLoadError::Corrupt(format!("decompress symbols index: {e}")))?
        } else {
            if payload_end - 9 > MAX_SIDX_BODY_BYTES {
                return Err(SymbolLoadError::Corrupt(
                    "uncompressed symbols body exceeds max size".into(),
                ));
            }
            bytes[9..payload_end].to_vec()
        };

        let mut r = Reader::new(&body);
        let built_at_ms = r.u64()?;
        let head_oid = r.str()?;
        let base_root = r.str()?;

        let dirty_n = r.u32()? as usize;
        if dirty_n > r.remaining() / 4 {
            return Err(SymbolLoadError::Corrupt("dirty count out of bounds".into()));
        }
        let mut base_dirty = Vec::with_capacity(dirty_n.min(4096));
        for _ in 0..dirty_n {
            base_dirty.push(r.str()?);
        }

        let lang_n = r.u32()? as usize;
        if lang_n > r.remaining() / 4 {
            return Err(SymbolLoadError::Corrupt(
                "language count out of bounds".into(),
            ));
        }
        let mut languages = Vec::with_capacity(lang_n.min(64));
        for _ in 0..lang_n {
            languages.push(r.str()?);
        }

        let file_n = r.u32()? as usize;
        // Each SymFile encodes 2 strings (>=8B) + 2 u64s (16B) = >=24B.
        if file_n > r.remaining() / 24 {
            return Err(SymbolLoadError::Corrupt("file count out of bounds".into()));
        }
        let mut files: Vec<SymFile> = Vec::with_capacity(file_n.min(65_536));
        for _ in 0..file_n {
            let path = r.str()?;
            let package = r.str()?;
            let size = r.u64()?;
            let mtime_ns = r.u64()?;
            if let Some(prev) = files.last() {
                if prev.path >= path {
                    return Err(SymbolLoadError::Corrupt(
                        "symbol file table not strictly sorted".into(),
                    ));
                }
            }
            files.push(SymFile {
                path,
                package,
                size,
                mtime_ns,
                sym_count: 0,
            });
        }

        let sym_n = r.u32()? as usize;
        // Each symbol entry encodes u32+u8+str(>=4)+opt_str(>=1)+u32+u32 = >=18B.
        if sym_n > r.remaining() / 18 {
            return Err(SymbolLoadError::Corrupt(
                "symbol count out of bounds".into(),
            ));
        }
        let mut arena: Vec<u8> = Vec::new();
        let mut word_arena: Vec<u8> = Vec::new();
        let mut entries = Vec::with_capacity(sym_n.min(65_536));
        let mut type_words: Vec<TypeWordEntry> = Vec::new();
        for _ in 0..sym_n {
            let file_id = r.u32()?;
            if (file_id as usize) >= files.len() {
                return Err(SymbolLoadError::Corrupt(
                    "symbol file_id out of range".into(),
                ));
            }
            let kind_u8 = r.u8()?;
            let kind = SymbolKind::from_u8(kind_u8)
                .ok_or_else(|| SymbolLoadError::Corrupt("bad kind".into()))?;
            let name_raw = r.str()?;
            let container = r.opt_str()?;
            let line = r.u32()?;
            let column = r.u32()?;

            let name = truncate_utf8(&name_raw, u16::MAX as usize);
            let (name_off, name_len) = arena_push(&mut arena, name);
            let (container_off, container_len) = match container.as_deref() {
                Some(c) => arena_push(&mut arena, c),
                None => (0, 0),
            };
            let lower = name.to_ascii_lowercase();
            let (lower_off, _) = arena_push(&mut arena, &lower);
            let initials = initials_of(name);
            let (initials_off, initials_len) = arena_push(&mut arena, &initials);

            let sym_idx = entries.len() as u32;
            entries.push(SymEntry {
                file_id,
                name_off,
                container_off,
                lower_off,
                initials_off,
                line,
                name_len,
                container_len,
                initials_len,
                column: column.min(u16::MAX as u32) as u16,
                kind: kind_u8,
            });
            files[file_id as usize].sym_count += 1;
            if kind.is_type() {
                for word in later_words(name) {
                    let (word_off, word_len) = arena_push(&mut word_arena, &word);
                    type_words.push(TypeWordEntry {
                        word_off,
                        sym_idx,
                        word_len,
                    });
                }
            }
        }

        let res_n = r.u32()? as usize;
        // Each resource encodes 2 strings (>=8B) + u32 (4B) + tag (1B) + >=4B = >=17B.
        if res_n > r.remaining() / 17 {
            return Err(SymbolLoadError::Corrupt(
                "resource count out of bounds".into(),
            ));
        }
        let mut resources = Vec::with_capacity(res_n.min(65_536));
        for _ in 0..res_n {
            let rtype = r.str()?;
            let name = r.str()?;
            let line = r.u32()?;
            let path = match r.u8()? {
                0 => {
                    let file_id = r.u32()? as usize;
                    files.get(file_id).map(|f| f.path.clone()).ok_or_else(|| {
                        SymbolLoadError::Corrupt("resource file_id out of range".into())
                    })?
                }
                1 => r.str()?,
                other => {
                    return Err(SymbolLoadError::Corrupt(format!(
                        "bad resource path tag {other}"
                    )))
                }
            };
            resources.push(ResourceRecord {
                rtype,
                name,
                path,
                line,
            });
        }
        if r.remaining() != 0 {
            return Err(SymbolLoadError::Corrupt(
                "trailing bytes in symbols body".into(),
            ));
        }

        let mut base = SymbolBase {
            files,
            arena,
            word_arena,
            entries,
            by_lower: Vec::new(),
            by_initials: Vec::new(),
            type_words,
            resources,
            languages,
            built_at_ms,
            head_oid,
            base_root,
            base_dirty,
        };
        base.finalize_indexes();
        Ok(base)
    }
}

#[cfg(test)]
mod cache_tests {
    use super::*;
    use std::fs;
    use std::time::UNIX_EPOCH;

    #[test]
    fn shared_symbol_cache_returns_same_arc_and_releases() {
        let dir = std::env::temp_dir().join(format!(
            "riffet-sym-cache-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("symbols.sidx");
        // A minimal valid v3 base written through the serializer.
        let base = SymbolBase::from_extraction(
            vec![ParsedSourceFile {
                path: "a.kt".to_string(),
                package: Some("demo".to_string()),
                size: 10,
                mtime_ns: 1,
                syms: vec![RawSym {
                    name: "Alpha".to_string(),
                    kind: SymbolKind::Class,
                    container: None,
                    line: 1,
                    column: 1,
                    depth: 0,
                    end_line: None,
                }],
            }],
            Vec::new(),
            vec!["kotlin".to_string()],
            1,
            String::new(),
            dir.to_string_lossy().to_string(),
            Vec::new(),
        );
        fs::write(&path, base.serialize()).unwrap();

        let arc1 = load_shared_symbol_base(&path).ok().unwrap();
        let arc2 = load_shared_symbol_base(&path).ok().unwrap();
        assert!(Arc::ptr_eq(&arc1, &arc2), "cache must upgrade the same Arc");
        assert_eq!(arc1.entries.len(), 1);
        assert_eq!(arc1.name(&arc1.entries[0]), "Alpha");
        drop(arc1);
        drop(arc2);
        // The Weak entry is dead; a subsequent load reads disk again.
        let arc3 = load_shared_symbol_base(&path).ok().unwrap();
        assert_eq!(arc3.entries.len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_symbols_sidx_rejected_without_panic() {
        let dir = std::env::temp_dir().join(format!(
            "riffet-sym-corrupt-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("symbols.sidx");

        // 1. Random garbage.
        fs::write(&path, b"not a valid sidx").unwrap();
        assert!(matches!(
            SymbolBase::load(&path),
            Err(SymbolLoadError::Corrupt(_))
        ));

        // 2. Valid header + bogus huge payload / flipped checksum byte.
        let base = SymbolBase::from_extraction(
            vec![ParsedSourceFile {
                path: "a.kt".to_string(),
                package: None,
                size: 5,
                mtime_ns: 1,
                syms: vec![RawSym {
                    name: "Alpha".to_string(),
                    kind: SymbolKind::Class,
                    container: None,
                    line: 1,
                    column: 1,
                    depth: 0,
                    end_line: None,
                }],
            }],
            Vec::new(),
            vec!["kotlin".to_string()],
            1,
            String::new(),
            dir.to_string_lossy().to_string(),
            Vec::new(),
        );
        let mut blob = base.serialize();
        let last = blob.len() - 1;
        blob[last] ^= 0xff;
        fs::write(&path, &blob).unwrap();
        assert!(matches!(
            SymbolBase::load(&path),
            Err(SymbolLoadError::Corrupt(_))
        ));

        // 3. Valid SHA-256 over crafted uncompressed body with out-of-range file_id.
        let mut bad_body = Writer::new();
        bad_body.u64(1); // built_at_ms
        bad_body.str(""); // head_oid
        bad_body.str(""); // base_root
        bad_body.u32(0); // dirty
        bad_body.u32(0); // langs
        bad_body.u32(0); // 0 files
        bad_body.u32(1); // 1 symbol referencing file_id 99
        bad_body.u32(99);
        bad_body.u8(0);
        bad_body.str("Boom");
        bad_body.opt_str(None);
        bad_body.u32(1);
        bad_body.u32(1);
        bad_body.u32(0); // resources
        let mut crafted = Vec::new();
        crafted.extend_from_slice(SIDX_MAGIC);
        crafted.extend_from_slice(&SIDX_VERSION.to_le_bytes());
        crafted.push(0); // uncompressed
        crafted.extend_from_slice(&bad_body.buf);
        let digest = Sha256::digest(&crafted);
        crafted.extend_from_slice(&digest);
        fs::write(&path, &crafted).unwrap();
        assert!(matches!(
            SymbolBase::load(&path),
            Err(SymbolLoadError::Corrupt(_))
        ));

        // 4. Long UTF-8 symbol name (> 65535 bytes) truncates cleanly on char boundary.
        let long_name = "中".repeat(30_000); // 90,000 bytes
        let mut arena = Vec::new();
        let (off, len) = arena_push(&mut arena, &long_name);
        let sliced = arena_slice(&arena, off, len);
        assert!(sliced.len() <= u16::MAX as usize);
        assert_eq!(sliced.len() % 3, 0);

        let _ = fs::remove_dir_all(&dir);
    }
}
