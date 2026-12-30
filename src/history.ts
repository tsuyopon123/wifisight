// Timeline: what is recorded, and the problems found in it (pure, no DOM).
// Self-check: node src/history.check.ts
import { tl, type Key } from "./i18n.ts";
import type { ApEvent, LinkEvent } from "./types";

/** One line of the recording. `t` = when it began. */
export type Rec =
  | { k: "check"; t: number; target: string; ms: number | null; scan?: true; err?: true } // see CheckSample
  | { k: "link"; t: number; rssi: number | null; tx: number | null; ap: string | null } // weakest in LINK_MS; ap null = not connected
  | { k: "roam"; t: number; e: LinkEvent; from: string; to: string } // from / to: names as known at the time
  | { k: "ap"; t: number; e: ApEvent }
  | { k: "source"; t: number; name: string }; // the radio or probe changed: before and after don't compare

export type Kind<K extends Rec["k"]> = Extract<Rec, { k: K }>;

/** How often the signal is recorded. */
export const LINK_MS = 5000;
/** Nothing recorded for this long: the app was closed, or the computer asleep. */
export const GAP_MS = 60000;

/** The recorded lines, oldest first. A line cut off by a crash is left out. */
export function parseHistory(text: string): Rec[] {
  const out: Rec[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      const r = JSON.parse(line);
      if (typeof r?.t === "number" && typeof r.k === "string") out.push(r);
    } catch {
      /* cut off */
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Put a record in its place: changes are certain only a while after they began, and a check that times out ends late. */
export function insert(recs: Rec[], r: Rec) {
  let i = recs.length;
  while (i && recs[i - 1].t > r.t) i--;
  recs.splice(i, 0, r);
}

/** Index of the first record at or after `t`. */
export function indexAt(recs: Rec[], t: number): number {
  let lo = 0, hi = recs.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (recs[m].t < t) lo = m + 1;
    else hi = m;
  }
  return lo;
}

export const isGateway = (target: string) => /^ping[46] gateway$/.test(target);

export type Side = "Wi-Fi" | "Wi-Fi or LAN" | "LAN" | "Upstream" | "Target" | "Unclear";

export interface Problem {
  from: number;
  to: number;
  targets: { name: string; lost: number; slow: number }[];
  side: Side;
  why: string; // in the UI language
}

/** One lost ping is no problem. While the radio scans even two aren't. */
const RUN = 2;
const RUN_SCANNING = 3;
/** Slow = above this, and above so many times what is usual for the target. */
const SLOW_MS = 200;
const SLOW_TIMES = 5;
/** A target counts only once it has answered so often: IPv6 ones never do on an IPv4-only network. */
const WORKED = 3;
/** Runs this close together are one problem. */
const JOIN_MS = 15000;
/** The signal and roams from this long before a problem count as its signs. */
const BEFORE_MS = 10000;
const WEAK_DBM = -75;
const DROP_DB = 12;

const quantile = (v: number[], q: number) => [...v].sort((a, b) => a - b)[Math.floor((v.length - 1) * q)];

interface Run {
  target: string;
  from: number;
  to: number;
  lost: number;
  slow: number;
}

function runs(checks: Kind<"check">[], sources: number[]): Run[] {
  const ok = checks.filter((c) => c.ms != null).map((c) => c.ms!);
  if (ok.length < WORKED) return [];
  const limit = Math.max(SLOW_MS, SLOW_TIMES * quantile(ok, 0.25)); // the low quarter: still the usual when much of the range is slow
  const out: Run[] = [];
  let run: Run | null = null;
  let calm = 0;
  let worked = 0;
  let last = -Infinity;
  let src = 0;
  const end = () => {
    if (run && (calm >= RUN || run.lost + run.slow >= RUN_SCANNING)) out.push(run);
    run = null;
    calm = 0;
  };
  for (const c of checks) {
    if (c.err) continue;
    if (src < sources.length && sources[src] <= c.t) {
      while (src < sources.length && sources[src] <= c.t) src++;
      end();
      worked = 0;
    }
    if (c.t - last > GAP_MS) end();
    last = c.t;
    const slow = c.ms != null && !c.scan && c.ms > limit;
    if (c.ms != null && !slow) {
      end();
      worked++;
      continue;
    }
    if (worked < WORKED) continue;
    run ??= { target: c.target, from: c.t, to: c.t, lost: 0, slow: 0 };
    run.to = c.t;
    if (slow) run.slow++;
    else run.lost++;
    if (!c.scan) calm++;
  }
  end();
  return out;
}

/** Times when checks failed or were slow, oldest first, each with where to look first. */
export function problems(recs: Rec[]): Problem[] {
  const byTarget = new Map<string, Kind<"check">[]>();
  const links: Kind<"link">[] = [];
  const roams: Kind<"roam">[] = [];
  const sources: number[] = [];
  for (const r of recs) {
    if (r.k === "check") {
      const l = byTarget.get(r.target);
      if (l) l.push(r);
      else byTarget.set(r.target, [r]);
    } else if (r.k === "link") links.push(r);
    else if (r.k === "roam") roams.push(r);
    else if (r.k === "source") sources.push(r.t);
  }
  const all = [...byTarget.values()].flatMap((c) => runs(c, sources)).sort((a, b) => a.from - b.from);
  const groups: Run[][] = [];
  let until = -Infinity;
  for (const r of all) {
    if (r.from <= until + JOIN_MS) groups[groups.length - 1].push(r);
    else groups.push([r]);
    until = Math.max(r.from <= until + JOIN_MS ? until : -Infinity, r.to);
  }
  return groups.map((g) => {
    const from = g[0].from;
    const to = Math.max(...g.map((r) => r.to));
    const targets = new Map<string, Problem["targets"][0]>();
    for (const r of g) {
      const t = targets.get(r.target) ?? { name: r.target, lost: 0, slow: 0 };
      targets.set(r.target, { name: r.target, lost: t.lost + r.lost, slow: t.slow + r.slow });
    }
    /** Targets that answered throughout. */
    const fine = [...byTarget].filter(([name, c]) => !targets.has(name) && c.some((s) => s.t >= from && s.t <= to + JOIN_MS && s.ms != null)).map(([name]) => name);
    return { from, to, targets: [...targets.values()], ...judge([...targets.keys()], fine, from, to, links, roams) };
  });
}

function judge(bad: string[], fine: string[], from: number, to: number, links: Kind<"link">[], roams: Kind<"roam">[]): { side: Side; why: string } {
  const signs: string[] = [];
  const near = roams.filter((r) => r.t >= from - BEFORE_MS && r.t <= to);
  if (near.some((r) => !r.e.to)) signs.push(tl("disconnected"));
  if (near.some((r) => r.e.from && r.e.to)) signs.push(tl("roamed"));
  const now = links.filter((l) => l.t >= from - BEFORE_MS && l.t <= to);
  const during = now.filter((l) => l.rssi != null).map((l) => l.rssi!);
  const before = links.filter((l) => l.t >= from - 300000 && l.t < from - BEFORE_MS && l.rssi != null).map((l) => l.rssi!);
  const low = Math.min(...during);
  const usual = before.length ? quantile(before, 0.5) : null;
  if (during.length && usual != null && usual - low >= DROP_DB) signs.push(tl("signal {a} → {b} dBm", { a: usual, b: low }));
  else if (during.length && low < WEAK_DBM) signs.push(tl("weak signal, {n} dBm", { n: low }));

  const say = (side: Side, ...why: Key[]) => ({ side, why: [...why.map((k) => tl(k)), ...signs].join(" · ") });
  if (fine.some(isGateway)) return fine.some((t) => !isGateway(t)) ? say("Target", "others are fine") : say("Upstream", "gateway is fine");
  if (bad.some(isGateway)) {
    // some routers answer pings only when they have nothing else to do
    if (fine.length) return say("Target", "beyond the gateway is fine");
    if (signs.length) return say("Wi-Fi", "gateway too");
    if (now.length && now.every((l) => !l.ap)) return say("LAN", "gateway too", "not on Wi-Fi");
    return say("Wi-Fi or LAN", "gateway too", during.length ? "signal steady" : "signal unknown");
  }
  if (fine.length) return say("Target", "others are fine");
  return signs.length ? say("Wi-Fi") : say("Unclear", "gateway not checked");
}

/** `q` = util.csvCell (see link.ts). */
export function historyCsv(recs: Rec[], q: (v: unknown) => string): string {
  const row = (r: Rec): unknown[] => {
    switch (r.k) {
      case "check":
        return [r.target, r.err ? "error" : r.ms == null ? "no answer" : "ok", r.ms];
      case "link":
        return [r.ap ?? "", r.ap ? "connected" : "not connected", null, r.rssi, r.tx];
      case "roam":
        return [r.to || r.from, !r.e.from ? "connect" : !r.e.to ? "disconnect" : `roam from ${r.from}`, null, r.e.rssiAfter, r.e.txAfter];
      case "ap":
        return [[r.e.info.apName, r.e.info.ssid, r.e.info.bssid].filter(Boolean).join(" "), r.e.kind + (r.e.to ? `: ${r.e.from} → ${r.e.to}` : ""), null, r.e.info.rssiDbm];
      case "source":
        return [r.name, "measuring from"];
    }
  };
  const lines = recs.map((r) => {
    const c = [new Date(r.t).toISOString(), r.k, ...row(r)];
    while (c.length < 7) c.push(null);
    return c.map(q).join(",");
  });
  return ["time,kind,what,result,latency_ms,rssi_dbm,tx_mbps", ...lines].join("\n") + "\n";
}
