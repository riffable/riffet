//! Minimal HTTP/1.1 forward + CONNECT proxy request parser/rewriter.

use crate::error::{Result, WgError};

pub const MAX_HEADER_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProxyRequest {
    Connect {
        host: String,
        port: u16,
        leftover: Vec<u8>,
    },
    HttpForward {
        host: String,
        port: u16,
        rewritten: Vec<u8>,
    },
}

pub fn try_parse_request(buf: &[u8]) -> Result<Option<ProxyRequest>> {
    let Some(end) = find_header_end(buf) else {
        if buf.len() > MAX_HEADER_BYTES {
            return Err(WgError::Config("proxy request header too large".into()));
        }
        return Ok(None);
    };

    let head = std::str::from_utf8(&buf[..end])
        .map_err(|_| WgError::Config("proxy request header is not UTF-8".into()))?;
    let leftover = &buf[end + 4..];

    let mut lines = head.split("\r\n");
    let request_line = lines
        .next()
        .ok_or_else(|| WgError::Config("empty proxy request".into()))?;
    let mut parts = request_line.split_whitespace();
    let method = parts
        .next()
        .ok_or_else(|| WgError::Config("missing HTTP method".into()))?;
    let target = parts
        .next()
        .ok_or_else(|| WgError::Config("missing HTTP target".into()))?;
    let version = parts.next().unwrap_or("HTTP/1.1");

    if method.eq_ignore_ascii_case("CONNECT") {
        let (host, port) = parse_authority(target, 443)?;
        return Ok(Some(ProxyRequest::Connect {
            host,
            port,
            leftover: leftover.to_vec(),
        }));
    }

    let (host, port, origin_target) = parse_http_target(target)?;

    let mut has_host = false;
    let mut has_upgrade = false;
    let mut header_lines: Vec<&str> = Vec::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let Some((name, _value)) = line.split_once(':') else {
            continue;
        };
        let lower = name.trim().to_ascii_lowercase();
        match lower.as_str() {
            "proxy-connection" | "proxy-authorization" | "keep-alive" => continue,
            "host" => {
                has_host = true;
                header_lines.push(line);
            }
            "upgrade" => {
                has_upgrade = true;
                header_lines.push(line);
            }
            "connection" => header_lines.push(line),
            _ => header_lines.push(line),
        }
    }

    let mut rewritten = Vec::with_capacity(buf.len() + 64);
    rewritten.extend_from_slice(format!("{method} {origin_target} {version}\r\n").as_bytes());
    if !has_host {
        let host_hdr = if port == 80 {
            format_host_header(&host)
        } else {
            format!("{}:{port}", format_host_header(&host))
        };
        rewritten.extend_from_slice(format!("Host: {host_hdr}\r\n").as_bytes());
    }
    for line in header_lines {
        if !has_upgrade {
            if let Some((name, _)) = line.split_once(':') {
                if name.trim().eq_ignore_ascii_case("connection") {
                    continue;
                }
            }
        }
        rewritten.extend_from_slice(line.as_bytes());
        rewritten.extend_from_slice(b"\r\n");
    }
    if !has_upgrade {
        rewritten.extend_from_slice(b"Connection: close\r\n");
    }
    rewritten.extend_from_slice(b"\r\n");
    rewritten.extend_from_slice(leftover);

    Ok(Some(ProxyRequest::HttpForward {
        host,
        port,
        rewritten,
    }))
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn parse_http_target(target: &str) -> Result<(String, u16, String)> {
    let (default_port, rest) = if let Some(r) = target.strip_prefix("http://") {
        (80u16, r)
    } else if let Some(r) = target.strip_prefix("https://") {
        (443u16, r)
    } else {
        return Err(WgError::Config(format!(
            "unsupported proxy target: {target}"
        )));
    };

    let (authority, path) = match rest.find(['/', '?']) {
        Some(idx) => {
            let p = &rest[idx..];
            let origin = if p.starts_with('/') {
                p.to_string()
            } else {
                format!("/{p}")
            };
            (&rest[..idx], origin)
        }
        None => (rest, "/".to_string()),
    };

    let (host, port) = parse_authority(authority, default_port)?;
    Ok((host, port, path))
}

fn parse_authority(authority: &str, default_port: u16) -> Result<(String, u16)> {
    let auth = authority.trim();
    if auth.is_empty() {
        return Err(WgError::Config("empty proxy authority".into()));
    }
    if let Some(rest) = auth.strip_prefix('[') {
        let close = rest
            .find(']')
            .ok_or_else(|| WgError::Config(format!("invalid IPv6 authority: {auth}")))?;
        let host = rest[..close].to_string();
        let tail = &rest[close + 1..];
        let port = if tail.is_empty() {
            default_port
        } else {
            tail.strip_prefix(':')
                .and_then(|p| p.parse::<u16>().ok())
                .ok_or_else(|| WgError::Config(format!("invalid port in {auth}")))?
        };
        return Ok((host, port));
    }
    if let Some((h, p)) = auth.rsplit_once(':') {
        let port = p
            .parse::<u16>()
            .map_err(|_| WgError::Config(format!("invalid port in {auth}")))?;
        if h.is_empty() {
            return Err(WgError::Config(format!("empty host in {auth}")));
        }
        return Ok((h.to_string(), port));
    }
    Ok((auth.to_string(), default_port))
}

fn format_host_header(host: &str) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_connect_with_leftover() {
        let raw = b"CONNECT api.internal.example:443 HTTP/1.1\r\nHost: api.internal.example:443\r\n\r\nHELLO";
        let req = try_parse_request(raw).unwrap().unwrap();
        assert_eq!(
            req,
            ProxyRequest::Connect {
                host: "api.internal.example".into(),
                port: 443,
                leftover: b"HELLO".to_vec(),
            }
        );
    }

    #[test]
    fn rewrites_plain_http_and_forces_connection_close() {
        let raw = concat!(
            "GET http://10.0.0.5:4337/api/health?x=1 HTTP/1.1\r\n",
            "Host: 10.0.0.5:4337\r\n",
            "Proxy-Connection: Keep-Alive\r\n",
            "Connection: keep-alive\r\n",
            "\r\n"
        );
        let req = try_parse_request(raw.as_bytes()).unwrap().unwrap();
        match req {
            ProxyRequest::HttpForward {
                host,
                port,
                rewritten,
            } => {
                assert_eq!(host, "10.0.0.5");
                assert_eq!(port, 4337);
                let text = String::from_utf8(rewritten).unwrap();
                assert!(text.starts_with("GET /api/health?x=1 HTTP/1.1\r\n"));
                assert!(text.contains("Connection: close\r\n"));
                assert!(!text.contains("Proxy-Connection"));
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn preserves_websocket_upgrade_headers() {
        let raw = concat!(
            "GET http://10.0.0.5:4337/ws HTTP/1.1\r\n",
            "Upgrade: websocket\r\n",
            "Connection: Upgrade\r\n",
            "\r\n"
        );
        let req = try_parse_request(raw.as_bytes()).unwrap().unwrap();
        match req {
            ProxyRequest::HttpForward { rewritten, .. } => {
                let text = String::from_utf8(rewritten).unwrap();
                assert!(text.contains("Upgrade: websocket\r\n"));
                assert!(text.contains("Connection: Upgrade\r\n"));
                assert!(!text.contains("Connection: close"));
            }
            other => panic!("unexpected {other:?}"),
        }
    }
}
