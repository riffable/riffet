use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

fn map_target(rust_target: &str) -> (&'static str, Option<&'static str>) {
    match rust_target {
        "aarch64-apple-darwin" => ("aarch64-macos", Some("aarch64-macos")),
        "x86_64-apple-darwin" => ("x86_64-macos", Some("x86_64-macos")),
        "x86_64-unknown-linux-musl" => ("x86_64-linux-musl", Some("x86_64-linux-musl")),
        "aarch64-unknown-linux-musl" => ("aarch64-linux-musl", Some("aarch64-linux-musl")),
        "x86_64-unknown-linux-gnu" => ("x86_64-linux", Some("x86_64-linux-gnu")),
        "aarch64-unknown-linux-gnu" => ("aarch64-linux", Some("aarch64-linux-gnu")),
        _ => ("native", None),
    }
}

/// Minimal dependency-free FIPS 180-4 SHA-256 matching Node `crypto.createHash('sha256')`.
struct Sha256 {
    state: [u32; 8],
    buf: [u8; 64],
    buf_len: usize,
    total_len: u64,
}

impl Sha256 {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];

    fn new() -> Self {
        Self {
            state: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
                0x5be0cd19,
            ],
            buf: [0u8; 64],
            buf_len: 0,
            total_len: 0,
        }
    }

    fn compress(state: &mut [u32; 8], block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(Self::K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }

        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }

    fn update(&mut self, mut data: &[u8]) {
        self.total_len = self.total_len.wrapping_add(data.len() as u64);
        if self.buf_len > 0 {
            let take = (64 - self.buf_len).min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            data = &data[take..];
            if self.buf_len == 64 {
                let block = self.buf;
                Self::compress(&mut self.state, &block);
                self.buf_len = 0;
            }
        }
        while data.len() >= 64 {
            let block: &[u8; 64] = data[..64].try_into().unwrap();
            Self::compress(&mut self.state, block);
            data = &data[64..];
        }
        if !data.is_empty() {
            self.buf[..data.len()].copy_from_slice(data);
            self.buf_len = data.len();
        }
    }

    fn finalize_hex(mut self) -> String {
        let bit_len = self.total_len.wrapping_mul(8);
        self.update(&[0x80]);
        if self.buf_len > 56 {
            let pad = 64 - self.buf_len;
            self.update(&[0u8; 64][..pad]);
        }
        let pad = 56 - self.buf_len;
        if pad > 0 {
            self.update(&[0u8; 56][..pad]);
        }
        self.update(&bit_len.to_be_bytes());
        let mut hex = String::with_capacity(64);
        for word in self.state {
            use std::fmt::Write;
            let _ = write!(&mut hex, "{:08x}", word);
        }
        hex
    }
}

fn collect_files(dir: &Path, base_dir: &Path, prefix: &str, out: &mut Vec<String>) {
    if !dir.exists() {
        return;
    }
    println!("cargo:rerun-if-changed={}", dir.display());
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<_> = rd.filter_map(|e| e.ok()).collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let path = entry.path();
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_dir() {
            collect_files(&path, base_dir, prefix, out);
        } else if ft.is_file() {
            if let Ok(rel) = path.strip_prefix(base_dir) {
                let rel_str = rel
                    .components()
                    .map(|c| c.as_os_str().to_string_lossy().into_owned())
                    .collect::<Vec<_>>()
                    .join("/");
                if prefix.is_empty() {
                    out.push(rel_str);
                } else {
                    out.push(format!("{}{}", prefix, rel_str));
                }
            }
        }
    }
}

