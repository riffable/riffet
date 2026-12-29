//! Decode only. The server remains the sole owner of destination permissions,
//! temporary files, atomic renames and the optional deletion list.
use crate::{AppError, Result};
use serde_json::json;
use std::io::{self, BufReader, BufWriter, Read, Write};

const BLOCK: usize = 512;
fn invalid() -> AppError {
    AppError::new("INVALID_INPUT", "Invalid or truncated sync archive")
}

fn field(bytes: &[u8]) -> Result<&str> {
    let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
    std::str::from_utf8(&bytes[..end]).map_err(|_| invalid())
}
fn octal(bytes: &[u8]) -> Result<u64> {
    let digits = field(bytes)?.trim();
    if digits.is_empty() {
        return Ok(0);
    }
    u64::from_str_radix(digits, 8).map_err(|_| invalid())
}

#[derive(Default)]
struct Pax {
    path: Option<String>,
    link: Option<String>,
    size: Option<u64>,
}

fn parse_pax(mut raw: &[u8]) -> Result<Pax> {
    let mut pax = Pax::default();
    while !raw.is_empty() {
        let sep = raw.iter().position(|&c| c == b' ').ok_or_else(invalid)?;
        let len = std::str::from_utf8(&raw[..sep])
            .ok()
            .and_then(|s| s.parse::<usize>().ok())
            .ok_or_else(invalid)?;
        if len <= sep + 1 || len > raw.len() || raw[len - 1] != b'\n' {
            return Err(invalid());
        }
        let entry = std::str::from_utf8(&raw[sep + 1..len - 1]).map_err(|_| invalid())?;
        let (key, value) = entry.split_once('=').ok_or_else(invalid)?;
        match key {
            "path" => pax.path = Some(value.to_owned()),
            "linkpath" => pax.link = Some(value.to_owned()),
            "size" => pax.size = Some(value.parse().map_err(|_| invalid())?),
            _ => {}
        }
        raw = &raw[len..];
    }
    Ok(pax)
}

fn copy(input: &mut impl Read, out: &mut impl Write, size: u64) -> Result<()> {
    if io::copy(&mut input.take(size), out)? != size {
        return Err(invalid());
    }
    Ok(())
}

pub(super) fn decode(max_files: usize, max_bytes: u64) -> Result<()> {
    let mut input = BufReader::new(io::stdin().lock());
    let mut out = BufWriter::new(io::stdout().lock());
    // The client does not start feeding data until this version byte arrives.
    out.write_all(&[1])?;
    out.flush()?;
    let mut pending = None;
    let mut left = max_bytes;
    let mut count = 0;
    let mut header = [0u8; BLOCK];
    loop {
        input.read_exact(&mut header).map_err(|_| invalid())?;
        if header.iter().all(|&b| b == 0) {
            input.read_exact(&mut header).map_err(|_| invalid())?;
            if pending.is_some() || header.iter().any(|&b| b != 0) {
                return Err(invalid());
            }
            // Consume final padding and wait for a successful decompressor EOF.
            loop {
                let n = input.read(&mut header)?;
                if n == 0 {
                    break;
                }
                if header[..n].iter().any(|&b| b != 0) {
                    return Err(invalid());
                }
            }
            out.write_all(&0u32.to_le_bytes())?;
            out.flush()?;
            return Ok(());
        }
        let checksum = octal(&header[148..156])?;
        header[148..156].fill(b' ');
        if header.iter().map(|&b| b as u64).sum::<u64>() != checksum {
            return Err(invalid());
        }
        let kind = header[156];
        let mut size = octal(&header[124..136])?;
        if kind == b'x' {
            if size > 64 * 1024 || size == 0 || pending.is_some() {
                return Err(invalid());
            }
            let mut data = vec![0; size as usize];
            input.read_exact(&mut data).map_err(|_| invalid())?;
            pending = Some(parse_pax(&data)?);
        } else {
            let pax = pending.take().unwrap_or_default();
            size = pax.size.unwrap_or(size);
            if size > left {
                return Err(AppError::new(
                    "SYNC_TOO_LARGE",
                    format!("Sync archive exceeds {max_bytes} bytes"),
                ));
            }
            left -= size;
            if matches!(kind, b'0' | 0 | b'2') {
                count += 1;
                if count > max_files {
                    return Err(super::too_many(max_files));
                }
                let path = match pax.path {
                    Some(path) => path,
                    None => {
                        let prefix = field(&header[345..500])?;
                        let name = field(&header[..100])?;
                        if prefix.is_empty() {
                            name.to_owned()
                        } else {
                            format!("{prefix}/{name}")
                        }
                    }
                };
                let link = match pax.link {
                    Some(link) => link,
                    None => field(&header[157..257])?.to_owned(),
                };
                let meta = serde_json::to_vec(&json!({
                    "entryPath":path,"linkTarget":link,
                    "typeflag":if kind==b'2'{"2"}else{"0"},
                    "entrySize":if kind==b'2'{0}else{size},
                    "mode":octal(&header[100..108])? & 0o777,
                    "mtimeSec":octal(&header[136..148])?,
                }))?;
                out.write_all(&(meta.len() as u32).to_le_bytes())?;
                out.write_all(&meta)?;
            }
            if kind == b'0' || kind == 0 {
                copy(&mut input, &mut out, size)?;
            } else {
                copy(&mut input, &mut io::sink(), size)?;
            }
        }
        let padding = (BLOCK - size as usize % BLOCK) % BLOCK;
        copy(&mut input, &mut io::sink(), padding as u64)?;
    }
}
