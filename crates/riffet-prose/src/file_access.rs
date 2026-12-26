//! Local file path, image target, inline file-mention, and visualization
//! protocol reference resolution. Mirrors `apps/web/src/app/session/fileAccess.ts`,
//! `apps/web/src/app/session/imageSource.ts`, `apps/web/src/app/session/Markdown.tsx`,
//! and `packages/timeline/src/visualizationReferences.ts`.

use serde::{Deserialize, Serialize};

use crate::ir::LinkKind;

pub const VISUALIZATION_HREF_PREFIX: &str = "riffet-visualize:";
const MAX_VIS_JSON_LEN: usize = 16_384;
const MAX_VIS_PATH_LEN: usize = 8_192;
const MAX_VIS_TITLE_LEN: usize = 250;
const MAX_CODE_MENTION_UTF16: usize = 300;

/// Validated standalone HTML visualization artifact reference (`visualize{...}`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VisualizationRef {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
}

const EXTENSIONLESS_FILES: &[&str] = &[
    "Brewfile",
    "CODEOWNERS",
    "Containerfile",
    "Dockerfile",
    "Gemfile",
    "Justfile",
    "LICENSE",
    "Makefile",
    "NOTICE",
    "Procfile",
    "Rakefile",
];

/// Extensions a bare filename (no folder separator) requires to count as a file mention.
const BARE_FILE_EXTENSIONS: &[&str] = &[
    "bash", "c", "cc", "cjs", "cpp", "css", "csv", "cts", "gif", "go", "gradle", "h", "hpp",
    "html", "ini", "java", "jpeg", "jpg", "js", "json", "jsonl", "jsx", "kt", "kts", "lock", "m",
    "md", "mdc", "mdx", "mjs", "mm", "mts", "pdf", "png", "proto", "py", "rb", "rs", "scss", "sh",
    "sql", "svelte", "svg", "swift", "toml", "ts", "tsx", "txt", "vue", "webp", "xml", "yaml",
    "yml", "zsh",
];

#[inline]
pub(crate) fn starts_with_ignore_ascii_case(haystack: &str, prefix: &str) -> bool {
    haystack.len() >= prefix.len()
        && haystack.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
}

#[inline]
pub(crate) fn ends_with_ignore_ascii_case(haystack: &str, suffix: &str) -> bool {
    haystack.len() >= suffix.len()
        && haystack.as_bytes()[haystack.len() - suffix.len()..]
            .eq_ignore_ascii_case(suffix.as_bytes())
}

/// Returns `true` if `s` starts with an RFC 3986 URI scheme (`^[a-z][a-z0-9+.-]*:` case-insensitive).
pub fn has_uri_scheme(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.is_empty() || !bytes[0].is_ascii_alphabetic() {
        return false;
    }
    for &b in &bytes[1..] {
        if b == b':' {
            return true;
        }
        if !(b.is_ascii_alphanumeric() || b == b'+' || b == b'.' || b == b'-') {
            return false;
        }
    }
    false
}

#[inline]
fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Strict UTF-8 percent-decoding matching `decodeURIComponent`. Returns `None` on malformed `%` or invalid UTF-8.
pub(crate) fn percent_decode_strict(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_val(bytes[i + 1])?;
            let lo = hex_val(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Lenient percent-decoding matching JS `try { return decodeURIComponent(v); } catch { return v; }`.
fn percent_decode_lenient(input: &str) -> String {
    if !input.contains('%') {
        return input.to_string();
    }
    percent_decode_strict(input).unwrap_or_else(|| input.to_string())
}

/// RFC 3986 unreserved percent-encoding matching JS `encodeURIComponent(s).replace(/[!'()*]/g, ...)`.
pub(crate) fn percent_encode_uri_component(input: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(input.len() + input.len() / 2);
    for &b in input.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0F) as usize] as char);
        }
    }
    out
}

/// Unicode combining mark check (`\p{M}`) covering major scripts without external dependencies.
#[inline]
pub(crate) fn is_unicode_mark(c: char) -> bool {
    let cp = c as u32;
    matches!(
        cp,
        0x0300..=0x036F // Combining Diacritical Marks
        | 0x0483..=0x0489 // Cyrillic combining
        | 0x0591..=0x05BD | 0x05BF | 0x05C1..=0x05C2 | 0x05C4..=0x05C5 | 0x05C7 // Hebrew
        | 0x0610..=0x061A | 0x064B..=0x065F | 0x0670 | 0x06D6..=0x06DC | 0x06DF..=0x06E4 | 0x06E7..=0x06E8 | 0x06EA..=0x06ED // Arabic
        | 0x0900..=0x0903 | 0x093A..=0x094F | 0x0951..=0x0957 | 0x0962..=0x0963 // Devanagari
        | 0x0E31 | 0x0E34..=0x0E3A | 0x0E47..=0x0E4E // Thai
        | 0x1AB0..=0x1AFF // Combining Diacritical Marks Extended
        | 0x1DC0..=0x1DFF // Combining Diacritical Marks Supplement
        | 0x20D0..=0x20FF // Combining Diacritical Marks for Symbols
        | 0x302A..=0x302F | 0x3099..=0x309A // CJK/Kana combining marks
        | 0xFE00..=0xFE0F // Variation Selectors
        | 0xFE20..=0xFE2F // Combining Half Marks
        | 0xE0100..=0xE01EF // Variation Selectors Supplement
    )
}

