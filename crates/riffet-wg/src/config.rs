//! Generic WireGuard tunnel configuration parsed from JSON.
//!
//! Defaults to standard WireGuard (UDP, stock Noise handshake identifier).
//! Optional fields (`protocol: "tcp"`, `handshakeIdentifier`) allow providers
//! that use TCP length framing or custom Noise identifiers to share the same
//! userspace engine.

use std::net::IpAddr;

use serde::Deserialize;

use crate::error::{Result, WgError};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Protocol {
    Udp,
    Tcp,
}

impl Protocol {
    pub fn as_str(self) -> &'static str {
        match self {
            Protocol::Udp => "udp",
            Protocol::Tcp => "tcp",
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelConfig {
    #[serde(alias = "private_key")]
    pub private_key: String,
    #[serde(alias = "peer_public_key", alias = "publicKey", alias = "serverPublicKey")]
    pub peer_public_key: String,
    #[serde(default, alias = "preshared_key", alias = "psk")]
    pub preshared_key: Option<String>,

    #[serde(default, alias = "endpoint_host")]
    pub endpoint_host: String,
    #[serde(default, alias = "endpoint_port")]
    pub endpoint_port: u16,
    #[serde(default)]
    pub endpoint: Option<String>,

    /// `"udp"` (default) or `"tcp"` (4-byte LE length-framed WireGuard).
    #[serde(default)]
    pub protocol: Option<String>,
    #[serde(default, alias = "protocol_mode")]
    pub protocol_mode: Option<i32>,

    #[serde(default = "default_mtu")]
    pub mtu: u32,

    #[serde(default)]
    pub dns: Vec<String>,
    #[serde(default, alias = "allowed_cidrs")]
    pub allowed_cidrs: Vec<String>,
    #[serde(default)]
    pub addresses: Vec<String>,
    #[serde(default, alias = "tunnel_addresses")]
    pub tunnel_addresses: Vec<String>,

    /// Optional custom Noise handshake identifier. When omitted or `"wireguard"`,
    /// standard WireGuard v1 is used.
    #[serde(default, alias = "handshake_identifier")]
    pub handshake_identifier: Option<String>,

    #[serde(default = "default_keepalive", alias = "persistent_keepalive_interval")]
    pub persistent_keepalive: u16,
}

fn default_mtu() -> u32 {
    1280
}
fn default_keepalive() -> u16 {
    10
}

#[derive(Debug, Clone)]
pub struct Cidr {
    pub addr: IpAddr,
    pub prefix: u8,
}

#[derive(Debug, Clone)]
pub struct ParsedConfig {
    pub private_key: [u8; 32],
    pub peer_public_key: [u8; 32],
    pub preshared_key: Option<[u8; 32]>,
    pub endpoint_host: String,
    pub endpoint_port: u16,
    pub protocol: Protocol,
    pub mtu: u32,
    pub dns: Vec<String>,
    pub allowed_cidrs: Vec<Cidr>,
    pub addresses: Vec<Cidr>,
    pub handshake_identifier: Option<Vec<u8>>,
    pub persistent_keepalive: u16,
}

impl TunnelConfig {
    pub fn parse(json: &str) -> Result<Self> {
        Ok(serde_json::from_str(json)?)
    }

    pub fn into_parsed(self) -> Result<ParsedConfig> {
        let private_key = parse_key32("privateKey", &self.private_key)?;
        let peer_public_key = parse_key32("peerPublicKey", &self.peer_public_key)?;
        let preshared_key = match self.preshared_key.as_deref().map(str::trim) {
            Some(raw) if !raw.is_empty() => Some(parse_key32("presharedKey", raw)?),
            _ => None,
        };

        let (mut host, mut port) = (self.endpoint_host.trim().to_string(), self.endpoint_port);
        if host.is_empty() || port == 0 {
            if let Some(ep) = self.endpoint.as_deref() {
                let ep = ep.trim();
                if !ep.is_empty() {
                    let (h, p) = split_host_port(ep)?;
                    if host.is_empty() {
                        host = h;
                    }
                    if port == 0 {
                        port = p;
                    }
                }
            }
        }
        if host.is_empty() || port == 0 {
            return Err(WgError::Endpoint(format!("{host}:{port}")));
        }

        let protocol = resolve_protocol(self.protocol.as_deref(), self.protocol_mode);

        let mut addresses = Vec::new();
        for raw in self.addresses.iter().chain(self.tunnel_addresses.iter()) {
            if let Some(cidr) = parse_cidr(raw)? {
                addresses.push(cidr);
            }
        }
        let mut allowed_cidrs = Vec::new();
        for raw in &self.allowed_cidrs {
            if let Some(cidr) = parse_cidr(raw)? {
                allowed_cidrs.push(cidr);
            }
        }

        let handshake_identifier = self.handshake_identifier.and_then(|s| {
            let trimmed = s.trim();
            if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("wireguard") {
                None
            } else {
                Some(trimmed.as_bytes().to_vec())
            }
        });

        Ok(ParsedConfig {
            private_key,
            peer_public_key,
            preshared_key,
            endpoint_host: host,
            endpoint_port: port,
            protocol,
            mtu: if self.mtu == 0 { default_mtu() } else { self.mtu },
            dns: self.dns,
            allowed_cidrs,
            addresses,
            handshake_identifier,
            persistent_keepalive: self.persistent_keepalive,
        })
    }
}

fn resolve_protocol(text: Option<&str>, mode: Option<i32>) -> Protocol {
    if let Some(mode) = mode {
        match mode {
            1 => return Protocol::Tcp,
            2 => return Protocol::Udp,
            _ => {}
        }
    }
    if let Some(t) = text {
        match t.trim().to_ascii_lowercase().as_str() {
            "tcp" | "1" => return Protocol::Tcp,
            "udp" | "2" => return Protocol::Udp,
            _ => {}
        }
    }
    Protocol::Udp
}

fn split_host_port(endpoint: &str) -> Result<(String, u16)> {
    if let Some(rest) = endpoint.strip_prefix('[') {
        let close = rest
            .find(']')
            .ok_or_else(|| WgError::Endpoint(endpoint.to_string()))?;
        let host = rest[..close].to_string();
        let tail = &rest[close + 1..];
        let port = tail
            .strip_prefix(':')
            .and_then(|p| p.parse::<u16>().ok())
            .ok_or_else(|| WgError::Endpoint(endpoint.to_string()))?;
        return Ok((host, port));
    }
    let mut parts = endpoint.rsplitn(2, ':');
    let port = parts
        .next()
        .and_then(|p| p.parse::<u16>().ok())
        .ok_or_else(|| WgError::Endpoint(endpoint.to_string()))?;
    let host = parts
        .next()
        .ok_or_else(|| WgError::Endpoint(endpoint.to_string()))?
        .to_string();
    Ok((host, port))
}

pub fn parse_key32(field: &'static str, raw: &str) -> Result<[u8; 32]> {
    let s = raw.trim();
    if s.is_empty() {
        return Err(WgError::Key {
            field,
            detail: "empty key".into(),
        });
    }
    let bytes = if s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()) {
        hex_decode(s).ok_or_else(|| WgError::Key {
            field,
            detail: "bad hex".into(),
        })?
    } else {
        base64_decode_lenient(s).ok_or_else(|| WgError::Key {
            field,
            detail: "not valid base64/hex".into(),
        })?
    };
    if bytes.len() != 32 {
        return Err(WgError::Key {
            field,
            detail: format!("expected 32 bytes, got {}", bytes.len()),
        });
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&bytes);
    Ok(out)
}

fn hex_decode(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) {
        return None;
    }
    let mut out = Vec::with_capacity(s.len() / 2);
    let bytes = s.as_bytes();
    for i in (0..bytes.len()).step_by(2) {
        let hi = (bytes[i] as char).to_digit(16)?;
        let lo = (bytes[i + 1] as char).to_digit(16)?;
        out.push((hi * 16 + lo) as u8);
    }
    Some(out)
}

