use riffet_mux::ffi::{
    GHOSTTY_FORMATTER_FORMAT_PLAIN, GHOSTTY_FORMATTER_FORMAT_VT,
    GHOSTTY_TERMINAL_SCREEN_ALTERNATE, GHOSTTY_TERMINAL_SCREEN_PRIMARY,
};
use riffet_mux::keys::{encode_key, encode_keys};
use riffet_mux::mouse::{encode_mouse, MouseInput};
use riffet_mux::protocol::{
    Frame, FrameDecoder, FRAME_HEADER_LEN, KIND_EVT_JSON, KIND_EVT_OUTPUT, KIND_INPUT_BYTES,
    KIND_REQ_JSON, KIND_RES_BYTES, KIND_RES_JSON, MAX_FRAME_PAYLOAD,
};
use riffet_mux::seed::build_seed_with_meta;
use riffet_mux::snapshot::{decode_snapshot, encode_snapshot};
use riffet_mux::surface::{capture_surface_frame_with_opts, SurfaceCaptureOpts, SurfaceFrame};
use riffet_mux::vt::{
    AppearanceConfig, CapabilityProfile, VtEngine, DEFAULT_SCROLLBACK_MAX_BYTES,
    DEFAULT_SCROLLBACK_MAX_LINES,
};
use serde_json::json;

/// Maximum permitted `VtEngine::memory_usage()` during adversarial fuzzing (32 MiB).
const MAX_FUZZ_MEMORY_BYTES: usize = 32 * 1024 * 1024;

/// Deterministic zero-dependency xorshift64 PRNG for reproducible CI stress fuzzing.
struct XorShift64(u64);

impl XorShift64 {
    fn new(seed: u64) -> Self {
        Self(if seed == 0 {
            0x9e37_79b9_7f4a_7c15
        } else {
            seed
        })
    }

    #[inline]
    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    #[inline]
    fn next_u32(&mut self) -> u32 {
        (self.next_u64() >> 32) as u32
    }

    #[inline]
    fn next_u8(&mut self) -> u8 {
        self.next_u64() as u8
    }

    #[inline]
    fn next_bool(&mut self) -> bool {
        (self.next_u64() & 1) != 0
    }

    #[inline]
    fn next_usize(&mut self, bound: usize) -> usize {
        if bound <= 1 {
            0
        } else {
            (self.next_u64() as usize) % bound
        }
    }

    #[inline]
    fn next_range(&mut self, lo: usize, hi_inclusive: usize) -> usize {
        if hi_inclusive <= lo {
            lo
        } else {
            lo + self.next_usize(hi_inclusive - lo + 1)
        }
    }

    fn fill_bytes(&mut self, buf: &mut [u8]) {
        let mut i = 0;
        while i < buf.len() {
            let bytes = self.next_u64().to_le_bytes();
            let n = (buf.len() - i).min(8);
            buf[i..i + n].copy_from_slice(&bytes[..n]);
            i += n;
        }
    }

    fn pick<'a, T>(&mut self, slice: &'a [T]) -> &'a T {
        &slice[self.next_usize(slice.len())]
    }
}

fn new_vt(cols: u16, rows: u16, profile: CapabilityProfile) -> VtEngine {
    VtEngine::new_with_profile(
        cols,
        rows,
        DEFAULT_SCROLLBACK_MAX_BYTES,
        DEFAULT_SCROLLBACK_MAX_LINES,
        AppearanceConfig::default(),
        profile,
        None,
    )
    .expect("create VtEngine")
}

fn assert_surface_invariants(
    label: &str,
    vt: &VtEngine,
    opts: SurfaceCaptureOpts,
    frame: &SurfaceFrame,
) {
    assert_eq!(frame.cols, vt.cols(), "{label}: cols mismatch");
    assert_eq!(frame.rows, vt.rows(), "{label}: rows mismatch");
    assert!(
        frame.cursor_x <= frame.cols,
        "{label}: cursor_x {} > cols {}",
        frame.cursor_x,
        frame.cols
    );
    assert!(
        frame.cursor_y < frame.rows,
        "{label}: cursor_y {} >= rows {}",
        frame.cursor_y,
        frame.rows
    );
    assert_eq!(
        frame.alternate_screen,
        vt.is_alternate_screen(),
        "{label}: alternate_screen mismatch"
    );
    assert!(
        frame.overscan_above <= opts.overscan_above,
        "{label}: overscan_above {} > requested {}",
        frame.overscan_above,
        opts.overscan_above
    );
    assert!(
        frame.overscan_below <= opts.overscan_below,
        "{label}: overscan_below {} > requested {}",
        frame.overscan_below,
        opts.overscan_below
    );
    let max_rows = (frame.rows as usize)
        + (frame.overscan_above as usize)
        + (frame.overscan_below as usize);
    if frame.delta {
        assert!(
            frame.rows_data.len() <= max_rows,
            "{label}: delta rows {} > max {}",
            frame.rows_data.len(),
            max_rows
        );
    } else {
        assert_eq!(
            frame.rows_data.len(),
            max_rows,
            "{label}: full frame rows {} != expected {}",
            frame.rows_data.len(),
            max_rows
        );
    }
    for (idx, row) in frame.rows_data.iter().enumerate() {
        if let Some(ref cols) = row.columns {
            assert_eq!(
                cols.len(),
                frame.cols as usize,
                "{label}: row {idx} columns len != frame.cols"
            );
        }
        for run in &row.runs {
            assert!(
                run[0] < run[1] && run[1] <= frame.cols as u32,
                "{label}: row {idx} invalid style run {:?} for cols={}",
                run,
                frame.cols
            );
        }
    }
}

