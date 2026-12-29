//! Linux backend: nl80211 over generic netlink, implemented directly on libc
//! sockets (no external netlink crate).

use crate::{Interface, LinkInfo, ScanError, ScanOptions, ScanOutput};
use std::collections::HashMap;
use std::io;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use wifi_core::RawBss;

// netlink / genetlink constants
const NETLINK_GENERIC: i32 = 16;
const NLM_F_REQUEST: u16 = 0x1;
const NLM_F_ACK: u16 = 0x4;
const NLM_F_DUMP: u16 = 0x300;
const NLMSG_ERROR: u16 = 2;
const NLMSG_DONE: u16 = 3;
const GENL_ID_CTRL: u16 = 0x10;
const CTRL_CMD_GETFAMILY: u8 = 3;
const CTRL_ATTR_FAMILY_ID: u16 = 1;
const CTRL_ATTR_FAMILY_NAME: u16 = 2;
const CTRL_ATTR_MCAST_GROUPS: u16 = 7;
const CTRL_ATTR_MCAST_GRP_NAME: u16 = 1;
const CTRL_ATTR_MCAST_GRP_ID: u16 = 2;
const SOL_NETLINK: i32 = 270;
const NETLINK_ADD_MEMBERSHIP: i32 = 1;

// nl80211
const NL80211_CMD_GET_INTERFACE: u8 = 5;
const NL80211_CMD_GET_STATION: u8 = 17;
const NL80211_CMD_GET_SCAN: u8 = 32;
const NL80211_CMD_TRIGGER_SCAN: u8 = 33;
const NL80211_CMD_NEW_SCAN_RESULTS: u8 = 34;
const NL80211_CMD_SCAN_ABORTED: u8 = 35;
const NL80211_CMD_GET_SURVEY: u8 = 50;
const NL80211_ATTR_IFINDEX: u16 = 3;
const NL80211_ATTR_IFNAME: u16 = 4;
const NL80211_ATTR_IFTYPE: u16 = 5;
const NL80211_ATTR_MAC: u16 = 6;
const NL80211_ATTR_STA_INFO: u16 = 21;
const NL80211_ATTR_SCAN_SSIDS: u16 = 45;
const NL80211_ATTR_BSS: u16 = 47;
const NL80211_ATTR_SURVEY_INFO: u16 = 84;
const NL80211_ATTR_SCAN_FLAGS: u16 = 158;
const NL80211_SCAN_FLAG_COLOCATED_6GHZ: u32 = 1 << 14;
const NL80211_ATTR_MEASUREMENT_DURATION: u16 = 235;
const NL80211_ATTR_MEASUREMENT_DURATION_MANDATORY: u16 = 236;
/// Per-channel scan dwell: just over one 100 TU beacon interval
const SCAN_DWELL_TU: u16 = 110;
const NL80211_IFTYPE_STATION: u32 = 2;
const NL80211_BSS_BSSID: u16 = 1;
const NL80211_BSS_FREQUENCY: u16 = 2;
const NL80211_BSS_BEACON_INTERVAL: u16 = 4;
const NL80211_BSS_CAPABILITY: u16 = 5;
const NL80211_BSS_INFORMATION_ELEMENTS: u16 = 6;
const NL80211_BSS_SIGNAL_MBM: u16 = 7;
const NL80211_BSS_SIGNAL_UNSPEC: u16 = 8;
const NL80211_BSS_STATUS: u16 = 9;
const NL80211_BSS_SEEN_MS_AGO: u16 = 10;
const NL80211_BSS_BEACON_IES: u16 = 11;
const NL80211_STA_INFO_SIGNAL: u16 = 7;
const NL80211_STA_INFO_TX_BITRATE: u16 = 8;
const NL80211_STA_INFO_RX_BITRATE: u16 = 14;
const NL80211_RATE_INFO_BITRATE: u16 = 1;
const NL80211_RATE_INFO_MCS: u16 = 2;
const NL80211_RATE_INFO_BITRATE32: u16 = 5;
const NL80211_RATE_INFO_VHT_MCS: u16 = 6;
const NL80211_RATE_INFO_VHT_NSS: u16 = 7;
const NL80211_RATE_INFO_HE_MCS: u16 = 13;
const NL80211_RATE_INFO_HE_NSS: u16 = 14;
const NL80211_RATE_INFO_EHT_MCS: u16 = 19;
const NL80211_RATE_INFO_EHT_NSS: u16 = 20;
const NL80211_SURVEY_INFO_FREQUENCY: u16 = 1;
const NL80211_SURVEY_INFO_NOISE: u16 = 2;

