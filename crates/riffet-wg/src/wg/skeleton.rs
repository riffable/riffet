//! No-op compile-safe WireGuard engine for `--no-default-features` plumbing tests.

use crate::config::ParsedConfig;
use crate::wg::{DecapOutput, WgEngine};

pub struct SkeletonEngine;

impl SkeletonEngine {
    pub fn new(_cfg: &ParsedConfig) -> Self {
        Self
    }
}

impl WgEngine for SkeletonEngine {
    fn encapsulate(&mut self, _ip_packet: &[u8]) -> Vec<Vec<u8>> {
        Vec::new()
    }

    fn decapsulate(&mut self, _wg_packet: &[u8]) -> DecapOutput {
        DecapOutput::default()
    }

    fn update_timers(&mut self) -> Vec<Vec<u8>> {
        Vec::new()
    }
}