fn append_adversarial_vt_fragment(rng: &mut XorShift64, out: &mut Vec<u8>) {
    const PARTIAL_UTF8: &[&[u8]] = &[
        &[0xE4, 0xB8],             // truncated 3-byte CJK
        &[0xF0, 0x9F, 0x98],       // truncated 4-byte emoji
        &[0xC2],                   // truncated 2-byte UTF-8
        &[0x80, 0xBF, 0x80],       // orphan continuation bytes
        &[0xED, 0xA0, 0x80],       // UTF-16 surrogate
        &[0xC0, 0xAF],             // overlong slash
        &[0xFE, 0xFF, 0xF5, 0xF8], // invalid leading bytes
    ];

    const NESTED_OR_UNCLOSED_SEQS: &[&[u8]] = &[
        b"\x1b[",
        b"\x1b[1;2;3;4;5;6;7;8;9;10;11;12;13;14;15;16",
        b"\x1b[999999999;999999999H",
        b"\x1b[\x1b[31;1;4m",
        b"\x1b[38;2;255;128;0;48;5;202m",
        b"\x1b[?2026h",
        b"\x1b[?2026l",
        b"\x1b[?2004h",
        b"\x1b[?2004l",
        b"\x1b[2;10r",
        b"\x1b[r",
        b"\x1b]2;unclosed title ",
        b"\x1b]0;\x1b]2;nested\x07",
        b"\x1bP+q544e",
        b"\x1bP1$r\x1b\\",
        b"\x1b_unclosed apc payload",
        b"\x1b_Ga=q,i=1,s=1,v=1,f=24;AAAA\x1b\\",
        b"\x1b^privacy message without st",
        b"\x1b^pm closed\x1b\\",
        b"\x1bXstart of string unclosed",
        b"\x1bXsos closed\x1b\\",
        b"\x1b7\x1b[H\x1b8",
        b"\x1b(0\x1b)B\x0e\x0f",
        b"\x1b[6 q\x1b[0 q",
        b"\x1b[>31u",
        b"\x1b[<u",
    ];

    const ALT_SWITCHES: &[&[u8]] = &[
        b"\x1b[?47h",
        b"\x1b[?47l",
        b"\x1b[?1047h",
        b"\x1b[?1047l",
        b"\x1b[?1049h",
        b"\x1b[?1049l",
    ];

    const C1_SEQUENCES: &[&[u8]] = &[
        &[0x9B, b'3', b'2', b'm'],                           // 8-bit CSI
        &[0x9B, b'?', b'2', b'5', b'l'],                     // 8-bit DECTCEM
        &[0x9D, b'2', b';', b'c', b'1', 0x9C],               // 8-bit OSC..ST
        &[0x90, b'q', b'u', b'n', b'c', b'l', b'o', b's'],   // 8-bit DCS
        &[0x9F, b'a', b'p', b'c', 0x9C],                     // 8-bit APC..ST
        &[0x9E, b'p', b'm', 0x9C],                           // 8-bit PM..ST
        &[0x98, b's', b'o', b's', 0x9C],                     // 8-bit SOS..ST
        &[0x84, 0x85, 0x88, 0x8D, 0x8E, 0x8F, 0x9C],         // misc C1 controls
    ];

    const UNICODE_CLUSTERS: &[&str] = &[
        "👨‍👩‍👧‍👦",
        "🇺🇸🇯🇵🇨🇳",
        "🏳️‍🌈",
        "e\u{0301}\u{0308}\u{0327}",
        "你好世界日本語한국어",
        "𠀀𪛖\u{FE0F}",
        "a\u{200D}b\u{0300}\u{0301}Z",
        "hello-fuzz-needle\r\n",
        "\tcol1\tcol2\r\n",
    ];

    const OSC_PROTOCOL_SEQS: &[&[u8]] = &[
        b"\x1b]133;A\x07prompt> ",
        b"\x1b]133;B\x07cmd\r\n",
        b"\x1b]133;C\x07output\r\n",
        b"\x1b]133;D;0\x07",
        b"\x1b]133;D;127\x1b\\",
        b"\x1b]133;D;999999999999\x07",
        b"\x1b]9;4;1;42\x07",
        b"\x1b]9;4;2;100\x07",
        b"\x1b]9;4;3\x07",
        b"\x1b]9;4;0\x07",
        b"\x1b]9;4;99;-5\x07",
        b"\x1b]9;hello notification\x07",
        b"\x1b]52;c;SGVsbG8gV29ybGQ=\x07",
        b"\x1b]52;c;?\x07",
        b"\x1b]52;c;!!!not-base64!!!\x07",
        b"\x1b]7;file://localhost/tmp/fuzz%20dir/%E4%B8%AD\x07",
        b"\x1b]7;not-a-valid-uri\x07",
        b"\x1b]8;id=fuzz;https://example.com/a?b=1\x07link\x1b]8;;\x07",
        b"\x1b]8;id=unclosed;https://example.com\x07hanging",
    ];

    match rng.next_usize(9) {
        0 => {
            let n = rng.next_range(1, 48);
            let start = out.len();
            out.resize(start + n, 0);
            rng.fill_bytes(&mut out[start..]);
        }
        1 => out.extend_from_slice(rng.pick(PARTIAL_UTF8)),
        2 => out.extend_from_slice(rng.pick(NESTED_OR_UNCLOSED_SEQS)),
        3 => out.extend_from_slice(rng.pick(ALT_SWITCHES)),
        4 => out.extend_from_slice(rng.pick(C1_SEQUENCES)),
        5 => out.extend_from_slice(rng.pick(UNICODE_CLUSTERS).as_bytes()),
        6 => out.extend_from_slice(rng.pick(OSC_PROTOCOL_SEQS)),
        7 => {
            // Printable ASCII burst + newlines to grow scrollback
            let lines = rng.next_range(1, 5);
            for _ in 0..lines {
                let len = rng.next_range(4, 32);
                for _ in 0..len {
                    out.push(b' ' + (rng.next_u8() % 95));
                }
                out.extend_from_slice(b"\r\n");
            }
        }
        _ => {
            // ST / BEL / CAN / SUB to occasionally recover parser back to ground state
            const RECOVER: &[&[u8]] = &[b"\x1b\\", b"\x07", b"\x18", b"\x1a", b"\x1b[0m\r\n"];
            out.extend_from_slice(rng.pick(RECOVER));
        }
    }
}

