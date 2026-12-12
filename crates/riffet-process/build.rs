use std::{env, process::Command};

fn main() {
    println!("cargo:rerun-if-changed=port.c");
    if env::var("CARGO_CFG_TARGET_OS").unwrap() != "macos" {
        return;
    }
    let out = env::var("OUT_DIR").unwrap();
    let arch = if env::var("CARGO_CFG_TARGET_ARCH").unwrap() == "aarch64" {
        "arm64"
    } else {
        "x86_64"
    };
    let obj = format!("{out}/port.o");
    assert!(Command::new("cc")
        .args(["-arch", arch, "-O2", "-c", "port.c", "-o", &obj])
        .status()
        .unwrap()
        .success());
    assert!(Command::new("ar")
        .args(["rcs", &format!("{out}/libport.a"), &obj])
        .status()
        .unwrap()
        .success());
    println!("cargo:rustc-link-search=native={out}");
    println!("cargo:rustc-link-lib=static=port");
}
