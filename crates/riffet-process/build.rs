use std::{env, process::Command};

fn main() {
    println!("cargo:rerun-if-changed=port.c");
    println!("cargo:rerun-if-env-changed=CC");
    println!("cargo:rerun-if-env-changed=MACOSX_DEPLOYMENT_TARGET");
    if env::var("CARGO_CFG_TARGET_OS").unwrap() != "macos" {
        return;
    }
    let out = env::var("OUT_DIR").unwrap();
    let arch = if env::var("CARGO_CFG_TARGET_ARCH").unwrap() == "aarch64" {
        "arm64"
    } else {
        "x86_64"
    };
    let cc = env::var("CC")
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "cc".into());
    let obj = format!("{out}/port.o");
    let mut cmd = Command::new(&cc);
    cmd.args(["-arch", arch, "-O2", "-c", "port.c", "-o", &obj]);
    if !env::var("MACOSX_DEPLOYMENT_TARGET").is_ok_and(|v| !v.is_empty()) {
        cmd.env("MACOSX_DEPLOYMENT_TARGET", "13.0");
    }
    assert!(cmd.status().unwrap().success());
    assert!(Command::new("ar")
        .args(["rcs", &format!("{out}/libport.a"), &obj])
        .status()
        .unwrap()
        .success());
    println!("cargo:rustc-link-search=native={out}");
    println!("cargo:rustc-link-lib=static=port");
}
