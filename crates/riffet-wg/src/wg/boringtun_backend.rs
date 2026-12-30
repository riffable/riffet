//! WireGuard engine backed by `boringtun` (defaults to standard WireGuard v1;
//! supports caller-supplied Noise handshake identifiers when configured).

use boringtun::noise::{Tunn, TunnResult};
use boringtun::x25519::{PublicKey, StaticSecret};

use crate::config::ParsedConfig;
use crate::wg::{DecapOutput, HandshakeState, WgEngine, STOCK_WG_IDENTIFIER};

const SCRATCH_LEN: usize = 65535;

pub struct BoringtunEngine {
    tunn: Tunn,
    scratch: Vec<u8>,
}

impl BoringtunEngine {
    pub fn new(cfg: &ParsedConfig) -> Self {
        let private = StaticSecret::from(cfg.private_key);
        let peer_public = PublicKey::from(cfg.peer_public_key);
        let identifier = cfg
            .handshake_identifier
            .as_deref()
            .unwrap_or(STOCK_WG_IDENTIFIER);

        let tunn = Tunn::new_with_identifier(
            private,
            peer_public,
            cfg.preshared_key,
            Some(cfg.persistent_keepalive),
            0,
            None,
            Some(identifier),
        );

        Self {
            tunn,
            scratch: vec![0u8; SCRATCH_LEN],
        }
    }
}

impl WgEngine for BoringtunEngine {
    fn initiate(&mut self) -> Vec<Vec<u8>> {
        match self.tunn.encapsulate(&[], &mut self.scratch) {
            TunnResult::WriteToNetwork(packet) => vec![packet.to_vec()],
            _ => Vec::new(),
        }
    }

    fn encapsulate(&mut self, ip_packet: &[u8]) -> Vec<Vec<u8>> {
        match self.tunn.encapsulate(ip_packet, &mut self.scratch) {
            TunnResult::WriteToNetwork(packet) => vec![packet.to_vec()],
            TunnResult::Err(err) => {
                crate::log::warn(&format!("boringtun encapsulate error: {err:?}"));
                Vec::new()
            }
            _ => Vec::new(),
        }
    }

    fn decapsulate(&mut self, wg_packet: &[u8]) -> DecapOutput {
        let mut output = DecapOutput::default();
        let mut datagram: &[u8] = wg_packet;
        loop {
            match self.tunn.decapsulate(None, datagram, &mut self.scratch) {
                TunnResult::WriteToNetwork(packet) => {
                    output.net_packets.push(packet.to_vec());
                    datagram = &[];
                }
                TunnResult::WriteToTunnelV4(packet, _) | TunnResult::WriteToTunnelV6(packet, _) => {
                    output.tun_packets.push(packet.to_vec());
                    datagram = &[];
                }
                TunnResult::Done => break,
                TunnResult::Err(err) => {
                    crate::log::warn(&format!("boringtun decapsulate error: {err:?}"));
                    break;
                }
            }
        }
        output
    }

    fn update_timers(&mut self) -> Vec<Vec<u8>> {
        let mut packets = Vec::new();
        while let TunnResult::WriteToNetwork(packet) = self.tunn.update_timers(&mut self.scratch) {
            packets.push(packet.to_vec());
        }
        packets
    }

    fn encapsulate_visit(&mut self, ip_packet: &[u8], emit: &mut dyn FnMut(&[u8])) {
        match self.tunn.encapsulate(ip_packet, &mut self.scratch) {
            TunnResult::WriteToNetwork(packet) => emit(packet),
            TunnResult::Err(err) => {
                crate::log::warn(&format!("boringtun encapsulate error: {err:?}"));
            }
            _ => {}
        }
    }

    fn decapsulate_visit(
        &mut self,
        wg_packet: &[u8],
        on_tun: &mut dyn FnMut(&[u8]),
        on_net: &mut dyn FnMut(&[u8]),
    ) {
        let mut datagram: &[u8] = wg_packet;
        loop {
            match self.tunn.decapsulate(None, datagram, &mut self.scratch) {
                TunnResult::WriteToNetwork(packet) => {
                    on_net(packet);
                    datagram = &[];
                }
                TunnResult::WriteToTunnelV4(packet, _) | TunnResult::WriteToTunnelV6(packet, _) => {
                    on_tun(packet);
                    datagram = &[];
                }
                TunnResult::Done => break,
                TunnResult::Err(err) => {
                    crate::log::warn(&format!("boringtun decapsulate error: {err:?}"));
                    break;
                }
            }
        }
    }

