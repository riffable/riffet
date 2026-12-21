use riffet_index::cli;

fn main() {
    tune_allocator();
    let args: Vec<String> = std::env::args().collect();
    let code = cli::run(args);
    std::process::exit(code);
}

/// Inspect `--threads <n>` from CLI args or `RIFFET_INDEX_THREADS` env var
/// (falling back to 4 when unset or 0) before the allocator creates arenas.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn configured_threads_hint() -> usize {
    let mut from_args: Option<usize> = None;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if arg == "--threads" {
            if let Some(val) = args.next() {
                if let Ok(n) = val.parse::<usize>() {
                    from_args = Some(n);
                }
            }
        } else if let Some(val) = arg.strip_prefix("--threads=") {
            if let Ok(n) = val.parse::<usize>() {
                from_args = Some(n);
            }
        }
    }
    if let Some(n) = from_args.filter(|&n| n > 0) {
        return n;
    }
    std::env::var("RIFFET_INDEX_THREADS")
        .ok()
        .and_then(|v| v.trim().parse::<usize>().ok())
        .filter(|&n| n > 0)
        .unwrap_or(4)
}

/// The parallel symbol/trigram builds fan out across many rayon threads; glibc
/// otherwise creates up to `8 * cores` malloc arenas, and each retains freed
/// build transient memory, inflating daemon RSS long after the build. Cap the
/// arena count so `malloc_trim` can return the bulk of that memory. No-op on
/// non-glibc targets.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn tune_allocator() {
    let arenas = configured_threads_hint().clamp(1, 4) as libc::c_int;
    // SAFETY: `mallopt` is process-global and called before any worker pool or
    // heavy allocation; `M_ARENA_MAX` is a valid option.
    unsafe {
        libc::mallopt(libc::M_ARENA_MAX, arenas);
    }
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
fn tune_allocator() {}