fn drain_vt_callbacks(vt: &mut VtEngine) {
    let _ = vt.take_pty_replies();
    let _ = vt.take_command_marks();
    let _ = vt.take_command_block_updates();
    let _ = vt.take_progress_events();
    let _ = vt.take_notifications();
    let _ = vt.take_clipboard_writes();
    let _ = vt.take_unknown_sequences();
    let _ = vt.take_bell_count();
    let _ = vt.take_sync_frame_closed();
    let _ = vt.take_title_dirty();
    let _ = vt.take_pwd_dirty();
}

#[test]
fn fuzz_vt_adversarial_streams_seed_surface_search_and_memory_bounds() {
    let mut rng = XorShift64::new(0x51a7_beef_cafe_1337);
    let mut vt = new_vt(80, 24, CapabilityProfile::Standard);

    const SIZES: &[(u16, u16)] = &[
        (1, 1),
        (2, 1),
        (1, 5),
        (10, 4),
        (40, 12),
        (80, 24),
        (132, 43),
        (200, 60),
    ];
    const SEARCH_NEEDLES: &[&str] = &[
        "",
        "hello",
        "needle",
        "你好",
        "🇺🇸",
        "a",
        "\x1b[",
        "nonexistent-pattern-xyz",
    ];

    // 1) Giant 512 KiB malformed APC payloads (both generic APC and Kitty-prefixed APC)
    //    to prove APC truncation and memory bounds hold under extreme abuse.
    {
        let mut giant_apc = Vec::with_capacity(512 * 1024 + 16);
        giant_apc.extend_from_slice(b"\x1b_");
        let payload_start = giant_apc.len();
        giant_apc.resize(payload_start + 512 * 1024, b'A');
        for b in &mut giant_apc[payload_start..] {
            let v = rng.next_u8();
            // Avoid accidental ST so the entire 512 KiB stays inside APC
            *b = if v == 0x1b || v == 0x9c { b'X' } else { v };
        }
        vt.vt_write(&giant_apc);
        assert!(
            vt.memory_usage() < MAX_FUZZ_MEMORY_BYTES,
            "memory exceeded after 512 KiB malformed APC: {}",
            vt.memory_usage()
        );
        // Terminate and feed another 512 KiB malformed Kitty APC
        vt.vt_write(b"\x1b\\");
        giant_apc.clear();
        giant_apc.extend_from_slice(b"\x1b_Ga=T,f=100,i=42;");
        giant_apc.resize(512 * 1024, b'!');
        giant_apc.extend_from_slice(b"\x1b\\");
        vt.vt_write(&giant_apc);
        drain_vt_callbacks(&mut vt);
        assert!(
            vt.memory_usage() < MAX_FUZZ_MEMORY_BYTES,
            "memory exceeded after 512 KiB Kitty APC: {}",
            vt.memory_usage()
        );
    }

    // 2) Hundreds of adversarial mutation rounds
    const ROUNDS: usize = 240;
    let mut ground_replays_checked = 0usize;
    let mut stream = Vec::with_capacity(1024);

    for round in 0..ROUNDS {
        stream.clear();
        let frag_count = rng.next_range(3, 10);
        for _ in 0..frag_count {
            append_adversarial_vt_fragment(&mut rng, &mut stream);
        }

        // Periodically inject an explicit ground-recovery sequence so plenty of rounds
        // verify the `in_ground == true` seed replay invariant across sizes & alt modes.
        if round % 5 == 0 {
            stream.extend_from_slice(b"\x1b\\\x18\x1b[0mhello-fuzz-needle \xF0\x9F\x9A\x80\r\n");
        }

        // Write either in one go or split into adversarial chunk sizes
        if rng.next_bool() {
            let mut pos = 0;
            while pos < stream.len() {
                let step = rng.next_range(1, 29).min(stream.len() - pos);
                vt.vt_write(&stream[pos..pos + step]);
                pos += step;
            }
        } else {
            vt.vt_write(&stream);
        }

        // Random resize (explicitly hitting 1x1 and 200x60)
        if round % 7 == 0 {
            let (cols, rows) = if round == 0 {
                (1, 1)
            } else if round == 7 {
                (200, 60)
            } else {
                *rng.pick(SIZES)
            };
            let cw = rng.next_range(1, 16) as u32;
            let ch = rng.next_range(1, 32) as u32;
            vt.resize(cols, rows, Some(cw), Some(ch))
                .expect("resize must succeed");
        }

        drain_vt_callbacks(&mut vt);

        // Memory bound check
        let mem = vt.memory_usage();
        assert!(
            mem < MAX_FUZZ_MEMORY_BYTES,
            "round {round}: memory_usage {mem} exceeded limit {MAX_FUZZ_MEMORY_BYTES}"
        );

        // Surface capture: full + overscan, then delta_only + overscan
        let overscan_above = [0u16, 2, 8, 24][rng.next_usize(4)];
        let overscan_below = [0u16, 2, 8][rng.next_usize(3)];
        let full_opts = SurfaceCaptureOpts {
            delta_only: false,
            overscan_above,
            overscan_below,
        };
        let full_frame = capture_surface_frame_with_opts(
            &mut vt,
            full_opts,
            false,
            round as u64,
            1000 + round as u64,
            1000,
            round as u64,
        )
        .expect("capture full surface frame");
        assert_surface_invariants("full", &vt, full_opts, &full_frame);

        let delta_opts = SurfaceCaptureOpts {
            delta_only: true,
            overscan_above,
            overscan_below,
        };
        let delta_frame = capture_surface_frame_with_opts(
            &mut vt,
            delta_opts,
            false,
            round as u64,
            1000 + round as u64,
            1000,
            round as u64,
        )
        .expect("capture delta surface frame");
        assert_surface_invariants("delta", &vt, delta_opts, &delta_frame);

        // Seed build
        let sb_limit = [0usize, 8, 64][rng.next_usize(3)];
        let seed_res = build_seed_with_meta(&vt, sb_limit).expect("build_seed_with_meta");
        assert!(
            seed_res.bytes.starts_with(b"\x1bc"),
            "round {round}: seed must start with RIS"
        );

        // When in_ground == true, replay seed on a fresh same-dimension VtEngine
        if seed_res.in_ground && (round % 4 == 0 || ground_replays_checked < 12) {
            let mut replayed = new_vt(vt.cols(), vt.rows(), CapabilityProfile::Standard);
            replayed.vt_write(&seed_res.bytes);
            assert_eq!(replayed.cols(), vt.cols(), "round {round}: replay cols");
            assert_eq!(replayed.rows(), vt.rows(), "round {round}: replay rows");
            assert_eq!(
                replayed.is_alternate_screen(),
                vt.is_alternate_screen(),
                "round {round}: replay alt screen"
            );

            let zero_opts = SurfaceCaptureOpts::default();
            let src_frame =
                capture_surface_frame_with_opts(&mut vt, zero_opts, false, 0, 0, 0, 0)
                    .expect("capture src frame");
            let dst_frame =
                capture_surface_frame_with_opts(&mut replayed, zero_opts, false, 0, 0, 0, 0)
                    .expect("capture replay frame");
            assert_surface_invariants("replay_src", &vt, zero_opts, &src_frame);
            assert_surface_invariants("replay_dst", &replayed, zero_opts, &dst_frame);
            assert_eq!(
                src_frame.rows_data.len(),
                dst_frame.rows_data.len(),
                "round {round}: replay row count"
            );
            // Verify visible text content matches when VT did not hit an internal processing error
            if !vt.vt_processing_error() {
                for (y, (sr, dr)) in src_frame
                    .rows_data
                    .iter()
                    .zip(dst_frame.rows_data.iter())
                    .enumerate()
                {
                    assert_eq!(
                        sr.text.trim_end(),
                        dr.text.trim_end(),
                        "round {round} ({}x{}, alt={}): row {y} visible text mismatch after seed replay",
                        vt.cols(),
                        vt.rows(),
                        vt.is_alternate_screen()
                    );
                }
            }
            ground_replays_checked += 1;
        }

        // Scrollback range export (primary must succeed; alternate may return NO_VALUE (-4)
        // if alternate screen has not yet been allocated)
        let screen = if rng.next_bool() {
            GHOSTTY_TERMINAL_SCREEN_PRIMARY
        } else {
            GHOSTTY_TERMINAL_SCREEN_ALTERNATE
        };
        let emit = if rng.next_bool() {
            GHOSTTY_FORMATTER_FORMAT_PLAIN
        } else {
            GHOSTTY_FORMATTER_FORMAT_VT
        };
        let start_row = [0usize, 1, 5, 10_000][rng.next_usize(4)];
        let row_count = [0usize, 1, 16, 128][rng.next_usize(4)];
        match vt.format_scrollback_range(
            screen,
            start_row,
            row_count,
            emit,
            rng.next_bool(),
            rng.next_bool(),
        ) {
            Ok(sb_res) => {
                assert!(
                    sb_res.returned_rows <= sb_res.total_scrollback_rows,
                    "round {round}: returned_rows {} > total {}",
                    sb_res.returned_rows,
                    sb_res.total_scrollback_rows
                );
                assert!(
                    sb_res.returned_rows <= row_count,
                    "round {round}: returned_rows {} > requested {}",
                    sb_res.returned_rows,
                    row_count
                );
            }
            Err(err) => {
                assert_eq!(
                    screen, GHOSTTY_TERMINAL_SCREEN_ALTERNATE,
                    "round {round}: primary format_scrollback_range unexpectedly failed: {err}"
                );
            }
        }

        // Search
        let needle = *rng.pick(SEARCH_NEEDLES);
        let max_matches = [0usize, 1, 8, 32][rng.next_usize(4)];
        let search_res = vt.search(needle, max_matches).expect("search");
        assert!(
            search_res.matches.len() <= max_matches,
            "round {round}: search returned {} > max {}",
            search_res.matches.len(),
            max_matches
        );

        // Snapshot encode (periodic to keep runtime well under 2s while covering all states)
        if round % 6 == 0 {
            let snap = encode_snapshot(&vt).expect("encode_snapshot");
            assert!(!snap.is_empty(), "round {round}: empty snapshot");
        }
    }

    assert!(
        ground_replays_checked >= 15,
        "expected substantial ground seed replays, got {ground_replays_checked}"
    );
}