    fn update_timers_visit(&mut self, emit: &mut dyn FnMut(&[u8])) {
        while let TunnResult::WriteToNetwork(packet) = self.tunn.update_timers(&mut self.scratch) {
            emit(packet);
        }
    }

    fn handshake_state(&mut self) -> Option<HandshakeState> {
        Some(match self.tunn.time_since_last_handshake() {
            None => HandshakeState::Never,
            Some(elapsed) => HandshakeState::Established {
                secs: elapsed.as_secs(),
            },
        })
    }

    fn is_expired(&mut self) -> bool {
        self.tunn.is_expired()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{ParsedConfig, Protocol};

    fn secret(prefix: u8) -> [u8; 32] {
        let mut k = [0u8; 32];
        for (i, b) in k.iter_mut().enumerate() {
            *b = prefix.wrapping_add(i as u8);
        }
        k
    }

    fn public_of(priv_key: &[u8; 32]) -> [u8; 32] {
        let s = StaticSecret::from(*priv_key);
        *PublicKey::from(&s).as_bytes()
    }

    fn cfg(priv_key: [u8; 32], peer: [u8; 32], identifier: Option<Vec<u8>>) -> ParsedConfig {
        ParsedConfig {
            private_key: priv_key,
            peer_public_key: peer,
            preshared_key: None,
            endpoint_host: "127.0.0.1".into(),
            endpoint_port: 51820,
            protocol: Protocol::Udp,
            mtu: 1280,
            dns: Vec::new(),
            allowed_cidrs: Vec::new(),
            addresses: Vec::new(),
            handshake_identifier: identifier,
            persistent_keepalive: 0,
        }
    }

    fn ipv4_packet(payload: &[u8], src: [u8; 4], dst: [u8; 4]) -> Vec<u8> {
        let mut pkt = vec![0u8; 20 + payload.len()];
        pkt[0] = 0x45;
        pkt[2..4].copy_from_slice(&((20 + payload.len()) as u16).to_be_bytes());
        pkt[8] = 64;
        pkt[9] = 17;
        pkt[12..16].copy_from_slice(&src);
        pkt[16..20].copy_from_slice(&dst);
        pkt[20..].copy_from_slice(payload);
        pkt
    }

    fn run_handshake(client: &mut BoringtunEngine, server: &mut BoringtunEngine) {
        let initiation = client.initiate();
        assert_eq!(initiation.len(), 1);
        let server_out = server.decapsulate(&initiation[0]);
        assert!(!server_out.net_packets.is_empty());
        for response in &server_out.net_packets {
            let client_out = client.decapsulate(response);
            assert!(client_out.tun_packets.is_empty());
        }
    }

    #[test]
    fn stock_wireguard_handshake_and_bidirectional_data() {
        let client_priv = secret(0x10);
        let server_priv = secret(0x40);
        let mut client = BoringtunEngine::new(&cfg(client_priv, public_of(&server_priv), None));
        let mut server = BoringtunEngine::new(&cfg(server_priv, public_of(&client_priv), None));

        run_handshake(&mut client, &mut server);

        let c2s = ipv4_packet(b"client-to-server", [10, 0, 0, 1], [10, 0, 0, 2]);
        let wire = client.encapsulate(&c2s);
        let dec = server.decapsulate(&wire[0]);
        assert_eq!(dec.tun_packets, vec![c2s]);

        let s2c = ipv4_packet(b"server-to-client", [10, 0, 0, 2], [10, 0, 0, 1]);
        let wire = server.encapsulate(&s2c);
        let dec = client.decapsulate(&wire[0]);
        assert_eq!(dec.tun_packets, vec![s2c]);
    }

    #[test]
    fn custom_identifier_handshake_and_mismatch_rejection() {
        let custom = b"CustomWG v1 protocol--------------".to_vec();
        let client_priv = secret(0x20);
        let server_priv = secret(0x50);

        let mut client = BoringtunEngine::new(&cfg(
            client_priv,
            public_of(&server_priv),
            Some(custom.clone()),
        ));
        let mut stock_server = BoringtunEngine::new(&cfg(server_priv, public_of(&client_priv), None));
        let init = client.initiate();
        let rejected = stock_server.decapsulate(&init[0]);
        assert!(rejected.net_packets.is_empty() && rejected.tun_packets.is_empty());

        let mut client2 = BoringtunEngine::new(&cfg(
            client_priv,
            public_of(&server_priv),
            Some(custom.clone()),
        ));
        let mut custom_server =
            BoringtunEngine::new(&cfg(server_priv, public_of(&client_priv), Some(custom)));
        run_handshake(&mut client2, &mut custom_server);
    }
}
