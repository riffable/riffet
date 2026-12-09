use riffet_mux::keys::{encode_key, encode_keys};
use riffet_mux::protocol::{
    Frame, FrameDecoder, KIND_EVT_JSON, KIND_EVT_OUTPUT, KIND_INPUT_BYTES, KIND_REQ_JSON,
    KIND_RES_BYTES, KIND_RES_JSON,
};
use riffet_mux::seed::{build_seed, build_seed_with_meta};
use riffet_mux::surface::{
    capture_surface_frame, SurfaceFrame, FLAG_BOLD, FLAG_DIM, FLAG_INVERSE, FLAG_UNDERLINE,
};
use riffet_mux::vt::{
    parse_color_value, AppearanceConfig, VtEngine, DEFAULT_SCROLLBACK_MAX_BYTES,
    DEFAULT_SCROLLBACK_MAX_LINES,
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