/// One entry of NL80211_CMD_GET_INTERFACE.
#[derive(Clone)]
struct IfaceInfo {
    index: u32,
    name: String,
    iftype: u32,
    mac: Option<[u8; 6]>,
}

struct Sock {
    fd: i32,
    seq: u32,
}

impl Drop for Sock {
    fn drop(&mut self) {
        unsafe {
            libc::close(self.fd);
        }
    }
}

fn align4(n: usize) -> usize {
    (n + 3) & !3
}

fn put_attr(buf: &mut Vec<u8>, ty: u16, data: &[u8]) {
    let len = 4 + data.len();
    buf.extend_from_slice(&(len as u16).to_ne_bytes());
    buf.extend_from_slice(&ty.to_ne_bytes());
    buf.extend_from_slice(data);
    buf.resize(align4(buf.len()), 0);
}

fn attrs(mut d: &[u8]) -> Vec<(u16, &[u8])> {
    let mut out = Vec::new();
    while d.len() >= 4 {
        let len = u16::from_ne_bytes([d[0], d[1]]) as usize;
        let ty = u16::from_ne_bytes([d[2], d[3]]) & 0x3fff;
        if len < 4 || len > d.len() {
            break;
        }
        out.push((ty, &d[4..len]));
        let adv = align4(len).min(d.len());
        d = &d[adv..];
    }
    out
}

fn get<'a>(a: &[(u16, &'a [u8])], ty: u16) -> Option<&'a [u8]> {
    a.iter().find(|(t, _)| *t == ty).map(|(_, d)| *d)
}

fn u32_of(d: &[u8]) -> Option<u32> {
    Some(u32::from_ne_bytes(d.get(..4)?.try_into().ok()?))
}

fn u16_of(d: &[u8]) -> Option<u16> {
    Some(u16::from_ne_bytes(d.get(..2)?.try_into().ok()?))
}

fn mac_of(d: &[u8]) -> Option<[u8; 6]> {
    d.get(..6)?.try_into().ok()
}

/// Netlink messages in one recv buffer: (type, seq, payload after the 16-byte header).
fn messages(mut d: &[u8]) -> impl Iterator<Item = (u16, u32, &[u8])> {
    std::iter::from_fn(move || {
        let len = u32_of(d)? as usize;
        if len < 16 || len > d.len() {
            return None;
        }
        let msg = (u16_of(&d[4..])?, u32_of(&d[8..])?, &d[16..len]);
        d = &d[align4(len).min(d.len())..];
        Some(msg)
    })
}

impl Sock {
    fn open() -> io::Result<Sock> {
        unsafe {
            let fd = libc::socket(
                libc::AF_NETLINK,
                libc::SOCK_RAW | libc::SOCK_CLOEXEC,
                NETLINK_GENERIC,
            );
            if fd < 0 {
                return Err(io::Error::last_os_error());
            }
            let mut addr: libc::sockaddr_nl = std::mem::zeroed();
            addr.nl_family = libc::AF_NETLINK as u16;
            if libc::bind(
                fd,
                &addr as *const _ as *const libc::sockaddr,
                std::mem::size_of::<libc::sockaddr_nl>() as u32,
            ) < 0
            {
                let e = io::Error::last_os_error();
                libc::close(fd);
                return Err(e);
            }
            Ok(Sock { fd, seq: 1 })
        }
    }

    fn set_timeout(&self, d: Duration) {
        let tv = libc::timeval {
            tv_sec: d.as_secs() as _,
            tv_usec: d.subsec_micros() as _,
        };
        unsafe {
            libc::setsockopt(
                self.fd,
                libc::SOL_SOCKET,
                libc::SO_RCVTIMEO,
                &tv as *const _ as *const libc::c_void,
                std::mem::size_of::<libc::timeval>() as u32,
            );
        }
    }

    fn join_group(&self, group: u32) -> io::Result<()> {
        let r = unsafe {
            libc::setsockopt(
                self.fd,
                SOL_NETLINK,
                NETLINK_ADD_MEMBERSHIP,
                &group as *const _ as *const libc::c_void,
                4,
            )
        };
        if r < 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    }

