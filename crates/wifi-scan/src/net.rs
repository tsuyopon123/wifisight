//! Connectivity checks: ping, DNS lookup and HTTP request from this device, over the route the OS picks.
//! HTTP uses whichever of IPv4 and IPv6 the host has, like a browser.

use serde::{Deserialize, Serialize};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs, UdpSocket};
use std::time::{Duration, Instant};

const PING_TIMEOUT: Duration = Duration::from_secs(1);
const PING_SPACING: Duration = Duration::from_millis(200);
const DNS_TIMEOUT: Duration = Duration::from_secs(2);
const RESOLVE_TIMEOUT: Duration = Duration::from_secs(3);
const HTTP_TIMEOUT: Duration = Duration::from_secs(5);
/// With `PING_TIMEOUT` and `RESOLVE_TIMEOUT` this stays far below the 45 s after which clients of a probe give up.
const MAX_COUNT: u32 = 10;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckResult {
    pub ok: bool,
    /// Milliseconds per attempt, `None` where no (valid) answer came.
    pub ms: Vec<Option<f64>>,
    /// What came back (the first DNS record, the HTTP status), or why nothing did. Never the body of a page.
    pub detail: String,
}

impl CheckResult {
    fn failed(count: u32, detail: impl Into<String>) -> Self {
        CheckResult {
            ok: false,
            ms: vec![None; count as usize],
            detail: detail.into(),
        }
    }

    fn one(ms: f64, res: Result<String, String>) -> Self {
        CheckResult {
            ok: res.is_ok(),
            ms: vec![res.is_ok().then_some(ms)],
            detail: res.unwrap_or_else(|e| e),
        }
    }
}

const USAGE: &str = "use “ping4 HOST”, “ping6 HOST”, “dns NAME [RECORD] [@SERVER]” or “http URL”";

/// Run one check: `ping4 HOST`, `ping6 HOST`, `dns NAME [RECORD] [@SERVER]` or `http URL`. HOST and SERVER can be
/// `gateway`, RECORD is one of `RECORDS`. `count` = how many pings.
/// `Err` = it could not be run (bad target, not permitted), which says nothing about the network.
pub fn check(target: &str, count: u32) -> Result<CheckResult, String> {
    let words: Vec<&str> = target.split_whitespace().collect();
    let v6 = words.first() == Some(&"ping6");
    let asks_gateway = matches!(
        words[..],
        ["ping4" | "ping6", "gateway"] | ["dns", .., "@gateway"]
    );
    if asks_gateway && gateway(v6).is_none() && has_route(public_ip(v6)) {
        return Err("no gateway (VPN?)".into());
    }
    match words[..] {
        ["ping4" | "ping6", host] => {
            if host.parse().is_ok_and(|ip: IpAddr| ip.is_ipv6() != v6) {
                return Err(format!("{host} isn't an {} address", family(v6)));
            }
            let count = count.clamp(1, MAX_COUNT);
            match host_addr(host, Some(v6)) {
                Ok(addr) => ping(addr, count),
                Err(e) => Ok(CheckResult::failed(count, e)),
            }
        }
        ["dns", name, ref rest @ ..] => {
            let (server, record) = match *rest {
                [] => (None, "A"),
                [s] if s.starts_with('@') => (Some(&s[1..]), "A"),
                [record] => (None, record),
                [record, s] if s.starts_with('@') => (Some(&s[1..]), record),
                _ => return Err(USAGE.into()),
            };
            let query = dns_query(random() as u16, name, record)?;
            let server = match server {
                Some("") => return Err(USAGE.into()),
                Some(host) => host_addr(host, None),
                None => match system_dns() {
                    Some(ip) => Ok(SocketAddr::new(ip, 0)),
                    // e.g. only a link-local IPv6 one, which these don't read
                    None if has_route(public_ip(false)) => {
                        return Err("DNS server unknown: add one".into())
                    }
                    None => Err("no DNS server configured".into()),
                },
            };
            Ok(match server {
                Ok(mut addr) => {
                    addr.set_port(53);
                    dns(&query, addr)
                }
                Err(e) => CheckResult::failed(1, e),
            })
        }
        ["http", url] if url.starts_with("http://") || url.starts_with("https://") => http(url),
        _ => Err(USAGE.into()),
    }
}

fn family(v6: bool) -> &'static str {
    if v6 {
        "IPv6"
    } else {
        "IPv4"
    }
}

/// Any local address and port of a family, to bind to.
fn any(v6: bool) -> SocketAddr {
    let ip: IpAddr = if v6 {
        Ipv6Addr::UNSPECIFIED.into()
    } else {
        Ipv4Addr::UNSPECIFIED.into()
    };
    SocketAddr::new(ip, 0)
}

/// Is there a route to `to`? Connecting a UDP socket looks one up without sending anything.
fn has_route(to: IpAddr) -> bool {
    UdpSocket::bind(any(to.is_ipv6())).is_ok_and(|s| s.connect((to, 53)).is_ok())
}

/// A public address, to ask about the default route.
fn public_ip(v6: bool) -> IpAddr {
    if v6 {
        Ipv6Addr::new(0x2606, 0x4700, 0x4700, 0, 0, 0, 0, 0x1111).into()
    } else {
        Ipv4Addr::new(1, 1, 1, 1).into()
    }
}

