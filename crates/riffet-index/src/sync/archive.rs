//! Emit the wire format used by remote-sync.ts. Compression is handled by
//! the existing Node zlib transform after the backpressured stdout pipe.
use super::{contained_link, Request};
use crate::{scope::ScanRoot, AppError, Result};
use serde_json::json;
use std::io::{self, Read, Write};
use std::os::unix::fs::MetadataExt;

const BLOCK: usize = 512;

fn octal(field: &mut [u8], value: u64) {
    let len = field.len() - 1;
    let text = format!("{value:0len$o}");
    field[..len].copy_from_slice(&text.as_bytes()[text.len() - len..]);
}

fn name(field: &mut [u8], value: &str) {
    let mut len = value.len().min(99);
    while !value.is_char_boundary(len) {
        len -= 1;
    }
    field[..len].copy_from_slice(&value.as_bytes()[..len]);
}

fn header(
    out: &mut impl Write,
    path: &str,
    mode: u32,
    size: u64,
    modified: i64,
    kind: u8,
    link: &str,
) -> io::Result<()> {
    let mut buf = [0; BLOCK];
    name(&mut buf[..100], path);
    octal(&mut buf[100..108], u64::from(mode & 0o777));
    octal(&mut buf[108..116], 0);
    octal(&mut buf[116..124], 0);
    octal(&mut buf[124..136], size);
    octal(&mut buf[136..148], modified.max(0) as u64);
    buf[148..156].fill(b' ');
    buf[156] = kind;
    name(&mut buf[157..257], link);
    buf[257..265].copy_from_slice(b"ustar\x0000");
    let checksum = buf.iter().map(|&b| u64::from(b)).sum();
    buf[154] = 0;
    octal(&mut buf[148..155], checksum);
    out.write_all(&buf)
}

fn pad(out: &mut impl Write, size: u64) -> io::Result<()> {
    let fill = (BLOCK - size as usize % BLOCK) % BLOCK;
    out.write_all(&[0; BLOCK][..fill])
}

fn pax(out: &mut impl Write, path: &str, link: &str) -> io::Result<()> {
    let mut extra = String::new();
    for (key, val) in [("path", path), ("linkpath", link)] {
        if val.len() <= 99 && val.bytes().all(|b| (32..=126).contains(&b)) {
            continue;
        }
        let body = format!(" {key}={val}\n");
        let mut len = body.len() + 1;
        while len != body.len() + len.to_string().len() {
            len = body.len() + len.to_string().len();
        }
        extra.push_str(&format!("{len}{body}"));
    }
    if !extra.is_empty() {
        let size = extra.len() as u64;
        header(out, "PaxHeader", 0o644, size, 0, b'x', "")?;
        out.write_all(extra.as_bytes())?;
        pad(out, size)?;
    }
    Ok(())
}

pub(super) fn pack(
    req: &Request,
    root: &ScanRoot,
    out: &mut impl Write,
) -> Result<serde_json::Value> {
    let mut files = 0;
    let mut total = 0;
    for path in &req.paths {
        let abs = req.root.join(path);
        if let Some(parent) = abs.parent() {
            if parent != req.root {
                match std::fs::canonicalize(parent) {
                    Ok(resolved) if resolved != parent => {
                        return Err(AppError::new(
                            "PATH_ESCAPE",
                            "Invalid sync parent directory",
                        ))
                    }
                    Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                    Err(error) => return Err(error.into()),
                    _ => {}
                }
            }
        }
        let Ok(meta) = abs.symlink_metadata() else {
            continue;
        };
        if meta.is_symlink() {
            let Some(link) = contained_link(&req.root, path)? else {
                continue;
            };
            pax(out, path, &link)?;
            header(out, path, meta.mode(), 0, meta.mtime(), b'2', &link)?;
        } else if meta.is_file() {
            let file = root.open_relative(path)?;
            let meta = file.metadata()?;
            if !meta.is_file() {
                continue;
            }
            let size = meta.len();
            if size > req.max_bytes - total {
                return Err(AppError::new(
                    "SYNC_TOO_LARGE",
                    format!("Sync archive exceeds {} bytes", req.max_bytes),
                ));
            }
            total += size;
            pax(out, path, "")?;
            header(out, path, meta.mode(), size, meta.mtime(), b'0', "")?;
            let written = io::copy(&mut file.take(size), out)?;
            if written < size {
                return Err(AppError::new(
                    "IO_ERROR",
                    "Sync source file shrank during transfer",
                ));
            }
            pad(out, size)?;
        } else {
            continue;
        }
        files += 1;
    }
    out.write_all(&[0; BLOCK * 2])?;
    Ok(json!({"filesPacked":files,"rawBytes":total}))
}
