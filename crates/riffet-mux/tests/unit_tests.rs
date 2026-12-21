use riffet_mux::ffi::{GHOSTTY_FORMATTER_FORMAT_PLAIN, GHOSTTY_TERMINAL_SCREEN_PRIMARY};
use riffet_mux::keys::{encode_key, encode_keys};
use riffet_mux::mouse::{encode_mouse, MouseInput};
use riffet_mux::protocol::{
    Frame, FrameDecoder, KIND_EVT_JSON, KIND_EVT_OUTPUT, KIND_INPUT_BYTES, KIND_REQ_JSON,
    KIND_RES_BYTES, KIND_RES_JSON,
};
use riffet_mux::seed::{build_seed, build_seed_with_meta};
use riffet_mux::snapshot::{base64_decode, base64_encode, decode_snapshot, encode_snapshot};
use riffet_mux::surface::{
    capture_surface_frame, capture_surface_frame_with_opts, SurfaceCaptureOpts, SurfaceFrame,
    FLAG_BOLD, FLAG_DIM, FLAG_INVERSE, FLAG_UNDERLINE,
};
use riffet_mux::vt::{
    parse_color_value, AppearanceConfig, CapabilityProfile, VtEngine,
    DEFAULT_CONTINUATION_MAX_BYTES, DEFAULT_RICH_KITTY_IMAGE_LIMIT_BYTES,
    DEFAULT_SCROLLBACK_MAX_BYTES, DEFAULT_SCROLLBACK_MAX_LINES, MAX_CLIPBOARD_PREVIEW_BYTES,
    MAX_CLIPBOARD_WRITES_PER_TICK, MAX_COMMAND_MARKS_PER_TICK, MAX_NOTIFICATIONS_PER_TICK,
    MAX_PROGRESS_EVENTS_PER_TICK, MAX_SEARCH_ALLOC_MATCHES, MAX_UNKNOWN_SEQUENCES_PER_TICK,
};
use serde_json::json;

fn new_vt(cols: u16, rows: u16) -> VtEngine {
    VtEngine::new(
        cols,
        rows,
        DEFAULT_SCROLLBACK_MAX_BYTES,
        DEFAULT_SCROLLBACK_MAX_LINES,
        AppearanceConfig::default(),
    )
    .expect("create VtEngine")
}

fn assert_frames_cell_equal(label: &str, a: &SurfaceFrame, b: &SurfaceFrame) {
    assert_eq!(a.cols, b.cols, "{label}: cols mismatch");
    assert_eq!(a.rows, b.rows, "{label}: rows mismatch");
    assert_eq!(a.cursor_x, b.cursor_x, "{label}: cursor_x mismatch");
    assert_eq!(a.cursor_y, b.cursor_y, "{label}: cursor_y mismatch");
    assert_eq!(
        a.cursor_visible, b.cursor_visible,
        "{label}: cursor_visible mismatch"
    );
    assert_eq!(
        a.alternate_screen, b.alternate_screen,
        "{label}: alternate_screen mismatch"
    );
    assert_eq!(a.rows_data.len(), b.rows_data.len(), "{label}: row count");
    for (y, (ra, rb)) in a.rows_data.iter().zip(b.rows_data.iter()).enumerate() {
        assert_eq!(ra.text, rb.text, "{label}: row {y} text mismatch");
        assert_eq!(ra.columns, rb.columns, "{label}: row {y} columns mismatch");
        assert_eq!(ra.runs, rb.runs, "{label}: row {y} runs mismatch");
        assert_eq!(
            ra.soft_wrapped, rb.soft_wrapped,
            "{label}: row {y} soft_wrapped mismatch"
        );
    }
}

#[test]
fn protocol_frame_encode_decode_all_kinds_and_chunked_decoder() {
    let frames = vec![
        Frame::req_json(1, &json!({ "op": "hello" })),
        Frame::res_json(1, &json!({ "ok": true, "protocolVersion": 1 })),
        Frame::res_bytes(2, &json!({ "ok": true, "seq": 42 }), b"\x1bchello"),
        Frame::new(KIND_INPUT_BYTES, 3, b"ls -la\r".to_vec()),
        Frame::evt_output(43, 7, 12345, b"output chunk"),
        Frame::evt_json(&json!({ "event": "meta", "title": "zsh" })),
    ];

    let mut wire = Vec::new();
    for f in &frames {
        wire.extend_from_slice(&f.encode());
    }

    // Feed 1 byte at a time to exercise partial header & partial payload accumulation
    let mut dec = FrameDecoder::new();
    let mut decoded = Vec::new();
    for b in &wire {
        dec.push(&[*b]);
        while let Some(frame) = dec.next_frame().expect("decode frame") {
            decoded.push(frame);
        }
    }

    assert_eq!(decoded.len(), frames.len());
    assert_eq!(decoded[0].kind, KIND_REQ_JSON);
    assert_eq!(decoded[1].kind, KIND_RES_JSON);
    assert_eq!(decoded[2].kind, KIND_RES_BYTES);
    assert_eq!(decoded[3].kind, KIND_INPUT_BYTES);
    assert_eq!(decoded[4].kind, KIND_EVT_OUTPUT);
    assert_eq!(decoded[5].kind, KIND_EVT_JSON);
    assert_eq!(decoded, frames);

    let (meta, raw) = decoded[2].decode_res_bytes().expect("decode RES_BYTES");
    assert_eq!(meta["seq"], 42);
    assert_eq!(raw, b"\x1bchello");

    let (seq, rev, mono, data) = decoded[4].decode_evt_output().expect("decode EVT_OUTPUT");
    assert_eq!((seq, rev, mono, data), (43, 7, 12345, b"output chunk".as_slice()));

    // Oversized payload must be rejected
    let mut bad = FrameDecoder::new();
    let mut bad_hdr = Vec::new();
    bad_hdr.extend_from_slice(&(u32::MAX).to_le_bytes());
    bad_hdr.push(KIND_REQ_JSON);
    bad_hdr.extend_from_slice(&1u32.to_le_bytes());
    bad.push(&bad_hdr);
    assert!(bad.next_frame().is_err());
}

#[test]
fn key_encoding_decckm_normal_and_application_modes() {
    let mut vt = new_vt(80, 24);

    // Standard keys in DECCKM normal mode
    assert_eq!(encode_key(&mut vt, "Enter").unwrap(), b"\r");
    assert_eq!(encode_key(&mut vt, "Escape").unwrap(), b"\x1b");
    assert_eq!(encode_key(&mut vt, "Tab").unwrap(), b"\t");
    assert_eq!(encode_key(&mut vt, "BTab").unwrap(), b"\x1b[Z");
    assert_eq!(encode_key(&mut vt, "S-Tab").unwrap(), b"\x1b[Z");
    assert_eq!(encode_key(&mut vt, "Space").unwrap(), b" ");
    assert_eq!(encode_key(&mut vt, "Up").unwrap(), b"\x1b[A");
    assert_eq!(encode_key(&mut vt, "Down").unwrap(), b"\x1b[B");
    assert_eq!(encode_key(&mut vt, "Right").unwrap(), b"\x1b[C");
    assert_eq!(encode_key(&mut vt, "Left").unwrap(), b"\x1b[D");
    assert_eq!(encode_key(&mut vt, "Home").unwrap(), b"\x1b[H");
    assert_eq!(encode_key(&mut vt, "End").unwrap(), b"\x1b[F");
    assert_eq!(encode_key(&mut vt, "PgUp").unwrap(), b"\x1b[5~");
    assert_eq!(encode_key(&mut vt, "PgDn").unwrap(), b"\x1b[6~");
    assert_eq!(encode_key(&mut vt, "BSpace").unwrap(), b"\x7f");
    assert_eq!(encode_key(&mut vt, "DC").unwrap(), b"\x1b[3~");

    // Control keys C-a .. C-z
    for (idx, ch) in ('a'..='z').enumerate() {
        let spec = format!("C-{}", ch);
        let expected = vec![(idx as u8) + 1];
        assert_eq!(
            encode_key(&mut vt, &spec).unwrap(),
            expected,
            "mismatch for {spec}"
        );
    }

    // Alt / Meta keys
    assert_eq!(encode_key(&mut vt, "M-x").unwrap(), b"\x1bx");
    assert_eq!(encode_key(&mut vt, "M-Enter").unwrap(), b"\x1b\r");

    // Literal single char & multi-char text
    assert_eq!(encode_key(&mut vt, "a").unwrap(), b"a");
    assert_eq!(encode_key(&mut vt, "A").unwrap(), b"A");
    assert_eq!(encode_key(&mut vt, "hello").unwrap(), b"hello");

    // Enable DECCKM application cursor mode (?1h)
    vt.vt_write(b"\x1b[?1h");
    assert_eq!(encode_key(&mut vt, "Up").unwrap(), b"\x1bOA");
    assert_eq!(encode_key(&mut vt, "Down").unwrap(), b"\x1bOB");
    assert_eq!(encode_key(&mut vt, "Right").unwrap(), b"\x1bOC");
    assert_eq!(encode_key(&mut vt, "Left").unwrap(), b"\x1bOD");

    let combined = encode_keys(
        &mut vt,
        &["Up".to_string(), "C-c".to_string(), "Enter".to_string()],
    )
    .unwrap();
    assert_eq!(combined, b"\x1bOA\x03\r");

    // Disable DECCKM (?1l) -> back to normal CSI arrows
    vt.vt_write(b"\x1b[?1l");
    assert_eq!(encode_key(&mut vt, "Up").unwrap(), b"\x1b[A");

    // Kitty keyboard disambiguation enabled (\x1b[>1u) -> C-i emits CSI u
    vt.vt_write(b"\x1b[>1u");
    assert_eq!(encode_key(&mut vt, "C-i").unwrap(), b"\x1b[105;5u");
    vt.vt_write(b"\x1b[<u");
    assert_eq!(encode_key(&mut vt, "C-i").unwrap(), b"\t");
}

