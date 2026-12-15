use serde_json::Value;
use std::io::{self, Read, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;

pub const FRAME_HEADER_LEN: usize = 9;
pub const MAX_FRAME_PAYLOAD: usize = 32 * 1024 * 1024;

pub const KIND_REQ_JSON: u8 = 0x01;
pub const KIND_RES_JSON: u8 = 0x02;
pub const KIND_RES_BYTES: u8 = 0x03;
pub const KIND_INPUT_BYTES: u8 = 0x04;
pub const KIND_EVT_OUTPUT: u8 = 0x05;
pub const KIND_EVT_JSON: u8 = 0x06;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub kind: u8,
    pub req_id: u32,
    pub payload: Vec<u8>,
}

impl Frame {
    pub fn new(kind: u8, req_id: u32, payload: Vec<u8>) -> Self {
        Self {
            kind,
            req_id,
            payload,
        }
    }

    pub fn req_json(req_id: u32, value: &Value) -> Self {
        let payload = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
        Self::new(KIND_REQ_JSON, req_id, payload)
    }

    pub fn res_json(req_id: u32, value: &Value) -> Self {
        let payload = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
        Self::new(KIND_RES_JSON, req_id, payload)
    }

    pub fn res_bytes(req_id: u32, meta: &Value, raw_bytes: &[u8]) -> Self {
        let meta_bytes = serde_json::to_vec(meta).unwrap_or_else(|_| b"{}".to_vec());
        let mut payload = Vec::with_capacity(4 + meta_bytes.len() + raw_bytes.len());
        payload.extend_from_slice(&(meta_bytes.len() as u32).to_le_bytes());
        payload.extend_from_slice(&meta_bytes);
        payload.extend_from_slice(raw_bytes);
        Self::new(KIND_RES_BYTES, req_id, payload)
    }

    pub fn evt_output(
        seq: u64,
        output_revision: u64,
        last_output_mono_ms: u64,
        raw_bytes: &[u8],
    ) -> Self {
        let mut payload = Vec::with_capacity(24 + raw_bytes.len());
        payload.extend_from_slice(&seq.to_le_bytes());
        payload.extend_from_slice(&output_revision.to_le_bytes());
        payload.extend_from_slice(&last_output_mono_ms.to_le_bytes());
        payload.extend_from_slice(raw_bytes);
        Self::new(KIND_EVT_OUTPUT, 0, payload)
    }

    pub fn evt_json(value: &Value) -> Self {
        let payload = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
        Self::new(KIND_EVT_JSON, 0, payload)
    }

    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(FRAME_HEADER_LEN + self.payload.len());
        out.extend_from_slice(&(self.payload.len() as u32).to_le_bytes());
        out.push(self.kind);
        out.extend_from_slice(&self.req_id.to_le_bytes());
        out.extend_from_slice(&self.payload);
        out
    }

    pub fn decode_res_bytes(&self) -> io::Result<(Value, &[u8])> {
        if self.kind != KIND_RES_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("expected RES_BYTES frame, got 0x{:02x}", self.kind),
            ));
        }
        if self.payload.len() < 4 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "RES_BYTES payload truncated",
            ));
        }
        let meta_len = u32::from_le_bytes([
            self.payload[0],
            self.payload[1],
            self.payload[2],
            self.payload[3],
        ]) as usize;
        if self.payload.len() < 4 + meta_len {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "RES_BYTES meta_len exceeds payload",
            ));
        }
        let meta: Value = serde_json::from_slice(&self.payload[4..4 + meta_len])
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        Ok((meta, &self.payload[4 + meta_len..]))
    }

    pub fn decode_evt_output(&self) -> io::Result<(u64, u64, u64, &[u8])> {
        if self.kind != KIND_EVT_OUTPUT {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("expected EVT_OUTPUT frame, got 0x{:02x}", self.kind),
            ));
        }
        if self.payload.len() < 24 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "EVT_OUTPUT payload truncated",
            ));
        }
        let seq = u64::from_le_bytes(self.payload[0..8].try_into().unwrap());
        let rev = u64::from_le_bytes(self.payload[8..16].try_into().unwrap());
        let mono = u64::from_le_bytes(self.payload[16..24].try_into().unwrap());
        Ok((seq, rev, mono, &self.payload[24..]))
    }
}

/// Incremental frame decoder for non-blocking socket reads.
#[derive(Default)]
pub struct FrameDecoder {
    buf: Vec<u8>,
    offset: usize,
}