    fn send(&mut self, family: u16, flags: u16, cmd: u8, attr_buf: &[u8]) -> io::Result<u32> {
        self.seq += 1;
        let seq = self.seq;
        let len = 16 + 4 + attr_buf.len();
        let mut msg = Vec::with_capacity(len);
        msg.extend_from_slice(&(len as u32).to_ne_bytes());
        msg.extend_from_slice(&family.to_ne_bytes());
        msg.extend_from_slice(&(flags | NLM_F_REQUEST).to_ne_bytes());
        msg.extend_from_slice(&seq.to_ne_bytes());
        msg.extend_from_slice(&0u32.to_ne_bytes());
        msg.extend_from_slice(&[cmd, 1, 0, 0]);
        msg.extend_from_slice(attr_buf);
        let r = unsafe { libc::send(self.fd, msg.as_ptr() as *const libc::c_void, msg.len(), 0) };
        if r < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(seq)
    }

    fn recv_raw(&self, buf: &mut [u8]) -> io::Result<usize> {
        let r = unsafe { libc::recv(self.fd, buf.as_mut_ptr() as *mut libc::c_void, buf.len(), 0) };
        if r < 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(r as usize)
        }
    }

    /// Send a request and collect (cmd, attrs payload) of all replies.
    fn request(
        &mut self,
        family: u16,
        cmd: u8,
        dump: bool,
        attr_buf: &[u8],
    ) -> io::Result<Vec<(u8, Vec<u8>)>> {
        let flags = if dump { NLM_F_DUMP } else { NLM_F_ACK };
        let seq = self.send(family, flags, cmd, attr_buf)?;
        let mut out = Vec::new();
        let mut buf = vec![0u8; 256 * 1024];
        loop {
            let n = self.recv_raw(&mut buf)?;
            for (ty, mseq, payload) in messages(&buf[..n]) {
                if mseq != seq {
                    continue;
                }
                match ty {
                    NLMSG_DONE => return Ok(out),
                    NLMSG_ERROR => {
                        let err = u32_of(payload).unwrap_or(0) as i32;
                        if err == 0 {
                            return Ok(out);
                        }
                        return Err(io::Error::from_raw_os_error(-err));
                    }
                    _ => {
                        if payload.len() >= 4 {
                            out.push((payload[0], payload[4..].to_vec()));
                        }
                    }
                }
            }
        }
    }
}

struct Nl80211 {
    sock: Sock,
    family: u16,
    scan_group: Option<u32>,
}

impl Nl80211 {
    fn open() -> Result<Self, ScanError> {
        let mut sock = Sock::open().map_err(|e| ScanError::Os(format!("netlink socket: {e}")))?;
        sock.set_timeout(Duration::from_secs(5));
        let mut a = Vec::new();
        put_attr(&mut a, CTRL_ATTR_FAMILY_NAME, b"nl80211\0");
        let replies = sock
            .request(GENL_ID_CTRL, CTRL_CMD_GETFAMILY, false, &a)
            .map_err(|e| {
                ScanError::Os(format!("nl80211 not available (is cfg80211 loaded?): {e}"))
            })?;
        let (_, payload) = replies
            .first()
            .ok_or_else(|| ScanError::Os("nl80211 family not found".into()))?;
        let at = attrs(payload);
        let family = get(&at, CTRL_ATTR_FAMILY_ID)
            .and_then(u16_of)
            .ok_or_else(|| ScanError::Os("nl80211 family id missing".into()))?;
        let mut scan_group = None;
        if let Some(groups) = get(&at, CTRL_ATTR_MCAST_GROUPS) {
            for (_, g) in attrs(groups) {
                let ga = attrs(g);
                let name = get(&ga, CTRL_ATTR_MCAST_GRP_NAME).unwrap_or(&[]);
                if name.starts_with(b"scan") {
                    scan_group = get(&ga, CTRL_ATTR_MCAST_GRP_ID).and_then(u32_of);
                }
            }
        }
        Ok(Nl80211 {
            sock,
            family,
            scan_group,
        })
    }

    fn interfaces(&mut self) -> Result<Vec<IfaceInfo>, ScanError> {
        let replies = self
            .sock
            .request(self.family, NL80211_CMD_GET_INTERFACE, true, &[])
            .map_err(|e| ScanError::Os(format!("GET_INTERFACE: {e}")))?;
        let mut out = Vec::new();
        for (_, p) in replies {
            let a = attrs(&p);
            let (Some(idx), Some(name)) = (
                get(&a, NL80211_ATTR_IFINDEX).and_then(u32_of),
                get(&a, NL80211_ATTR_IFNAME),
            ) else {
                continue;
            };
            let name = String::from_utf8_lossy(name)
                .trim_end_matches('\0')
                .to_string();
            out.push(IfaceInfo {
                index: idx,
                name,
                iftype: get(&a, NL80211_ATTR_IFTYPE).and_then(u32_of).unwrap_or(0),
                mac: get(&a, NL80211_ATTR_MAC).and_then(mac_of),
            });
        }
        Ok(out)
    }

