//! Project a bounded block of complete JSONL records. Keep original JSON scalar tokens so JS
//! observes the same number spelling, string escapes and charged bytes as the streaming reader.
use serde::de::{DeserializeSeed, Error, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::{value::RawValue, Value};
use std::ffi::{c_char, CString};
use std::fmt::{self, Write};

struct Row<'a> {
    out: &'a mut String,
    bytes: usize,
    entries: usize,
    key_limit: usize,
}

struct Field<'a, 'out> {
    schema: &'a Value,
    row: &'a mut Row<'out>,
}

impl<'de> DeserializeSeed<'de> for Field<'_, '_> {
    type Value = ();

    fn deserialize<D: Deserializer<'de>>(self, de: D) -> Result<(), D::Error> {
        if self.schema.is_object() {
            return de.deserialize_any(self);
        }
        let raw = <&RawValue>::deserialize(de)?.get();
        // A type mismatch or a suppressed URL can remove a previously selected duplicate key.
        // Leave these rows to the streaming reader, which also owns the exact overflow point.
        if raw.starts_with(['[', '{'])
            || (self.schema == "url"
                && raw
                    .as_bytes()
                    .get(..6)
                    .is_some_and(|s| s.eq_ignore_ascii_case(b"\"data:")))
        {
            return Err(D::Error::custom("omitted field"));
        }
        self.row.bytes += raw.len();
        self.row.out.push_str(raw);
        Ok(())
    }
}

impl<'de> Visitor<'de> for Field<'_, '_> {
    type Value = ();

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("projected object or array")
    }

    fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<(), M::Error> {
        let row = self.row;
        row.out.push('{');
        let start = row.out.len();
        // Borrowed keys exclude escapes. For the remaining keys raw and decoded UTF-8 agree.
        while let Some(key) = map.next_key::<&str>()? {
            let Some(schema) = self.schema.get(key) else {
                map.next_value::<IgnoredAny>()?;
                continue;
            };
            if key.len() + 2 > row.key_limit || key == "__proto__" {
                return Err(M::Error::custom("complex key"));
            }
            row.entries += 1;
            row.bytes += key.len() + 3;
            if schema.is_object() {
                row.bytes += 24;
            }
            if row.out.len() > start {
                row.out.push(',');
            }
            row.out.push('"');
            row.out.push_str(key);
            row.out.push_str("\":");
            map.next_value_seed(Field { schema, row })?;
        }
        row.out.push('}');
        Ok(())
    }

    fn visit_seq<S: SeqAccess<'de>>(self, mut seq: S) -> Result<(), S::Error> {
        let schema = self
            .schema
            .get("*")
            .ok_or_else(|| S::Error::custom("unselected array"))?;
        let row = self.row;
        row.out.push('[');
        while seq.next_element_seed(Field { schema, row })?.is_some() {
            row.entries += 1;
            row.bytes += 8 + if schema.is_object() { 24 } else { 0 };
            row.out.push(',');
        }
        if row.out.ends_with(',') {
            row.out.pop();
        }
        row.out.push(']');
        Ok(())
    }
}

fn project(
    input: &str,
    schema: &Value,
    max_bytes: usize,
    max_entries: usize,
    key_limit: usize,
) -> String {
    let mut out = String::with_capacity(input.len());
    out.push('[');
    for line in input.split_terminator('\n') {
        if out.len() > 1 {
            out.push(',');
        }
        let mark = out.len();
        out.push('[');
        let mut row = Row {
            out: &mut out,
            bytes: 0,
            entries: 0,
            key_limit,
        };
        let mut de = serde_json::Deserializer::from_str(line);
        if de
            .deserialize_map(Field {
                schema,
                row: &mut row,
            })
            .is_ok()
            && de.end().is_ok()
            && row.bytes <= max_bytes
            && row.entries <= max_entries
        {
            let _ = write!(row.out, ",{}]", row.bytes);
        } else {
            out.truncate(mark);
            out.push_str("null");
        }
    }
    out.push(']');
    out
}

/// # Safety
/// Node owns both immutable byte ranges until this synchronous call returns. Release with riffet_release.
#[no_mangle]
pub unsafe extern "C" fn riffet_project_json_lines(
    data: *const u8,
    len: usize,
    config: *const u8,
    config_len: usize,
    max_bytes: u32,
    max_entries: u32,
    key_limit: u32,
) -> *mut c_char {
    std::panic::catch_unwind(|| {
        let schema: Value =
            serde_json::from_slice(unsafe { std::slice::from_raw_parts(config, config_len) })
                .ok()?;
        let input = std::str::from_utf8(unsafe { std::slice::from_raw_parts(data, len) }).ok()?;
        let result = project(
            input,
            &schema,
            max_bytes as usize,
            max_entries as usize,
            key_limit as usize,
        );
        Some(CString::new(result).ok()?.into_raw())
    })
    .ok()
    .flatten()
    .unwrap_or(std::ptr::null_mut())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn retains_raw_tokens_and_charges_repeated_fields_before_js_decodes_them() {
        let schema = json!({"a": true, "x": {"*": {"s": true}}, "url": "url"});
        let input = concat!(
            "{\"a\":1.000e3,\"a\":-0,\"unused\":null}\n",
            "{\"x\":[{\"s\":\"\\u1234\"}]}\n",
            "{\"url\":\"data:omitted\"}\n",
            "{\"a\":false}\n"
        );
        // Each a costs 4 plus its raw token. x costs 4 + two containers, an array
        // slot, and the s field with its eight-byte escaped string.
        assert_eq!(
            project(input, &schema, 72, 3, 32),
            r#"[[{"a":1.000e3,"a":-0},17],[{"x":[{"s":"\u1234"}]},72],null,[{"a":false},9]]"#
        );
        assert_eq!(
            project(input, &schema, 16, 3, 32),
            r#"[null,null,null,[{"a":false},9]]"#
        );
    }
}