#[test]
fn fuzz_frame_decoder_arbitrary_chunks_and_corrupt_headers() {
    let mut rng = XorShift64::new(0xdead_beef_0000_2026);

    // 1) Valid frames across all kinds must round-trip 100% faithfully under
    //    1-byte chunking and arbitrary random chunk splits.
    let mut expected_frames = Vec::with_capacity(200);
    let mut wire = Vec::new();
    let kinds = [
        KIND_REQ_JSON,
        KIND_RES_JSON,
        KIND_RES_BYTES,
        KIND_INPUT_BYTES,
        KIND_EVT_OUTPUT,
        KIND_EVT_JSON,
    ];

    for i in 0..200u32 {
        let kind = kinds[(i as usize) % kinds.len()];
        let frame = match kind {
            KIND_REQ_JSON => Frame::req_json(i + 1, &json!({ "op": "ping", "i": i })),
            KIND_RES_JSON => Frame::res_json(i + 1, &json!({ "ok": true, "i": i })),
            KIND_RES_BYTES => {
                let raw_len = rng.next_range(0, 512);
                let mut raw = vec![0u8; raw_len];
                rng.fill_bytes(&mut raw);
                Frame::res_bytes(i + 1, &json!({ "n": raw_len }), &raw)
            }
            KIND_EVT_OUTPUT => {
                let raw_len = rng.next_range(0, 512);
                let mut raw = vec![0u8; raw_len];
                rng.fill_bytes(&mut raw);
                Frame::evt_output(i as u64, (i * 2) as u64, 12345 + i as u64, &raw)
            }
            KIND_EVT_JSON => Frame::evt_json(&json!({ "event": "tick", "i": i })),
            _ => {
                let len = if i == 0 {
                    0
                } else if i == 1 {
                    1
                } else {
                    rng.next_range(0, 256)
                };
                let mut payload = vec![0u8; len];
                rng.fill_bytes(&mut payload);
                Frame::new(KIND_INPUT_BYTES, i, payload)
            }
        };
        wire.extend_from_slice(&frame.encode());
        expected_frames.push(frame);
    }

    // 1a) Strict 1-byte feeding (first 16 KiB of stream to stay fast)
    {
        let mut dec = FrameDecoder::new();
        let mut got = Vec::new();
        let max_buf = 64 * 1024;
        for &b in &wire[..wire.len().min(16 * 1024)] {
            assert!(dec.push_bounded(&[b], max_buf));
            assert!(dec.buffered_len() <= max_buf);
            while let Some(f) = dec.next_frame().expect("valid 1-byte stream") {
                got.push(f);
            }
        }
        assert!(!got.is_empty());
        assert_eq!(got, expected_frames[..got.len()]);
    }

    // 1b) Full wire stream with random chunk sizes (1..=137 bytes)
    {
        let mut dec = FrameDecoder::new();
        let mut got = Vec::new();
        let max_buf = 128 * 1024;
        let mut pos = 0;
        while pos < wire.len() {
            let chunk_len = rng.next_range(1, 137).min(wire.len() - pos);
            assert!(dec.push_bounded(&wire[pos..pos + chunk_len], max_buf));
            assert!(dec.buffered_len() <= max_buf);
            pos += chunk_len;
            while let Some(f) = dec.next_frame().expect("valid random-chunk stream") {
                got.push(f);
            }
        }
        assert_eq!(dec.buffered_len(), 0);
        assert_eq!(got, expected_frames);
    }

    // 2) Oversized length headers must immediately error without allocating huge buffers
    for bad_len in [
        (MAX_FRAME_PAYLOAD + 1) as u32,
        (MAX_FRAME_PAYLOAD + 4096) as u32,
        0x7FFF_FFFFu32,
        u32::MAX,
    ] {
        let mut dec = FrameDecoder::new();
        let mut hdr = [0u8; FRAME_HEADER_LEN];
        hdr[0..4].copy_from_slice(&bad_len.to_le_bytes());
        hdr[4] = KIND_REQ_JSON;
        hdr[5..9].copy_from_slice(&1u32.to_le_bytes());
        assert!(dec.push_bounded(&hdr, 1024));
        assert!(
            dec.next_frame().is_err(),
            "oversized length {bad_len} must return Err"
        );
    }

    // 3) Hundreds of corrupt/truncated/illegal-kind random streams fed into push_bounded
    let bound = 8192usize;
    for case in 0..300usize {
        let mut dec = FrameDecoder::new();
        let total_len = rng.next_range(0, 4096);
        let mut garbage = vec![0u8; total_len];
        rng.fill_bytes(&mut garbage);

        // Inject deliberate corrupt headers & illegal kinds on half the cases
        if garbage.len() >= FRAME_HEADER_LEN && case % 2 == 0 {
            let len_field: u32 = match case % 6 {
                0 => (MAX_FRAME_PAYLOAD as u32).saturating_add(1),
                2 => rng.next_range(0, 128) as u32,
                _ => rng.next_range(512, 65536) as u32, // truncated payload
            };
            garbage[0..4].copy_from_slice(&len_field.to_le_bytes());
            garbage[4] = [0x00, 0x07, 0x7f, 0xff, KIND_RES_BYTES, KIND_EVT_OUTPUT][case % 6];
        }

        let mut pos = 0;
        while pos < garbage.len() {
            let step = rng.next_range(1, 64).min(garbage.len() - pos);
            let pushed = dec.push_bounded(&garbage[pos..pos + step], bound);
            assert!(
                dec.buffered_len() <= bound,
                "case {case}: buffered_len {} exceeded bound {bound}",
                dec.buffered_len()
            );
            pos += step;
            if !pushed {
                break;
            }
            loop {
                match dec.next_frame() {
                    Ok(Some(frame)) => {
                        // Must never panic on arbitrary payloads or illegal kinds
                        let _ = frame.decode_res_bytes();
                        let _ = frame.decode_evt_output();
                    }
                    Ok(None) => break,
                    Err(_) => break,
                }
            }
        }
    }
}