/// An IP address (a link-local one with its %zone), `gateway`, or a name looked up by the OS, of the family wanted.
/// `None` = either, IPv4 first.
fn host_addr(host: &str, v6: Option<bool>) -> Result<SocketAddr, String> {
    let wanted = family(v6 == Some(true));
    let name = if host == "gateway" {
        gateway(v6 == Some(true)).ok_or(format!("no {wanted} default gateway"))?
    } else {
        host.to_string()
    };
    // getaddrinfo has no timeout of its own; without a network it can take half a minute
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        tx.send((name.as_str(), 0u16).to_socket_addrs().map(Vec::from_iter))
    });
    match rx.recv_timeout(RESOLVE_TIMEOUT) {
        Ok(Ok(mut addrs)) => {
            addrs.sort_by_key(SocketAddr::is_ipv6);
            addrs
                .into_iter()
                .find(|a| v6.is_none_or(|v6| a.is_ipv6() == v6))
                .ok_or(format!("{host} has no {wanted} address"))
        }
        _ => Err(format!("can't resolve {host}")),
    }
}

/// Unpredictable bits (DNS id, ping payload): std seeds `RandomState` from the OS.
fn random() -> u64 {
    use std::hash::{BuildHasher, Hasher};
    std::collections::hash_map::RandomState::new()
        .build_hasher()
        .finish()
}

fn net_error(e: std::io::Error, to: IpAddr) -> String {
    let unreachable = e.kind() == std::io::ErrorKind::HostUnreachable;
    let global_v6 = matches!(to, IpAddr::V6(ip) if !ip.is_unicast_link_local());
    if global_v6 && !has_route(to) {
        return "no IPv6 route".into();
    }
    // macOS answers the same when the user hasn't allowed the app on the local network, so it can't be told from a real loss
    let hint = if cfg!(target_os = "macos") && unreachable && !global_v6 {
        " (or blocked in Privacy & Security › Local Network)"
    } else {
        ""
    };
    format!("{e}{hint}")
}

fn ms_since(t: Instant) -> f64 {
    (t.elapsed().as_secs_f64() * 1e5).round() / 100.0
}

/// Next datagram on a socket connected to `to` that `accept` takes, until `timeout` after `start`.
fn receive<T>(
    sock: &UdpSocket,
    to: IpAddr,
    start: Instant,
    timeout: Duration,
    accept: impl Fn(&[u8]) -> Option<T>,
) -> Result<T, String> {
    let mut buf = [0u8; 2048];
    loop {
        let left = timeout.saturating_sub(start.elapsed());
        if left.is_zero() {
            return Err("no answer".into());
        }
        let _ = sock.set_read_timeout(Some(left.max(Duration::from_millis(1))));
        match sock.recv(&mut buf) {
            Ok(n) => {
                if let Some(v) = accept(&buf[..n]) {
                    return Ok(v);
                }
            }
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock
                        | std::io::ErrorKind::TimedOut
                        | std::io::ErrorKind::Interrupted
                ) => {}
            Err(e) => return Err(net_error(e, to)),
        }
    }
}

// ───────────────────────── ping ─────────────────────────

fn ping(addr: SocketAddr, count: u32) -> Result<CheckResult, String> {
    // switched off in the kernel: as much a failed check as having no route
    if addr.is_ipv6() && UdpSocket::bind(any(true)).is_err() {
        return Ok(CheckResult::failed(count, "no IPv6 on this device"));
    }
    let mut once = pinger(addr)?;
    let mut out = CheckResult::failed(0, "no answer");
    for seq in 0..count {
        let start = Instant::now();
        match once(seq as u16) {
            Ok(ms) => {
                out.ok = true;
                out.ms.push(Some(ms));
            }
            Err(e) => {
                out.ms.push(None);
                out.detail = e;
            }
        }
        if seq + 1 < count {
            std::thread::sleep(PING_SPACING.saturating_sub(start.elapsed()));
        }
    }
    if out.ok {
        out.detail = addr.ip().to_string();
    }
    Ok(out)
}

/// Sends one echo request per call and returns the round-trip time.
#[cfg(unix)]
fn pinger(addr: SocketAddr) -> Result<impl FnMut(u16) -> Result<f64, String>, String> {
    use socket2::{Domain, Protocol, Socket, Type};
    let v6 = addr.is_ipv6();
    let protocol = if v6 {
        Protocol::ICMPV6
    } else {
        Protocol::ICMPV4
    };
    // a datagram ICMP socket needs no privileges (Linux: for the groups in net.ipv4.ping_group_range)
    let open = move || {
        Socket::new(Domain::for_address(addr), Type::DGRAM, Some(protocol)).map(UdpSocket::from)
    };
    open().map_err(|e| {
        if e.kind() == std::io::ErrorKind::PermissionDenied {
            "ping isn't permitted here: sudo sysctl net.ipv4.ping_group_range='0 2147483647'".into()
        } else {
            format!("ping: {e}")
        }
    })?;
    let token = random().to_ne_bytes();
    Ok(move |seq| {
        let start = Instant::now();
        // connected, so that "host unreachable" arrives; anew each time, since the route may change
        let sock = open()
            .and_then(|s| s.connect(addr).map(|()| s))
            .and_then(|s| s.send(&echo_request(v6, seq, &token)).map(|_| s))
            .map_err(|e| net_error(e, addr.ip()))?;
        receive(&sock, addr.ip(), start, PING_TIMEOUT, |d| {
            is_echo_reply(v6, d, seq, &token).then(|| ms_since(start))
        })
    })
}