    fn ifindex_attr(ifindex: u32) -> Vec<u8> {
        let mut a = Vec::new();
        put_attr(&mut a, NL80211_ATTR_IFINDEX, &ifindex.to_ne_bytes());
        a
    }

    /// (wildcard SSID, COLOCATED_6GHZ, dwell) per attempt, dropping what older kernels /
    /// drivers reject one step at a time. `trigger` returns the index that was accepted.
    const TRIGGER_STAGES: [(bool, bool, bool); 4] = [
        (true, true, true),
        (true, true, false),   // no SET_SCAN_DWELL (many FullMAC drivers)
        (true, false, false),  // kernel < 5.10: no COLOCATED_6GHZ
        (false, false, false), // max_scan_ssids == 0: passive only
    ];

    fn trigger_attrs(ifindex: u32, (ssid, colocated, dwell): (bool, bool, bool)) -> Vec<u8> {
        let mut a = Self::ifindex_attr(ifindex);
        if ssid {
            // One wildcard SSID = active scan (probe requests). Without it every channel is passive.
            let mut ssids = Vec::new();
            put_attr(&mut ssids, 1, &[]);
            put_attr(&mut a, NL80211_ATTR_SCAN_SSIDS, &ssids);
        }
        if colocated {
            // 6 GHz: only PSC channels + APs advertised in 2.4/5 GHz RNR, like `iw scan` does
            // (rtw89: 8.0 s -> 6.0 s per scan, same 6 GHz results)
            put_attr(
                &mut a,
                NL80211_ATTR_SCAN_FLAGS,
                &NL80211_SCAN_FLAG_COLOCATED_6GHZ.to_ne_bytes(),
            );
        }
        if dwell {
            // Driver-default dwell can be shorter than one beacon interval (100 TU), so 6 GHz
            // (passive / NO-IR) is often missed (rtw89: 6 GHz in 0 of 6 scans; with 110 TU, 6 of 6).
            put_attr(
                &mut a,
                NL80211_ATTR_MEASUREMENT_DURATION,
                &SCAN_DWELL_TU.to_ne_bytes(),
            );
            put_attr(&mut a, NL80211_ATTR_MEASUREMENT_DURATION_MANDATORY, &[]);
        }
        a
    }

    fn trigger(&mut self, ifindex: u32) -> io::Result<usize> {
        let last = Self::TRIGGER_STAGES.len() - 1;
        for (i, stage) in Self::TRIGGER_STAGES.into_iter().enumerate() {
            let r = self.sock.request(
                self.family,
                NL80211_CMD_TRIGGER_SCAN,
                false,
                &Self::trigger_attrs(ifindex, stage),
            );
            match r {
                Err(e)
                    if i < last
                        && matches!(
                            e.raw_os_error(),
                            Some(libc::EOPNOTSUPP) | Some(libc::EINVAL)
                        ) => {}
                r => return r.map(|_| i),
            }
        }
        unreachable!()
    }

    fn survey(&mut self, ifindex: u32) -> HashMap<u32, i32> {
        let mut m = HashMap::new();
        if let Ok(replies) = self.sock.request(
            self.family,
            NL80211_CMD_GET_SURVEY,
            true,
            &Self::ifindex_attr(ifindex),
        ) {
            for (_, p) in replies {
                let a = attrs(&p);
                if let Some(info) = get(&a, NL80211_ATTR_SURVEY_INFO) {
                    let i = attrs(info);
                    if let (Some(f), Some(n)) = (
                        get(&i, NL80211_SURVEY_INFO_FREQUENCY).and_then(u32_of),
                        get(&i, NL80211_SURVEY_INFO_NOISE),
                    ) {
                        if let Some(&b) = n.first() {
                            m.insert(f, b as i8 as i32);
                        }
                    }
                }
            }
        }
        m
    }