#[test]
fn fuzz_snapshot_decoder_corrupt_and_truncated_inputs() {
    let mut rng = XorShift64::new(0xfeed_face_c0de_4242);

    // Build 3 diverse valid base snapshots: primary + scrollback, alt 1049, mid-sequence
    let base_snapshots: Vec<(u16, u16, bool, Vec<u8>)> = {
        let mut list = Vec::new();

        // Primary with scrollback, colors, emoji, CJK
        let mut vt1 = new_vt(40, 10, CapabilityProfile::Standard);
        for i in 0..25 {
            vt1.vt_write(
                format!("\x1b[38;5;{}mLine {i} 你好 🚀\x1b[0m\r\n", (i * 7) % 256).as_bytes(),
            );
        }
        list.push((40, 10, false, encode_snapshot(&vt1).expect("snap1")));

        // Alternate screen 1049
        let mut vt2 = new_vt(32, 8, CapabilityProfile::Rich);
        vt2.vt_write(b"primary line\r\n\x1b[?1049h\x1b[2;3H\x1b[1;31mALT\x1b[0m");
        list.push((32, 8, true, encode_snapshot(&vt2).expect("snap2")));

        // Mid-sequence continuation (non-ground)
        let mut vt3 = new_vt(20, 6, CapabilityProfile::Standard);
        vt3.vt_write(b"hello \x1b[38;2;12");
        list.push((20, 6, false, encode_snapshot(&vt3).expect("snap3")));

        list
    };

    // Sanity check: clean snapshots decode accurately
    for (idx, (cols, rows, alt, snap)) in base_snapshots.iter().enumerate() {
        let vt = decode_snapshot(
            snap,
            DEFAULT_SCROLLBACK_MAX_BYTES,
            DEFAULT_SCROLLBACK_MAX_LINES,
            AppearanceConfig::default(),
            CapabilityProfile::Standard,
        )
        .unwrap_or_else(|e| panic!("clean snapshot {idx} failed: {e}"));
        assert_eq!(vt.cols(), *cols);
        assert_eq!(vt.rows(), *rows);
        assert_eq!(vt.is_alternate_screen(), *alt);
    }

    // Empty input must safely return Err
    assert!(decode_snapshot(
        &[],
        DEFAULT_SCROLLBACK_MAX_BYTES,
        DEFAULT_SCROLLBACK_MAX_LINES,
        AppearanceConfig::default(),
        CapabilityProfile::Standard,
    )
    .is_err());

    let verify_decoded = |res: Result<VtEngine, String>| {
        if let Ok(mut engine) = res {
            assert!(engine.cols() >= 1 && engine.rows() >= 1);
            assert!(
                engine.memory_usage() < MAX_FUZZ_MEMORY_BYTES,
                "decoded snapshot memory {} exceeded limit",
                engine.memory_usage()
            );
            let _ = capture_surface_frame_with_opts(
                &mut engine,
                SurfaceCaptureOpts::default(),
                false,
                0,
                0,
                0,
                0,
            );
        }
    };

    // 1) Truncation fuzzing across all base snapshots
    for (_, _, _, snap) in &base_snapshots {
        // Test every short prefix 1..=32 plus random prefixes
        for len in 1..=32.min(snap.len().saturating_sub(1)) {
            let res = decode_snapshot(
                &snap[..len],
                DEFAULT_SCROLLBACK_MAX_BYTES,
                DEFAULT_SCROLLBACK_MAX_LINES,
                AppearanceConfig::default(),
                CapabilityProfile::Standard,
            );
            verify_decoded(res);
        }
        for _ in 0..40 {
            let cut = rng.next_range(1, snap.len().saturating_sub(1).max(1));
            let res = decode_snapshot(
                &snap[..cut],
                DEFAULT_SCROLLBACK_MAX_BYTES,
                DEFAULT_SCROLLBACK_MAX_LINES,
                AppearanceConfig::default(),
                CapabilityProfile::Standard,
            );
            verify_decoded(res);
        }
    }

    // 2) Byte flips, header tampering, and trailing junk mutations
    for round in 0..240usize {
        let (_, _, _, base) = &base_snapshots[round % base_snapshots.len()];
        let mut mutated = base.clone();

        match round % 4 {
            0 => {
                // Single or multi random byte/bit flips
                let flips = rng.next_range(1, 8);
                for _ in 0..flips {
                    let pos = rng.next_usize(mutated.len());
                    mutated[pos] ^= 1u8 << rng.next_usize(8);
                }
            }
            1 => {
                // Header tampering (first 1..=24 bytes)
                let hdr_end = mutated.len().min(24);
                let pos = rng.next_usize(hdr_end);
                mutated[pos] = match rng.next_usize(3) {
                    0 => 0x00,
                    1 => 0xFF,
                    _ => rng.next_u8(),
                };
            }
            2 => {
                // Random splice / shrink + overwrite
                let new_len = rng.next_range(1, mutated.len());
                mutated.truncate(new_len);
                let pos = rng.next_usize(mutated.len());
                mutated[pos] = rng.next_u8();
            }
            _ => {
                // Append trailing garbage
                let extra = rng.next_range(1, 64);
                let start = mutated.len();
                mutated.resize(start + extra, 0);
                rng.fill_bytes(&mut mutated[start..]);
            }
        }

        let profile = if round % 2 == 0 {
            CapabilityProfile::Standard
        } else {
            CapabilityProfile::Rich
        };
        let res = decode_snapshot(
            &mutated,
            DEFAULT_SCROLLBACK_MAX_BYTES,
            DEFAULT_SCROLLBACK_MAX_LINES,
            AppearanceConfig::default(),
            profile,
        );
        verify_decoded(res);
    }

    // 3) Pure random garbage slices
    for _ in 0..160 {
        let len = rng.next_range(1, 1024);
        let mut junk = vec![0u8; len];
        rng.fill_bytes(&mut junk);
        let res = decode_snapshot(
            &junk,
            DEFAULT_SCROLLBACK_MAX_BYTES,
            DEFAULT_SCROLLBACK_MAX_LINES,
            AppearanceConfig::default(),
            CapabilityProfile::Standard,
        );
        verify_decoded(res);
    }
}