/// The checksum is that of ICMP; ICMPv6's covers the IP header too, so the OS puts it in.
#[cfg(any(unix, test))]
fn echo_request(v6: bool, seq: u16, token: &[u8; 8]) -> Vec<u8> {
    let kind = if v6 { 128 } else { 8 };
    let mut p = vec![kind, 0, 0, 0, token[0], token[1]]; // type, code, checksum, id
    p.extend(seq.to_be_bytes());
    p.extend(token);
    let mut sum: u32 = p
        .chunks(2)
        .map(|w| u32::from(u16::from_be_bytes([w[0], w[1]])))
        .sum();
    while sum > 0xffff {
        sum = (sum >> 16) + (sum & 0xffff);
    }
    p[2..4].copy_from_slice(&(!(sum as u16)).to_be_bytes());
    p
}

/// The reply to `echo_request(v6, seq, token)`. macOS puts the IPv4 header in front; Linux replaces the id.
#[cfg(any(unix, test))]
fn is_echo_reply(v6: bool, d: &[u8], seq: u16, token: &[u8; 8]) -> bool {
    let ip_header = match d.first() {
        Some(b) if !v6 && b >> 4 == 4 => usize::from(b & 15) * 4,
        _ => 0,
    };
    d.get(ip_header..).is_some_and(|d| {
        d.first() == Some(if v6 { &129 } else { &0 })
            && d.get(6..8) == Some(&seq.to_be_bytes())
            && d.get(8..16) == Some(token)
    })
}

#[cfg(windows)]
fn pinger(addr: SocketAddr) -> Result<impl FnMut(u16) -> Result<f64, String>, String> {
    use windows::Win32::NetworkManagement::IpHelper::*;
    use windows::Win32::Networking::WinSock::{AF_INET6, SOCKADDR_IN6};
    let data = random().to_ne_bytes();
    let timeout = PING_TIMEOUT.as_millis() as u32;
    Ok(move |_seq| {
        // reply + data + 8 bytes for an ICMP error; u64s for the alignment
        let mut reply = [0u64; 16];
        let size = std::mem::size_of_val(&reply) as u32;
        let (request, len, answer) = (data.as_ptr().cast(), data.len() as u16, reply.as_mut_ptr());
        let start = Instant::now();
        unsafe {
            let h = match addr {
                SocketAddr::V4(_) => IcmpCreateFile(),
                SocketAddr::V6(_) => Icmp6CreateFile(),
            }
            .map_err(|e| e.message())?;
            let n = match addr {
                SocketAddr::V4(a) => {
                    let to = u32::from_ne_bytes(a.ip().octets());
                    IcmpSendEcho(h, to, request, len, None, answer.cast(), size, timeout)
                }
                SocketAddr::V6(a) => {
                    let from = SOCKADDR_IN6 {
                        sin6_family: AF_INET6,
                        ..Default::default()
                    };
                    let to = SOCKADDR_IN6::from(a);
                    Icmp6SendEcho2(
                        h,
                        None,
                        None,
                        None,
                        &from,
                        &to,
                        request,
                        len,
                        None,
                        answer.cast(),
                        size,
                        timeout,
                    )
                }
            };
            let ms = ms_since(start);
            let _ = IcmpCloseHandle(h);
            let status = match addr {
                SocketAddr::V4(_) => (*answer.cast::<ICMP_ECHO_REPLY>()).Status,
                SocketAddr::V6(_) => (*answer.cast::<ICMPV6_ECHO_REPLY_LH>()).Status,
            };
            match (n, status) {
                (1.., 0) => Ok(ms),
                (1.., status) if status != IP_REQ_TIMED_OUT => {
                    Err(format!("unreachable (status {status})"))
                }
                _ => Err("no answer".into()),
            }
        }
    })
}

// ───────────────────────── default gateway, DNS server ─────────────────────────

/// Address of the default gateway as `host_addr` takes it: an IPv6 one is nearly always link-local, with a %zone.
#[cfg(target_os = "linux")]
fn gateway(v6: bool) -> Option<String> {
    if v6 {
        parse_ipv6_route(&std::fs::read_to_string("/proc/net/ipv6_route").ok()?)
    } else {
        parse_proc_route(&std::fs::read_to_string("/proc/net/route").ok()?).map(|ip| ip.to_string())
    }
}

#[cfg(any(target_os = "linux", windows, test))]
fn with_zone(ip: Ipv6Addr, zone: impl std::fmt::Display) -> String {
    if ip.is_unicast_link_local() {
        format!("{ip}%{zone}")
    } else {
        ip.to_string()
    }
}

/// The same from /proc/net/ipv6_route: destination, length, source, length, next hop, metric, 2 counters, flags (all hex)
/// and interface.
#[cfg(any(target_os = "linux", test))]
fn parse_ipv6_route(text: &str) -> Option<String> {
    text.lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            let hex = |i: usize| u32::from_str_radix(f.get(i)?, 16).ok();
            let ip = |i: usize| Some(Ipv6Addr::from(u128::from_str_radix(f.get(i)?, 16).ok()?));
            let default = ip(0)?.is_unspecified() && hex(1)? == 0;
            let flags = hex(8)?;
            // of routers with the same metric, the kernel goes by the preference they advertise (RFC 4191)
            let preference = match flags >> 27 & 3 {
                1 => 0, // high
                3 => 2, // low
                _ => 1,
            };
            // RTF_UP | RTF_GATEWAY
            (default && flags & 3 == 3)
                .then_some(((hex(5)?, preference), with_zone(ip(4)?, f.get(9)?)))
        })
        .min_by_key(|r| r.0)
        .map(|r| r.1)
}