#[test]
fn paste_strips_esc_converts_lf_to_cr_and_respects_bracketed_mode() {
    let mut vt = new_vt(80, 24);

    // Bracketed paste OFF
    let raw = vt.paste("line1\nline2\r\n\x1b[201~evil\x1b[31m").unwrap();
    assert!(!raw.contains(&0x1b), "unbracketed paste must never contain ESC");
    assert_eq!(raw, b"line1\rline2\r[201~evil[31m");

    // Bracketed paste ON (?2004h)
    vt.vt_write(b"\x1b[?2004h");
    let bracketed = vt.paste("a\nb\r\n\x1b[201~inject").unwrap();
    assert!(
        bracketed.starts_with(b"\x1b[200~"),
        "expected bracketed paste start, got {:?}",
        String::from_utf8_lossy(&bracketed)
    );
    assert!(
        bracketed.ends_with(b"\x1b[201~"),
        "expected bracketed paste end"
    );
    let inner = &bracketed[6..bracketed.len() - 6];
    assert!(
        !inner.contains(&0x1b),
        "bracketed paste body must have ESC stripped"
    );
    assert_eq!(inner, b"a\rb\r[201~inject");
}

#[test]
fn surface_frame_ascii_wide_cjk_emoji_sgr_pending_wrap_and_soft_wrap() {
    let mut vt = new_vt(10, 6);

    // Row 0: pure ASCII -> columns omitted
    vt.vt_write(b"Hello\r\n");

    // Row 1: CJK wide + ASCII -> columns present with -1 tail
    vt.vt_write("A中B\r\n".as_bytes());

    // Row 2: Emoji (astral plane, 2 UTF-16 code units, width 2)
    vt.vt_write("🚀X\r\n".as_bytes());

    // Row 3: SGR indexed fg, RGB bg, bold+dim+inverse+underline
    vt.vt_write(b"\x1b[1;2;4;7;38;5;196;48;2;18;52;86mHI\x1b[0m\r\n");

    // Row 4->5: soft wrap (write 12 chars in 10-col terminal) + pending wrap on row 5
    vt.vt_write(b"0123456789abcdefghij");

    let frame = capture_surface_frame(&mut vt, false, 10, 1000, 900, 100).unwrap();
    assert_eq!(frame.cols, 10);
    assert_eq!(frame.rows, 6);

    // Pending wrap: wrote exactly 10 chars on row 5 -> cursorX == cols (10), cursorY == 5
    assert_eq!(frame.cursor_x, 10, "CURSOR_PENDING_WRAP must report cols");
    assert_eq!(frame.cursor_y, 5);
    assert!(frame.cursor_visible);
    assert!(!frame.alternate_screen);

    // Row 0: pure 1:1 ASCII omits columns
    assert_eq!(frame.rows_data[0].text, "Hello");
    assert!(frame.rows_data[0].columns.is_none());
    assert!(frame.rows_data[0].runs.is_empty());

    // Row 1: "A中B" -> cols 0='A'(0), 1='中'(1), 2=tail(-1), 3='B'(2), 4..10=3
    let r1 = &frame.rows_data[1];
    assert_eq!(r1.text, "A中B");
    let c1 = r1.columns.as_ref().expect("CJK row must include columns");
    assert_eq!(c1.len(), 10);
    assert_eq!(&c1[..5], &[0, 1, -1, 2, 3]);

    // Row 2: "🚀X" -> '🚀' is 2 UTF-16 code units, width 2 -> cols 0=0, 1=-1, 2=2, 3=3
    let r2 = &frame.rows_data[2];
    assert_eq!(r2.text, "🚀X");
    let c2 = r2.columns.as_ref().expect("emoji row must include columns");
    assert_eq!(c2.len(), 10);
    assert_eq!(&c2[..4], &[0, -1, 2, 3]);
    let utf16: Vec<u16> = r2.text.encode_utf16().collect();
    assert_eq!(String::from_utf16(&utf16[c2[0] as usize..c2[2] as usize]).unwrap(), "🚀");
    assert_eq!(String::from_utf16(&utf16[c2[2] as usize..c2[3] as usize]).unwrap(), "X");

    // Row 3: SGR run [0, 2, fgType=1, fgVal=196, bgType=2, bgVal=0x123456, flags=1|2|4|8]
    let r3 = &frame.rows_data[3];
    assert_eq!(r3.text, "HI");
    assert_eq!(r3.runs.len(), 1);
    assert_eq!(
        r3.runs[0],
        [
            0,
            2,
            1,
            196,
            2,
            0x123456,
            (FLAG_BOLD | FLAG_DIM | FLAG_INVERSE | FLAG_UNDERLINE) as u32
        ]
    );

    // Row 4 soft wrapped onto row 5
    assert_eq!(frame.rows_data[4].text, "0123456789");
    assert_eq!(frame.rows_data[4].soft_wrapped, Some(true));
    assert_eq!(frame.rows_data[5].text, "abcdefghij");
}

#[test]
fn p0_seed_primary_screen_scrollback_styles_modes_no_ed2_no_sync_no_palette() {
    let mut src = new_vt(40, 8);

    // Generate 30 lines of history + colored active content + modes + DECSC + scroll region
    for i in 0..30 {
        src.vt_write(format!("\x1b[38;5;{}mhistory-line-{:02} 中文\x1b[0m\r\n", (i % 6) + 1, i).as_bytes());
    }
    // Turn on DECCKM, bracketed paste, sync mode (?2026h - must NOT be restored in seed!)
    src.vt_write(b"\x1b[?1h\x1b[?2004h\x1b[?2026h");
    // Save cursor at (2, 5)
    src.vt_write(b"\x1b[3;6H\x1b7");
    // Move to bottom and write styled text with active pen
    src.vt_write(b"\x1b[7;1H\x1b[1;38;2;10;200;30mACTIVE_PEN");

    let seed = build_seed(&src, 12).expect("build_seed primary");
    let seed_str = String::from_utf8_lossy(&seed);

    assert!(
        !seed_str.contains("\x1b[2J"),
        "seed must never contain ED2 (ESC[2J)"
    );
    assert!(
        !seed_str.contains("?2026h"),
        "seed must never restore ?2026h sync mode"
    );
    assert!(
        !seed_str.contains("\x1b]4;0;"),
        "seed must never dump full default 256-color palette"
    );

    let mut dst = new_vt(40, 8);
    dst.vt_write(&seed);
    assert!(!dst.sync_active(), "dst must not start with ?2026h active");

    let fa = capture_surface_frame(&mut src, false, 1, 0, 0, 0).unwrap();
    let fb = capture_surface_frame(&mut dst, false, 1, 0, 0, 0).unwrap();
    assert_frames_cell_equal("primary after seed", &fa, &fb);

    // Check scrollback lines were included (around 12 history rows preserved)
    let dst_state = dst.screen_state().unwrap();
    assert!(
        dst_state.primary_scrollback_rows >= 10 && dst_state.primary_scrollback_rows <= 14,
        "expected ~12 scrollback rows in dst, got {}",
        dst_state.primary_scrollback_rows
    );

    // Verify modes & active pen & saved cursor survive live continuation
    let continuation = b"_MORE\x1b8RESTORED";
    src.vt_write(continuation);
    dst.vt_write(continuation);
    let fa2 = capture_surface_frame(&mut src, false, 2, 0, 0, 0).unwrap();
    let fb2 = capture_surface_frame(&mut dst, false, 2, 0, 0, 0).unwrap();
    assert_frames_cell_equal("primary after continuation + DECRC", &fa2, &fb2);

    // Verify DECCKM & bracketed paste preserved in dst
    assert_eq!(encode_key(&mut dst, "Up").unwrap(), b"\x1bOA");
    assert!(dst.paste("x").unwrap().starts_with(b"\x1b[200~"));
}

