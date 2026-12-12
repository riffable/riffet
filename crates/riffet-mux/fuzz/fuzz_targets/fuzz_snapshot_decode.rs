#![no_main]

use libfuzzer_sys::fuzz_target;
use riffet_mux::seed::build_seed_with_meta;
use riffet_mux::snapshot::decode_snapshot;
use riffet_mux::surface::{capture_surface_frame_with_opts, SurfaceCaptureOpts};
use riffet_mux::vt::{
    AppearanceConfig, CapabilityProfile, DEFAULT_SCROLLBACK_MAX_BYTES,
    DEFAULT_SCROLLBACK_MAX_LINES,
};

fuzz_target!(|data: &[u8]| {
    if let Ok(mut vt) = decode_snapshot(
        data,
        DEFAULT_SCROLLBACK_MAX_BYTES,
        DEFAULT_SCROLLBACK_MAX_LINES,
        AppearanceConfig::default(),
        CapabilityProfile::Standard,
    ) {
        let _ = capture_surface_frame_with_opts(
            &mut vt,
            SurfaceCaptureOpts::default(),
            false,
            0,
            0,
            0,
            0,
        );
        let _ = build_seed_with_meta(&vt, 16);
    }
});