/// Gateway of the default route with the lowest metric in /proc/net/route (addresses: hex of the u32 in memory).
#[cfg(any(target_os = "linux", test))]
fn parse_proc_route(text: &str) -> Option<Ipv4Addr> {
    text.lines()
        .skip(1)
        .filter_map(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            let hex = |i: usize| u32::from_str_radix(f.get(i)?, 16).ok();
            let (dest, gw, flags, mask) = (hex(1)?, hex(2)?, hex(3)?, hex(7)?);
            // RTF_UP | RTF_GATEWAY
            (dest == 0 && mask == 0 && flags & 3 == 3)
                .then_some((f[6].parse::<u32>().ok()?, Ipv4Addr::from(gw.to_ne_bytes())))
        })
        .min()
        .map(|(_, gw)| gw)
}

#[cfg(target_os = "macos")]
fn gateway(v6: bool) -> Option<String> {
    let out = std::process::Command::new("/sbin/route")
        .args(["-n", "get"])
        .arg(if v6 { "-inet6" } else { "-inet" })
        .arg("default")
        .output()
        .ok()?;
    parse_route_get(&String::from_utf8_lossy(&out.stdout))
}

#[cfg(any(target_os = "macos", test))]
fn parse_route_get(text: &str) -> Option<String> {
    let gw = text
        .lines()
        .find_map(|l| l.trim().strip_prefix("gateway:"))?
        .trim();
    // without one it is an interface: link#22
    let ip = gw.split('%').next()?.parse::<IpAddr>();
    ip.is_ok().then(|| gw.to_string())
}

#[cfg(windows)]
fn gateway(v6: bool) -> Option<String> {
    use windows::Win32::NetworkManagement::IpHelper::{GetBestRoute2, MIB_IPFORWARD_ROW2};
    use windows::Win32::Networking::WinSock::SOCKADDR_INET;
    // the route to any public address; an on-link one has :: or 0.0.0.0 as its next hop
    let to = SocketAddr::new(public_ip(v6), 0);
    let (mut row, mut from) = (MIB_IPFORWARD_ROW2::default(), SOCKADDR_INET::default());
    unsafe {
        GetBestRoute2(None, 0, None, &to.into(), 0, &mut row, &mut from)
            .ok()
            .ok()?;
        let gw = if v6 {
            let ip = Ipv6Addr::from(row.NextHop.Ipv6.sin6_addr);
            (!ip.is_unspecified()).then(|| with_zone(ip, row.InterfaceIndex))
        } else {
            let ip = Ipv4Addr::from(row.NextHop.Ipv4.sin_addr);
            (!ip.is_unspecified()).then(|| ip.to_string())
        };
        gw
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn gateway(_v6: bool) -> Option<String> {
    None
}

/// The DNS server the OS asks first. Asking it directly keeps the OS's cache out of the measurement.
// ponytail: another cache on this machine (dnsmasq on 127.0.0.1) is still asked; `@SERVER` gets around it
#[cfg(unix)]
fn system_dns() -> Option<IpAddr> {
    let read = |path| parse_resolv_conf(&std::fs::read_to_string(path).ok()?);
    let server = read("/etc/resolv.conf")?;
    // systemd-resolved's stub answers from its cache; the other file has the servers it asks
    let stub = server == IpAddr::from([127, 0, 0, 53]);
    stub.then(|| read("/run/systemd/resolve/resolv.conf"))
        .flatten()
        .or(Some(server))
}

/// First usable `nameserver` (a link-local one with a %zone isn't).
#[cfg(any(unix, test))]
fn parse_resolv_conf(text: &str) -> Option<IpAddr> {
    text.lines()
        .filter_map(|l| l.trim().strip_prefix("nameserver"))
        .find_map(|a| a.split_whitespace().next()?.parse().ok()) // a comment may follow
}

#[cfg(windows)]
fn system_dns() -> Option<IpAddr> {
    use windows::Win32::NetworkManagement::IpHelper::{GetNetworkParams, FIXED_INFO_W2KSP1};
    unsafe {
        let mut len = 0;
        let _ = GetNetworkParams(None, &mut len);
        let mut buf = vec![0u64; len as usize / 8 + 1];
        let info = buf.as_mut_ptr().cast::<FIXED_INFO_W2KSP1>();
        if len == 0 || GetNetworkParams(Some(info), &mut len).0 != 0 {
            return None;
        }
        let s = (*info).DnsServerList.IpAddress.String.map(|c| c as u8);
        std::str::from_utf8(s.split(|&c| c == 0).next()?)
            .ok()?
            .parse()
            .ok()
    }
}

// ───────────────────────── DNS ─────────────────────────

/// The record types offered, with their numbers.
const RECORDS: [(&str, u16); 10] = [
    ("A", 1),
    ("AAAA", 28),
    ("CNAME", 5),
    ("HTTPS", 65),
    ("MX", 15),
    ("NS", 2),
    ("PTR", 12),
    ("SOA", 6),
    ("SRV", 33),
    ("TXT", 16),
];

/// Send `query` to `server`.
fn dns(query: &[u8], server: SocketAddr) -> CheckResult {
    let start = Instant::now();
    // a connected socket only takes datagrams from the server
    let answer = UdpSocket::bind(any(server.is_ipv6()))
        .and_then(|s| {
            s.connect(server)?;
            s.send(query)?;
            Ok(s)
        })
        .map_err(|e| net_error(e, server.ip()))
        .and_then(|s| {
            receive(&s, server.ip(), start, DNS_TIMEOUT, |d| {
                dns_answer(d, query).map(|r| CheckResult::one(ms_since(start), r))
            })
        });
    answer.unwrap_or_else(|e| CheckResult::failed(1, format!("{e} from {}", server.ip())))
}

/// The name that the PTR record of an address is under.
fn reverse_name(ip: IpAddr) -> String {
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, c, d] = ip.octets();
            format!("{d}.{c}.{b}.{a}.in-addr.arpa")
        }
        IpAddr::V6(ip) => {
            let hex = format!("{:032x}", u128::from(ip));
            let digits: String = hex.chars().rev().flat_map(|c| [c, '.']).collect();
            digits + "ip6.arpa"
        }
    }
}

