//! Remote sync has a narrower glob grammar than git. In particular a nested
//! .gitignore anchors even bare names to its directory. Last match wins.
use crate::{AppError, Result};
use regex::Regex;
use std::borrow::Cow;

pub(super) struct Rule {
    negated: bool,
    directory: bool,
    segment: bool,
    matcher: Regex,
}

// JS RegExp without the u flag consumes one UTF-16 code unit per '?'. Remap
// surrogate units outside the BMP to preserve that behavior on Unicode paths.
fn units(text: &str) -> Cow<'_, str> {
    if !text.as_bytes().iter().any(|b| *b >= 0xf0) {
        return Cow::Borrowed(text);
    }
    Cow::Owned(
        text.encode_utf16()
            .map(|u| {
                char::from_u32(u as u32)
                    .unwrap_or_else(|| char::from_u32(0x10000 + u as u32 - 0xd800).unwrap())
            })
            .collect(),
    )
}

pub(super) fn extend<'a>(
    rules: &mut Vec<Rule>,
    lines: impl Iterator<Item = &'a str>,
    prefix: &str,
) -> Result<()> {
    for raw in lines {
        let line = raw.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let negated = line.starts_with('!');
        let line = line.strip_prefix('!').unwrap_or(line).trim();
        let directory = line.ends_with('/');
        let line = line.strip_suffix('/').unwrap_or(line);
        if line.is_empty() {
            continue;
        }
        let segment = prefix.is_empty() && !line.contains('/');
        let line = line.strip_prefix('/').unwrap_or(line);
        let pattern = if prefix.is_empty() {
            line.to_owned()
        } else {
            format!("{prefix}/{line}")
        };
        let pattern = units(&pattern);
        let mut source = String::from("^");
        let mut chars = pattern.chars().peekable();
        while let Some(ch) = chars.next() {
            match ch {
                '*' if chars.next_if_eq(&'*').is_some() => {
                    if chars.next_if_eq(&'/').is_some() {
                        source.push_str("(?:.*/)?");
                    } else {
                        source.push_str(".*");
                    }
                }
                '*' => source.push_str("[^/]*"),
                '?' => source.push_str("[^/]"),
                c => source.push_str(&regex::escape(&c.to_string())),
            }
        }
        source.push('$');
        let matcher = Regex::new(&source)
            .map_err(|_| AppError::new("INVALID_INPUT", "Invalid sync exclude pattern"))?;
        rules.push(Rule {
            negated,
            directory,
            segment,
            matcher,
        });
    }
    Ok(())
}

pub(super) fn ignored(rules: &[Rule], path: &str, is_dir: bool) -> bool {
    let rel = units(path);
    rules
        .iter()
        .rev()
        .find(|rule| {
            let mut current = rel.as_ref();
            if rule.directory && !is_dir {
                let Some((parent, _)) = current.rsplit_once('/') else {
                    return false;
                };
                current = parent;
            }
            if rule.segment {
                return current.split('/').any(|s| rule.matcher.is_match(s));
            }
            loop {
                if rule.matcher.is_match(current) {
                    return true;
                }
                let Some((parent, _)) = current.rsplit_once('/') else {
                    return false;
                };
                current = parent;
            }
        })
        .is_some_and(|rule| !rule.negated)
}