    fn dump(&mut self, ifindex: u32) -> Result<Vec<RawBss>, ScanError> {
        let replies = self
            .sock
            .request(
                self.family,
                NL80211_CMD_GET_SCAN,
                true,
                &Self::ifindex_attr(ifindex),
            )
            .map_err(|e| ScanError::Os(format!("GET_SCAN: {e}")))?;
        let noise = self.survey(ifindex);
        let mut out = Vec::new();
        for (_, p) in replies {
            let a = attrs(&p);
            let Some(bss) = get(&a, NL80211_ATTR_BSS) else {
                continue;
            };
            let b = attrs(bss);
            let Some(bssid) = get(&b, NL80211_BSS_BSSID).and_then(mac_of) else {
                continue;
            };
            let freq = get(&b, NL80211_BSS_FREQUENCY).and_then(u32_of).unwrap_or(0);
            let rssi = if let Some(mbm) = get(&b, NL80211_BSS_SIGNAL_MBM).and_then(u32_of) {
                (mbm as i32) / 100
            } else if let Some(u) = get(&b, NL80211_BSS_SIGNAL_UNSPEC).and_then(|d| d.first()) {
                // 0..100 quality → rough dBm
                *u as i32 / 2 - 100
            } else {
                -100
            };
            let ies = get(&b, NL80211_BSS_INFORMATION_ELEMENTS)
                .filter(|d| !d.is_empty())
                .or_else(|| get(&b, NL80211_BSS_BEACON_IES))
                .unwrap_or(&[])
                .to_vec();
            out.push(RawBss {
                bssid,
                ssid: None,
                freq_mhz: freq,
                rssi_dbm: rssi,
                noise_dbm: noise.get(&freq).copied(),
                beacon_interval_tu: get(&b, NL80211_BSS_BEACON_INTERVAL).and_then(u16_of),
                capability: get(&b, NL80211_BSS_CAPABILITY).and_then(u16_of),
                ies,
                age_ms: get(&b, NL80211_BSS_SEEN_MS_AGO).and_then(u32_of),
                connected: get(&b, NL80211_BSS_STATUS).and_then(u32_of) == Some(1),
                os_channel_width_mhz: None,
                os_country: None,
            });
        }
        Ok(out)
    }

    /// The AP we're associated with (a station interface has exactly one station entry).
    fn station(&mut self, ifindex: u32) -> Result<Option<LinkInfo>, ScanError> {
        let replies = self
            .sock
            .request(
                self.family,
                NL80211_CMD_GET_STATION,
                true,
                &Self::ifindex_attr(ifindex),
            )
            .map_err(|e| ScanError::Os(format!("GET_STATION: {e}")))?;
        Ok(replies.iter().find_map(|(_, p)| {
            let a = attrs(p);
            let mac = get(&a, NL80211_ATTR_MAC).and_then(mac_of)?;
            let info = attrs(get(&a, NL80211_ATTR_STA_INFO)?);
            let (tx_mbps, mcs, nss) = get(&info, NL80211_STA_INFO_TX_BITRATE)
                .map(parse_rate)
                .unwrap_or_default();
            let (rx_mbps, ..) = get(&info, NL80211_STA_INFO_RX_BITRATE)
                .map(parse_rate)
                .unwrap_or_default();
            Some(LinkInfo {
                bssid: wifi_core::fmt_mac(&mac),
                ssid: None,
                rssi_dbm: get(&info, NL80211_STA_INFO_SIGNAL)
                    .and_then(|d| d.first())
                    .map(|&b| b as i8 as i32)
                    .filter(|&r| r < 0),
                tx_mbps,
                rx_mbps,
                mcs,
                nss,
            })
        }))
    }
}

/// Nested NL80211_RATE_INFO_* → (Mbps, MCS, NSS). HT MCS 0–31 folds the stream count into the index.
fn parse_rate(d: &[u8]) -> (Option<f64>, Option<u8>, Option<u8>) {
    let a = attrs(d);
    let u8_at = |t| get(&a, t).and_then(|d| d.first()).copied();
    let rate = get(&a, NL80211_RATE_INFO_BITRATE32)
        .and_then(u32_of)
        .or_else(|| {
            get(&a, NL80211_RATE_INFO_BITRATE)
                .and_then(u16_of)
                .map(u32::from)
        })
        .filter(|&r| r > 0)
        .map(|r| r as f64 / 10.0);
    let (mcs, nss) = [
        (NL80211_RATE_INFO_EHT_MCS, NL80211_RATE_INFO_EHT_NSS),
        (NL80211_RATE_INFO_HE_MCS, NL80211_RATE_INFO_HE_NSS),
        (NL80211_RATE_INFO_VHT_MCS, NL80211_RATE_INFO_VHT_NSS),
    ]
    .into_iter()
    .find_map(|(m, n)| Some((Some(u8_at(m)?), u8_at(n))))
    .or_else(|| u8_at(NL80211_RATE_INFO_MCS).map(|m| (Some(m % 8), Some(m / 8 + 1))))
    .unwrap_or_default();
    (rate, mcs, nss)
}

