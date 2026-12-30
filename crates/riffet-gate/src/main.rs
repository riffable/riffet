use std::env;
use std::fs;
use std::io;
use std::net::SocketAddr;
use std::path::Path;
use std::time::Duration;

use serde::Deserialize;
use serde_json::json;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use riffet_gate::noise::{decode_key_b64, Keypair, PeerAllowlist};
use riffet_gate::relay::{RelayConfig, RelayServer, DEFAULT_IDLE_TIMEOUT_SECS, DEFAULT_MAX_PENDING};
use riffet_gate::stealth::{StealthGateServer, DEFAULT_KNOCK_TIMEOUT_MS};
use riffet_gate::udp::{UdpGateClient, UdpGateServer};
use riffet_gate::PROTOCOL_VERSION;

const BUILD_HASH: &str = match option_env!("RIFFET_GATE_HASH") {
    Some(h) => h,
    None => "development",
};

#[derive(Deserialize, Zeroize, ZeroizeOnDrop)]
struct PeerConfig {
    #[serde(rename = "publicKey")]
    #[zeroize(skip)]
    public_key: String,
    psk: String,
}

#[derive(Deserialize, Zeroize, ZeroizeOnDrop)]
struct ServerConfig {
    #[serde(rename = "privateKey")]
    private_key: String,
    peers: Vec<PeerConfig>,
}

#[derive(Deserialize, Zeroize, ZeroizeOnDrop)]
struct ClientConfig {
    #[serde(rename = "privateKey")]
    private_key: String,
    #[serde(rename = "serverPublicKey")]
    #[zeroize(skip)]
    server_public_key: String,
    psk: String,
}

fn load_server_config(path: &Path) -> io::Result<(Keypair, PeerAllowlist)> {
    let raw = Zeroizing::new(fs::read_to_string(path)?);
    let cfg: ServerConfig = serde_json::from_str(&raw)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    let secret = Zeroizing::new(
        decode_key_b64(&cfg.private_key)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?,
    );
    let kp = Keypair::from_secret_bytes(*secret);
    let mut allowlist = PeerAllowlist::new();
    for peer in &cfg.peers {
        let pk = decode_key_b64(&peer.public_key)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
        let psk = Zeroizing::new(
            decode_key_b64(&peer.psk)
                .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?,
        );
        allowlist.insert(pk, *psk);
    }
    Ok((kp, allowlist))
}

fn load_client_config(path: &Path) -> io::Result<(Keypair, [u8; 32], Zeroizing<[u8; 32]>)> {
    let raw = Zeroizing::new(fs::read_to_string(path)?);
    let cfg: ClientConfig = serde_json::from_str(&raw)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    let secret = Zeroizing::new(
        decode_key_b64(&cfg.private_key)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?,
    );
    let server_pub = decode_key_b64(&cfg.server_public_key)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    let psk = Zeroizing::new(
        decode_key_b64(&cfg.psk)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?,
    );
    Ok((Keypair::from_secret_bytes(*secret), server_pub, psk))
}

fn opt<'a>(args: &'a [String], key: &str) -> Option<&'a str> {
    args.windows(2).find(|p| p[0] == key).map(|p| p[1].as_str())
}

fn req<'a>(args: &'a [String], key: &str) -> io::Result<&'a str> {
    opt(args, key).ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("missing required option {key}"),
        )
    })
}

fn parse_addr(raw: &str, name: &str) -> io::Result<SocketAddr> {
    raw.parse::<SocketAddr>().map_err(|e| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("invalid {name} socket address '{raw}': {e}"),
        )
    })
}

fn main() -> io::Result<()> {
    let args: Vec<String> = env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("version") => {
            let payload = json!({
                "ok": true,
                "service": "riffet-gate",
                "version": env!("CARGO_PKG_VERSION"),
                "protocolVersion": PROTOCOL_VERSION,
                "buildHash": BUILD_HASH,
            });
            println!("{payload}");
            Ok(())
        }
        Some("keygen") => {
            let kp = Keypair::generate()
                .map_err(|e| io::Error::new(io::ErrorKind::Other, e.to_string()))?;
            let secret_b64 = Zeroizing::new(kp.secret_b64());
            if args.iter().any(|a| a == "--json") {
                println!(
                    "{}",
                    json!({
                        "privateKey": secret_b64.as_str(),
                        "publicKey": kp.public_b64(),
                    })
                );
            } else {
                println!("publicKey: {}", kp.public_b64());
                println!("privateKey: {}", secret_b64.as_str());
            }
            Ok(())
        }
        Some("udp-server") => {
            let listen = parse_addr(req(&args, "--listen")?, "--listen")?;
            let backend = parse_addr(req(&args, "--backend")?, "--backend")?;
            let cfg_path = req(&args, "--config")?;
            let (kp, allowlist) = load_server_config(Path::new(cfg_path))?;
            UdpGateServer::run_forever(listen, backend, kp, allowlist)
        }
        Some("udp-client") => {
            let remote = parse_addr(req(&args, "--remote")?, "--remote")?;
            let cfg_path = req(&args, "--config")?;
            let timeout_ms: u64 = opt(&args, "--timeout-ms")
                .and_then(|s| s.parse().ok())
                .unwrap_or(5_000);
            let (kp, server_pub, psk) = load_client_config(Path::new(cfg_path))?;
            let client = UdpGateClient::connect(
                remote,
                kp,
                server_pub,
                *psk,
                Duration::from_millis(timeout_ms),
            )?;
            eprintln!("riffet-gate:ready");
            client.bridge_stdio()
        }
        Some("stealth-server") => {
            let listen = parse_addr(req(&args, "--listen")?, "--listen")?;
            let fallback = parse_addr(req(&args, "--fallback")?, "--fallback")?;
            let backend = parse_addr(req(&args, "--backend")?, "--backend")?;
            let cfg_path = req(&args, "--config")?;
            let knock_ms: u64 = opt(&args, "--knock-timeout-ms")
                .and_then(|s| s.parse().ok())
                .unwrap_or(DEFAULT_KNOCK_TIMEOUT_MS);
            let (kp, allowlist) = load_server_config(Path::new(cfg_path))?;
            StealthGateServer::run_forever(
                listen,
                fallback,
                backend,
                kp,
                allowlist,
                Duration::from_millis(knock_ms),
            )
        }
        Some("relay") => {
            let listen = parse_addr(req(&args, "--listen")?, "--listen")?;
            let max_pending = opt(&args, "--max-pending")
                .and_then(|s| s.parse().ok())
                .unwrap_or(DEFAULT_MAX_PENDING);
            let idle_timeout_ms = opt(&args, "--idle-timeout-ms")
                .and_then(|s| s.parse().ok())
                .unwrap_or(DEFAULT_IDLE_TIMEOUT_SECS * 1000);
            RelayServer::run_forever(
                listen,
                RelayConfig {
                    max_pending,
                    idle_timeout: Duration::from_millis(idle_timeout_ms),
                },
            )
        }
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "usage: riffet-gate <version|keygen|udp-server|udp-client|stealth-server|relay> [options]",
        )),
    }
}