fn run_alt_screen_seed_roundtrip(alt_mode: u16) {
    let mut src = new_vt(40, 10);

    // Populate primary screen + scrollback
    for i in 0..18 {
        src.vt_write(format!("primary-scroll-{:02} 汉字\r\n", i).as_bytes());
    }
    src.vt_write(b"\x1b[4;7H\x1b[32mPRIMARY_MARK");

    // Enter specific alt mode (47 / 1047 / 1049)
    src.vt_write(format!("\x1b[?{}h", alt_mode).as_bytes());
    src.vt_write(b"\x1b[2;3H\x1b[1;38;2;255;100;50mALT_SCREEN_TITLE");
    src.vt_write(b"\x1b[5;10H\x1b[?1hCursorHere");

    // Build seed while inside alt screen (must NOT mutate src!)
    let seed = build_seed(&src, 10).expect("build_seed alt");
    assert!(
        src.is_alternate_screen(),
        "build_seed must not mutate src active screen"
    );

    // Replay into fresh VT
    let mut dst = new_vt(40, 10);
    dst.vt_write(&seed);

    let fa_alt = capture_surface_frame(&mut src, false, 1, 0, 0, 0).unwrap();
    let fb_alt = capture_surface_frame(&mut dst, false, 1, 0, 0, 0).unwrap();
    assert!(fa_alt.alternate_screen);
    assert!(fb_alt.alternate_screen);
    assert_frames_cell_equal(&format!("alt ?{alt_mode}h after seed"), &fa_alt, &fb_alt);

    // Stream live updates while in alt screen
    let live_alt = b" +LIVE\r\n\x1b[36mLINE2";
    src.vt_write(live_alt);
    dst.vt_write(live_alt);
    let fa_alt2 = capture_surface_frame(&mut src, false, 2, 0, 0, 0).unwrap();
    let fb_alt2 = capture_surface_frame(&mut dst, false, 2, 0, 0, 0).unwrap();
    assert_frames_cell_equal(&format!("alt ?{alt_mode}h after live"), &fa_alt2, &fb_alt2);

    // Exit alt screen with the matching mode and write post-exit text
    let exit_seq = format!("\x1b[?{}l_AFTER_EXIT", alt_mode);
    src.vt_write(exit_seq.as_bytes());
    dst.vt_write(exit_seq.as_bytes());

    let fa_pri = capture_surface_frame(&mut src, false, 3, 0, 0, 0).unwrap();
    let fb_pri = capture_surface_frame(&mut dst, false, 3, 0, 0, 0).unwrap();
    assert!(!fa_pri.alternate_screen);
    assert!(!fb_pri.alternate_screen);
    assert_frames_cell_equal(
        &format!("primary after exiting ?{alt_mode}l"),
        &fa_pri,
        &fb_pri,
    );

    // Verify scrollback on primary was also preserved through the alt screen roundtrip
    let dst_tail = dst.read_text("plain_trimmed", Some(10)).unwrap();
    assert!(
        dst_tail.contains("primary-scroll-10"),
        "expected hidden primary scrollback preserved across alt mode ?{alt_mode}h, got:\n{dst_tail}"
    );
}

#[test]
fn p0_seed_alt_screen_47_1047_1049_cell_by_cell_roundtrip() {
    run_alt_screen_seed_roundtrip(47);
    run_alt_screen_seed_roundtrip(1047);
    run_alt_screen_seed_roundtrip(1049);
}

#[test]
fn p0_seed_resize_during_alt_screen() {
    let mut src = new_vt(80, 24);
    for i in 0..30 {
        src.vt_write(format!("line-{:02} hello primary screen content\r\n", i).as_bytes());
    }
    src.vt_write(b"\x1b[10;5HBEFORE_ALT");
    src.vt_write(b"\x1b[?1049h\x1b[2;2HALT_BEFORE_RESIZE");

    // Resize while in alt screen (80x24 -> 60x20)
    src.resize(60, 20, None, None).unwrap();
    src.vt_write(b"\x1b[4;4HALT_AFTER_RESIZE");

    let seed = build_seed(&src, 15).expect("seed after alt resize");

    let mut dst = new_vt(60, 20);
    dst.vt_write(&seed);

    let fa_alt = capture_surface_frame(&mut src, false, 1, 0, 0, 0).unwrap();
    let fb_alt = capture_surface_frame(&mut dst, false, 1, 0, 0, 0).unwrap();
    assert_frames_cell_equal("alt screen after resize", &fa_alt, &fb_alt);

    // Exit alt screen in both and verify primary grid & cursor match
    src.vt_write(b"\x1b[?1049l_POST");
    dst.vt_write(b"\x1b[?1049l_POST");
    let fa_pri = capture_surface_frame(&mut src, false, 2, 0, 0, 0).unwrap();
    let fb_pri = capture_surface_frame(&mut dst, false, 2, 0, 0, 0).unwrap();
    assert_frames_cell_equal("primary after alt-resize exit", &fa_pri, &fb_pri);
}

#[test]
fn p0_half_sequence_continuation_utf8_csi_osc() {
    // 1. Mid-UTF-8: "中" is [0xE4, 0xB8, 0xAD]
    {
        let mut src = new_vt(40, 5);
        src.vt_write(b"prefix ");
        src.vt_write(&[0xE4, 0xB8]); // incomplete UTF-8
        assert!(!src.is_vt_ground(), "expected non-ground mid-UTF-8");

        let seed = build_seed(&src, 0).unwrap();
        let mut dst = new_vt(40, 5);
        dst.vt_write(&seed);

        // Complete UTF-8 byte in both
        src.vt_write(&[0xAD, b'!']);
        dst.vt_write(&[0xAD, b'!']);
        assert!(src.is_vt_ground());
        assert!(dst.is_vt_ground());

        let fa = capture_surface_frame(&mut src, false, 1, 0, 0, 0).unwrap();
        let fb = capture_surface_frame(&mut dst, false, 1, 0, 0, 0).unwrap();
        assert_eq!(fa.rows_data[0].text, "prefix 中!");
        assert_frames_cell_equal("mid-UTF-8 continuation", &fa, &fb);
    }

    // 2. Mid-CSI SGR sequence
    {
        let mut src = new_vt(40, 5);
        src.vt_write(b"A\x1b[38;2;255;"); // incomplete CSI
        assert!(!src.is_vt_ground(), "expected non-ground mid-CSI");

        let seed = build_seed(&src, 0).unwrap();
        let mut dst = new_vt(40, 5);
        dst.vt_write(&seed);

        src.vt_write(b"128;0mCOLORED");
        dst.vt_write(b"128;0mCOLORED");

        let fa = capture_surface_frame(&mut src, false, 1, 0, 0, 0).unwrap();
        let fb = capture_surface_frame(&mut dst, false, 1, 0, 0, 0).unwrap();
        assert_eq!(fa.rows_data[0].text, "ACOLORED");
        assert_eq!(fa.rows_data[0].runs.len(), 1);
        assert_eq!(fa.rows_data[0].runs[0][3], 0xff8000);
        assert_frames_cell_equal("mid-CSI continuation", &fa, &fb);
    }

    // 3. Mid-OSC title sequence
    {
        let mut src = new_vt(40, 5);
        src.vt_write(b"ok\x1b]2;Riffet "); // incomplete OSC 2
        assert!(!src.is_vt_ground(), "expected non-ground mid-OSC");

        let seed = build_seed(&src, 0).unwrap();
        let mut dst = new_vt(40, 5);
        dst.vt_write(&seed);

        src.vt_write(b"Title\x07");
        dst.vt_write(b"Title\x07");

        assert_eq!(src.title(), "Riffet Title");
        assert_eq!(dst.title(), "Riffet Title");
    }
}

#[test]
fn p0_unique_vt_query_replies_dsr_da1_osc10_osc11() {
    let fg = parse_color_value(&json!("#123456")).unwrap();
    let bg = parse_color_value(&json!("#abcdef")).unwrap();
    let mut vt = VtEngine::new(
        80,
        24,
        DEFAULT_SCROLLBACK_MAX_BYTES,
        DEFAULT_SCROLLBACK_MAX_LINES,
        AppearanceConfig {
            fg,
            bg,
            dark: true,
        },
    )
    .unwrap();

    // Move cursor to 1-based (row=5, col=12) and ask DSR 6n
    vt.vt_write(b"\x1b[5;12H\x1b[6n");
    let replies = vt.take_pty_replies();
    assert_eq!(replies.len(), 1, "DSR 6n must produce exactly one reply");
    assert_eq!(replies[0], b"\x1b[5;12R");

    // DA1 query
    vt.vt_write(b"\x1b[c");
    let da1 = vt.take_pty_replies();
    assert_eq!(da1.len(), 1, "DA1 must produce exactly one reply");
    assert_eq!(da1[0], b"\x1b[?62;22c");

    // OSC 10 (foreground) & OSC 11 (background) queries
    vt.vt_write(b"\x1b]10;?\x07");
    let osc10 = vt.take_pty_replies();
    assert_eq!(osc10.len(), 1, "OSC 10 ? must produce exactly one reply");
    assert_eq!(
        String::from_utf8_lossy(&osc10[0]),
        "\x1b]10;rgb:1212/3434/5656\x07"
    );

    vt.vt_write(b"\x1b]11;?\x07");
    let osc11 = vt.take_pty_replies();
    assert_eq!(osc11.len(), 1, "OSC 11 ? must produce exactly one reply");
    assert_eq!(
        String::from_utf8_lossy(&osc11[0]),
        "\x1b]11;rgb:abab/cdcd/efef\x07"
    );

    // Seed replay into another terminal must generate zero PTY queries/replies
    let seed = build_seed(&vt, 10).unwrap();
    let mut viewer = new_vt(80, 24);
    viewer.vt_write(&seed);
    assert!(
        viewer.take_pty_replies().is_empty(),
        "replaying seed must never trigger PTY replies"
    );
}