fn assert_paste_body_clean(label: &str, body: &[u8]) {
    assert!(
        !body.contains(&0x1b),
        "{label}: paste body must never contain ESC (0x1b)"
    );
    assert!(
        !body.contains(&0x00),
        "{label}: paste body must never contain NUL (0x00)"
    );
    assert!(
        !body.contains(&b'\n'),
        "{label}: paste body must normalize LF to CR"
    );
    let text = std::str::from_utf8(body).expect("paste body must be valid UTF-8");
    for ch in text.chars() {
        assert!(
            !('\u{0080}'..='\u{009F}').contains(&ch),
            "{label}: paste body must not contain Unicode C1 U+{:04X}",
            ch as u32
        );
    }
}

fn gen_adversarial_string(rng: &mut XorShift64, max_chars: usize) -> String {
    const PIECES: &[&str] = &[
        "\x1b",
        "\x1b[201~",
        "\x1b[200~",
        "\x1b[31m",
        "\x1b]52;c;AAAA\x07",
        "\0",
        "\r\n",
        "\n",
        "\r",
        "\t",
        "\x07",
        "\x7f",
        "\u{0080}",
        "\u{0085}",
        "\u{0090}",
        "\u{009B}31m",
        "\u{009C}",
        "\u{009D}0;evil\x07",
        "\u{009F}",
        "hello",
        "你好世界",
        "👨‍👩‍👧‍👦",
        "e\u{0301}\u{0308}",
        "🇺🇸",
    ];
    let count = rng.next_range(0, max_chars);
    let mut s = String::new();
    for _ in 0..count {
        if rng.next_usize(4) == 0 {
            // Random valid Unicode scalar value (including C0, C1, BMP, astral)
            let cp = match rng.next_usize(4) {
                0 => rng.next_u32() % 0x20,
                1 => 0x80 + (rng.next_u32() % 0x20),
                2 => 0x20 + (rng.next_u32() % 0x5f),
                _ => {
                    let raw = rng.next_u32() % 0x11_0000;
                    if (0xD800..=0xDFFF).contains(&raw) {
                        'A' as u32
                    } else {
                        raw
                    }
                }
            };
            if let Some(ch) = char::from_u32(cp) {
                s.push(ch);
            }
        } else {
            s.push_str(rng.pick(PIECES));
        }
    }
    s
}

