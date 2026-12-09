use std::env;
use std::path::PathBuf;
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

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let script = manifest_dir.join("scripts/build-libghostty-vt.sh");
    let patch = manifest_dir.join("patches/vt-1.0.2-screen-formatter.patch");

    println!("cargo:rerun-if-changed={}", script.display());
    println!("cargo:rerun-if-changed={}", patch.display());
    println!("cargo:rerun-if-env-changed=RIFFET_VT_OPTIMIZE");
    println!("cargo:rerun-if-env-changed=RIFFET_VT_SIMD");
    println!("cargo:rerun-if-env-changed=RIFFET_VT_TARGET");
    println!("cargo:rerun-if-env-changed=RIFFET_VT_ZIG_TARGET");
    println!("cargo:rerun-if-env-changed=LIBGHOSTTY_VT_TARGET");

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
