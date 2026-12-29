// AP change log: APs that appear, disappear or change SSID / channel / width / security (pure, no DOM).
// Self-check: node src/changes.check.ts
import type { ApEvent, BssInfo } from "./types";

// ponytail: fixed limits for a radio that stays put; make them settings if venues need other ones.
/** Average level (dBm) from which a BSS is worth reporting: weaker ones come and go by themselves. */
const STRONG_DBM = -75;
/**
 * Snapshots are pooled into steps of at least this long, one full pass over the channels. In Realtime the app
 * re-reads the OS's list several times a second, so counting snapshots would count one beacon many times.
 */
const STEP_MS = 8000;
/** Both must pass before a BSS counts as lost. */
const QUIET_MS = 60000;
const QUIET_STEPS = 5;
/**
 * Both must pass from the start before one not heard so far counts as new, or the SSID of a hidden one as news: some
 * that were there all along take over a minute.
 * ponytail: one heard in that time is never new, even if it only passed by and is put up for good hours later.
 */
const START_MS = 180000;
const START_STEPS = 10;
/**
 * A BSS that some steps miss gets longer: until so many misses in a row have less than this chance.
 * Seen on a real radio: an AP at −37 dBm, always on, but heard in a third of the scans.
 */
const LOST_CHANCE = 1e-6;
/**
 * ...but no longer than one heard in every 3rd step (34 steps), which is also assumed of a new one.
 * ponytail: shorter outages of an AP that is often missed go unlogged, and so does its move to a channel where it is
 * hardly heard; both look the same as the misses.
 */
const RAREST = 3;
/** A change has to hold this long: Linux can list an AP on its old channel for 30 s after it moved. */
const HOLD_MS = 35000;
/**
 * A BSS has to be heard this long before it counts as there, so that a passing phone doesn't. Windows gives no ages
 * and keeps listing what it heard once; how long isn't documented, so raise this if phones show up there.
 */
const ARRIVE_MS = 90000;
/** No scan for this long (sleep, a lost probe): the radio may be elsewhere now, so start over. */
const GAP_MS = 120000;

const KINDS = ["ssid", "channel", "width", "security"] as const;
type Kind = (typeof KINDS)[number];

/** What is compared, as text; "" = this reading doesn't tell (hidden SSID; width and security are guesses without IEs). */
const stateOf = (b: BssInfo): Record<Kind, string> => ({
  ssid: b.ssid,
  channel: `${b.band} GHz ch ${b.channel}`,
  width: b.ies.length ? `${b.widthMhz} MHz` : "",
  security: b.ies.length ? b.security.label : "",
});

interface Entry {
  info: BssInfo; // the latest reading, completed from earlier ones
  base: BssInfo; // the same before the changes now pending
  known: Record<Kind, string>; // confirmed state
  next: Partial<Record<Kind, { to: string; t: number }>>; // a different one, since when
  level: number; // running average of the RSSI
  rate: number; // running share of steps that heard it, 0..1
  there: boolean; // established: heard steadily for a while, so its absence means something
  first: number; // heard steadily since (this time round)
  seen: number;
  missed: number; // steps in a row without it
  every: number; // it is heard in every so many steps, on average (absences left out)
  hits: number; // steps that average is made of
  arrival?: "new" | "back"; // to report once it is established
  shy: boolean; // ...and strong: it wasn't reported as lost, or never seen before
  gone?: number; // when it was last heard before it went away
}

export interface Watcher {
  since: number; // first step
  step: number; // last step
  steps: number;
  last: number; // last snapshot
  pool: Map<string, BssInfo>; // heard since the last step
  bss: Map<string, Entry>;
}

export const newWatcher = (): Watcher => ({ since: 0, step: 0, steps: 0, last: -Infinity, pool: new Map(), bss: new Map() });

/** Snapshots are coming in, so an empty log means that nothing changed. */
export const recording = (w: Watcher, now: number) => w.steps > 0 && now - w.last <= GAP_MS;

/** `b`, with what this reading didn't carry filled in from an earlier one. */
function fill(old: BssInfo | undefined, b: BssInfo): BssInfo {
  if (!old) return b;
  return {
    ...b,
    ...(old.ies.length && !b.ies.length ? { ies: old.ies, widthMhz: old.widthMhz, security: old.security } : {}),
    ...(b.ssid ? {} : { ssid: old.ssid, hidden: old.hidden }),
    apName: b.apName ?? old.apName,
  };
}

const strip = (b: BssInfo): BssInfo => ({ ...b, ies: [], vendorIes: [] });

/** Does an event concern a BSS that passes `watched`, before or after the change? */
export const concerns = (e: ApEvent, watched: (b: BssInfo) => boolean) => watched(e.info) || (!!e.was && watched(e.was));

