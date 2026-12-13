//! Rust-backed `GhosttyAllocator` bridging all `libghostty-vt` heap allocations onto
//! Rust's global allocator (`std::alloc`), eliminating Zig's `SmpAllocator`.
//!
//! Why this is mandatory:
//! When `libghostty-vt` is built without `-Dsimd=true`, `builtin.link_libc` is `false`
//! and `lib.alloc.default(null)` falls back to Zig 0.17.1 `std.heap.smp_allocator`.
//! On high-core-count Linux hosts (e.g. 64 cores), single-threaded growing allocations
//! such as `Writer.Allocating` in `riffet_ghostty_format_screen` trigger a phase-locked
//! slab pump in `SmpAllocator` (`max_alloc_search = 1` + cross-slot frees), mapping new
//! 64 KiB slabs without bound and never unmapping them.
//!
//! Routing every `libghostty-vt` C API call through this `'static` `GhosttyAllocator`
//! unifies all process heap memory under Rust's allocator across Linux (glibc & musl)
//! and macOS while exposing exact live/peak heap accounting for diagnostics.

use std::alloc::{self, Layout};
use std::ffi::c_void;
use std::ptr;
use std::sync::atomic::{AtomicUsize, Ordering};

pub type GhosttyAllocatorAllocFn = extern "C" fn(
    ctx: *mut c_void,
    len: usize,
    alignment: u8,
    ret_addr: usize,
) -> *mut c_void;

pub type GhosttyAllocatorResizeFn = extern "C" fn(
    ctx: *mut c_void,
    memory: *mut c_void,
    memory_len: usize,
    alignment: u8,
    new_len: usize,
    ret_addr: usize,
) -> bool;

pub type GhosttyAllocatorRemapFn = extern "C" fn(
    ctx: *mut c_void,
    memory: *mut c_void,
    memory_len: usize,
    alignment: u8,
    new_len: usize,
    ret_addr: usize,
) -> *mut c_void;

pub type GhosttyAllocatorFreeFn = extern "C" fn(
    ctx: *mut c_void,
    memory: *mut c_void,
    memory_len: usize,
    alignment: u8,
    ret_addr: usize,
);

/// C ABI layout matching `GhosttyAllocatorVtable` (`include/ghostty/vt/allocator.h`).
#[repr(C)]
pub struct GhosttyAllocatorVtable {
    pub alloc: GhosttyAllocatorAllocFn,
    pub resize: Option<GhosttyAllocatorResizeFn>,
    pub remap: Option<GhosttyAllocatorRemapFn>,
    pub free: GhosttyAllocatorFreeFn,
    /// Must remain all NULL for ABI forward-compatibility (`src/lib/allocator.zig`).
    pub reserved: [*mut c_void; 4],
}

// SAFETY: Function pointers and null reserved pointers are immutable and thread-safe.
unsafe impl Sync for GhosttyAllocatorVtable {}

/// C ABI layout matching `GhosttyAllocator` (`include/ghostty/vt/allocator.h`).
#[repr(C)]
pub struct GhosttyAllocator {
    pub ctx: *mut c_void,
    pub vtable: *const GhosttyAllocatorVtable,
}

// SAFETY: `ctx` is null and `vtable` points to an immutable `'static` vtable.
unsafe impl Sync for GhosttyAllocator {}

static LIVE_BYTES: AtomicUsize = AtomicUsize::new(0);
static PEAK_BYTES: AtomicUsize = AtomicUsize::new(0);
static LIVE_ALLOCS: AtomicUsize = AtomicUsize::new(0);

#[inline]
fn decode_align(log2_align: u8) -> Option<usize> {
    if (log2_align as u32) >= usize::BITS {
        return None;
    }
    Some(1usize << (log2_align as u32))
}

#[inline]
fn record_alloc(len: usize) {
    let current = LIVE_BYTES.fetch_add(len, Ordering::Relaxed).saturating_add(len);
    PEAK_BYTES.fetch_max(current, Ordering::Relaxed);
    LIVE_ALLOCS.fetch_add(1, Ordering::Relaxed);
}

#[inline]
fn record_remap(old_len: usize, new_len: usize) {
    if new_len >= old_len {
        let diff = new_len - old_len;
        if diff > 0 {
            let current = LIVE_BYTES
                .fetch_add(diff, Ordering::Relaxed)
                .saturating_add(diff);
            PEAK_BYTES.fetch_max(current, Ordering::Relaxed);
        }
    } else {
        let diff = old_len - new_len;
        LIVE_BYTES.fetch_sub(diff, Ordering::Relaxed);
    }
}

#[inline]
fn record_free(len: usize) {
    LIVE_BYTES.fetch_sub(len, Ordering::Relaxed);
    LIVE_ALLOCS.fetch_sub(1, Ordering::Relaxed);
}

extern "C" fn rust_alloc(
    _ctx: *mut c_void,
    len: usize,
    alignment: u8,
    _ret_addr: usize,
) -> *mut c_void {
    let Some(align) = decode_align(alignment) else {
        return ptr::null_mut();
    };
    if len == 0 {
        // Non-null aligned dangling pointer for zero-length allocations; `rust_free`
        // ignores `memory_len == 0` so this is never passed to `std::alloc::dealloc`.
        return align as *mut c_void;
    }
    let Ok(layout) = Layout::from_size_align(len, align) else {
        return ptr::null_mut();
    };
    let ptr = unsafe { alloc::alloc(layout) };
    if !ptr.is_null() {
        record_alloc(len);
    }
    ptr as *mut c_void
}