/// `name` can be an IP address for PTR.
fn dns_query(id: u16, name: &str, record: &str) -> Result<Vec<u8>, String> {
    let known = RECORDS.iter().find(|r| r.0.eq_ignore_ascii_case(record));
    let Some(&(record, rtype)) = known else {
        return Err(format!(
            "dns: “{record}” isn't one of {}",
            RECORDS.map(|r| r.0).join(", ")
        ));
    };
    let reverse = name
        .parse()
        .ok()
        .filter(|_| record == "PTR")
        .map(reverse_name);
    let name = reverse.as_deref().unwrap_or(name);
    let name = name.strip_suffix('.').unwrap_or(name);
    if !name.is_ascii() {
        return Err("dns: write the name in ASCII (xn--…)".into());
    }
    let mut q = id.to_be_bytes().to_vec();
    q.extend([1, 0, 0, 1, 0, 0, 0, 0, 0, 0]); // recursion desired, 1 question
    for label in name.split('.') {
        if label.is_empty() || label.len() > 63 {
            return Err(format!("dns: “{name}” isn't a host name"));
        }
        q.push(label.len() as u8);
        q.extend(label.bytes());
    }
    if name.len() > 253 {
        return Err("dns: the name is too long".into());
    }
    q.push(0); // end of name
    q.extend(rtype.to_be_bytes());
    q.extend([0, 1]); // class IN
    Ok(q)
}

/// The first record of the type asked for in a response to `query`, or why there is none. `None`: not a response to it.
fn dns_answer(d: &[u8], query: &[u8]) -> Option<Result<String, String>> {
    let u16_at = |i: usize| Some(u16::from_be_bytes(d.get(i..i + 2)?.try_into().ok()?));
    if d.get(..2)? != &query[..2] || d.get(2)? & 0x80 == 0 {
        return None;
    }
    let rcode = d.get(3)? & 15;
    if rcode != 0 {
        return Some(Err(match rcode {
            2 => "SERVFAIL".into(),
            3 => "NXDOMAIN".into(),
            5 => "REFUSED".into(),
            n => format!("DNS error {n}"),
        }));
    }
    // the question must be ours (case aside)
    if !d.get(12..query.len())?.eq_ignore_ascii_case(&query[12..]) {
        return None;
    }
    // cut off to fit (no EDNS here): the server did answer, and the records may be incomplete
    if d[2] & 0x02 != 0 {
        return Some(Ok("answered (truncated)".into()));
    }
    let asked = u16::from_be_bytes(query[query.len() - 4..query.len() - 2].try_into().ok()?);
    let mut i = query.len();
    for _ in 0..u16_at(6)? {
        // owner name: labels, ended by 0 or by a pointer
        loop {
            match *d.get(i)? {
                0 => {
                    i += 1;
                    break;
                }
                l if l >= 0xc0 => {
                    i += 2;
                    break;
                }
                l => i += 1 + usize::from(l),
            }
        }
        let (rtype, len) = (u16_at(i)?, usize::from(u16_at(i + 8)?));
        i += 10;
        d.get(i..i + len)?;
        if rtype == asked {
            if let Some(text) = record_text(d, i, len, rtype) {
                return Some(Ok(text));
            }
        }
        i += len;
    }
    let name = RECORDS.iter().find(|r| r.1 == asked)?.0;
    Some(Err(format!("no {name} record")))
}

/// What a record says, in short: its address, text or (first) name, that with the numbers in front of it.
fn record_text(d: &[u8], at: usize, len: usize, rtype: u16) -> Option<String> {
    let data = d.get(at..at + len)?;
    match rtype {
        1 => Some(Ipv4Addr::from(<[u8; 4]>::try_from(data).ok()?).to_string()),
        28 => Some(Ipv6Addr::from(<[u8; 16]>::try_from(data).ok()?).to_string()),
        16 => {
            let n = usize::from(*data.first()?);
            let text = String::from_utf8_lossy(data.get(1..1 + n)?).replace(char::is_control, " ");
            Some(text.chars().take(80).collect())
        }
        // MX, HTTPS: priority; SRV: priority, weight, port
        15 | 65 | 33 => {
            let n = if rtype == 33 { 6 } else { 2 };
            let numbers = data.get(..n)?.chunks(2);
            let text: String = numbers
                .map(|b| format!("{} ", u16::from_be_bytes([b[0], b[1]])))
                .collect();
            Some(text + &name_at(d, at + n)?)
        }
        _ => name_at(d, at),
    }
}