/// Codex prefixes absolute file references (links *and* images) with `sandbox:`.
/// Returns the path only when it is a single-slash absolute path; host-like
/// `sandbox://` URLs and app routes stay unparsed and fail the usual guards.
fn strip_sandbox_prefix(value: &str) -> Option<&str> {
    if starts_with_ignore_ascii_case(value, "sandbox:/") {
        let rest = &value["sandbox:".len()..];
        if rest.starts_with('/') && !rest.starts_with("//") {
            return Some(rest);
        }
    }
    None
}

/// Resolves Markdown image targets that name a local file (relative/absolute paths or `file://` URLs).
/// Remote, `data:`, protocol-relative, app `/api/`, fragment, and query targets return `None`.
pub fn local_image_path(src: &str) -> Option<String> {
    let value = strip_sandbox_prefix(src.trim()).unwrap_or_else(|| src.trim());
    if value.is_empty()
        || value.starts_with("//")
        || value.starts_with("/api/")
        || value.starts_with('#')
        || value.starts_with('?')
    {
        return None;
    }
    if starts_with_ignore_ascii_case(value, "file://") {
        let rest = &value[7..];
        let before_qf = rest.split(['?', '#']).next().unwrap_or("");
        let pathname = if before_qf.starts_with('/') {
            before_qf
        } else if let Some(slash) = before_qf.find('/') {
            &before_qf[slash..]
        } else {
            return None;
        };
        if pathname.is_empty() {
            return None;
        }
        let decoded = percent_decode_lenient(pathname);
        return if decoded.is_empty() {
            None
        } else {
            Some(decoded)
        };
    }
    if has_uri_scheme(value) {
        return None;
    }
    Some(percent_decode_lenient(value))
}

/// Parses `#L12` or `#L12-L34` or `#L12-34` at the end of `href`.
fn parse_line_anchor(value: &str) -> Option<u32> {
    let hash = value.rfind('#')?;
    let frag = &value[hash + 1..];
    let bytes = frag.as_bytes();
    if bytes.len() < 2 || !bytes[0].eq_ignore_ascii_case(&b'L') {
        return None;
    }
    let mut i = 1;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == 1 {
        return None;
    }
    let line_str = &frag[1..i];
    if i < bytes.len() {
        // Optional `-L?\d+` range suffix.
        if bytes[i] != b'-' {
            return None;
        }
        i += 1;
        if i < bytes.len() && bytes[i].eq_ignore_ascii_case(&b'L') {
            i += 1;
        }
        let end_start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == end_start || i != bytes.len() {
            return None;
        }
    }
    line_str.parse::<u32>().ok().filter(|&n| n > 0)
}

/// Splits trailing `:line` or `:line:col` suffix matching `/^(.+?):(\d+)(?::\d+)?$/`.
fn split_line_suffix(path: &str) -> Option<(&str, u32)> {
    let colon1 = path.rfind(':')?;
    let after1 = &path[colon1 + 1..];
    if after1.is_empty() || !after1.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let before1 = &path[..colon1];
    if before1.is_empty() {
        return None;
    }
    if let Some(colon0) = before1.rfind(':') {
        let after0 = &before1[colon0 + 1..];
        if colon0 > 0 && !after0.is_empty() && after0.bytes().all(|b| b.is_ascii_digit()) {
            let line = after0.parse::<u32>().ok().unwrap_or(0);
            return Some((&before1[..colon0], line));
        }
    }
    let line = after1.parse::<u32>().ok().unwrap_or(0);
    Some((before1, line))
}

/// Checks `/^([^/:]+):\d+(?::\d+)?$/` for bare names with a line number (e.g. `index.ts:42`).
fn bare_name_with_line(dest: &str) -> Option<&str> {
    let (name, _) = split_line_suffix(dest)?;
    if name.is_empty() || name.contains('/') || name.contains(':') {
        return None;
    }
    Some(name)
}