#[test]
fn seed_excludes_mode_2048_resets_charsets_preserves_decsc_and_reports_in_ground() {
    // 1. Mode 2048 (in_band_size_reports) must not be emitted in seed so replay produces zero replies
    {
        let mut src = new_vt(40, 10);
        src.vt_write(b"\x1b[?2048hhello");
        let _ = src.take_pty_replies();

        let seed_res = build_seed_with_meta(&src, 10).unwrap();
        assert!(seed_res.in_ground, "expected ground state");
        let seed_str = String::from_utf8_lossy(&seed_res.bytes);
        assert!(
            !seed_str.contains("?2048h"),
            "seed must exclude mode 2048 (in_band_size_reports)"
        );

        let mut dst = new_vt(40, 10);
        dst.vt_write(&seed_res.bytes);
        assert!(
            dst.take_pty_replies().is_empty(),
            "replaying seed with mode 2048 active on src must not emit size reports"
        );
    }

    // 2. Incomplete UTF-8 continuation reports in_ground = false in metadata
    {
        let mut src = new_vt(40, 5);
        src.vt_write(&[b'a', 0xE4, 0xB8]);
        let seed_res = build_seed_with_meta(&src, 0).unwrap();
        assert!(
            !seed_res.in_ground,
            "mid-UTF-8 seed must report in_ground = false"
        );
    }

    // 3. Alt screen 1049 with non-default G0-G3/GL/GR + DECSCA on saved primary cursor resets cleanly
    {
        let mut src = new_vt(40, 8);
        // Configure non-default charsets + DECSCA on primary, then enter 1049 (which saves cursor)
        src.vt_write(b"primary\r\n\x1b[1\"q\x1b(0\x1b)0\x1b*A\x1b+0\x0e\x1b~\x1b[?1049h");
        // In alt screen, explicitly reset DECSCA/charsets and write ASCII at row 1 col 1
        src.vt_write(b"\x1b[0\"q\x1b(B\x1b)B\x1b*B\x1b+B\x0f\x1b}\x1b[1;1Hqwert");

        let seed = build_seed(&src, 5).unwrap();
        let mut dst = new_vt(40, 8);
        dst.vt_write(&seed);
        let fa = capture_surface_frame(&mut src, false, 1, 0, 0, 0).unwrap();
        let fb = capture_surface_frame(&mut dst, false, 1, 0, 0, 0).unwrap();
        assert_frames_cell_equal("alt 1049 after charset+DECSCA reset", &fa, &fb);
        assert_eq!(fb.rows_data[0].text, "qwert");

        // Selective erase (DECSEL ?2K) must erase unprotected alt text in both src & dst
        src.vt_write(b"\x1b[?2K");
        dst.vt_write(b"\x1b[?2K");
        let fa_erased = capture_surface_frame(&mut src, false, 2, 0, 0, 0).unwrap();
        let fb_erased = capture_surface_frame(&mut dst, false, 2, 0, 0, 0).unwrap();
        assert_frames_cell_equal("alt 1049 after DECSEL", &fa_erased, &fb_erased);
        assert_eq!(fb_erased.rows_data[0].text, "");

        // Exiting ?1049l must restore primary saved cursor (including dec_special charset: 'q' -> '─')
        src.vt_write(b"\x1b[?1049lq");
        dst.vt_write(b"\x1b[?1049lq");
        let fa_pri = capture_surface_frame(&mut src, false, 3, 0, 0, 0).unwrap();
        let fb_pri = capture_surface_frame(&mut dst, false, 3, 0, 0, 0).unwrap();
        assert_frames_cell_equal("primary after ?1049l restored charset", &fa_pri, &fb_pri);
        assert_eq!(fb_pri.rows_data[1].text, "\u{2500}");
    }

    // 4. Blank final cell pending_wrap must NOT overwrite saved DECSC
    {
        let mut src = new_vt(10, 4);
        // Save cursor at (row=2, col=4) -> 0-based (y=1, x=3)
        src.vt_write(b"\x1b[2;4H\x1b7");
        // Fill row 1 to right edge (sets pending_wrap = true at x=9, y=0)
        src.vt_write(b"\x1b[1;1H0123456789");
        // Scroll up 1 line (SU preserves pending_wrap while moving a blank cell under cursor)
        src.vt_write(b"\x1b[1S");
        assert!(src.cursor_pending_wrap());

        let seed = build_seed(&src, 0).unwrap();
        let mut dst = new_vt(10, 4);
        dst.vt_write(&seed);

        // Restore cursor via DECRC (ESC 8) in both -> must land at (x=3, y=1)
        src.vt_write(b"\x1b8X");
        dst.vt_write(b"\x1b8X");
        assert_eq!(dst.cursor_x(), src.cursor_x(), "DECSC cursor_x was overwritten");
        assert_eq!(dst.cursor_y(), src.cursor_y(), "DECSC cursor_y was overwritten");
        assert_eq!(dst.cursor_x(), 4);
        assert_eq!(dst.cursor_y(), 1);
    }
}

#[test]
fn surface_frame_pending_wrap_respects_decslrm_right_margin() {
    let mut vt = new_vt(20, 6);
    // Enable DECLRMM (?69h) and set left/right margins to cols 1..=10 (1-based)
    vt.vt_write(b"\x1b[?69h\x1b[1;10s\x1b[1;1H0123456789");
    assert!(vt.cursor_pending_wrap());
    assert_eq!(vt.cursor_x(), 9);

    let frame = capture_surface_frame(&mut vt, false, 1, 0, 0, 0).unwrap();
    assert_eq!(
        frame.cursor_x, 10,
        "pending_wrap with DECSLRM right margin 10 must report cursor_x=10, not cols=20"
    );
    assert_eq!(frame.cursor_y, 0);
}

#[test]
fn vt_reset_appearance_restores_default_colors_and_dark_scheme() {
    let mut vt = new_vt(80, 24);
    let custom_fg = parse_color_value(&json!("#112233")).unwrap();
    let custom_bg = parse_color_value(&json!("#445566")).unwrap();
    vt.set_appearance(Some(custom_fg), Some(custom_bg), Some(false));

    vt.vt_write(b"\x1b]10;?\x07\x1b]11;?\x07\x1b[?996n");
    let custom_replies = vt.take_pty_replies();
    assert_eq!(custom_replies.len(), 3);
    assert_eq!(
        String::from_utf8_lossy(&custom_replies[0]),
        "\x1b]10;rgb:1111/2222/3333\x07"
    );
    assert_eq!(
        String::from_utf8_lossy(&custom_replies[1]),
        "\x1b]11;rgb:4444/5555/6666\x07"
    );
    assert_eq!(String::from_utf8_lossy(&custom_replies[2]), "\x1b[?997;2n");

    vt.reset_appearance();
    vt.vt_write(b"\x1b]10;?\x07\x1b]11;?\x07\x1b[?996n");
    let reset_replies = vt.take_pty_replies();
    assert_eq!(reset_replies.len(), 3);
    assert_eq!(
        String::from_utf8_lossy(&reset_replies[0]),
        "\x1b]10;rgb:e5e5/e7e7/ebeb\x07"
    );
    assert_eq!(
        String::from_utf8_lossy(&reset_replies[1]),
        "\x1b]11;rgb:0b0b/0e0e/1414\x07"
    );
    assert_eq!(String::from_utf8_lossy(&reset_replies[2]), "\x1b[?997;1n");
}

#[test]
fn vt_hard_caps_survive_oversized_malformed_apc_and_recover() {
    let mut vt = new_vt(80, 24);
    let baseline_mem = vt.memory_usage();
    assert!(baseline_mem > 0, "fresh VtEngine must report non-zero memory usage");

    // Feed 2 MiB of unclosed APC data (exceeding DEFAULT_APC_MAX_BYTES = 256 KiB)
    let mut apc_flood = Vec::with_capacity(2 * 1024 * 1024 + 4);
    apc_flood.extend_from_slice(b"\x1b_G");
    apc_flood.resize(2 * 1024 * 1024 + 3, b'A');
    vt.vt_write(&apc_flood);

    let after_flood_mem = vt.memory_usage();
    assert!(
        after_flood_mem <= baseline_mem + 512 * 1024,
        "APC flood should not blow up VT memory usage (baseline={}, after={})",
        baseline_mem,
        after_flood_mem
    );

    // Terminate APC with ST and verify normal VT output still parses cleanly
    vt.vt_write(b"\x1b\\OK_AFTER_APC");
    assert!(vt.is_vt_ground());
    let text = vt.read_text("plain_trimmed", Some(0)).unwrap();
    assert!(
        text.contains("OK_AFTER_APC"),
        "expected normal VT output after oversized APC, got: {text:?}"
    );
}

#[test]
fn paste_strips_c1_and_nul_while_preserving_unicode_and_newlines() {
    let mut vt = new_vt(80, 24);

    let input = "你好\u{009b}201~世界\u{009d}0;bad\u{009c}こんにちは\u{0090}dcs\0\x1b[31m🚀e\u{0301}\r\nline2\n";
    let expected = "你好201~世界0;badこんにちはdcs[31m🚀e\u{0301}\rline2\r";

    // Unbracketed mode
    let raw = vt.paste(input).unwrap();
    assert_eq!(
        String::from_utf8(raw).expect("valid UTF-8 paste output"),
        expected
    );

    // Bracketed paste mode (?2004h)
    vt.vt_write(b"\x1b[?2004h");
    let bracketed = vt.paste(input).unwrap();
    assert!(bracketed.starts_with(b"\x1b[200~"));
    assert!(bracketed.ends_with(b"\x1b[201~"));
    let inner = &bracketed[6..bracketed.len() - 6];
    assert_eq!(
        String::from_utf8(inner.to_vec()).expect("valid UTF-8 bracketed paste body"),
        expected
    );

    // Input containing only stripped control characters produces empty output
    assert!(vt.paste("\0\x1b\u{0080}\u{009b}\u{009c}\u{009f}").unwrap().is_empty());
}