/// Deterministic SHA-256 over the exact same crate input set and byte layout as
/// `scripts/native-build-lib.mjs` and `apps/server/src/terminal/mux-bin.ts#computeCrateSourceHash`.
fn compute_source_hash(crate_dir: &Path) -> String {
    let mut files = Vec::new();
    for fixed in [
        "Cargo.toml",
        "Cargo.lock",
        "build.rs",
        "scripts/build-libghostty-vt.sh",
    ] {
        if crate_dir.join(fixed).is_file() {
            files.push(fixed.to_string());
        }
    }
    collect_files(&crate_dir.join("src"), crate_dir, "", &mut files);
    collect_files(&crate_dir.join("patches"), crate_dir, "", &mut files);

    let proc_core_dir = crate_dir.join("../riffet-proc-core");
    if proc_core_dir.join("Cargo.toml").is_file() {
        files.push("../riffet-proc-core/Cargo.toml".to_string());
    }
    collect_files(
        &proc_core_dir.join("src"),
        &proc_core_dir,
        "../riffet-proc-core/",
        &mut files,
    );

    files.sort();

    let mut hasher = Sha256::new();
    for rel in &files {
        let full = crate_dir.join(rel);
        println!("cargo:rerun-if-changed={}", full.display());
        let bytes = fs::read(&full).unwrap_or_else(|e| {
            panic!("failed to read {} for build hash: {}", full.display(), e)
        });
        hasher.update(rel.as_bytes());
        hasher.update(&[0u8]);
        hasher.update(&bytes);
        hasher.update(&[0u8]);
    }
    hasher.finalize_hex()
}

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let script = manifest_dir.join("scripts/build-libghostty-vt.sh");
    let patch = manifest_dir.join("patches/vt-1.0.2-screen-formatter.patch");

    println!("cargo:rerun-if-changed={}", script.display());
    println!("cargo:rerun-if-changed={}", patch.display());
    println!("cargo:rerun-if-env-changed=RIFFET_VT_OPTIMIZE");
    println!("cargo:rerun-if-env-changed=RIFFET_VT_SIMD");
    println!("cargo:rerun-if-env-changed=RIFFET_VT_CPU");
    println!("cargo:rerun-if-env-changed=RIFFET_VT_TARGET");
    println!("cargo:rerun-if-env-changed=RIFFET_VT_ZIG_TARGET");
    println!("cargo:rerun-if-env-changed=LIBGHOSTTY_VT_TARGET");
    // The build script picks these up for the Zig toolchain / download mirror; rebuild when they change.
    println!("cargo:rerun-if-env-changed=RIFFET_ZIG_BIN");
    println!("cargo:rerun-if-env-changed=RIFFET_ZIG_MIRROR");

    let build_hash = compute_source_hash(&manifest_dir);
    println!("cargo:rustc-env=RIFFET_MUX_BUILD_HASH={}", build_hash);

    // Windows builds use native Win32 ConPTY + kernel32 FFI and do not link libghostty-vt.
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        return;
    }

    let rust_target = env::var("TARGET").unwrap_or_default();
    let host = env::var("HOST").unwrap_or_default();
    let (target_dir_name, zig_target) = map_target(&rust_target);

    let mut cmd = Command::new(&script);
    if let Ok(explicit) = env::var("LIBGHOSTTY_VT_TARGET") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            cmd.env("RIFFET_VT_TARGET", trimmed);
            cmd.env("RIFFET_VT_ZIG_TARGET", trimmed);
        }
    } else {
        if target_dir_name != "native" {
            cmd.env("RIFFET_VT_TARGET", target_dir_name);
        }
        if rust_target != host {
            if let Some(zt) = zig_target {
                cmd.env("RIFFET_VT_ZIG_TARGET", zt);
            }
        }
    }

    let output = cmd
        .output()
        .expect("failed to execute scripts/build-libghostty-vt.sh");
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        panic!(
            "build-libghostty-vt.sh failed with status {}: {}",
            output.status, stderr
        );
    }

    let vt_dir = String::from_utf8(output.stdout)
        .expect("non-utf8 path from build-libghostty-vt.sh")
        .trim()
        .to_string();
    let lib_dir = PathBuf::from(&vt_dir).join("lib");

    println!("cargo:rustc-link-search=native={}", lib_dir.display());
    println!("cargo:rustc-link-lib=static=ghostty-vt");
}
