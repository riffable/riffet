#![no_main]

use libfuzzer_sys::fuzz_target;
use riffet_mux::ffi::{
    GHOSTTY_FORMATTER_FORMAT_PLAIN, GHOSTTY_FORMATTER_FORMAT_VT,
    GHOSTTY_TERMINAL_SCREEN_ALTERNATE, GHOSTTY_TERMINAL_SCREEN_PRIMARY,
};
use riffet_mux::seed::build_seed_with_meta;
use riffet_mux::snapshot::encode_snapshot;
use riffet_mux::surface::{capture_surface_frame_with_opts, SurfaceCaptureOpts};
use riffet_mux::vt::{
    AppearanceConfig, CapabilityProfile, VtEngine, DEFAULT_SCROLLBACK_MAX_BYTES,
    DEFAULT_SCROLLBACK_MAX_LINES,
};

fuzz_target!(|data: &[u8]| {
    if data.is_empty() {
        return;
    }

    let (cols, rows, profile, payload) = if data.len() >= 3 {
        let cols = (data[0] as u16 % 160).max(1);
        let rows = (data[1] as u16 % 60).max(1);
        let profile = if (data[2] & 1) == 0 {
            CapabilityProfile::Standard
        } else {
            CapabilityProfile::Rich
        };
        (cols, rows, profile, &data[3..])
    } else {
        (80, 24, CapabilityProfile::Standard, data)
    };

    let Ok(mut vt) = VtEngine::new_with_profile(
        cols,
        rows,
        DEFAULT_SCROLLBACK_MAX_BYTES,
        DEFAULT_SCROLLBACK_MAX_LINES,
        AppearanceConfig::default(),
        profile,
        None,
    ) else {
        return;
    };

    vt.vt_write(payload);

    let full_opts = SurfaceCaptureOpts {
        delta_only: false,
        overscan_above: 4,
        overscan_below: 4,
    };
    let _ = capture_surface_frame_with_opts(&mut vt, full_opts, false, 1, 1, 1, 0);

    let delta_opts = SurfaceCaptureOpts {
        delta_only: true,
        overscan_above: 4,
        overscan_below: 4,
    };
    let _ = capture_surface_frame_with_opts(&mut vt, delta_opts, false, 2, 2, 1, 1);

    let _ = build_seed_with_meta(&vt, 32);
    let _ = vt.search("a", 16);
    let _ = vt.format_scrollback_range(
        GHOSTTY_TERMINAL_SCREEN_PRIMARY,
        0,
        32,
        GHOSTTY_FORMATTER_FORMAT_PLAIN,
        false,
        true,
    );
    let _ = vt.format_scrollback_range(
        GHOSTTY_TERMINAL_SCREEN_ALTERNATE,
        0,
        16,
        GHOSTTY_FORMATTER_FORMAT_VT,
        true,
        false,
    );
    let _ = encode_snapshot(&vt);
});
