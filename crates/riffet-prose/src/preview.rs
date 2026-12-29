//! Read-only file preview projections. The worker owns encoding selection, output limits,
//! table rendering, archive labels and HTML escaping.
use serde::de::{IgnoredAny, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Request {
    Table {
        separator: char,
        rows: usize,
        columns: usize,
        cell: usize,
        characters: usize,
    },
    Tar {
        entries: usize,
    },
    Json {
        items: usize,
    },
    Jsonl {
        items: usize,
    },
}

pub(super) fn project(data: &[u8], request: &str) -> Option<Vec<u8>> {
    match serde_json::from_str(request).ok()? {
        Request::Table {
            separator,
            rows,
            columns,
            cell,
            characters,
        } => {
            let source = std::str::from_utf8(data).ok()?;
            let table = table(source, separator, rows, columns, cell, characters)?;
            serde_json::to_vec(&table).ok()
        }
        Request::Tar { entries } => serde_json::to_vec(&tar(data, entries)?).ok(),
        Request::Json { items } => {
            let mut de = serde_json::Deserializer::from_slice(data);
            let prefix = de.deserialize_seq(ArrayPrefix { data, items }).ok()??;
            de.end().ok()?;
            serde_json::to_vec(&serde_json::json!({ "end": prefix.len() })).ok()
        }
        Request::Jsonl { items } => {
            let mut lines = 0;
            let mut end = 0;
            for line in std::str::from_utf8(data).ok()?.split_inclusive('\n') {
                if lines < items {
                    end += line.len();
                }
                if line.as_bytes()[0].is_ascii_graphic() || !line.trim_matches(js_space).is_empty()
                {
                    lines += 1;
                }
            }
            if lines <= items {
                return None;
            }
            serde_json::to_vec(&serde_json::json!({ "end": end, "totalLines": lines })).ok()
        }
    }
}

// Keep the original bytes so object ordering, duplicate fields and numbers are still
// interpreted by JSON.parse. Validate the discarded tail without materializing its values.
struct ArrayPrefix<'a> {
    data: &'a [u8],
    items: usize,
}

impl<'de> Visitor<'de> for ArrayPrefix<'de> {
    type Value = Option<&'de [u8]>;

    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("a JSON array")
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        for _ in 1..self.items {
            if seq.next_element::<IgnoredAny>()?.is_none() {
                return Ok(None);
            }
        }
        let Some(last) = seq.next_element::<&serde_json::value::RawValue>()? else {
            return Ok(None);
        };
        let mut clipped = false;
        while seq.next_element::<IgnoredAny>()?.is_some() {
            clipped = true;
        }
        // from_slice borrows the last element directly from the input.
        let start = last.get().as_ptr() as usize - self.data.as_ptr() as usize;
        Ok(clipped.then(|| &self.data[..start + last.get().len()]))
    }
}

#[derive(Default, Serialize)]
struct Table {
    rows: Vec<Vec<String>>,
    columns: usize,
    clipped: bool,
}

fn table(
    text: &str,
    separator: char,
    max_rows: usize,
    max_columns: usize,
    max_cell: usize,
    mut remaining: usize,
) -> Option<Table> {
    let mut result = Table::default();
    let mut row = Vec::new();
    let mut field = String::new();
    let mut units = 0;
    let mut clipped = false;
    let mut start = true;
    let mut quoted = false;
    let mut chars = text.chars().peekable();
    loop {
        let next = chars.next();
        if next.is_none() && row.is_empty() && start {
            break;
        }
        if result.rows.len() == max_rows {
            result.clipped = true;
            break;
        }
        if let Some(ch) = next {
            if quoted && ch == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                } else {
                    quoted = false;
                    continue;
                }
            } else if !quoted && start && ch == '"' {
                quoted = true;
                start = false;
                continue;
            }
            if quoted || (ch != separator && ch != '\r' && ch != '\n') {
                start = false;
                if row.len() < max_columns {
                    let limit = max_cell.min(remaining);
                    if units >= limit {
                        clipped = true;
                    } else {
                        units += ch.len_utf16();
                        // A JS cell can end in a lone high surrogate. Let the JS parser preserve it.
                        if units > limit {
                            return None;
                        }
                        field.push(ch);
                    }
                }
                continue;
            }
            if ch == '\r' && chars.peek() == Some(&'\n') {
                chars.next();
            }
        }
        if row.len() < max_columns {
            if clipped {
                field.push('…');
            }
            row.push(std::mem::take(&mut field));
            remaining -= units;
            result.clipped |= clipped;
        } else {
            result.clipped = true;
        }
        units = 0;
        clipped = false;
        start = true;
        if next != Some(separator) {
            result.columns = result.columns.max(row.len());
            result.rows.push(std::mem::take(&mut row));
        }
        if next.is_none() {
            break;
        }
    }
    Some(result)
}

fn js_space(c: char) -> bool {
    c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace())
}

// Each TAR text field is an independent UTF-8 decode, stopping at NUL.
fn field(bytes: &[u8]) -> String {
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
    String::from_utf8_lossy(&bytes[..end]).into_owned()
}

#[derive(Serialize)]
struct Archive {
    entries: Vec<(String, usize, u8)>,
}

fn tar(data: &[u8], limit: usize) -> Option<Archive> {
    let mut entries = Vec::new();
    let mut next_name = None;
    let mut offset = 0;
    while offset + 512 <= data.len() && entries.len() < limit {
        let header = &data[offset..offset + 512];
        if header.iter().all(|&b| b == 0) {
            break;
        }
        let raw = field(&header[124..136]);
        let digits = raw.trim_matches(js_space);
        if !digits.bytes().all(|b| matches!(b, b'0'..=b'7')) {
            return None;
        }
        let size = usize::from_str_radix(digits, 8).ok()?;
        offset += 512;
        if size > data.len() - offset {
            return None;
        }
        let long = next_name.take();
        match header[156] {
            b'L' => next_name = Some(field(&data[offset..offset + size.min(4096)])),
            b'x' | b'g' => {}
            flag => {
                let name = long.unwrap_or_else(|| {
                    let mut prefix = field(&header[345..500]);
                    if !prefix.is_empty() {
                        prefix.push('/');
                    }
                    prefix.push_str(&field(&header[..100]));
                    prefix
                });
                entries.push((name, size, flag));
            }
        }
        offset += size.div_ceil(512) * 512;
    }
    Some(Archive { entries })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_prefix_validates_the_whole_array_and_preserves_the_source() {
        let request = r#"{"kind":"json","items":1}"#;
        let source = br#"[{"k":0,"k":1e999},true]"#;
        let result = project(source, request).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&result).unwrap();
        let end = value["end"].as_u64().unwrap() as usize;
        assert_eq!(&source[..end], br#"[{"k":0,"k":1e999}"#);
        assert!(project(br#"[{},true,]"#, request).is_none());
        assert!(project(br#"[{},true] []"#, request).is_none());
    }
}
