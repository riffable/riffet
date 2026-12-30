//! Userspace L3 TCP/IP stack (`smoltcp`) backed by an in-memory WireGuard IP
//! device (`Medium::Ip`).

use std::collections::VecDeque;
use std::net::IpAddr;
use std::time::{Duration, Instant as StdInstant};

use smoltcp::iface::{Config, Interface, PollResult, SocketHandle, SocketSet};
use smoltcp::phy::{Device, DeviceCapabilities, Medium, RxToken, TxToken};
use smoltcp::socket::dns::{self, GetQueryResultError};
use smoltcp::socket::tcp;
use smoltcp::time::{Duration as SmolDuration, Instant as SmolInstant};
use smoltcp::wire::{DnsQueryType, HardwareAddress, IpAddress, IpCidr, Ipv4Address, Ipv6Address};

use crate::config::ParsedConfig;
use crate::error::{Result, WgError};

/// Per-socket TCP buffer. smoltcp advertises a receive window as large as this buffer (RFC 1323
/// scaling), which bounds one stream's throughput at `buffer / round-trip time`: the previous
/// 64 KiB topped out near 7 Mbit/s over a 75 ms link, while 512 KiB leaves the link itself as the
/// limit. Memory is bounded by this times the proxy's client limit (128), so 64 MiB at the very
/// worst and a few MiB in practice.
const TCP_BUF: usize = 512 * 1024;
const EPHEMERAL_START: u16 = 40_000;
const EPHEMERAL_END: u16 = 64_999;

pub struct WgIpDevice {
    mtu: usize,
    pub rx_queue: VecDeque<Vec<u8>>,
    pub tx_queue: VecDeque<Vec<u8>>,
}

impl WgIpDevice {
    pub fn new(mtu: usize) -> Self {
        Self {
            mtu: mtu.clamp(576, 65535),
            rx_queue: VecDeque::with_capacity(64),
            tx_queue: VecDeque::with_capacity(64),
        }
    }
}

pub struct WgRxToken(Vec<u8>);

impl RxToken for WgRxToken {
    fn consume<R, F>(self, f: F) -> R
    where
        F: FnOnce(&[u8]) -> R,
    {
        f(&self.0)
    }
}

pub struct WgTxToken<'a>(&'a mut VecDeque<Vec<u8>>);

impl<'a> TxToken for WgTxToken<'a> {
    fn consume<R, F>(self, len: usize, f: F) -> R
    where
        F: FnOnce(&mut [u8]) -> R,
    {
        let mut buf = vec![0u8; len];
        let result = f(&mut buf);
        self.0.push_back(buf);
        result
    }
}

impl Device for WgIpDevice {
    type RxToken<'a> = WgRxToken;
    type TxToken<'a> = WgTxToken<'a>;

    fn receive(&mut self, _timestamp: SmolInstant) -> Option<(Self::RxToken<'_>, Self::TxToken<'_>)> {
        let pkt = self.rx_queue.pop_front()?;
        Some((WgRxToken(pkt), WgTxToken(&mut self.tx_queue)))
    }

    fn transmit(&mut self, _timestamp: SmolInstant) -> Option<Self::TxToken<'_>> {
        Some(WgTxToken(&mut self.tx_queue))
    }

    fn capabilities(&self) -> DeviceCapabilities {
        let mut caps = DeviceCapabilities::default();
        caps.medium = Medium::Ip;
        caps.max_transmission_unit = self.mtu;
        caps
    }
}

pub struct UserspaceStack {
    started: StdInstant,
    pub device: WgIpDevice,
    pub iface: Interface,
    pub sockets: SocketSet<'static>,
    dns_handle: SocketHandle,
    next_ephemeral_port: u16,
}

impl UserspaceStack {
    pub fn new(cfg: &ParsedConfig) -> Result<Self> {
        let started = StdInstant::now();
        let mut device = WgIpDevice::new(cfg.mtu as usize);

        let mut iface_cfg = Config::new(HardwareAddress::Ip);
        iface_cfg.random_seed = seed_from_keys(cfg);
        let mut iface = Interface::new(iface_cfg, &mut device, SmolInstant::from_millis(0));

        let mut has_v4 = false;
        let mut has_v6 = false;
        iface.update_ip_addrs(|addrs| {
            for cidr in &cfg.addresses {
                let ip = to_smol_ip(cidr.addr);
                if matches!(ip, IpAddress::Ipv4(_)) {
                    has_v4 = true;
                } else {
                    has_v6 = true;
                }
                let _ = addrs.push(IpCidr::new(ip, cidr.prefix));
            }
            if !has_v4 && !has_v6 {
                has_v4 = true;
                let _ = addrs.push(IpCidr::new(IpAddress::v4(10, 0, 0, 2), 32));
            }
        });

        if has_v4 {
            iface
                .routes_mut()
                .add_default_ipv4_route(Ipv4Address::new(0, 0, 0, 1))
                .map_err(|_| WgError::Config("failed to add default IPv4 route".into()))?;
        }
        if has_v6 {
            iface
                .routes_mut()
                .add_default_ipv6_route(Ipv6Address::new(0xfe80, 0, 0, 0, 0, 0, 0, 1))
                .map_err(|_| WgError::Config("failed to add default IPv6 route".into()))?;
        }

        let mut dns_servers: Vec<IpAddress> = cfg
            .dns
            .iter()
            .filter_map(|raw| raw.trim().parse::<IpAddr>().ok())
            .map(to_smol_ip)
            .filter(|ip| match ip {
                IpAddress::Ipv4(_) => has_v4,
                IpAddress::Ipv6(_) => has_v6,
            })
            .take(4)
            .collect();
        if dns_servers.is_empty() && has_v4 {
            dns_servers.push(IpAddress::v4(1, 1, 1, 1));
        }

        let mut sockets = SocketSet::new(Vec::new());
        let dns_socket = dns::Socket::new(&dns_servers, Vec::new());
        let dns_handle = sockets.add(dns_socket);

        Ok(Self {
            started,
            device,
            iface,
            sockets,
            dns_handle,
            next_ephemeral_port: EPHEMERAL_START,
        })
    }