impl FrameDecoder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn buffered_len(&self) -> usize {
        self.buf.len() - self.offset
    }

    pub fn push(&mut self, data: &[u8]) {
        if self.offset > 0 && self.offset == self.buf.len() {
            self.buf.clear();
            self.offset = 0;
        }
        self.buf.extend_from_slice(data);
    }

    pub fn push_bounded(&mut self, data: &[u8], max_len: usize) -> bool {
        if self.buffered_len().saturating_add(data.len()) > max_len {
            return false;
        }
        if self.offset > 0
            && (self.offset == self.buf.len() || self.buf.len().saturating_add(data.len()) > max_len)
        {
            if self.offset == self.buf.len() {
                self.buf.clear();
            } else {
                self.buf.drain(..self.offset);
            }
            self.offset = 0;
        }
        self.buf.extend_from_slice(data);
        true
    }

    pub fn next_frame(&mut self) -> io::Result<Option<Frame>> {
        let avail = self.buf.len() - self.offset;
        if avail < FRAME_HEADER_LEN {
            self.compact_if_needed();
            return Ok(None);
        }
        let hdr = &self.buf[self.offset..self.offset + FRAME_HEADER_LEN];
        let payload_len = u32::from_le_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]) as usize;
        if payload_len > MAX_FRAME_PAYLOAD {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("frame payload {} exceeds max {}", payload_len, MAX_FRAME_PAYLOAD),
            ));
        }
        if avail < FRAME_HEADER_LEN + payload_len {
            self.compact_if_needed();
            return Ok(None);
        }
        let kind = hdr[4];
        let req_id = u32::from_le_bytes([hdr[5], hdr[6], hdr[7], hdr[8]]);
        let start = self.offset + FRAME_HEADER_LEN;
        let payload = self.buf[start..start + payload_len].to_vec();
        self.offset = start + payload_len;
        self.compact_if_needed();
        Ok(Some(Frame {
            kind,
            req_id,
            payload,
        }))
    }

    fn compact_if_needed(&mut self) {
        if self.offset == self.buf.len() {
            self.buf.clear();
            self.offset = 0;
        } else if self.offset >= 65536 {
            self.buf.drain(..self.offset);
            self.offset = 0;
        }
    }
}

/// Synchronous blocking client over UnixStream for CLI subcommands and tests.
pub struct MuxClient {
    pub stream: UnixStream,
    next_req_id: u32,
}

impl MuxClient {
    pub fn connect(path: &Path) -> io::Result<Self> {
        let stream = UnixStream::connect(path)?;
        Ok(Self {
            stream,
            next_req_id: 1,
        })
    }

    pub fn send_frame(&mut self, frame: &Frame) -> io::Result<()> {
        let encoded = frame.encode();
        self.stream.write_all(&encoded)?;
        self.stream.flush()
    }

    pub fn read_frame(&mut self) -> io::Result<Frame> {
        let mut hdr = [0u8; FRAME_HEADER_LEN];
        self.stream.read_exact(&mut hdr)?;
        let payload_len = u32::from_le_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]) as usize;
        if payload_len > MAX_FRAME_PAYLOAD {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "frame payload exceeds max",
            ));
        }
        let kind = hdr[4];
        let req_id = u32::from_le_bytes([hdr[5], hdr[6], hdr[7], hdr[8]]);
        let mut payload = vec![0u8; payload_len];
        if payload_len > 0 {
            self.stream.read_exact(&mut payload)?;
        }
        Ok(Frame {
            kind,
            req_id,
            payload,
        })
    }

    pub fn request_json(&mut self, body: &Value) -> io::Result<Value> {
        let req_id = self.alloc_req_id();
        self.send_frame(&Frame::req_json(req_id, body))?;
        loop {
            let frame = self.read_frame()?;
            if frame.req_id == req_id {
                if frame.kind != KIND_RES_JSON {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!("expected RES_JSON, got 0x{:02x}", frame.kind),
                    ));
                }
                return serde_json::from_slice(&frame.payload)
                    .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e));
            }
        }
    }

    pub fn request_bytes(&mut self, body: &Value) -> io::Result<(Value, Vec<u8>)> {
        let req_id = self.alloc_req_id();
        self.send_frame(&Frame::req_json(req_id, body))?;
        loop {
            let frame = self.read_frame()?;
            if frame.req_id == req_id {
                if frame.kind == KIND_RES_JSON {
                    let v: Value = serde_json::from_slice(&frame.payload)
                        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
                    return Err(io::Error::new(
                        io::ErrorKind::Other,
                        format!("RPC error: {}", v),
                    ));
                }
                let (meta, bytes) = frame.decode_res_bytes()?;
                return Ok((meta, bytes.to_vec()));
            }
        }
    }

    pub fn send_input(&mut self, data: &[u8], wait_ack: bool) -> io::Result<()> {
        let req_id = if wait_ack { self.alloc_req_id() } else { 0 };
        self.send_frame(&Frame::new(KIND_INPUT_BYTES, req_id, data.to_vec()))?;
        if wait_ack {
            loop {
                let frame = self.read_frame()?;
                if frame.req_id == req_id {
                    let ack: Value = serde_json::from_slice(&frame.payload)
                        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
                    if frame.kind != KIND_RES_JSON || ack["ok"] != true {
                        return Err(io::Error::new(
                            io::ErrorKind::Other,
                            format!("input rejected: {ack}"),
                        ));
                    }
                    break;
                }
            }
        }
        Ok(())
    }

    pub fn alloc_req_id(&mut self) -> u32 {
        let id = self.next_req_id;
        self.next_req_id = self.next_req_id.wrapping_add(1).max(1);
        id
    }
}
