use riffet_index::cli;

fn main() {
    tune_allocator();
    let args: Vec<String> = std::env::args().collect();
    let code = cli::run(args);
    std::process::exit(code);
}

/// The parallel symbol/trigram builds fan out across many rayon threads; glibc
/// otherwise creates up to `8 * cores` malloc arenas, and each retains freed
/// build transient memory, inflating daemon RSS long after the build. Cap the
/// arena count so `malloc_trim` can return the bulk of that memory. No-op on
/// non-glibc targets.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn tune_allocator() {
    // SAFETY: `mallopt` is process-global and called before any worker pool or
    // heavy allocation; `M_ARENA_MAX` is a valid option.
    unsafe {
        libc::mallopt(libc::M_ARENA_MAX, 4);
    }
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
fn tune_allocator() {}
