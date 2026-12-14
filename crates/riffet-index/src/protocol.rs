//! Binary frame protocol shared with `riffet-mux`:
//!
//! ```text
//! [payload_len: u32le][kind: u8][req_id: u32le][payload]
//! ```
//!
//! The header is exactly 9 bytes. JSON request/response/event frames use
//! [`KIND_REQ_JSON`], [`KIND_RES_JSON`] and [`KIND_EVT_JSON`].

use serde_json::Value;
use std::io::{self, Read, Write};
use std::os::unix::io::RawFd;
use std::os::unix::net::UnixStream;
use std::path::Path;

pub const FRAME_HEADER_LEN: usize = 9;
pub const MAX_FRAME_PAYLOAD: usize = 32 * 1024 * 1024;

/// RPC protocol/handshake version negotiated by the TypeScript client.
pub const PROTOCOL_VERSION: u32 = 1;

pub const KIND_REQ_JSON: u8 = 0x01;
pub const KIND_RES_JSON: u8 = 0x02;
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

    pub fn evt_json(value: &Value) -> Self {
        let payload = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
        Self::new(KIND_EVT_JSON, 0, payload)
    }

    pub fn encode(&self) -> io::Result<Vec<u8>> {
        if self.payload.len() > MAX_FRAME_PAYLOAD {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "frame payload {} exceeds max {MAX_FRAME_PAYLOAD}",
                    self.payload.len()
                ),
            ));
        }
        let mut out = Vec::with_capacity(FRAME_HEADER_LEN + self.payload.len());
        out.extend_from_slice(&(self.payload.len() as u32).to_le_bytes());
        out.push(self.kind);
        out.extend_from_slice(&self.req_id.to_le_bytes());
        out.extend_from_slice(&self.payload);
        Ok(out)
    }
}

/// Read exactly one frame from `reader`. Returns `Ok(None)` on a clean EOF
/// before any header byte. A payload exceeding [`MAX_FRAME_PAYLOAD`] is an
/// `InvalidData` error (the caller should close the connection).
pub fn read_frame<R: Read>(reader: &mut R) -> io::Result<Option<Frame>> {
    let mut header = [0u8; FRAME_HEADER_LEN];
    // Read the first byte separately so a clean 0-byte EOF is `Ok(None)` while
    // a header that starts but is cut short remains `UnexpectedEof`. Retry on
    // `EINTR` (`ErrorKind::Interrupted`).
    let first = loop {
        match reader.read(&mut header[..1]) {
            Ok(n) => break n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    };
    if first == 0 {
        return Ok(None);
    }
    reader.read_exact(&mut header[1..])?;
    let payload_len = u32::from_le_bytes([header[0], header[1], header[2], header[3]]) as usize;
    if payload_len > MAX_FRAME_PAYLOAD {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("frame payload {payload_len} exceeds max {MAX_FRAME_PAYLOAD}"),
        ));
    }
    let kind = header[4];
    let req_id = u32::from_le_bytes([header[5], header[6], header[7], header[8]]);
    let mut payload = vec![0u8; payload_len];
    if payload_len > 0 {
        reader.read_exact(&mut payload)?;
    }
    Ok(Some(Frame {
        kind,
        req_id,
        payload,
    }))
}

/// Write one frame and flush. Rejects payloads larger than [`MAX_FRAME_PAYLOAD`].
pub fn write_frame<W: Write>(
    writer: &mut W,
    kind: u8,
    req_id: u32,
    payload: &[u8],
) -> io::Result<()> {
    if payload.len() > MAX_FRAME_PAYLOAD {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "frame payload {} exceeds max {MAX_FRAME_PAYLOAD}",
                payload.len()
            ),
        ));
    }
    writer.write_all(&(payload.len() as u32).to_le_bytes())?;
    writer.write_all(&[kind])?;
    writer.write_all(&req_id.to_le_bytes())?;
    writer.write_all(payload)?;
    writer.flush()
}

/// Verify that the peer on an accepted Unix socket runs as the same UID as
/// this process. Linux uses `SO_PEERCRED`; macOS uses `getpeereid`.
///
/// Takes a raw fd, matching `riffet-proc-core::verify_peer_uid`.
pub fn verify_peer_uid(fd: RawFd) -> io::Result<()> {
    let my_uid = unsafe { libc::geteuid() };

    #[cfg(target_os = "linux")]
    {
        let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
        let mut len: libc::socklen_t = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
        let rc = unsafe {
            libc::getsockopt(
                fd,
                libc::SOL_SOCKET,
                libc::SO_PEERCRED,
                &mut cred as *mut libc::ucred as *mut libc::c_void,
                &mut len,
            )
        };
        if rc != 0 {
            return Err(io::Error::last_os_error());
        }
        if cred.uid != my_uid {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!("peer uid {} != host uid {}", cred.uid, my_uid),
            ));
        }
        Ok(())
    }

    #[cfg(target_os = "macos")]
    {
        let mut peer_uid: libc::uid_t = 0;
        let mut peer_gid: libc::gid_t = 0;
        let rc = unsafe { libc::getpeereid(fd, &mut peer_uid, &mut peer_gid) };
        if rc != 0 {
            return Err(io::Error::last_os_error());
        }
        if peer_uid != my_uid {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!("peer uid {} != host uid {}", peer_uid, my_uid),
            ));
        }
        Ok(())
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (fd, my_uid);
        Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "peer UID verification unsupported on this platform",
        ))
    }
}