#[test]
fn fuzz_paste_and_keys_and_mouse_adversarial_inputs() {
    let mut rng = XorShift64::new(0x1234_5678_9abc_def0);
    let mut vt = new_vt(80, 24, CapabilityProfile::Standard);

    // 1) Paste fuzzing: unbracketed & bracketed modes, control-only, random Unicode, 64 KiB burst
    let fixed_paste_cases = [
        "",
        "\0\x1b\u{0080}\u{009b}\u{009c}\u{009f}",
        "\x1b[201~breakout\x1b[200~\r\nnext\nline",
        "\u{009b}201~c1-breakout\u{009d}2;title\x07你好👨‍👩‍👧‍👦",
    ];
    for &bracketed in &[false, true] {
        vt.vt_write(if bracketed { b"\x1b[?2004h" } else { b"\x1b[?2004l" });

        for &input in &fixed_paste_cases {
            let out = vt.paste(input).expect("paste fixed case");
            if bracketed && !out.is_empty() {
                assert!(out.starts_with(b"\x1b[200~"), "missing bracketed start");
                assert!(out.ends_with(b"\x1b[201~"), "missing bracketed end");
                assert_paste_body_clean("fixed_bracketed", &out[6..out.len() - 6]);
            } else {
                assert_paste_body_clean("fixed_raw", &out);
            }
        }

        for round in 0..150usize {
            let input = gen_adversarial_string(&mut rng, 24);
            let out = vt.paste(&input).expect("paste fuzz case");
            if bracketed && !out.is_empty() {
                assert!(
                    out.starts_with(b"\x1b[200~") && out.ends_with(b"\x1b[201~"),
                    "round {round}: bracketed paste missing delimiters"
                );
                assert_paste_body_clean("fuzz_bracketed", &out[6..out.len() - 6]);
            } else {
                assert_paste_body_clean("fuzz_raw", &out);
            }
        }

        // Oversized 64 KiB paste with embedded ESC and C1 bytes
        let mut huge = String::with_capacity(64 * 1024);
        while huge.len() < 64 * 1024 {
            huge.push_str("abc\x1b[201~\u{009b}你好\r\n");
        }
        let out = vt.paste(&huge).expect("paste 64 KiB");
        if bracketed {
            assert!(out.starts_with(b"\x1b[200~") && out.ends_with(b"\x1b[201~"));
            assert_paste_body_clean("huge_bracketed", &out[6..out.len() - 6]);
        } else {
            assert_paste_body_clean("huge_raw", &out);
        }
    }

    // 2) Key encoder fuzzing across DECCKM & Kitty keyboard flag combinations
    const KEY_MODES: &[&[u8]] = &[
        b"\x1b[?1l\x1b[<u",
        b"\x1b[?1h\x1b[<u",
        b"\x1b[?1l\x1b[>1u",
        b"\x1b[?1h\x1b[>31u",
    ];
    const KEY_SPECS: &[&str] = &[
        "",
        "Enter",
        "Return",
        "CR",
        "Escape",
        "Esc",
        "Up",
        "Down",
        "Left",
        "Right",
        "Tab",
        "BTab",
        "Space",
        "Home",
        "End",
        "PgUp",
        "PageUp",
        "PPage",
        "PgDn",
        "PageDown",
        "NPage",
        "BSpace",
        "Backspace",
        "DC",
        "Delete",
        "Del",
        "IC",
        "Insert",
        "Ins",
        "F1",
        "F2",
        "F5",
        "F12",
        "C-",
        "M-",
        "S-",
        "Ctrl-",
        "Alt-",
        "Shift-",
        "C-@",
        "C-^",
        "C-_",
        "C-i",
        "C-m",
        "C-[",
        "C-M-S-Up",
        "C-M-S-F12",
        "C-C-M-M-S-S-a",
        "M-你好",
        "C-🚀",
        "A",
        "!",
        "\0",
        "\x1b",
        "\u{009b}",
        "👨‍👩‍👧‍👦",
    ];
    for &mode_seq in KEY_MODES {
        vt.vt_write(mode_seq);
        for &spec in KEY_SPECS {
            let _ = encode_key(&mut vt, spec).expect("encode_key fixed");
        }
        let mut batch = Vec::with_capacity(32);
        for _ in 0..32 {
            let prefix = ["", "C-", "M-", "S-", "C-M-", "Ctrl-Alt-Shift-"][rng.next_usize(6)];
            let tail = gen_adversarial_string(&mut rng, 6);
            batch.push(format!("{prefix}{tail}"));
        }
        let _ = encode_keys(&mut vt, &batch).expect("encode_keys batch");
    }
    // Very long literal key spec
    let long_key = "k".repeat(16 * 1024);
    assert_eq!(
        encode_key(&mut vt, &long_key).expect("encode long literal"),
        long_key.as_bytes()
    );

    // 3) Mouse encoder fuzzing across tracking modes, extreme coordinates, and invalid inputs
    const MOUSE_MODES: &[&[u8]] = &[
        b"\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1016l",
        b"\x1b[?1000h",
        b"\x1b[?1002h\x1b[?1006h",
        b"\x1b[?1003h\x1b[?1006h",
        b"\x1b[?1003h\x1b[?1016h",
    ];
    const ACTIONS: &[&str] = &["press", "release", "motion", "", "drag", "scroll", "你好"];
    const BUTTONS: &[Option<&str>] = &[
        None,
        Some(""),
        Some("none"),
        Some("left"),
        Some("right"),
        Some("middle"),
        Some("four"),
        Some("five"),
        Some("six"),
        Some("seven"),
        Some("eight"),
        Some("nine"),
        Some("ten"),
        Some("eleven"),
        Some("twelve"),
        Some("invalid"),
    ];
    // Boundary and adversarial coordinates including NaN, infinities, f32 extremes,
    // negative, fractional, zero, and out-of-viewport values.
    const EXTREME_COORDS: &[f32] = &[
        f32::NAN,
        f32::INFINITY,
        f32::NEG_INFINITY,
        f32::MIN,
        f32::MAX,
        -1e20,
        1e20,
        -65535.0,
        -1000.0,
        -1.0,
        -0.0,
        0.0,
        0.5,
        1.0,
        10.0,
        100.0,
        1000.0,
        10_000.0,
        65535.0,
    ];

    for (m_idx, &mode_seq) in MOUSE_MODES.iter().enumerate() {
        vt.vt_write(mode_seq);
        if m_idx == 2 {
            vt.resize(1, 1, Some(1), Some(1)).expect("resize 1x1");
        } else if m_idx == 3 {
            vt.resize(200, 60, Some(10), Some(20)).expect("resize 200x60");
        }
        for _ in 0..80 {
            let action = *rng.pick(ACTIONS);
            let button = *rng.pick(BUTTONS);
            let x = if rng.next_bool() {
                *rng.pick(EXTREME_COORDS)
            } else {
                (rng.next_u32() % 5000) as f32 - 500.0
            };
            let y = if rng.next_bool() {
                *rng.pick(EXTREME_COORDS)
            } else {
                (rng.next_u32() % 5000) as f32 - 500.0
            };
            let input = MouseInput {
                action: action.to_string(),
                button: button.map(str::to_string),
                x,
                y,
                shift: rng.next_bool(),
                ctrl: rng.next_bool(),
                alt: rng.next_bool(),
                super_key: rng.next_bool(),
                any_button_pressed: rng.next_bool(),
            };
            let res = encode_mouse(&mut vt, &input);
            let valid_action = matches!(action, "press" | "release" | "motion");
            let valid_button = !matches!(button, Some("twelve") | Some("invalid"));
            if !valid_action || !valid_button {
                assert!(res.is_err(), "invalid mouse action/button should return Err");
            }
            // Valid inputs with extreme coordinates must either succeed or return Err cleanly, never panic.
        }
    }
}