fn base64_decode_lenient(s: &str) -> Option<Vec<u8>> {
    let mut vals = Vec::with_capacity(s.len());
    for b in s.bytes() {
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' | b'\n' | b'\r' | b' ' | b'\t' => continue,
            _ => return None,
        };
        vals.push(v);
    }
    let mut out = Vec::with_capacity(vals.len() * 3 / 4);
    for chunk in vals.chunks(4) {
        match chunk.len() {
            4 => {
                out.push((chunk[0] << 2) | (chunk[1] >> 4));
                out.push((chunk[1] << 4) | (chunk[2] >> 2));
                out.push((chunk[2] << 6) | chunk[3]);
            }
            3 => {
                out.push((chunk[0] << 2) | (chunk[1] >> 4));
                out.push((chunk[1] << 4) | (chunk[2] >> 2));
            }
            2 => {
                out.push((chunk[0] << 2) | (chunk[1] >> 4));
            }
            _ => {}
        }
    }
    Some(out)
}

pub fn parse_cidr(raw: &str) -> Result<Option<Cidr>> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok(None);
    }
    let (ip_s, prefix_s) = match raw.split_once('/') {
        Some((ip, p)) => (ip, Some(p)),
        None => (raw, None),
    };
    let addr: IpAddr = ip_s.parse().map_err(|_| WgError::Cidr(raw.to_string()))?;
    let max = if addr.is_ipv4() { 32 } else { 128 };
    let prefix = match prefix_s {
        Some(p) => p.parse::<u8>().map_err(|_| WgError::Cidr(raw.to_string()))?,
        None => max,
    };
    if prefix > max {
        return Err(WgError::Cidr(raw.to_string()));
    }
    Ok(Some(Cidr { addr, prefix }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_standard_wireguard_config() {
        let json = r#"{
            "privateKey": "ERITFBUWFxgZGhscHR4fICEiIyQlJicoKSorLC0uLzA=",
            "peerPublicKey": "d3h5ent8fX5/gIGCg4SFhoeIiYqLjI2Oj5CRkpOUlZY=",
            "endpointHost": "vpn.example.com",
            "endpointPort": 51820,
            "addresses": ["10.0.0.2/32"],
            "dns": ["1.1.1.1"]
        }"#;
        let cfg = TunnelConfig::parse(json).unwrap().into_parsed().unwrap();
        assert_eq!(cfg.protocol, Protocol::Udp);
        assert_eq!(cfg.handshake_identifier, None);
        assert_eq!(cfg.addresses.len(), 1);
    }

    #[test]
    fn supports_custom_identifier_and_tcp_framing() {
        let json = r#"{
            "privateKey": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
            "peerPublicKey": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
            "endpoint": "127.0.0.1:443",
            "protocol": "tcp",
            "handshakeIdentifier": "CustomWG v1 example---------------"
        }"#;
        let cfg = TunnelConfig::parse(json).unwrap().into_parsed().unwrap();
        assert_eq!(cfg.protocol, Protocol::Tcp);
        assert_eq!(
            cfg.handshake_identifier.as_deref(),
            Some(b"CustomWG v1 example---------------".as_slice())
        );
    }
}