/// Synchronous JSON client over a Unix socket, used by CLI subcommands and
/// integration tests.
pub struct IndexClient {
    stream: UnixStream,
    next_req_id: u32,
}

impl IndexClient {
    pub fn connect(path: &Path) -> io::Result<Self> {
        let stream = UnixStream::connect(path)?;
        Ok(Self {
            stream,
            next_req_id: 1,
        })
    }

    pub fn send_frame(&mut self, frame: &Frame) -> io::Result<()> {
        let encoded = frame.encode()?;
        self.stream.write_all(&encoded)?;
        self.stream.flush()
    }

    pub fn read_frame(&mut self) -> io::Result<Frame> {
        read_frame(&mut self.stream)?
            .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "connection closed"))
    }

    /// Issue `op` with `params` and return the full JSON response.
    pub fn call(&mut self, op: &str, params: Value) -> io::Result<Value> {
        let req_id = self.alloc_req_id();
        let body = match params {
            Value::Object(mut map) => {
                map.insert("op".to_string(), Value::String(op.to_string()));
                Value::Object(map)
            }
            other => {
                let mut map = serde_json::Map::new();
                map.insert("op".to_string(), Value::String(op.to_string()));
                map.insert("params".to_string(), other);
                Value::Object(map)
            }
        };
        let frame = Frame::req_json(req_id, &body);
        self.send_frame(&frame)?;
        loop {
            let response = self.read_frame()?;
            if response.req_id == req_id {
                if response.kind != KIND_RES_JSON {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!("expected RES_JSON, got 0x{:02x}", response.kind),
                    ));
                }
                return serde_json::from_slice(&response.payload)
                    .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e));
            }
        }
    }

    pub fn alloc_req_id(&mut self) -> u32 {
        let id = self.next_req_id;
        self.next_req_id = self.next_req_id.wrapping_add(1).max(1);
        id
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_round_trip() {
        let frame = Frame::new(KIND_REQ_JSON, 42, b"hello".to_vec());
        let encoded = frame.encode().unwrap();
        assert_eq!(encoded.len(), FRAME_HEADER_LEN + 5);
        assert_eq!(&encoded[..4], &5u32.to_le_bytes());
        assert_eq!(encoded[4], KIND_REQ_JSON);
        assert_eq!(&encoded[5..9], &42u32.to_le_bytes());

        let mut cursor = std::io::Cursor::new(encoded);
        let decoded = read_frame(&mut cursor).unwrap().unwrap();
        assert_eq!(decoded, frame);
    }

    #[test]
    fn write_and_encode_reject_oversized_payload() {
        let big = vec![0u8; MAX_FRAME_PAYLOAD + 1];
        let mut sink = Vec::new();
        let err = write_frame(&mut sink, KIND_RES_JSON, 1, &big).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
        assert!(sink.is_empty());

        let frame = Frame::new(KIND_RES_JSON, 1, big);
        let err = frame.encode().unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn read_frame_retries_interrupted_first_byte() {
        struct EintrOnce {
            interrupted: bool,
            inner: std::io::Cursor<Vec<u8>>,
        }
        impl Read for EintrOnce {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                if !self.interrupted {
                    self.interrupted = true;
                    return Err(io::Error::new(io::ErrorKind::Interrupted, "EINTR"));
                }
                self.inner.read(buf)
            }
        }
        let frame = Frame::new(KIND_REQ_JSON, 9, b"ok".to_vec());
        let mut r = EintrOnce {
            interrupted: false,
            inner: std::io::Cursor::new(frame.encode().unwrap()),
        };
        let got = read_frame(&mut r).unwrap().unwrap();
        assert_eq!(got, frame);
    }

    #[test]
    fn oversized_payload_rejected() {
        let mut header = Vec::new();
        header.extend_from_slice(&((MAX_FRAME_PAYLOAD as u32) + 1).to_le_bytes());
        header.push(KIND_REQ_JSON);
        header.extend_from_slice(&1u32.to_le_bytes());
        let mut cursor = std::io::Cursor::new(header);
        let err = read_frame(&mut cursor).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn truncated_header_errors() {
        let mut cursor = std::io::Cursor::new([1u8, 2, 3]);
        assert!(read_frame(&mut cursor).is_err());
    }

    #[test]
    fn clean_eof_is_none() {
        let mut cursor = std::io::Cursor::new([]);
        assert!(matches!(read_frame(&mut cursor), Ok(None)));
    }
}
