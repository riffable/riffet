//! WireGuard cryptographic engine seam.

pub mod skeleton;

#[cfg(feature = "boringtun")]
pub mod boringtun_backend;

/// Standard WireGuard Noise identifier.
pub const STOCK_WG_IDENTIFIER: &[u8] = b"WireGuard v1 zx2c4 Jason@zx2c4.com"; // privacy: allow WireGuard protocol standard Noise identifier

#[derive(Debug, Default)]
pub struct DecapOutput {
    pub tun_packets: Vec<Vec<u8>>,
    pub net_packets: Vec<Vec<u8>>,
}

pub trait WgEngine: Send {
    fn initiate(&mut self) -> Vec<Vec<u8>> {
        Vec::new()
    }
    fn encapsulate(&mut self, ip_packet: &[u8]) -> Vec<Vec<u8>>;
    fn decapsulate(&mut self, wg_packet: &[u8]) -> DecapOutput;
    fn update_timers(&mut self) -> Vec<Vec<u8>>;

    fn encapsulate_visit(&mut self, ip_packet: &[u8], emit: &mut dyn FnMut(&[u8])) {
        for packet in self.encapsulate(ip_packet) {
            emit(&packet);
        }
    }

    fn decapsulate_visit(
        &mut self,
        wg_packet: &[u8],
        on_tun: &mut dyn FnMut(&[u8]),
        on_net: &mut dyn FnMut(&[u8]),
    ) {
        let out = self.decapsulate(wg_packet);
        for packet in &out.tun_packets {
            on_tun(packet);
        }
        for packet in &out.net_packets {
            on_net(packet);
        }
    }

    fn update_timers_visit(&mut self, emit: &mut dyn FnMut(&[u8])) {
        for packet in self.update_timers() {
            emit(&packet);
        }
    }
}

pub fn build_engine(cfg: &crate::config::ParsedConfig) -> Box<dyn WgEngine> {
    #[cfg(feature = "boringtun")]
    {
        Box::new(boringtun_backend::BoringtunEngine::new(cfg))
    }
    #[cfg(not(feature = "boringtun"))]
    {
        let _ = cfg;
        Box::new(skeleton::SkeletonEngine::new(cfg))
    }
}