/// Whether the last path segment looks like a file rather than a folder, slash command, or identifier.
pub fn file_shaped(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or("");
    if EXTENSIONLESS_FILES.binary_search(&name).is_ok() {
        return true;
    }
    let Some(dot) = name.rfind('.') else {
        return false;
    };
    let ext = &name[dot + 1..];
    if ext.is_empty() || ext.len() > 10 || !ext.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return false;
    }
    if path.contains('/') || name.starts_with('.') {
        return true;
    }
    let lower = ext.to_ascii_lowercase();
    BARE_FILE_EXTENSIONS.binary_search(&lower.as_str()).is_ok()
}

/// Parses a Markdown link targeting a local file, extracting an optional line number
/// from `#L12` (preferred) or a trailing `:12` / `:12:4`.
pub fn local_file_link(href: &str) -> Option<(String, Option<u32>)> {
    let value = href.trim();
    if value.is_empty() {
        return None;
    }
    let anchor_line = parse_line_anchor(value);
    let destination = value.split('#').next().unwrap_or("");
    let path = local_image_path(destination).or_else(|| {
        let bare = bare_name_with_line(destination)?;
        if file_shaped(bare) {
            Some(destination.to_string())
        } else {
            None
        }
    })?;
    if path.is_empty() || path.ends_with('/') {
        return None;
    }
    if let Some((base, suffix_line)) = split_line_suffix(&path) {
        let line = anchor_line
            .or(if suffix_line > 0 { Some(suffix_line) } else { None });
        Some((base.to_string(), line))
    } else {
        Some((path, anchor_line))
    }
}

fn classify_file_or_web(
    value: &str,
    label: Option<&str>,
    allow_web: bool,
) -> (LinkKind, Option<String>, u32) {
    if value.is_empty() {
        return (LinkKind::Text, None, 0);
    }
    if value.starts_with('#')
        || value.starts_with('?')
        || value.starts_with("//")
        || value.starts_with("/api/")
    {
        return if allow_web {
            (LinkKind::Web, None, 0)
        } else {
            (LinkKind::Text, None, 0)
        };
    }
    if let Some((path, line)) = local_file_link(value) {
        if file_shaped(&path) || (line.is_some() && path.contains('/')) {
            if line.is_none() {
                if let Some(lbl) = label {
                    if let Some((lbl_path, Some(lbl_line))) = local_file_link(lbl) {
                        let clean_lbl = lbl_path.strip_prefix("./").unwrap_or(&lbl_path);
                        if !clean_lbl.is_empty() && path_matches_suffix(&path, clean_lbl) {
                            return (LinkKind::File, Some(path), lbl_line);
                        }
                    }
                }
            }
            return (LinkKind::File, Some(path), line.unwrap_or(0));
        }
    }
    if allow_web && has_uri_scheme(value) && !starts_with_ignore_ascii_case(value, "file://") {
        return (LinkKind::Web, None, 0);
    }
    (LinkKind::Text, None, 0)
}

fn path_matches_suffix(path: &str, suffix: &str) -> bool {
    if path == suffix {
        return true;
    }
    if path.len() > suffix.len() && path.ends_with(suffix) {
        return path.as_bytes()[path.len() - suffix.len() - 1] == b'/';
    }
    false
}

/// Classifies a Markdown link destination into web, local file, artifact, or plain text.
/// Handles `riffet-visualize:`, Codex `sandbox:/` stripping, `file://` URLs, `#L` / `:line`
/// extraction, and borrowing a missing line number from the link label when it names the same file.
pub fn markdown_link_target(href: &str, label: Option<&str>) -> (LinkKind, Option<String>, u32) {
    let value = href.trim();
    if value.is_empty() {
        return (LinkKind::Text, None, 0);
    }
    if let Some(vis) = decode_visualization_href(value) {
        return (LinkKind::Artifact, Some(vis.path), 0);
    }
    // Every `sandbox:` reference is Codex's file scheme: never forward a host-like `sandbox://`
    // URL or an app route to the browser as a web link.
    if starts_with_ignore_ascii_case(value, "sandbox:") {
        let (kind, path, line) = match strip_sandbox_prefix(value) {
            Some(stripped) => classify_file_or_web(stripped, label, false),
            None => (LinkKind::Text, None, 0),
        };
        return if kind == LinkKind::File {
            (LinkKind::File, path, line)
        } else {
            (LinkKind::Text, None, 0)
        };
    }
    classify_file_or_web(value, label, true)
}

#[inline]
fn is_code_file_path_char(c: char) -> bool {
    c.is_alphanumeric()
        || is_unicode_mark(c)
        || matches!(c, '_' | '.' | '@' | '~' | '/' | '-')
}