extern "C" fn rust_remap(
    _ctx: *mut c_void,
    memory: *mut c_void,
    memory_len: usize,
    alignment: u8,
    new_len: usize,
    _ret_addr: usize,
) -> *mut c_void {
    if memory.is_null() || memory_len == 0 || new_len == 0 {
        return ptr::null_mut();
    }
    let Some(align) = decode_align(alignment) else {
        return ptr::null_mut();
    };
    let Ok(old_layout) = Layout::from_size_align(memory_len, align) else {
        return ptr::null_mut();
    };
    if Layout::from_size_align(new_len, align).is_err() {
        return ptr::null_mut();
    }
    let new_ptr = unsafe { alloc::realloc(memory as *mut u8, old_layout, new_len) };
    if !new_ptr.is_null() {
        record_remap(memory_len, new_len);
    }
    new_ptr as *mut c_void
}

extern "C" fn rust_free(
    _ctx: *mut c_void,
    memory: *mut c_void,
    memory_len: usize,
    alignment: u8,
    _ret_addr: usize,
) {
    if memory.is_null() || memory_len == 0 {
        return;
    }
    let Some(align) = decode_align(alignment) else {
        return;
    };
    let Ok(layout) = Layout::from_size_align(memory_len, align) else {
        return;
    };
    unsafe {
        alloc::dealloc(memory as *mut u8, layout);
    }
    record_free(memory_len);
}

static RUST_GHOSTTY_VTABLE: GhosttyAllocatorVtable = GhosttyAllocatorVtable {
    alloc: rust_alloc,
    resize: None,
    remap: Some(rust_remap),
    free: rust_free,
    reserved: [ptr::null_mut(); 4],
};

static RUST_GHOSTTY_ALLOCATOR: GhosttyAllocator = GhosttyAllocator {
    ctx: ptr::null_mut(),
    vtable: &RUST_GHOSTTY_VTABLE,
};

/// Returns the process-lifetime `GhosttyAllocator` backed by Rust's global allocator.
#[inline]
pub fn ghostty_allocator() -> &'static GhosttyAllocator {
    &RUST_GHOSTTY_ALLOCATOR
}

/// Live bytes currently allocated by `libghostty-vt` through [`ghostty_allocator`].
#[inline]
pub fn vt_heap_bytes() -> usize {
    LIVE_BYTES.load(Ordering::Relaxed)
}

/// Peak bytes allocated by `libghostty-vt` through [`ghostty_allocator`].
#[inline]
pub fn vt_heap_peak_bytes() -> usize {
    PEAK_BYTES.load(Ordering::Relaxed)
}

/// Live allocation count currently held by `libghostty-vt` through [`ghostty_allocator`].
#[inline]
pub fn vt_heap_allocs() -> usize {
    LIVE_ALLOCS.load(Ordering::Relaxed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn abi_layout_matches_ghostty_header() {
        assert_eq!(std::mem::size_of::<GhosttyAllocatorVtable>(), 64);
        assert_eq!(std::mem::align_of::<GhosttyAllocatorVtable>(), 8);
        assert_eq!(std::mem::size_of::<GhosttyAllocator>(), 16);
        assert_eq!(std::mem::align_of::<GhosttyAllocator>(), 8);
        assert!(RUST_GHOSTTY_VTABLE.reserved.iter().all(|p| p.is_null()));
    }

    #[test]
    fn alloc_remap_free_tracks_accounting_and_preserves_data() {
        let base_bytes = vt_heap_bytes();
        let base_allocs = vt_heap_allocs();

        // alignment = 4 => 1 << 4 = 16-byte aligned
        let p = rust_alloc(ptr::null_mut(), 64, 4, 0);
        assert!(!p.is_null());
        assert_eq!((p as usize) % 16, 0);
        unsafe {
            ptr::write_bytes(p as *mut u8, 0x5A, 64);
        }
        assert!(vt_heap_bytes() >= base_bytes + 64);
        assert!(vt_heap_allocs() >= base_allocs + 1);

        let p2 = rust_remap(ptr::null_mut(), p, 64, 4, 256, 0);
        assert!(!p2.is_null());
        assert_eq!((p2 as usize) % 16, 0);
        let slice = unsafe { std::slice::from_raw_parts(p2 as *const u8, 64) };
        assert!(slice.iter().all(|&b| b == 0x5A));

        let p3 = rust_remap(ptr::null_mut(), p2, 256, 4, 32, 0);
        assert!(!p3.is_null());
        assert_eq!((p3 as usize) % 16, 0);

        rust_free(ptr::null_mut(), p3, 32, 4, 0);

        // Zero-length allocation and free must be safe no-ops.
        let z = rust_alloc(ptr::null_mut(), 0, 3, 0);
        assert!(!z.is_null());
        assert_eq!((z as usize) % 8, 0);
        rust_free(ptr::null_mut(), z, 0, 3, 0);
    }
}