/// The name at `i` in a DNS message, which may go on elsewhere in it (compression).
fn name_at(d: &[u8], mut i: usize) -> Option<String> {
    let mut name = String::new();
    // more steps than labels fit in a name: the pointers go round in circles
    for _ in 0..128 {
        match usize::from(*d.get(i)?) {
            0 if name.is_empty() => return Some(".".into()),
            0 => return Some(name.replace(char::is_control, " ")),
            l if l >= 0xc0 => i = (l & 0x3f) << 8 | usize::from(*d.get(i + 1)?),
            l => {
                if !name.is_empty() {
                    name.push('.');
                }
                name += &String::from_utf8_lossy(d.get(i + 1..i + 1 + l)?);
                i += 1 + l;
            }
        }
    }
    None
}

// ───────────────────────── HTTP ─────────────────────────

/// GET without following redirects; the time runs until the response headers are in (name lookup and TLS included).
// ponytail: only public CAs are trusted; ureq's `platform-verifier` adds the OS's, but needs a JVM set-up on Android
fn http(url: &str) -> Result<CheckResult, String> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(HTTP_TIMEOUT))
        .max_redirects(0)
        .proxy(None) // the default takes HTTP_PROXY etc. and would measure the proxy
        .http_status_as_error(false)
        .user_agent("wifisight")
        .build()
        .into();
    let start = Instant::now();
    Ok(match agent.get(url).call() {
        Ok(res) => {
            let ms = ms_since(start);
            let status = res.status().as_u16();
            CheckResult::one(ms, http_verdict(url, status))
        }
        Err(ureq::Error::BadUri(_) | ureq::Error::Http(_)) => return Err("bad URL".into()),
        Err(ureq::Error::Timeout(_)) => CheckResult::failed(1, "no answer"),
        Err(e) => CheckResult::failed(1, e.to_string()),
    })
}