/// How long a scan may take. Below the 15 s after which clients of a probe give up.
const SCAN_TIMEOUT: Duration = Duration::from_secs(13);
/// The kernel drops BSSs it hasn't heard for this long.
const EXPIRE: Duration = Duration::from_secs(30);

/// Scan events since the first scan of this process. A scan can fail without an error: the driver aborts it, or one
/// hangs and every trigger returns EBUSY. Then the list only ages until it is empty, as if all APs were gone.
struct ScanLog {
    sock: Sock,
    /// ifindex → when the first scan was requested of which no results have come yet
    waiting: HashMap<u32, Instant>,
}
static SCAN_LOG: Mutex<Option<ScanLog>> = Mutex::new(None);

impl ScanLog {
    fn subscribe(group: Option<u32>) -> Option<Sock> {
        let sock = Sock::open().ok()?;
        sock.join_group(group?).ok()?;
        Some(sock)
    }

    /// Take in the events that have come. With a `wait`, until a scan on `ifindex` ends; returns the command that said so.
    fn read(&mut self, ifindex: u32, wait: Duration) -> Option<u8> {
        let start = Instant::now();
        let mut buf = vec![0u8; 64 * 1024];
        self.sock
            .set_timeout(wait.clamp(Duration::from_millis(1), Duration::from_millis(500)));
        loop {
            let n = match self.sock.recv_raw(&mut buf) {
                Ok(n) => n,
                // other programs' scans filled the queue while nobody read it: what it holds is still to come
                Err(e) if matches!(e.raw_os_error(), Some(libc::ENOBUFS | libc::EINTR)) => continue,
                Err(_) if start.elapsed() >= wait => return None,
                Err(_) => continue,
            };
            let mut ended = None;
            for (_, _, payload) in messages(&buf[..n]) {
                // genetlink header: cmd, version, reserved(2)
                let Some((&cmd, rest)) = payload.split_first() else {
                    continue;
                };
                let a = attrs(rest.get(3..).unwrap_or(&[]));
                let Some(idx) = get(&a, NL80211_ATTR_IFINDEX).and_then(u32_of) else {
                    continue;
                };
                if cmd == NL80211_CMD_NEW_SCAN_RESULTS {
                    self.waiting.remove(&idx);
                }
                if idx == ifindex
                    && (cmd == NL80211_CMD_NEW_SCAN_RESULTS || cmd == NL80211_CMD_SCAN_ABORTED)
                {
                    ended = Some(cmd);
                }
            }
            if !wait.is_zero() && (ended.is_some() || start.elapsed() >= wait) {
                return ended;
            }
        }
    }
}

pub fn interfaces() -> Result<Vec<Interface>, ScanError> {
    let mut nl = Nl80211::open()?;
    Ok(nl
        .interfaces()?
        .into_iter()
        .map(|i| Interface {
            id: i.name.clone(),
            description: format!(
                "ifindex {}{}",
                i.index,
                if i.iftype == NL80211_IFTYPE_STATION {
                    ", station"
                } else {
                    ""
                }
            ),
            name: i.name,
            mac: i.mac.map(|m| wifi_core::fmt_mac(&m)),
        })
        .collect())
}

/// Interface by name; the first station interface when `name` is `None`.
fn pick(nl: &mut Nl80211, name: Option<&str>) -> Result<IfaceInfo, ScanError> {
    let ifs = nl.interfaces()?;
    match name {
        Some(name) => ifs.iter().find(|i| i.name == name),
        None => ifs
            .iter()
            .find(|i| i.iftype == NL80211_IFTYPE_STATION)
            .or(ifs.first()),
    }
    .cloned()
    .ok_or(ScanError::NoInterface)
}

pub fn link(interface: Option<&str>) -> Result<Option<LinkInfo>, ScanError> {
    let mut nl = Nl80211::open()?;
    let iface = pick(&mut nl, interface)?;
    // ssid stays None: it is only in the BSS table, too heavy to dump every second
    nl.station(iface.index)
}