    pub fn now(&self) -> SmolInstant {
        let elapsed_us = self.started.elapsed().as_micros().min(i64::MAX as u128) as i64;
        SmolInstant::from_micros(elapsed_us)
    }

    pub fn push_inbound(&mut self, ip_packet: &[u8]) {
        if !ip_packet.is_empty() {
            self.device.rx_queue.push_back(ip_packet.to_vec());
        }
    }

    pub fn poll(&mut self) -> Option<Duration> {
        let ts = self.now();
        for _ in 0..64 {
            if self.iface.poll(ts, &mut self.device, &mut self.sockets) == PollResult::None {
                break;
            }
        }
        self.iface
            .poll_delay(ts, &self.sockets)
            .map(|d| Duration::from_micros(d.total_micros()))
    }

    pub fn start_dns(&mut self, host: &str) -> Result<dns::QueryHandle> {
        let socket = self.sockets.get_mut::<dns::Socket>(self.dns_handle);
        socket
            .start_query(self.iface.context(), host, DnsQueryType::A)
            .map_err(|e| WgError::Config(format!("DNS start failed for {host}: {e:?}")))
    }

    pub fn poll_dns(&mut self, handle: dns::QueryHandle) -> Option<Result<Vec<IpAddr>>> {
        let socket = self.sockets.get_mut::<dns::Socket>(self.dns_handle);
        match socket.get_query_result(handle) {
            Err(GetQueryResultError::Pending) => None,
            Err(GetQueryResultError::Failed) => {
                Some(Err(WgError::Config("DNS query failed".into())))
            }
            Ok(addrs) => Some(Ok(addrs.into_iter().map(from_smol_ip).collect())),
        }
    }

    pub fn cancel_dns(&mut self, handle: dns::QueryHandle) {
        let socket = self.sockets.get_mut::<dns::Socket>(self.dns_handle);
        socket.cancel_query(handle);
    }

    pub fn connect_tcp(&mut self, remote_ip: IpAddr, remote_port: u16) -> Result<SocketHandle> {
        let rx = tcp::SocketBuffer::new(vec![0u8; TCP_BUF]);
        let tx = tcp::SocketBuffer::new(vec![0u8; TCP_BUF]);
        let mut sock = tcp::Socket::new(rx, tx);
        sock.set_keep_alive(Some(SmolDuration::from_secs(25)));
        sock.set_timeout(Some(SmolDuration::from_secs(120)));

        let local_port = self.alloc_port();
        let endpoint = (to_smol_ip(remote_ip), remote_port);
        sock.connect(self.iface.context(), endpoint, local_port)
            .map_err(|e| {
                WgError::Config(format!("smoltcp connect {remote_ip}:{remote_port}: {e:?}"))
            })?;
        Ok(self.sockets.add(sock))
    }

    pub fn tcp_mut(&mut self, handle: SocketHandle) -> &mut tcp::Socket<'static> {
        self.sockets.get_mut::<tcp::Socket>(handle)
    }

    /// Aborts a TCP socket and removes it, freeing its buffers.
    pub fn close_tcp(&mut self, handle: SocketHandle) {
        self.sockets.get_mut::<tcp::Socket>(handle).abort();
        self.sockets.remove(handle);
    }
    fn alloc_port(&mut self) -> u16 {
        let port = self.next_ephemeral_port;
        self.next_ephemeral_port = if port >= EPHEMERAL_END {
            EPHEMERAL_START
        } else {
            port + 1
        };
        port
    }
}

fn to_smol_ip(ip: IpAddr) -> IpAddress {
    match ip {
        IpAddr::V4(v4) => IpAddress::Ipv4(v4),
        IpAddr::V6(v6) => IpAddress::Ipv6(v6),
    }
}

fn from_smol_ip(ip: IpAddress) -> IpAddr {
    match ip {
        IpAddress::Ipv4(v4) => IpAddr::V4(v4),
        IpAddress::Ipv6(v6) => IpAddr::V6(v6),
    }
}

fn seed_from_keys(cfg: &ParsedConfig) -> u64 {
    let mut seed = 0x9e37_79b9_7f4a_7c15u64;
    for (i, &b) in cfg.private_key.iter().enumerate() {
        seed ^= (b as u64).rotate_left((i * 7) as u32);
    }
    seed
}