#[test]
fn vt_observability_memory_usage_prompt_cell_px_and_diagnostics() {
    let mut vt = new_vt(80, 24);

    assert!(vt.memory_usage() > 0, "memory_usage must be non-zero");
    assert!(!vt.vt_processing_error());
    assert!(!vt.cursor_at_prompt());
    assert_eq!(vt.cell_width_px(), 8);
    assert_eq!(vt.cell_height_px(), 16);

    vt.resize(100, 30, Some(9), Some(18)).unwrap();
    assert_eq!(vt.cell_width_px(), 9);
    assert_eq!(vt.cell_height_px(), 18);

    // Emit OSC 133;A (prompt start) and verify cursor_at_prompt & diagnostics
    vt.vt_write(b"\x1b]133;A\x07$ ");
    assert!(
        vt.cursor_at_prompt(),
        "cursor_at_prompt should be true after OSC 133;A"
    );

    let diag = vt.grid_diagnostics();
    assert!(diag["memoryUsageBytes"].as_u64().unwrap_or(0) > 0);
    assert_eq!(diag["vtProcessingError"].as_bool(), Some(false));
    assert_eq!(diag["cursorAtPrompt"].as_bool(), Some(true));

    // After OSC 133;C (output start), cursor leaves prompt
    vt.vt_write(b"\x1b]133;C\x07running\r\n");
    assert!(!vt.cursor_at_prompt());
}

#[test]
fn seed_sanitizes_c1_in_title_and_detects_continuation_overflow() {
    // 1. C1 control chars in OSC 2 title must be stripped in seed while preserving valid UTF-8
    {
        let mut src = new_vt(40, 5);
        src.vt_write("\x1b]2;Riffet\u{009c}\u{009b}31m\u{009d}中文🚀\x07".as_bytes());

        let seed_res = build_seed_with_meta(&src, 0).unwrap();
        assert!(seed_res.in_ground);
        assert!(!seed_res.continuation_overflow);

        let seed_str = String::from_utf8_lossy(&seed_res.bytes);
        assert!(
            !seed_str.chars().any(|c| ('\u{0080}'..='\u{009F}').contains(&c)),
            "seed must not contain Unicode C1 control chars"
        );

        let mut dst = new_vt(40, 5);
        dst.vt_write(&seed_res.bytes);
        assert_eq!(dst.title(), "Riffet31m中文🚀");
    }

    // 2. Short unclosed sequence is NOT overflow
    {
        let mut src = new_vt(40, 5);
        src.vt_write(b"ok\x1b[38;2;");
        let seed_res = build_seed_with_meta(&src, 0).unwrap();
        assert!(!seed_res.in_ground);
        assert!(!seed_res.continuation_overflow);
    }

    // 3. Oversized unclosed sequence exceeding DEFAULT_CONTINUATION_MAX_BYTES triggers continuation_overflow
    //    and must NOT append truncated/corrupt partial sequence bytes to seed.
    {
        let mut src = new_vt(40, 5);
        src.vt_write(b"visible");
        let mut huge_osc = Vec::with_capacity(DEFAULT_CONTINUATION_MAX_BYTES + 1024);
        huge_osc.extend_from_slice(b"\x1b]2;");
        huge_osc.resize(DEFAULT_CONTINUATION_MAX_BYTES + 1024, b'x');
        src.vt_write(&huge_osc);

        assert!(!src.is_vt_ground(), "oversized unclosed OSC must leave VT non-ground");
        let seed_res = build_seed_with_meta(&src, 0).unwrap();
        assert!(!seed_res.in_ground);
        assert!(
            seed_res.continuation_overflow,
            "oversized unclosed sequence must report continuation_overflow = true"
        );

        // Replaying seed into a fresh VT must keep it in ground state (no partial OSC appended)
        let mut dst = new_vt(40, 5);
        dst.vt_write(&seed_res.bytes);
        assert!(
            dst.is_vt_ground(),
            "overflow seed must not leave viewer VT stuck mid-sequence"
        );
        let text = dst.read_text("plain_trimmed", Some(0)).unwrap();
        assert!(text.contains("visible"));
    }
}

#[test]
fn surface_delta_dirty_rows_row_id_cursor_style_and_overscan() {
    let mut vt = new_vt(20, 6);
    for i in 0..6 {
        vt.vt_write(format!("row-{}", i).as_bytes());
        if i < 5 {
            vt.vt_write(b"\r\n");
        }
    }

    // Place cursor at 0-based row 2 (1-based row 3) before baseline capture
    vt.vt_write(b"\x1b[3;1H");

    let delta_opts = SurfaceCaptureOpts {
        delta_only: true,
        overscan_above: 0,
        overscan_below: 0,
    };

    // 1. First capture must be full
    let f1 = capture_surface_frame_with_opts(&mut vt, delta_opts, false, 1, 100, 100, 0).unwrap();
    assert_eq!(f1.dirty, "full");
    assert!(!f1.delta);
    assert_eq!(f1.rows_data.len(), 6);
    assert_eq!(f1.rows_data[2].viewport_y, Some(2));
    let row2_id = f1.rows_data[2]
        .row_id
        .clone()
        .expect("row_id must be present");

    // 2. Unchanged terminal -> none / 0 rows / delta=true
    let f2 = capture_surface_frame_with_opts(&mut vt, delta_opts, false, 1, 200, 100, 100).unwrap();
    assert_eq!(f2.dirty, "none");
    assert!(f2.delta);
    assert!(f2.rows_data.is_empty());

    // 3. Mutate only 0-based row 2 (cursor stays on row 2) -> partial delta with only that 1 row
    vt.vt_write(b"CHANGED-ROW-2");
    let f3 = capture_surface_frame_with_opts(&mut vt, delta_opts, false, 2, 300, 300, 0).unwrap();
    assert_eq!(f3.dirty, "partial");
    assert!(f3.delta);
    assert_eq!(f3.rows_data.len(), 1, "expected only 1 dirty row");
    assert_eq!(f3.rows_data[0].viewport_y, Some(2));
    assert_eq!(f3.rows_data[0].text, "CHANGED-ROW-2");
    assert_eq!(f3.rows_data[0].row_id.as_deref(), Some(row2_id.as_str()));

    // 4. Cursor visual style (DECSCUSR)
    vt.vt_write(b"\x1b[5 q");
    let f_bar = capture_surface_frame_with_opts(&mut vt, delta_opts, false, 3, 400, 400, 0).unwrap();
    assert_eq!(f_bar.cursor_visual_style, "bar");
    vt.vt_write(b"\x1b[3 q");
    let f_ul = capture_surface_frame_with_opts(&mut vt, delta_opts, false, 4, 500, 500, 0).unwrap();
    assert_eq!(f_ul.cursor_visual_style, "underline");

    // 5. Overscan above captures scrolled-off history rows with negative viewport_y
    let mut vt_os = new_vt(20, 6);
    for i in 0..12 {
        vt_os.vt_write(format!("hist-line-{:02}", i).as_bytes());
        if i < 11 {
            vt_os.vt_write(b"\r\n");
        }
    }
    let os_opts = SurfaceCaptureOpts {
        delta_only: false,
        overscan_above: 4,
        overscan_below: 0,
    };
    let f_os = capture_surface_frame_with_opts(&mut vt_os, os_opts, false, 1, 100, 100, 0).unwrap();
    assert_eq!(f_os.overscan_above, 4);
    assert_eq!(f_os.overscan_below, 0);
    assert_eq!(f_os.rows_data.len(), 10);
    assert_eq!(f_os.rows_data[0].viewport_y, Some(-4));
    assert_eq!(f_os.rows_data[0].text, "hist-line-02");
    assert_eq!(f_os.rows_data[3].viewport_y, Some(-1));
    assert_eq!(f_os.rows_data[3].text, "hist-line-05");
    assert_eq!(f_os.rows_data[4].viewport_y, Some(0));
    assert_eq!(f_os.rows_data[4].text, "hist-line-06");
}

#[test]
fn scrollback_range_paginated_export_three_pages_and_out_of_bounds() {
    let mut vt = new_vt(40, 10);
    // Write 110 lines into a 10-row viewport -> exactly 100 scrollback rows (sb-000 .. sb-099)
    for i in 0..110 {
        vt.vt_write(format!("sb-{:03}", i).as_bytes());
        if i < 109 {
            vt.vt_write(b"\r\n");
        }
    }
    assert_eq!(vt.scrollback_rows(), 100);

    let p1 = vt
        .format_scrollback_range(
            GHOSTTY_TERMINAL_SCREEN_PRIMARY,
            0,
            35,
            GHOSTTY_FORMATTER_FORMAT_PLAIN,
            false,
            true,
        )
        .unwrap();
    assert_eq!(p1.total_scrollback_rows, 100);
    assert_eq!(p1.returned_rows, 35);
    let t1 = String::from_utf8_lossy(&p1.bytes);
    assert!(t1.contains("sb-000"));
    assert!(t1.contains("sb-034"));
    assert!(!t1.contains("sb-035"));

    let p2 = vt
        .format_scrollback_range(
            GHOSTTY_TERMINAL_SCREEN_PRIMARY,
            35,
            35,
            GHOSTTY_FORMATTER_FORMAT_PLAIN,
            false,
            true,
        )
        .unwrap();
    assert_eq!(p2.total_scrollback_rows, 100);
    assert_eq!(p2.returned_rows, 35);
    let t2 = String::from_utf8_lossy(&p2.bytes);
    assert!(t2.contains("sb-035"));
    assert!(t2.contains("sb-069"));
    assert!(!t2.contains("sb-034"));
    assert!(!t2.contains("sb-070"));

    let p3 = vt
        .format_scrollback_range(
            GHOSTTY_TERMINAL_SCREEN_PRIMARY,
            70,
            50,
            GHOSTTY_FORMATTER_FORMAT_PLAIN,
            false,
            true,
        )
        .unwrap();
    assert_eq!(p3.total_scrollback_rows, 100);
    assert_eq!(p3.returned_rows, 30);
    let t3 = String::from_utf8_lossy(&p3.bytes);
    assert!(t3.contains("sb-070"));
    assert!(t3.contains("sb-099"));
    assert!(!t3.contains("sb-100"));

    // Out of bounds start_row returns 0 rows and empty bytes
    let oob = vt
        .format_scrollback_range(
            GHOSTTY_TERMINAL_SCREEN_PRIMARY,
            100,
            20,
            GHOSTTY_FORMATTER_FORMAT_PLAIN,
            false,
            true,
        )
        .unwrap();
    assert_eq!(oob.total_scrollback_rows, 100);
    assert_eq!(oob.returned_rows, 0);
    assert!(oob.bytes.is_empty());
}

