#![no_main]

use libfuzzer_sys::fuzz_target;
use riffet_mux::protocol::FrameDecoder;

fuzz_target!(|data: &[u8]| {
    if data.is_empty() {
        return;
    }

    const MAX_BUF: usize = 64 * 1024;
    let chunk_size = ((data[0] as usize) % 64).max(1);
    let mut decoder = FrameDecoder::new();

    for chunk in data[1..].chunks(chunk_size) {
        if !decoder.push_bounded(chunk, MAX_BUF) {
            break;
        }
        assert!(decoder.buffered_len() <= MAX_BUF);
        loop {
            match decoder.next_frame() {
                Ok(Some(frame)) => {
                    let _ = frame.decode_res_bytes();
                    let _ = frame.decode_evt_output();
                }
                Ok(None) | Err(_) => break,
            }
        }
    }
});
