//! Optional TCP stream length framing for WireGuard messages: each message is
//! prefixed with a 4-byte little-endian unsigned length. UDP mode sends bare
//! WireGuard datagrams.

pub const MAX_FRAME_LEN: usize = 65535;
pub const HEADER_LEN: usize = 4;

#[inline]
pub fn encode_frame(payload: &[u8], out: &mut Vec<u8>) {
    debug_assert!(payload.len() <= MAX_FRAME_LEN);
    out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    out.extend_from_slice(payload);
}

#[derive(Debug, Default)]
pub struct FrameDecoder {
    buf: Vec<u8>,
    head: usize,
}

impl FrameDecoder {
    pub fn new() -> Self {
        Self {
            buf: Vec::with_capacity(64 * 1024),
            head: 0,
        }
    }

    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<Vec<u8>>, FrameError> {
        self.buf.extend_from_slice(chunk);
        let mut frames = Vec::new();
        loop {
            let available = self.buf.len() - self.head;
            if available < HEADER_LEN {
                break;
            }
            let len = u32::from_le_bytes([
                self.buf[self.head],
                self.buf[self.head + 1],
                self.buf[self.head + 2],
                self.buf[self.head + 3],
            ]) as usize;
            if len == 0 || len > MAX_FRAME_LEN {
                return Err(FrameError::Desync(len));
            }
            let total = HEADER_LEN + len;
            if available < total {
                break;
            }
            frames.push(self.buf[self.head + HEADER_LEN..self.head + total].to_vec());
            self.head += total;
        }
        if self.head > 0 {
            self.buf.drain(..self.head);
            self.head = 0;
        }
        if self.buf.len() > HEADER_LEN + MAX_FRAME_LEN {
            return Err(FrameError::Desync(self.buf.len()));
        }
        Ok(frames)
    }
}

#[derive(Debug, thiserror::Error)]
pub enum FrameError {
    #[error("length-prefixed frame stream desynced (length={0})")]
    Desync(usize),
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_split_reads() {
        let payload = b"hello-wireguard";
        let mut wire = Vec::new();
        encode_frame(payload, &mut wire);
        encode_frame(&[1, 2, 3], &mut wire);

        let mut dec = FrameDecoder::new();
        let mut all = Vec::new();
        for b in wire {
            all.extend(dec.push(&[b]).unwrap());
        }
        assert_eq!(all.len(), 2);
        assert_eq!(all[0], payload);
        assert_eq!(all[1], [1, 2, 3]);
    }

    #[test]
    fn rejects_bad_length() {
        let mut dec = FrameDecoder::new();
        assert!(dec.push(&[0, 0, 0, 0]).is_err());
    }
}