#[test]
fn native_search_across_scrollback_and_active_case_insensitive() {
    let mut vt = new_vt(40, 6);
    // Rows 0..12 total: 6 scrollback rows (0..6) + 6 active rows (6..12)
    for i in 0..12 {
        match i {
            1 => vt.vt_write(b"xx Needle yy"),
            4 => vt.vt_write(b"NEEDLE-1 and needle-2"),
            8 => vt.vt_write(b"active NeEdLe here"),
            _ => vt.vt_write(format!("filler line {:02}", i).as_bytes()),
        }
        if i < 11 {
            vt.vt_write(b"\r\n");
        }
    }

    let res = vt.search("needle", 32).unwrap();
    assert_eq!(res.needle, "needle");
    assert_eq!(res.active_screen, "primary");
    assert_eq!(res.total_matches, 4);
    assert_eq!(res.matches.len(), 4);

    // Verify active area match (row 8, viewport row 2, cols 7..=12)
    let active_match = res
        .matches
        .iter()
        .find(|m| m.start_row == 8)
        .expect("active area match on screen row 8");
    assert_eq!(active_match.start_col, 7);
    assert_eq!(active_match.end_row, 8);
    assert_eq!(active_match.end_col, 12);
    assert_eq!(active_match.viewport_start_row, Some(2));
    assert_eq!(active_match.viewport_end_row, Some(2));

    // Verify scrollback matches have viewport_start_row == None
    let sb_row1 = res
        .matches
        .iter()
        .find(|m| m.start_row == 1)
        .expect("scrollback match on screen row 1");
    assert_eq!(sb_row1.start_col, 3);
    assert_eq!(sb_row1.end_col, 8);
    assert_eq!(sb_row1.viewport_start_row, None);

    let sb_row4_matches: Vec<_> = res.matches.iter().filter(|m| m.start_row == 4).collect();
    assert_eq!(sb_row4_matches.len(), 2);
    assert!(sb_row4_matches.iter().any(|m| m.start_col == 0 && m.end_col == 5));
    assert!(sb_row4_matches.iter().any(|m| m.start_col == 13 && m.end_col == 18));

    // Empty needle returns 0 matches cleanly
    let empty = vt.search("", 10).unwrap();
    assert_eq!(empty.total_matches, 0);
    assert!(empty.matches.is_empty());
}

#[test]
fn modern_terminal_events_progress_notification_bell_clipboard_unknown_and_command_blocks() {
    let mut vt = new_vt(80, 24);

    // 1. OSC 9;4 progress reports (set, error, remove)
    vt.vt_write(b"\x1b]9;4;1;42\x07\x1b]9;4;2;80\x07\x1b]9;4;0\x07");
    let prog = vt.take_progress_events();
    assert_eq!(prog.len(), 3);
    assert_eq!(prog[0].state, "set");
    assert_eq!(prog[0].progress, Some(42));
    assert_eq!(prog[1].state, "error");
    assert_eq!(prog[1].progress, Some(80));
    assert_eq!(prog[2].state, "remove");
    assert_eq!(prog[2].progress, None);

    // 2. OSC 9 & OSC 777 desktop notifications
    vt.vt_write(b"\x1b]9;Build succeeded\x07\x1b]777;notify;Riffet;Tests passed\x07");
    let notes = vt.take_notifications();
    assert_eq!(notes.len(), 2);
    assert_eq!(notes[0].title, "");
    assert_eq!(notes[0].body, "Build succeeded");
    assert_eq!(notes[1].title, "Riffet");
    assert_eq!(notes[1].body, "Tests passed");

    // 3. BEL count
    vt.vt_write(b"\x07\x07\x07");
    assert_eq!(vt.bell_count(), 3);
    assert_eq!(vt.take_bell_count(), 3);
    assert_eq!(vt.bell_count(), 0);

    // 4. OSC 52 clipboard write (small + oversized > 64 KiB truncation)
    // "hello world" -> base64 "aGVsbG8gd29ybGQ="
    vt.vt_write(b"\x1b]52;c;aGVsbG8gd29ybGQ=\x07");
    // 70 KiB of 'A' (0x41) -> 70*1024/3 groups of "QUFB" (71680 -> 71679 = 23893 * 3 bytes)
    let big_b64 = "QUFB".repeat(24_000); // decodes to 72,000 bytes (> 64 KiB)
    vt.vt_write(format!("\x1b]52;p;{}\x07", big_b64).as_bytes());
    let clips = vt.take_clipboard_writes();
    assert_eq!(clips.len(), 2);
    assert_eq!(clips[0].location, "standard");
    assert_eq!(clips[0].text, "hello world");
    assert_eq!(clips[0].byte_len, 11);
    assert!(!clips[0].truncated);
    assert_eq!(clips[1].location, "primary");
    assert_eq!(clips[1].byte_len, 72_000);
    assert!(clips[1].truncated);
    assert_eq!(clips[1].text.len(), MAX_CLIPBOARD_PREVIEW_BYTES);

    // 5. Unknown sequences (bounded to 16 per tick)
    for i in 0..20 {
        vt.vt_write(format!("\x1b]7400;item={}\x07", i).as_bytes());
    }
    let unknown = vt.take_unknown_sequences();
    assert_eq!(unknown.len(), MAX_UNKNOWN_SEQUENCES_PER_TICK);
    assert_eq!(unknown[0].kind, "osc");
    assert_eq!(unknown[0].content, "7400;item=0");
    assert!(!unknown[0].truncated);

    // 6. OSC 133 A/B/C/D structured command blocks
    vt.vt_write(b"\x1b]7;file://localhost/tmp/demo%20dir\x07");
    vt.vt_write(b"\x1b]133;A\x07$ \x1b]133;B\x07echo ok\x1b]133;C\x07ok\r\n\x1b]133;D;0\x07");
    // Repainting the same draft must not push the preceding command out of history.
    for _ in 0..300 {
        vt.vt_write(b"\r\x1b]133;A;redraw=1\x07$ \x1b]133;B\x07");
        vt.take_command_marks();
    }
    vt.vt_write(b"\x1b]133;A\x07$ \x1b]133;B\x07false\x1b]133;C\x07\x1b]133;D;2\x07");

    let updates = vt.take_command_block_updates();
    assert_eq!(updates.len(), 4, "expected C and D updates for 2 commands");
    assert_eq!(updates[0].status, "running");
    assert_eq!(updates[1].status, "completed");
    assert_eq!(updates[1].exit_code, Some(0));
    assert!(updates[1].duration_ms.is_some());
    assert_eq!(updates[2].status, "running");
    assert_eq!(updates[3].status, "failed");
    assert_eq!(updates[3].exit_code, Some(2));
    assert!(updates[3].duration_ms.is_some());

    let blocks = vt.command_blocks(10);
    assert_eq!(blocks.len(), 2);
    assert_eq!(blocks[0].id, 1);
    assert_eq!(blocks[0].cwd, "/tmp/demo dir");
    assert_eq!(blocks[0].status, "completed");
    assert_eq!(blocks[0].exit_code, Some(0));
    assert_eq!(blocks[1].id, 2);
    assert_eq!(blocks[1].cwd, "/tmp/demo dir");
    assert_eq!(blocks[1].status, "failed");
    assert_eq!(blocks[1].exit_code, Some(2));
}

#[test]
fn mouse_encoder_disabled_and_sgr_press_release() {
    let mut vt = new_vt(80, 24); // default cell size 8x16

    // Mouse tracking disabled -> empty vec
    let no_track = encode_mouse(
        &mut vt,
        &MouseInput {
            action: "press".into(),
            button: Some("left".into()),
            x: 20.0,
            y: 36.0,
            shift: false,
            ctrl: false,
            alt: false,
            super_key: false,
            any_button_pressed: false,
        },
    )
    .unwrap();
    assert!(no_track.is_empty(), "mouse encoding must be empty when tracking is off");

    // Enable Normal mouse tracking (?1000h) + SGR format (?1006h)
    vt.vt_write(b"\x1b[?1000h\x1b[?1006h");

    // Pixel (20, 36) with 8x16 cells -> 0-based (col=2, row=2) -> 1-based SGR (3;3)
    let press = encode_mouse(
        &mut vt,
        &MouseInput {
            action: "press".into(),
            button: Some("left".into()),
            x: 20.0,
            y: 36.0,
            shift: false,
            ctrl: false,
            alt: false,
            super_key: false,
            any_button_pressed: false,
        },
    )
    .unwrap();
    assert_eq!(press, b"\x1b[<0;3;3M");

    let release = encode_mouse(
        &mut vt,
        &MouseInput {
            action: "release".into(),
            button: Some("left".into()),
            x: 20.0,
            y: 36.0,
            shift: false,
            ctrl: false,
            alt: false,
            super_key: false,
            any_button_pressed: false,
        },
    )
    .unwrap();
    assert_eq!(release, b"\x1b[<0;3;3m");
}