/// Recognizes inline code spans like `` `path/to/file.ts:42` `` as local file mentions.
pub fn code_file_mention(text: &str) -> Option<(String, u32)> {
    if text.is_empty() || text.encode_utf16().count() > MAX_CODE_MENTION_UTF16 {
        return None;
    }
    // Match `^[\p{L}\p{M}\p{N}_.@~/-]+(?::\d+(?::\d+)?)?$`.
    let path_part = if let Some((base, _)) = split_line_suffix(text) {
        base
    } else {
        text
    };
    if path_part.is_empty() || !path_part.chars().all(is_code_file_path_char) {
        return None;
    }
    let (path, line) = local_file_link(text)?;
    if file_shaped(&path) {
        Some((path, line.unwrap_or(0)))
    } else {
        None
    }
}

/// Validates and normalizes a visualization reference JSON value.
pub fn normalize_visualization_value(value: &serde_json::Value) -> Option<VisualizationRef> {
    let obj = value.as_object()?;
    let raw_path = obj.get("path")?.as_str()?;
    let local_path = raw_path.trim();
    if local_path.is_empty()
        || local_path.encode_utf16().count() > MAX_VIS_PATH_LEN
        || local_path.len() > MAX_VIS_PATH_LEN
        || local_path.chars().any(|c| (c as u32) < 32)
    {
        return None;
    }
    if local_path.starts_with("//") || has_uri_scheme(local_path) {
        return None;
    }
    if !(ends_with_ignore_ascii_case(local_path, ".html")
        || ends_with_ignore_ascii_case(local_path, ".htm"))
    {
        return None;
    }
    let title = obj
        .get("title")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|t| !t.is_empty() && t.encode_utf16().count() <= MAX_VIS_TITLE_LEN)
        .map(ToString::to_string);
    let mode = obj
        .get("mode")
        .and_then(|v| v.as_str())
        .filter(|&m| m == "wide")
        .map(ToString::to_string);
    Some(VisualizationRef {
        path: local_path.to_string(),
        title,
        mode,
    })
}

/// Parses one complete standalone visualization protocol line (`visualize{...}`).
pub fn parse_visualization_ref_line(line: &str) -> Option<VisualizationRef> {
    let bytes = line.as_bytes();
    let mut spaces = 0;
    while spaces < bytes.len() && spaces < 3 && bytes[spaces] == b' ' {
        spaces += 1;
    }
    let rest = &line[spaces..];
    let after_prefix = rest.strip_prefix("\u{E200}visualize\u{E202}")?;
    let trimmed = after_prefix.trim_end_matches([' ', '\t', '\r']);
    let json_str = trimmed.strip_suffix('\u{E201}')?;
    if !json_str.starts_with('{')
        || !json_str.ends_with('}')
        || json_str.len() > MAX_VIS_JSON_LEN
        || json_str.encode_utf16().count() > MAX_VIS_JSON_LEN
    {
        return None;
    }
    let value: serde_json::Value = serde_json::from_str(json_str).ok()?;
    normalize_visualization_value(&value)
}

/// Encodes a validated `VisualizationRef` into a `riffet-visualize:...` href.
pub fn encode_visualization_href(reference: &VisualizationRef) -> String {
    let json = serde_json::to_string(reference).unwrap_or_default();
    format!(
        "{VISUALIZATION_HREF_PREFIX}{}",
        percent_encode_uri_component(&json)
    )
}

/// Decodes and re-validates a `riffet-visualize:...` href.
pub fn decode_visualization_href(href: &str) -> Option<VisualizationRef> {
    let encoded = href.strip_prefix(VISUALIZATION_HREF_PREFIX)?;
    let json = percent_decode_strict(encoded)?;
    if json.len() > MAX_VIS_JSON_LEN || json.encode_utf16().count() > MAX_VIS_JSON_LEN {
        return None;
    }
    let value: serde_json::Value = serde_json::from_str(&json).ok()?;
    normalize_visualization_value(&value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sandbox_prefixed_images_resolve_to_local_paths() {
        assert_eq!(
            local_image_path("sandbox:/mnt/data/design/work.png"),
            Some("/mnt/data/design/work.png".to_string())
        );
        assert_eq!(
            local_image_path("SANDBOX:/mnt/data/design/work.png"),
            Some("/mnt/data/design/work.png".to_string())
        );
        // Host-like schemes and app routes must not become local files.
        assert_eq!(local_image_path("sandbox://host/work.png"), None);
        assert_eq!(local_image_path("sandbox:/api/projects/x/file"), None);
    }

    #[test]
    fn sandbox_prefixed_links_keep_file_or_text_classification() {
        let (kind, path, line) =
            markdown_link_target("sandbox:/mnt/data/design/page.html", Some("设计稿"));
        assert_eq!(kind, LinkKind::File);
        assert_eq!(path.as_deref(), Some("/mnt/data/design/page.html"));
        assert_eq!(line, 0);

        let (kind, path, _) = markdown_link_target("sandbox://host/page.html", None);
        assert_eq!(kind, LinkKind::Text);
        assert!(path.is_none());
    }
}