pub fn scan(opts: &ScanOptions) -> Result<ScanOutput, ScanError> {
    let mut nl = Nl80211::open()?;
    let IfaceInfo {
        index: ifindex,
        name: ifname,
        ..
    } = pick(&mut nl, opts.interface.as_deref())?;
    let mut warnings = Vec::new();

    if opts.trigger {
        // Subscribe before triggering so we don't miss the completion event.
        let mut log = SCAN_LOG.lock().unwrap_or_else(|e| e.into_inner());
        if log.is_none() {
            *log = ScanLog::subscribe(nl.scan_group).map(|sock| ScanLog {
                sock,
                waiting: HashMap::new(),
            });
        }
        if let Some(log) = log.as_mut() {
            log.read(ifindex, Duration::ZERO);
            log.waiting.entry(ifindex).or_insert_with(Instant::now);
        }
        let mut triggered = true;
        match nl.trigger(ifindex) {
            // stage 1 (no dwell setting) is common and usually harmless, so stay quiet about it
            Ok(stage) if stage >= 2 => warnings
                .push("Driver/kernel rejected 6 GHz scan options; 6 GHz BSSs may be missed".into()),
            Ok(_) => {}
            Err(e) if e.raw_os_error() == Some(libc::EBUSY) => {}
            Err(e) if matches!(e.raw_os_error(), Some(libc::EPERM) | Some(libc::EACCES)) => {
                // Unprivileged: ask NetworkManager (polkit allows this for local users)
                let ok = std::process::Command::new("nmcli")
                    .args(["device", "wifi", "rescan", "ifname", &ifname])
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false);
                if !ok {
                    triggered = false;
                    warnings.push(
                        "Scan trigger needs CAP_NET_ADMIN (run with sudo or `setcap cap_net_admin+ep`); showing cached results".into(),
                    );
                }
            }
            Err(e) => {
                triggered = false;
                warnings.push(format!("TRIGGER_SCAN failed: {e}"));
            }
        }
        if let Some(log) = log.as_mut().filter(|_| triggered) {
            let mut lost = false;
            if opts.wait {
                match log.read(ifindex, SCAN_TIMEOUT) {
                    None => {
                        lost = true;
                        warnings.push(format!(
                            "scan did not complete within {} s",
                            SCAN_TIMEOUT.as_secs()
                        ));
                    }
                    Some(NL80211_CMD_SCAN_ABORTED) => {
                        warnings.push("scan was aborted; showing cached results".into())
                    }
                    Some(_) => {}
                }
            } else {
                let since = log.waiting[&ifindex].elapsed();
                if since > EXPIRE {
                    lost = true;
                    warnings.push(format!(
                        "no scan has completed for {} s; showing cached results",
                        since.as_secs()
                    ));
                }
            }
            // a driver reload ends the subscription without an error
            if lost {
                if let Some(sock) = ScanLog::subscribe(nl.scan_group) {
                    log.sock = sock;
                }
            }
        } else if triggered && opts.wait {
            std::thread::sleep(Duration::from_secs(4));
        }
    }
    let bss = nl.dump(ifindex)?;
    Ok(ScanOutput {
        interface: ifname,
        bss,
        warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::fd::IntoRawFd;
    use std::os::unix::net::UnixDatagram;
    #[test]
    fn attr_roundtrip() {
        let mut b = Vec::new();
        put_attr(&mut b, 3, &7u32.to_ne_bytes());
        put_attr(&mut b, 4, b"wlan0\0");
        let a = attrs(&b);
        assert_eq!(a.len(), 2);
        assert_eq!(u32_of(get(&a, 3).unwrap()), Some(7));
        assert_eq!(get(&a, 4).unwrap(), b"wlan0\0");
    }

    #[test]
    fn netlink_messages() {
        let msg = |ty: u16, seq: u32, body: &[u8]| {
            let mut m = ((16 + body.len()) as u32).to_ne_bytes().to_vec();
            m.extend_from_slice(&ty.to_ne_bytes());
            m.extend_from_slice(&[0, 0]);
            m.extend_from_slice(&seq.to_ne_bytes());
            m.extend_from_slice(&[0; 4]);
            m.extend_from_slice(body);
            m.resize(align4(m.len()), 0);
            m
        };
        let buf = [msg(30, 7, &[1, 2, 3]), msg(NLMSG_DONE, 8, &[])].concat();
        let v: Vec<_> = messages(&buf).collect();
        assert_eq!(v, vec![(30, 7, &[1u8, 2, 3][..]), (NLMSG_DONE, 8, &[][..])]);
        // a length past the end stops the walk
        assert_eq!(messages(&buf[..18]).count(), 0);
    }

    #[test]
    fn trigger_attrs_full() {
        let b = Nl80211::trigger_attrs(3, Nl80211::TRIGGER_STAGES[0]);
        let a = attrs(&b);
        assert_eq!(u32_of(get(&a, NL80211_ATTR_IFINDEX).unwrap()), Some(3));
        let ssids = attrs(get(&a, NL80211_ATTR_SCAN_SSIDS).unwrap());
        assert_eq!(ssids, vec![(1, &[][..])]);
        assert_eq!(
            u32_of(get(&a, NL80211_ATTR_SCAN_FLAGS).unwrap()),
            Some(1 << 14)
        );
        assert_eq!(
            u16_of(get(&a, NL80211_ATTR_MEASUREMENT_DURATION).unwrap()),
            Some(110)
        );
        assert!(get(&a, NL80211_ATTR_MEASUREMENT_DURATION_MANDATORY).is_some());
        let bare = Nl80211::trigger_attrs(3, *Nl80211::TRIGGER_STAGES.last().unwrap());
        assert_eq!(attrs(&bare).len(), 1);
    }

    #[test]
    fn rate_info() {
        let mut he = Vec::new();
        put_attr(
            &mut he,
            NL80211_RATE_INFO_BITRATE32,
            &12010u32.to_ne_bytes(),
        );
        put_attr(&mut he, NL80211_RATE_INFO_HE_MCS, &[11]);
        put_attr(&mut he, NL80211_RATE_INFO_HE_NSS, &[2]);
        assert_eq!(parse_rate(&he), (Some(1201.0), Some(11), Some(2)));
        let mut ht = Vec::new();
        put_attr(&mut ht, NL80211_RATE_INFO_BITRATE, &1300u16.to_ne_bytes());
        put_attr(&mut ht, NL80211_RATE_INFO_MCS, &[15]);
        assert_eq!(parse_rate(&ht), (Some(130.0), Some(7), Some(2)));
        assert_eq!(parse_rate(&[]), (None, None, None));
    }

    fn event(cmd: u8, ifindex: u32) -> Vec<u8> {
        let mut body = vec![cmd, 1, 0, 0];
        put_attr(&mut body, NL80211_ATTR_IFINDEX, &ifindex.to_ne_bytes());
        let mut msg = (16 + body.len() as u32).to_ne_bytes().to_vec();
        msg.extend([0; 12]);
        msg.extend(body);
        msg
    }

    #[test]
    fn scan_log() {
        let (kernel, ours) = UnixDatagram::pair().unwrap();
        let fd = ours.into_raw_fd();
        let mut log = ScanLog {
            sock: Sock { fd, seq: 0 },
            waiting: HashMap::from([(3, Instant::now()), (4, Instant::now())]),
        };
        let send = |cmd, idx| kernel.send(&event(cmd, idx)).unwrap();
        let waiting = |log: &ScanLog| [3, 4].map(|i| log.waiting.contains_key(&i));

        // nothing queued: returns at once
        let t = Instant::now();
        assert_eq!(log.read(3, Duration::ZERO), None);
        assert!(t.elapsed() < Duration::from_millis(200));
        // an aborted scan brings no results; a finished one counts for its own interface only
        send(NL80211_CMD_SCAN_ABORTED, 3);
        send(NL80211_CMD_NEW_SCAN_RESULTS, 4);
        log.read(3, Duration::ZERO);
        assert_eq!(waiting(&log), [true, false]);
        send(NL80211_CMD_NEW_SCAN_RESULTS, 3);
        log.read(3, Duration::ZERO);
        assert_eq!(waiting(&log), [false, false]);

        // waiting: until our interface's scan ends, one way or the other, or the time is up
        let long = Duration::from_secs(5);
        send(NL80211_CMD_NEW_SCAN_RESULTS, 4);
        send(NL80211_CMD_SCAN_ABORTED, 3);
        send(NL80211_CMD_NEW_SCAN_RESULTS, 3);
        assert_eq!(log.read(3, long), Some(NL80211_CMD_SCAN_ABORTED));
        assert_eq!(log.read(3, long), Some(NL80211_CMD_NEW_SCAN_RESULTS));
        send(NL80211_CMD_NEW_SCAN_RESULTS, 4);
        assert_eq!(log.read(3, Duration::from_millis(50)), None);
        assert!(t.elapsed() < Duration::from_secs(2));
    }
}