#[test]
fn capability_profile_standard_vs_rich() {
    let mut std_vt = VtEngine::new_with_profile(
        80,
        24,
        DEFAULT_SCROLLBACK_MAX_BYTES,
        DEFAULT_SCROLLBACK_MAX_LINES,
        AppearanceConfig::default(),
        CapabilityProfile::Standard,
        None,
    )
    .unwrap();
    let mut rich_vt = VtEngine::new_with_profile(
        80,
        24,
        DEFAULT_SCROLLBACK_MAX_BYTES,
        DEFAULT_SCROLLBACK_MAX_LINES,
        AppearanceConfig::default(),
        CapabilityProfile::Rich,
        None,
    )
    .unwrap();
    let custom_rich = VtEngine::new_with_profile(
        80,
        24,
        DEFAULT_SCROLLBACK_MAX_BYTES,
        DEFAULT_SCROLLBACK_MAX_LINES,
        AppearanceConfig::default(),
        CapabilityProfile::Rich,
        Some(4 * 1024 * 1024),
    )
    .unwrap();

    assert_eq!(std_vt.profile(), CapabilityProfile::Standard);
    assert_eq!(std_vt.kitty_image_limit(), 0);
    assert_eq!(rich_vt.profile(), CapabilityProfile::Rich);
    assert_eq!(rich_vt.kitty_image_limit(), DEFAULT_RICH_KITTY_IMAGE_LIMIT_BYTES);
    assert_eq!(custom_rich.kitty_image_limit(), 4 * 1024 * 1024);

    // DA1 query differentiates Standard (VT220 + ANSI color) vs Rich (VT420 + extended features)
    std_vt.vt_write(b"\x1b[c");
    rich_vt.vt_write(b"\x1b[c");
    let std_da1 = std_vt.take_pty_replies();
    let rich_da1 = rich_vt.take_pty_replies();
    assert_eq!(std_da1.len(), 1);
    assert_eq!(std_da1[0], b"\x1b[?62;22c");
    assert_eq!(rich_da1.len(), 1);
    let rich_da1_str = String::from_utf8_lossy(&rich_da1[0]);
    assert!(
        rich_da1_str.starts_with("\x1b[?64;") && rich_da1_str.contains(";22;") && rich_da1_str.ends_with(";52c"),
        "expected VT420 Rich DA1 response, got: {rich_da1_str:?}"
    );

    // Kitty graphics query: Rich replies OK, Standard has Kitty disabled
    let kitty_query = b"\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\";
    std_vt.vt_write(kitty_query);
    rich_vt.vt_write(kitty_query);
    assert!(
        std_vt.take_pty_replies().is_empty(),
        "Standard profile must not acknowledge Kitty graphics query"
    );
    let rich_kitty = rich_vt.take_pty_replies();
    assert_eq!(rich_kitty.len(), 1, "Rich profile must answer Kitty graphics query");
    assert!(
        String::from_utf8_lossy(&rich_kitty[0]).contains("OK"),
        "expected Kitty OK reply, got: {:?}",
        String::from_utf8_lossy(&rich_kitty[0])
    );
}

#[test]
fn snapshot_roundtrip_primary_scrollback_sgr_cjk_emoji_alt1049_and_continuation() {
    // 1. Primary screen + scrollback + SGR + CJK/Emoji + cursor + mid-CSI continuation
    {
        let mut src = new_vt(50, 10);
        src.resize(50, 10, Some(9), Some(18)).unwrap();

        for i in 0..25 {
            src.vt_write(
                format!(
                    "\x1b[38;5;{}mhistory-{:02} 中文 🚀\x1b[0m\r\n",
                    (i % 6) + 1,
                    i
                )
                .as_bytes(),
            );
        }
        // Styled content + CJK + Emoji + cursor positioning + incomplete CSI SGR sequence
        src.vt_write("RowA 汉字 🚀 ".as_bytes());
        src.vt_write(b"\x1b[1;4;7;38;5;196;48;2;18;52;86mSTYLED\x1b[0m");
        src.vt_write(b"\x1b[5;12HCUR");
        src.vt_write(b"\x1b[38;2;255;"); // unfinished CSI continuation

        assert!(!src.is_vt_ground(), "src must be non-ground mid-CSI");
        let src_cont = src.continuation_bytes();
        assert!(!src_cont.is_empty(), "src continuation bytes must be non-empty");
        let src_sb = src.scrollback_rows();
        assert!(src_sb >= 15, "expected scrollback rows, got {src_sb}");

        let snap = encode_snapshot(&src).expect("encode_snapshot primary");
        let mut dst = decode_snapshot(
            &snap,
            DEFAULT_SCROLLBACK_MAX_BYTES,
            DEFAULT_SCROLLBACK_MAX_LINES,
            AppearanceConfig::default(),
            CapabilityProfile::Standard,
        )
        .expect("decode_snapshot primary");

        assert_eq!(dst.cols(), 50);
        assert_eq!(dst.rows(), 10);
        assert_eq!(dst.cell_width_px(), 9);
        assert_eq!(dst.cell_height_px(), 18);
        assert_eq!(dst.scrollback_rows(), src_sb);
        assert!(!dst.is_vt_ground(), "dst must remain non-ground mid-CSI");
        assert_eq!(dst.continuation_bytes(), src_cont);

        let fa = capture_surface_frame(&mut src, false, 1, 0, 0, 0).unwrap();
        let fb = capture_surface_frame(&mut dst, false, 1, 0, 0, 0).unwrap();
        assert_frames_cell_equal("primary snapshot before closing continuation", &fa, &fb);

        // Complete the CSI sequence in both and verify identical closure & styling
        let tail = b"128;0mCLOSED_OK";
        src.vt_write(tail);
        dst.vt_write(tail);
        assert!(src.is_vt_ground());
        assert!(dst.is_vt_ground());
        assert!(dst.continuation_bytes().is_empty());

        let fa2 = capture_surface_frame(&mut src, false, 2, 0, 0, 0).unwrap();
        let fb2 = capture_surface_frame(&mut dst, false, 2, 0, 0, 0).unwrap();
        assert_frames_cell_equal("primary snapshot after closing continuation", &fa2, &fb2);
        assert_eq!(
            dst.read_text("plain_trimmed", Some(src_sb)).unwrap(),
            src.read_text("plain_trimmed", Some(src_sb)).unwrap()
        );
    }

    // 2. Alt screen (?1049h) + primary scrollback + mid-UTF-8 continuation
    {
        let mut src = new_vt(40, 8);
        for i in 0..20 {
            src.vt_write(format!("pri-line-{:02} 你好\r\n", i).as_bytes());
        }
        src.vt_write(b"\x1b[3;5H\x1b[32mPRI_POS");
        src.vt_write(b"\x1b[?1049h");
        src.vt_write("\x1b[2;3H\x1b[1;38;2;200;80;40mALT 中文 🚀\x1b[0m".as_bytes());
        src.vt_write(b"\x1b[4;6Hprefix ");
        src.vt_write(&[0xE4, 0xB8]); // first 2 bytes of '中' (0xE4 0xB8 0xAD)

        assert!(src.is_alternate_screen());
        assert!(!src.is_vt_ground());
        let src_cont = src.continuation_bytes();
        assert_eq!(src_cont, vec![0xE4, 0xB8]);
        let src_state = src.screen_state().unwrap();

        let snap = encode_snapshot(&src).expect("encode_snapshot alt1049");
        let mut dst = decode_snapshot(
            &snap,
            DEFAULT_SCROLLBACK_MAX_BYTES,
            DEFAULT_SCROLLBACK_MAX_LINES,
            AppearanceConfig::default(),
            CapabilityProfile::Standard,
        )
        .expect("decode_snapshot alt1049");

        assert!(dst.is_alternate_screen());
        assert!(!dst.is_vt_ground());
        assert_eq!(dst.continuation_bytes(), src_cont);
        assert_eq!(
            dst.screen_state().unwrap().primary_scrollback_rows,
            src_state.primary_scrollback_rows
        );

        let fa_alt = capture_surface_frame(&mut src, false, 1, 0, 0, 0).unwrap();
        let fb_alt = capture_surface_frame(&mut dst, false, 1, 0, 0, 0).unwrap();
        assert_frames_cell_equal("alt1049 snapshot before closing UTF-8", &fa_alt, &fb_alt);

        // Complete UTF-8 sequence in both while still in alt screen
        src.vt_write(&[0xAD, b'!']);
        dst.vt_write(&[0xAD, b'!']);
        assert!(src.is_vt_ground());
        assert!(dst.is_vt_ground());

        let fa_alt2 = capture_surface_frame(&mut src, false, 2, 0, 0, 0).unwrap();
        let fb_alt2 = capture_surface_frame(&mut dst, false, 2, 0, 0, 0).unwrap();
        assert_frames_cell_equal("alt1049 snapshot after closing UTF-8", &fa_alt2, &fb_alt2);
        assert!(fb_alt2.rows_data[3].text.contains("prefix 中!"));

        // Exit alt screen (?1049l) and verify primary screen & scrollback match exactly
        src.vt_write(b"\x1b[?1049l_BACK");
        dst.vt_write(b"\x1b[?1049l_BACK");
        assert!(!dst.is_alternate_screen());
        assert_eq!(dst.scrollback_rows(), src.scrollback_rows());

        let fa_pri = capture_surface_frame(&mut src, false, 3, 0, 0, 0).unwrap();
        let fb_pri = capture_surface_frame(&mut dst, false, 3, 0, 0, 0).unwrap();
        assert_frames_cell_equal("primary after exiting restored alt1049", &fa_pri, &fb_pri);
    }
}