/// A generate_204 URL exists to find captive portals: these answer with a redirect or a page of their own.
fn http_verdict(url: &str, status: u16) -> Result<String, String> {
    let text = format!("HTTP {status}");
    match (url.contains("generate_204"), status) {
        (true, 204) | (false, 200..=399) => Ok(text),
        (true, 200..=399) => Err(format!("{text}: captive portal?")),
        _ => Err(text),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};

    #[test]
    fn bad_targets() {
        for t in [
            "",
            "ping 127.0.0.1",
            "ping4",
            "ping4 a b",
            "ping4 ::1",
            "ping6 127.0.0.1",
            "dns",
            "dns a 1.1.1.1",
            "dns a @",
            "dns a A @",
            "dns a A 127.0.0.1",
            "dns a A @127.0.0.1 x",
            "dns a ANY @127.0.0.1",
            "http example.com",
            "http file:///etc/passwd",
            "http http://",
            "http http://exa[mple.com/",
            "telnet x",
            "dns a..b @127.0.0.1",
            "dns テスト.jp @127.0.0.1",
        ] {
            assert!(check(t, 1).is_err(), "{t}");
        }
        assert!(dns_query(1, &"a".repeat(64), "A").is_err());
        assert!(dns_query(1, &["a"; 128].join("."), "A").is_err());
        assert!(dns_query(1, "example.com.", "aaaa").is_ok());
    }

    #[test]
    fn echo() {
        let token = *b"01234567";
        let req = echo_request(false, 0x0102, &token);
        // the checksum over the whole message comes out as all ones
        let sum: u32 = req
            .chunks(2)
            .map(|w| u32::from(u16::from_be_bytes([w[0], w[1]])))
            .sum();
        assert_eq!((sum >> 16) + (sum & 0xffff), 0xffff);

        let mut reply = req.clone();
        reply[0] = 0;
        assert!(is_echo_reply(false, &reply, 0x0102, &token));
        assert!(!is_echo_reply(false, &req, 0x0102, &token)); // our own request (loopback)
        assert!(!is_echo_reply(false, &reply, 0x0103, &token)); // a late one
        assert!(!is_echo_reply(false, &reply, 0x0102, b"76543210")); // someone else's
        let mut with_ip = vec![0x45; 20];
        with_ip.extend(&reply);
        assert!(is_echo_reply(false, &with_ip, 0x0102, &token));
        for n in 0..reply.len() {
            assert!(!is_echo_reply(false, &reply[..n], 0x0102, &token));
            assert!(!is_echo_reply(false, &with_ip[..20 + n], 0x0102, &token));
        }
        assert!(!is_echo_reply(false, &[0x4f], 0, &token));

        let mut reply = echo_request(true, 0x0102, &token);
        assert!(!is_echo_reply(true, &reply, 0x0102, &token));
        reply[0] = 129;
        assert!(is_echo_reply(true, &reply, 0x0102, &token));
        assert!(!is_echo_reply(false, &reply, 0x0102, &token));
    }

    #[test]
    fn ping_loopback() {
        // CI containers may not permit ping, or have no IPv6
        for (target, optional) in [("ping4 127.0.0.1", false), ("ping6 ::1", true)] {
            if let Ok(r) = check(target, 3) {
                let all = r.ok && r.ms.len() == 3 && r.ms.iter().all(Option::is_some);
                assert!(all || optional && !cfg!(target_os = "macos"), "{r:?}");
            }
        }
    }

    #[test]
    #[cfg(target_endian = "little")]
    fn proc_route() {
        let t =
            "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n\
                 wlan0\t00000000\t0101A8C0\t0003\t0\t0\t600\t00000000\t0\t0\t0\n\
                 eth0\t00000000\t0100000A\t0003\t0\t0\t100\t00000000\t0\t0\t0\n\
                 ppp0\t00000000\t00000000\t0001\t0\t0\t0\t00000000\t0\t0\t0\n\
                 eth0\t0000000A\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0\n";
        assert_eq!(parse_proc_route(t), Some(Ipv4Addr::new(10, 0, 0, 1)));
        assert_eq!(parse_proc_route("Iface\tDestination\nx y z\n"), None);
        assert_eq!(parse_proc_route(""), None);
    }

    #[test]
    fn ipv6_route() {
        let zeros = "0".repeat(32);
        let row = |dest: &str, len, gw: &str, metric, flags, dev| {
            format!("{dest} {len} {zeros} 00 {gw} {metric} 00000005 00000000 {flags}   {dev}\n")
        };
        let (ll, global) = (
            "fe80000000000000aa9c6cfffe90200d",
            "20010db8000000000000000000000001",
        );
        let t = row(&zeros, "00", &zeros, "ffffffff", "00200200", "lo") // unreachable
            + &row(global, "40", ll, "00000001", "00000003", "eth0") // not the default route
            + &row(&zeros, "00", global, "00000258", "08000003", "wlan0");
        assert_eq!(parse_ipv6_route(&t).as_deref(), Some("2001:db8::1"));
        let t = t + &row(&zeros, "00", ll, "00000064", "08000003", "enp1s0");
        assert_eq!(
            parse_ipv6_route(&t).as_deref(),
            Some("fe80::aa9c:6cff:fe90:200d%enp1s0")
        );
        let t = row(&zeros, "00", global, "00000400", "18000003", "eth0") // low
            + &row(&zeros, "00", global, "00000400", "00000003", "eth0")
            + &row(&zeros, "00", ll, "00000400", "08000003", "eth0"); // high
        assert!(parse_ipv6_route(&t).unwrap().starts_with("fe80::"));
        assert_eq!(parse_ipv6_route("x y\n\n"), None);
    }

    #[test]
    fn route_get_and_resolv_conf() {
        let t = "   route to: default\ndestination: default\n       mask: default\n    gateway: 192.168.1.1\n  interface: en0\n";
        assert_eq!(parse_route_get(t).as_deref(), Some("192.168.1.1"));
        let t = "    gateway: fe80::1%en0\n";
        assert_eq!(parse_route_get(t).as_deref(), Some("fe80::1%en0"));
        assert_eq!(parse_route_get("    gateway: link#22\n"), None); // VPN
        let t = "# nameserver 9.9.9.9\nsearch lan\nnameserver fe80::1%en0\nnameserver\t192.168.1.1 # router\nnameserver 8.8.8.8\n";
        assert_eq!(parse_resolv_conf(t), "192.168.1.1".parse().ok());
        assert_eq!(parse_resolv_conf("search lan\n"), None);
    }

    /// A response to `query` with this rcode and these (type, data) records.
    fn response(query: &[u8], rcode: u8, records: &[(u16, &[u8])]) -> Vec<u8> {
        let mut r = query.to_vec();
        r[2] = 0x81;
        r[3] = 0x80 | rcode;
        r[7] = records.len() as u8;
        for (ty, data) in records {
            r.extend([0xc0, 12]);
            r.extend(ty.to_be_bytes());
            r.extend([0, 1, 0, 0, 0, 60]);
            r.extend((data.len() as u16).to_be_bytes());
            r.extend(*data);
        }
        r
    }

    #[test]
    fn dns_answers() {
        let q = dns_query(0xabcd, "www.Example.com", "A").unwrap();
        let cname = b"\x03cdn\xc0\x10".as_slice();
        let ok = response(&q, 0, &[(5, cname), (1, &[93, 184, 216, 34])]);
        assert_eq!(dns_answer(&ok, &q), Some(Ok("93.184.216.34".into())));
        let err = |r: &[u8]| dns_answer(r, &q).unwrap().unwrap_err();
        assert_eq!(err(&response(&q, 3, &[])), "NXDOMAIN");
        let mut cut = response(&q, 0, &[]);
        cut[2] |= 2;
        assert!(matches!(dns_answer(&cut, &q), Some(Ok(_))));
        assert_eq!(err(&response(&q, 0, &[(5, cname)])), "no A record");
        // not a response to this query
        assert_eq!(dns_answer(&q, &q), None);
        let mut other = ok.clone();
        other[0] ^= 1;
        assert_eq!(dns_answer(&other, &q), None);
        let q2 = dns_query(0xabcd, "www.example.org", "A").unwrap();
        assert_eq!(dns_answer(&ok, &q2), None);
        // cut short or damaged anywhere: never a panic, never an address
        for n in 0..ok.len() {
            assert!(!matches!(dns_answer(&ok[..n], &q), Some(Ok(_))), "{n}");
        }
        for i in 0..ok.len() {
            for b in [0, 0x3f, 0xc0, 0xff] {
                let mut bad = ok.clone();
                bad[i] = b;
                let _ = dns_answer(&bad, &q);
            }
        }
    }

    #[test]
    fn dns_records() {
        let v6 = "2001:db8::35".parse::<Ipv6Addr>().unwrap().octets();
        // c0 10 points at "example.com" in the question
        for (record, data, text) in [
            ("AAAA", v6.as_slice(), "2001:db8::35"),
            ("cname", b"\x03cdn\xc0\x10", "cdn.example.com"),
            ("MX", b"\0\x0a\x02mx\xc0\x10", "10 mx.example.com"),
            (
                "SRV",
                b"\0\x01\0\x02\x01\xbb\x03srv\xc0\x10",
                "1 2 443 srv.example.com",
            ),
            ("HTTPS", b"\0\x01\0\0\x01\0\x03\x02h3", "1 ."),
            ("TXT", b"\x07v=spf1\n\x01x", "v=spf1 "),
            ("NS", b"\xc0\x10", "example.com"),
        ] {
            let q = dns_query(7, "www.example.com", record).unwrap();
            // a record of another type goes before it
            let r = response(&q, 0, &[(46, b"sig"), (u16::from(q[q.len() - 3]), data)]);
            assert_eq!(dns_answer(&r, &q), Some(Ok(text.into())), "{record}");
            for i in q.len()..r.len() {
                assert!(!matches!(dns_answer(&r[..i], &q), Some(Ok(_))));
                for b in [0, 0x3f, 0xc0, 0xff] {
                    let mut bad = r.clone();
                    bad[i] = b;
                    let _ = dns_answer(&bad, &q);
                }
            }
        }
        // a name that points at itself
        let q = dns_query(7, "a.test", "NS").unwrap();
        let itself = [0xc0, q.len() as u8 + 12];
        let r = response(&q, 0, &[(2, &itself)]);
        assert_eq!(dns_answer(&r, &q), Some(Err("no NS record".into())));

        let name = |ip: &str| reverse_name(ip.parse().unwrap());
        assert_eq!(name("192.0.2.5"), "5.2.0.192.in-addr.arpa");
        let v6 = name("2001:db8::5");
        assert!(v6.starts_with("5.0.0.0.") && v6.ends_with(".8.b.d.0.1.0.0.2.ip6.arpa"));
        let ptr = dns_query(7, "192.0.2.5", "PTR");
        assert_eq!(ptr, dns_query(7, "5.2.0.192.in-addr.arpa", "PTR"));
    }

    #[test]
    fn why_not() {
        let refused = || std::io::Error::from(std::io::ErrorKind::ConnectionRefused);
        // there is always a route to this host itself, except without IPv6
        if UdpSocket::bind("[::1]:0").is_ok() {
            let text = net_error(refused(), Ipv6Addr::LOCALHOST.into());
            assert!(!text.contains("route"), "{text}");
        }
    }

    #[test]
    fn dns_over_udp() {
        let server = UdpSocket::bind("127.0.0.1:0").unwrap();
        let addr = server.local_addr().unwrap();
        let t = std::thread::spawn(move || {
            let mut buf = [0; 512];
            for rcode in [0, 3] {
                let (n, from) = server.recv_from(&mut buf).unwrap();
                server.send_to(b"junk", from).unwrap();
                let r = response(&buf[..n], rcode, &[(1, &[10, 0, 0, 7])]);
                server.send_to(&r, from).unwrap();
            }
        });
        let ask = |name| dns(&dns_query(9, name, "A").unwrap(), addr);
        let r = ask("a.test");
        assert!(r.ok && r.detail == "10.0.0.7" && r.ms[0].is_some(), "{r:?}");
        let r = ask("b.test");
        assert!(!r.ok && r.detail == "NXDOMAIN" && r.ms == [None], "{r:?}");
        t.join().unwrap();
        // nobody there any more: refused or no answer, both a failed check rather than an error
        assert!(!ask("c.test").ok);
    }

    #[test]
    fn http_checks() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        let t = std::thread::spawn(move || {
            for status in ["204 No Content", "302 Found", "302 Found", "500 Oops"] {
                let (s, _) = l.accept().unwrap();
                let mut lines = BufReader::new(&s).lines();
                while lines.next().is_some_and(|l| l.is_ok_and(|l| !l.is_empty())) {}
                let _ = write!(&s, "HTTP/1.1 {status}\r\nLocation: http://127.0.0.1:1/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
            }
        });
        let get = |path: &str| check(&format!("http http://{addr}{path}"), 1).unwrap();
        let r = get("/generate_204");
        assert!(r.ok && r.ms[0].is_some() && r.detail == "HTTP 204", "{r:?}");
        let r = get("/generate_204");
        assert!(!r.ok && r.detail == "HTTP 302: captive portal?", "{r:?}");
        assert!(get("/").ok); // a redirect as such is fine
        let r = get("/");
        assert!(!r.ok && r.ms == [None] && r.detail == "HTTP 500", "{r:?}");
        t.join().unwrap();
        assert!(!get("/").ok); // connection refused
    }
}