/**
 * Feed one snapshot taken at `t`, unless errors.isStale; returns what is now certain to have changed.
 * An event carries the time it began, which is before `t`.
 */
export function detect(w: Watcher, snapshot: BssInfo[], t: number): ApEvent[] {
  if (w.steps && Math.abs(t - w.last) > GAP_MS) Object.assign(w, newWatcher());
  w.last = t = Math.max(t, w.last); // a clock that was set back a little
  // the OS keeps listing what it heard a while ago: only count what was heard since the last step
  const heard = snapshot.filter((b) => !w.steps || b.ageMs == null || t - b.ageMs > w.step);
  for (const b of heard) w.pool.set(b.bssid, fill(w.pool.get(b.bssid), b));
  if (w.steps && t - w.step < STEP_MS) return [];

  const pool = w.pool;
  w.pool = new Map();
  w.step = t;
  if (!w.steps++) w.since = t;
  const settled = w.steps > START_STEPS && t - w.since >= START_MS;
  const out: ApEvent[] = [];
  const log = (t: number, info: BssInfo, e: Pick<ApEvent, "kind"> & Partial<ApEvent>) => {
    out.push({ from: "", to: "", gapMs: null, was: null, ...e, t, info: strip(info) });
  };

  for (const b of pool.values()) {
    let e = w.bss.get(b.bssid);
    if (!e) {
      e = { info: b, base: b, known: stateOf(b), next: {}, level: b.rssiDbm, rate: 0, there: false, first: t, seen: t, missed: 0, every: RAREST, hits: 1, arrival: settled ? "new" : undefined, shy: true };
      w.bss.set(b.bssid, e);
    }
    e.info = fill(e.info, b);
    e.level += (b.rssiDbm - e.level) * 0.3;
    const strong = e.level >= STRONG_DBM;
    if (e.missed >= QUIET_STEPS) e.next = {};
    if (!e.there && (e.missed > 1 || (e.arrival && e.shy && !strong))) e.first = t;
    else e.every = Math.min(RAREST, e.every + (Math.min(e.missed, QUIET_STEPS) + 1 - e.every) / Math.min(++e.hits, 50));
    e.rate += (1 - e.rate) * 0.2; // reaches 0.5 with the 4th step in a row, or when heard in every other one
    e.seen = t;
    e.missed = 0;

    if (!e.there && e.rate >= 0.5 && t - e.first >= ARRIVE_MS) {
      e.there = true;
      if (e.arrival) log(e.first, e.info, { kind: e.arrival, gapMs: e.gone == null ? null : e.first - e.gone });
      if (e.arrival === "new") {
        e.known = stateOf(e.info);
        e.next = {};
      }
      e.arrival = undefined;
    }

    const now = stateOf(b);
    for (const k of KINDS) {
      const to = now[k],
        from = e.known[k],
        next = e.next[k];
      if (!to) continue;
      if (k === "ssid" && !from && !settled) e.known[k] = to;
      else if (to === from) delete e.next[k];
      else if (next?.to !== to) e.next[k] = { to, t };
      else if (e.there && t - next.t >= HOLD_MS) {
        // the first value of something unknown isn't a change, except a hidden BSS that turns out to use some SSID
        if (from || k === "ssid") {
          if (!strong) continue; // log it once it is
          log(next.t, e.info, { kind: k, from: from || "(hidden)", to, was: strip(e.base) });
        }
        e.known[k] = to;
        delete e.next[k];
      }
    }
    if (!Object.keys(e.next).length) e.base = e.info;
  }

  for (const [bssid, e] of w.bss) {
    if (pool.has(bssid)) continue;
    e.rate *= 0.8;
    e.missed++;
    if (e.there && e.missed >= QUIET_STEPS && t - e.seen >= QUIET_MS && (1 - 1 / e.every) ** e.missed < LOST_CHANCE) {
      e.there = false;
      e.arrival = "back";
      e.gone = e.seen;
      e.shy = e.level < STRONG_DBM; // weak ones come and go: not worth a line
      if (!e.shy) log(e.seen, e.info, { kind: "lost", was: strip(e.base) });
    }
  }
  return out;
}

/** `q` = util.csvCell, passed in because changes.check.ts runs this file directly in Node (no extensionless imports). */
export function changesCsv(events: ApEvent[], q: (v: unknown) => string): string {
  const head = "time,kind,bssid,ssid,ap_name,vendor,rssi_dbm,from,to,gap_ms";
  const rows = events.map(({ t, kind, info: b, from, to, gapMs }) =>
    [new Date(t).toISOString(), kind, b.bssid, b.ssid, b.apName, b.vendor, b.rssiDbm, from, to, gapMs].map(q).join(","),
  );
  return [head, ...rows].join("\n") + "\n";
}