#[test]
fn snapshot_decode_rejects_malformed_and_truncated_bytes() {
    let decode = |data: &[u8]| {
        decode_snapshot(
            data,
            DEFAULT_SCROLLBACK_MAX_BYTES,
            DEFAULT_SCROLLBACK_MAX_LINES,
            AppearanceConfig::default(),
            CapabilityProfile::Standard,
        )
    };

    assert!(decode(&[]).is_err(), "empty slice must fail");
    assert!(
        decode(b"not a valid ghostty snapshot payload").is_err(),
        "garbage bytes must fail"
    );
    assert!(decode(&[0u8; 64]).is_err(), "zeroed bytes must fail");

    let mut vt = new_vt(40, 10);
    for i in 0..20 {
        vt.vt_write(format!("snapshot line {i}\r\n").as_bytes());
    }
    let valid = encode_snapshot(&vt).expect("encode valid snapshot");
    assert!(valid.len() > 16);

    for cut in [1, 4, 8, valid.len() / 2, valid.len() - 1] {
        assert!(
            decode(&valid[..cut]).is_err(),
            "truncated snapshot at len {cut}/{} must fail",
            valid.len()
        );
    }

    let mut corrupted = valid.clone();
    corrupted[0] ^= 0xff;
    corrupted[1] ^= 0xff;
    assert!(decode(&corrupted).is_err(), "corrupted header must fail");
}

#[test]
fn snapshot_base64_encode_decode_roundtrip_and_strict_validation() {
    // RFC 4648 Section 10 test vectors
    let vectors: &[(&[u8], &str)] = &[
        (b"", ""),
        (b"f", "Zg=="),
        (b"fo", "Zm8="),
        (b"foo", "Zm9v"),
        (b"foob", "Zm9vYg=="),
        (b"fooba", "Zm9vYmE="),
        (b"foobar", "Zm9vYmFy"),
    ];
    for &(raw, expected) in vectors {
        let enc = base64_encode(raw);
        assert_eq!(enc, expected, "encode mismatch for {raw:?}");
        let dec = base64_decode(&enc).expect("decode valid vector");
        assert_eq!(dec, raw, "decode mismatch for {expected:?}");
    }

    // All 256 byte values roundtrip + real binary snapshot roundtrip
    let all_bytes: Vec<u8> = (0u8..=255u8).collect();
    assert_eq!(base64_decode(&base64_encode(&all_bytes)).unwrap(), all_bytes);

    let mut vt = new_vt(30, 6);
    vt.vt_write(b"base64 snapshot test\r\n");
    let snap = encode_snapshot(&vt).unwrap();
    let b64 = base64_encode(&snap);
    assert_eq!(base64_decode(&b64).unwrap(), snap);

    // Invalid inputs must be rejected
    let invalid_cases = [
        "A",         // length % 4 != 0
        "AB",        // length % 4 != 0
        "ABC",       // length % 4 != 0
        "AAAAA",     // length % 4 != 0
        "!!!!",      // invalid chars
        "AB-D",      // URL-safe char not allowed in standard base64
        "AB_D",      // URL-safe char not allowed in standard base64
        "AB CD",     // whitespace not allowed
        "ABCD\n",    // newline not allowed
        "=AAA",      // padding at index 0
        "A=AA",      // padding at index 1
        "====",      // all padding
        "===A",      // padding before data
        "AA=A",      // single '=' at index 2 without index 3 '='
        "AA==AAAA",  // padding before final quad
        "AAA=AAAA",  // padding before final quad
        "AB==",      // non-canonical trailing bits (B = 0b000001, low 4 bits != 0)
        "AAB=",      // non-canonical trailing bits (B = 0b000001, low 2 bits != 0)
    ];
    for bad in invalid_cases {
        assert!(
            base64_decode(bad).is_err(),
            "expected base64_decode({bad:?}) to fail"
        );
    }
}

#[test]
fn osc_callback_flood_is_bounded_per_tick_and_preserves_terminal_state() {
    let mut vt = new_vt(80, 24);

    // 1. Single <= 64 KiB chunk with 2,000 OSC 9;4 progress reports ending in "remove"
    let mut progress_chunk = Vec::with_capacity(24 * 1024);
    for _ in 0..1_999 {
        progress_chunk.extend_from_slice(b"\x1b]9;4;1;50\x07");
    }
    progress_chunk.extend_from_slice(b"\x1b]9;4;0\x07");
    assert!(progress_chunk.len() <= 64 * 1024);
    vt.vt_write(&progress_chunk);

    let prog = vt.take_progress_events();
    assert_eq!(prog.len(), MAX_PROGRESS_EVENTS_PER_TICK);
    assert_eq!(prog[0].state, "set");
    assert_eq!(prog[0].progress, Some(50));
    let last_prog = prog.last().expect("final progress event");
    assert_eq!(last_prog.state, "remove");
    assert_eq!(last_prog.progress, None);

    // 2. Single <= 64 KiB chunk with 2,000 OSC 9 desktop notifications
    let mut notify_chunk = Vec::with_capacity(16 * 1024);
    for _ in 0..2_000 {
        notify_chunk.extend_from_slice(b"\x1b]9;ping\x07");
    }
    assert!(notify_chunk.len() <= 64 * 1024);
    vt.vt_write(&notify_chunk);

    let notes = vt.take_notifications();
    assert_eq!(notes.len(), MAX_NOTIFICATIONS_PER_TICK);
    assert_eq!(notes[0].body, "ping");

    // 3. OSC 52 clipboard write flood: queue capped at 8 while synchronous reply still succeeds
    let mut clip_chunk = Vec::with_capacity(1024);
    for _ in 0..32 {
        clip_chunk.extend_from_slice(b"\x1b]52;c;aGk=\x07");
    }
    vt.vt_write(&clip_chunk);

    let clips = vt.take_clipboard_writes();
    assert_eq!(clips.len(), MAX_CLIPBOARD_WRITES_PER_TICK);
    assert_eq!(clips[0].text, "hi");
    assert!(!vt.vt_processing_error());

    // 4. OSC 133 semantic prompt flood: command_marks capped at 128 while CommandBlock state machine advances
    let mut prompt_chunk = Vec::with_capacity(8 * 1024);
    for _ in 0..200 {
        prompt_chunk.extend_from_slice(b"\x1b]133;C\x07\x1b]133;D;0\x07");
    }
    assert!(prompt_chunk.len() <= 64 * 1024);
    vt.vt_write(&prompt_chunk);

    let marks = vt.take_command_marks();
    assert_eq!(marks.len(), MAX_COMMAND_MARKS_PER_TICK);
    let updates = vt.take_command_block_updates();
    assert_eq!(updates.len(), MAX_COMMAND_MARKS_PER_TICK);
    let blocks = vt.command_blocks(256);
    assert_eq!(blocks.len(), 200);
    assert_eq!(blocks.last().unwrap().id, 200);
    assert_eq!(blocks.last().unwrap().status, "completed");
}

#[test]
fn high_frequency_single_char_search_is_bounded_and_truncated() {
    let mut vt = new_vt(80, 24);

    // 900 rows * 80 'a's = 72,000 matches (> MAX_SEARCH_ALLOC_MATCHES = 65,536)
    let line = "a".repeat(80);
    let mut payload = Vec::with_capacity(900 * 82 + 32);
    for _ in 0..900 {
        payload.extend_from_slice(line.as_bytes());
        payload.extend_from_slice(b"\r\n");
    }
    payload.extend_from_slice(b"UNIQUE_MARKER_END");
    vt.vt_write(&payload);

    let res = vt.search("a", 32).expect("bounded high-frequency search");
    assert_eq!(res.needle, "a");
    assert_eq!(res.active_screen, "primary");
    assert!(
        res.total_matches > MAX_SEARCH_ALLOC_MATCHES,
        "expected > {} matches, got {}",
        MAX_SEARCH_ALLOC_MATCHES,
        res.total_matches
    );
    assert!(res.truncated, "high-frequency search must report truncated");
    assert!(
        !res.matches.is_empty() && res.matches.len() <= 32,
        "expected bounded viewport fallback matches in 1..=32, got {}",
        res.matches.len()
    );

    let unique = vt.search("UNIQUE_MARKER_END", 32).expect("unique search");
    assert_eq!(unique.total_matches, 1);
    assert_eq!(unique.matches.len(), 1);
    assert!(!unique.truncated);
}
