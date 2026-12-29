// Run: node src/changes.check.ts
import assert from "node:assert/strict";
import type { ApEvent, BssInfo } from "./types";
import { changesCsv, concerns, detect, newWatcher, recording } from "./changes.ts";
import { csvCell } from "./util.ts";

const IE = [{ id: 0, extId: null, name: "SSID", length: 0, hex: "", fields: [] }];
const bss = (bssid: string, o: Partial<BssInfo> = {}, label = "WPA2-Personal"): BssInfo =>
  ({ bssid, ssid: "event", hidden: false, apName: null, vendor: null, band: "5", channel: 36, freqMhz: 5180, widthMhz: 80, rssiDbm: -60, security: { label }, ies: IE, vendorIes: [], ...o }) as BssInfo;
const CH100 = { channel: 100, freqMhz: 5500 };

/** One radio over time: a scan every 10 s unless `dt` says otherwise. */
class Sim {
  w = newWatcher();
  t = 0;
  dt = 10000;
  events: ApEvent[] = [];
  /** The scans, one after another; returns what they logged. */
  scan(...scans: BssInfo[][]): string[] {
    const from = this.events.length;
    for (const s of scans) {
      this.events.push(...detect(this.w, s, this.t));
      this.t += this.dt;
    }
    return this.events.slice(from).map((e) => `${e.kind} ${e.info.bssid}`);
  }
  get lastEvent() {
    return this.events[this.events.length - 1];
  }
}
const times = (n: number, ...s: BssInfo[]) => Array.from({ length: n }, () => s);
const a = bss("a"); // always there
const settled = (...more: BssInfo[]) => {
  const s = new Sim();
  assert.deepEqual(s.scan(...times(20, a, ...more)), []);
  return s;
};

// ── new ──
{
  // whatever is heard in the first three minutes is the baseline: a radio can miss a strong one for over a minute
  const s = new Sim();
  assert.deepEqual(s.scan(...times(15, a), ...times(12, a, bss("b"))), []);
}
{
  // a slow interval: three minutes have passed, but only a few scans
  const w = newWatcher();
  const slow = Array.from({ length: 12 }, (_, i) => detect(w, i > 2 ? [a, bss("b")] : [a], i * 90000)).flat();
  assert.deepEqual(slow, []);
}
{
  // a hidden one that shows its SSID isn't a newcomer, but news; in the first minutes that is how it was
  const hidden = [a, bss("b", { ssid: "", hidden: true })];
  for (const [dt, n, log] of [[10000, 20, ["ssid b"]], [10000, 1, []], [10000, 12, []], [30000, 12, ["ssid b"]], [30000, 2, []]] as const) {
    const s = new Sim();
    s.dt = dt;
    assert.deepEqual(s.scan(...times(n, ...hidden), ...times(20, a, bss("b"))), log);
    // the same when it takes a while to be heard at all
    if (n < 15) assert.deepEqual(new Sim().scan(...times(n, a), hidden, ...times(20, a, bss("b"))), []);
  }
  // one odd width in the first minutes isn't
  const bare = bss("b", { ies: [], widthMhz: 20 });
  assert.deepEqual(new Sim().scan(...times(5, a, bare), [a, bss("b", { widthMhz: 20 })], ...times(30, a, bss("b"))), []);
  // shown at the start, then missed and hidden for a while: still how it was
  assert.deepEqual(new Sim().scan(...times(3, ...hidden), ...times(2, a, bss("b")), ...times(5, a), ...times(9, ...hidden), ...times(20, a, bss("b"))), []);
}
{
  // later a newcomer is new once it has proven steady, with the time it was first heard
  const s = settled();
  const t = s.t;
  assert.deepEqual(s.scan(...times(9, a, bss("b"))), []);
  assert.deepEqual(s.scan([a, bss("b")]), ["new b"]);
  assert.equal(s.lastEvent.t, t);
}
{
  // heard weakly for an hour before it is moved here: new when it got strong
  const s = settled();
  s.scan(...times(360, a, bss("b", { rssiDbm: -82 })));
  const t = s.t;
  assert.deepEqual(s.scan(...times(14, a, bss("b"))), ["new b"]);
  assert.ok(Math.abs(s.lastEvent.t - t) <= 20000);
}
{
  // heard now and then for an hour, then steadily: new when it got steady
  const s = settled();
  assert.deepEqual(s.scan(...Array.from({ length: 360 }, (_, i) => (i % 4 ? [a] : [a, bss("b")]))), []);
  const t = s.t;
  assert.deepEqual(s.scan(...times(12, a, bss("b"))), ["new b"]);
  assert.equal(s.lastEvent.t, t);
}
{
  // a phone walking past, once: neither new nor lost, also when the OS keeps listing it for a minute (Windows)
  const phone = bss("b", { rssiDbm: -40 });
  for (const n of [1, 7]) assert.deepEqual(settled().scan(...times(n, a, phone), ...times(12, a)), []);
  assert.deepEqual(new Sim().scan(...times(7, a, phone), ...times(20, a)), []);
}
{
  // weak: not new until it gets strong; weak at the start and strong later was known all along
  const s = settled(bss("c", { rssiDbm: -85 }));
  assert.deepEqual(s.scan(...times(12, a, bss("b", { rssiDbm: -82 }), bss("c"))), []);
  assert.deepEqual(s.scan(...times(14, a, bss("b"), bss("c"))), ["new b"]);
}

// ── lost / back ──
{
  const s = settled(bss("b"));
  const seen = s.t - 10000;
  assert.deepEqual(s.scan(...times(12, a)), ["lost b"]);
  assert.equal(s.lastEvent.t, seen);
  assert.equal(s.lastEvent.info.rssiDbm, -60);
  const t = s.t;
  assert.deepEqual(s.scan([a, bss("b")], ...times(12, a)), []); // one glimpse isn't back
  const t2 = s.t;
  assert.deepEqual(s.scan(...times(10, a, bss("b"))), ["back b"]);
  assert.equal(s.lastEvent.t, t2);
  assert.equal(s.lastEvent.gapMs, t2 - seen);
  assert.ok(t2 > t);
}
{
  // failing in steps: a short outage, one more sign of life, then gone for good
  const s = settled(bss("b"));
  assert.deepEqual(s.scan(...times(6, a), [a, bss("b")], ...times(20, a)), ["lost b"]);
}
{
  // a few missed scans are normal
  const s = settled(bss("b"));
  assert.deepEqual(s.scan(...times(4, a), [a, bss("b")]), []);
}
{
  // strong and always on, but the radio only hears it in half of the steps (seen on a real one): not lost, until it is
  const s = settled(bss("b"));
  let r = 1;
  const flaky = Array.from({ length: 8640 }, () => ((r = (r * 48271) % 2147483647) < 2 ** 30 ? [a] : [a, bss("b")])); // a day
  assert.deepEqual(s.scan(...flaky), []);
  assert.deepEqual(s.scan([a, bss("b")], ...times(7, a)), []);
  assert.deepEqual(s.scan(...times(24, a)), ["lost b"]);
}
{
  // an absence says nothing about how well the AP is heard, with a sign of life in it or not: later ones show as fast
  const s = settled(bss("b"));
  s.scan(...times(60, a), [a, bss("b")], ...times(2880, a), ...times(30, a, bss("b")));
  assert.deepEqual(s.scan(...times(6, a)), ["lost b"]);
}
{
  // well heard, down for 3 minutes again and again, at the 30 s interval: each one is logged
  const s = new Sim();
  s.dt = 30000;
  s.scan(...times(40, a, bss("b")));
  for (let i = 0; i < 5; i++) assert.deepEqual(s.scan(...times(6, a), ...times(10, a, bss("b"))), ["lost b", "back b"]);
}
{
  // often missed, and then rebooting for hours: once it is gone for good, that takes minutes to show, not half an hour
  const s = settled(bss("b"));
  s.scan(...Array.from({ length: 500 }, (_, i) => (i % 2 ? [a] : [a, bss("b")])));
  s.scan(...Array.from({ length: 2000 }, (_, i) => (i % 20 > 1 ? [a] : [a, bss("b")])));
  assert.deepEqual(s.scan(...times(18, a)), ["lost b"]); // the 18 before were part of the last reboot
}
{
  // at the edge of range: heard now and then, or weak with one good reading
  const rare = new Sim();
  const glimpse = bss("b", { rssiDbm: -70 });
  assert.deepEqual(rare.scan(...Array.from({ length: 200 }, (_, i) => (i % 9 ? [a] : [a, glimpse]))), []);
  const weak = bss("c", { rssiDbm: -84 });
  const s = settled(weak);
  assert.deepEqual(s.scan([a, bss("c", { rssiDbm: -70 })], ...times(2, a, weak), ...times(12, a)), []);
  // it left weakly, so only a strong return is worth a line: not one reading (a phone), but one for good
  assert.deepEqual(s.scan([a, bss("c", { rssiDbm: -40 })], ...times(12, a), ...times(12, a, weak), ...times(12, a)), []);
  assert.deepEqual(s.scan(...times(14, a, bss("c"))), ["back c"]);
  assert.ok(s.lastEvent.gapMs! > 0);
}
{
  // everything goes down at once
  const s = settled(bss("b"));
  assert.deepEqual(s.scan(...times(30)), ["lost a", "lost b"]);
  assert.deepEqual(s.scan(...times(10, a, bss("b"))), ["back a", "back b"]);
}

// ── starting over ──
for (const jump of [3600000, -3600000]) {
  // sleep, a long outage or a clock set back: everything may be different, and that isn't news
  const s = settled(bss("b"));
  s.t += jump;
  assert.deepEqual(s.scan(...times(20, a, bss("c"))), []);
  assert.deepEqual(s.scan(...times(10, a, bss("c"), bss("d"))), ["new d"]);
}
{
  // an empty log only means something while scans come in
  const w = newWatcher();
  assert.ok(!recording(w, 0));
  detect(w, [a], 1000);
  assert.ok(recording(w, 60000));
  assert.ok(!recording(w, 200000));
}

// ── changes ──
{
  // logged once it has held, with the time it began and the state before
  const s = settled(bss("b"));
  const t = s.t;
  const moved = bss("b", { ...CH100, widthMhz: 40, ssid: "other" }, "Open");
  assert.deepEqual(s.scan(...times(3, a, moved)), []);
  s.scan(...times(5, a, moved));
  assert.deepEqual(
    s.events.map((e) => [e.t, e.kind, e.from, e.to, e.was?.channel]),
    [
      [t, "ssid", "event", "other", 36],
      [t, "channel", "5 GHz ch 36", "5 GHz ch 100", 36],
      [t, "width", "80 MHz", "40 MHz", 36],
      [t, "security", "WPA2-Personal", "Open", 36],
    ],
  );
  assert.equal(s.events[0].info.ies.length, 0);
}
{
  // Linux lists the old entry for up to 30 s, and either may win: one move, not a ping-pong
  const s = settled(bss("b"));
  const o = [a, bss("b")], n = [a, bss("b", CH100)];
  assert.deepEqual(s.scan(n, n, o, o, n, n, o, ...times(8, ...n)), ["channel b"]);
}
{
  // a glimpse on another channel an hour before it comes back there: the move is dated when it came back
  const s = settled(bss("b"));
  const seen = s.scan(...times(12, a), [a, bss("b", CH100)], ...times(30, a));
  assert.deepEqual(seen, ["lost b"]);
  const t = s.t;
  assert.deepEqual(s.scan(...times(10, a, bss("b", CH100))), ["back b", "channel b"]);
  assert.equal(s.lastEvent.t, t);
}
{
  // each attribute is confirmed by itself: a width that keeps toggling doesn't hide the new SSID
  const s = settled(bss("b"));
  assert.deepEqual(s.scan(...Array.from({ length: 60 }, (_, i) => [a, bss("b", { ssid: "other", widthMhz: i % 4 < 2 ? 40 : 80 })])), ["ssid b"]);
}
{
  // readings without the SSID or the IEs in between neither confirm nor cancel a change
  const s = settled(bss("b"));
  const bare = bss("b", { ssid: "", hidden: true, ies: [], widthMhz: 20 }, "WEP");
  const open = bss("b", { ssid: "other" }, "Open");
  assert.deepEqual(s.scan(...Array.from({ length: 12 }, (_, i) => (i % 3 === 2 ? [a, bare] : [a, open]))), ["ssid b", "security b"]);
}
{
  // heard in every other scan only
  const s = new Sim();
  const every2nd = (b: BssInfo) => Array.from({ length: 24 }, (_, i) => (i % 2 ? [a] : [a, b]));
  assert.deepEqual(s.scan(...every2nd(bss("b"))), []);
  assert.deepEqual(s.scan(...every2nd(bss("b", CH100))), ["channel b"]);
}
{
  // without IEs width and security are guesses; a move seen without them doesn't hide the change that comes with it
  const s = settled(bss("b"));
  assert.deepEqual(s.scan(...times(6, a, bss("b", { widthMhz: 20, ies: [] }, "WEP"))), []);
  assert.deepEqual(s.scan(...times(6, a, bss("b", { ...CH100, ies: [] }, "WEP"))), ["channel b"]);
  assert.deepEqual(s.scan(...times(6, a, bss("b", CH100, "Open"))), ["security b"]);
  // never had any: only the channel counts, and the first real width / security isn't a change
  const s2 = settled(bss("c", { ies: [] }));
  assert.deepEqual(s2.scan(...times(6, a, bss("c", { widthMhz: 20 }, "Open"))), []);
}
{
  // gone while it moves (DFS): back, then the move
  const s = settled(bss("b"));
  assert.deepEqual(s.scan(...times(8, a), ...times(10, a, bss("b", CH100))), ["lost b", "back b", "channel b"]);
}

// ── Watch ──
{
  // a known BSSID that takes over my SSID, and an AP of mine that drops out of the filter by the change itself
  const s = settled(bss("rogue", { ssid: "foo" }), bss("b"));
  const mine = (b: BssInfo) => b.ssid === "event" && b.security.label === "WPA2-Personal";
  assert.deepEqual(s.scan(...times(6, a, bss("rogue"), bss("b", {}, "Open"))), ["ssid rogue", "security b"]);
  assert.ok(s.events.every((e) => concerns(e, mine)));
  assert.ok(!s.events.some((e) => concerns(e, (b) => b.ssid === "phone")));
}
{
  // it did so while weak: logged once it is strong, with the time it began
  const s = settled(bss("rogue", { ssid: "foo", rssiDbm: -80 }));
  const t = s.t;
  assert.deepEqual(s.scan(...times(20, a, bss("rogue", { rssiDbm: -80 }))), []);
  assert.deepEqual(s.scan(...times(10, a, bss("rogue"))), ["ssid rogue"]);
  assert.equal(s.lastEvent.t, t);
}
{
  // reset to factory settings and gone before that change was certain: still mine
  const s = settled(bss("b"));
  assert.deepEqual(s.scan(...times(2, a, bss("b", { ssid: "setup" })), ...times(10, a)), ["lost b"]);
  assert.ok(concerns(s.lastEvent, (b) => b.ssid === "event"));
}
{
  // a hidden BSS that turns out to use my SSID, whether it was there from the start or came later
  const hidden = { ssid: "", hidden: true };
  const s = settled(bss("b", hidden));
  assert.deepEqual(s.scan(...times(12, a, bss("b", hidden), bss("c", hidden))), ["new c"]);
  assert.deepEqual(s.scan(...times(8, a, bss("b"), bss("c"))), ["ssid b", "ssid c"]);
  assert.equal(s.lastEvent.from, "(hidden)");
}
{
  // the last scans before it went down carried no SSID / AP name: still mine
  const s = settled(bss("b", { apName: "hall-1" }));
  assert.deepEqual(s.scan([a, bss("b", { ssid: "", hidden: true })], ...times(10, a)), ["lost b"]);
  assert.ok(concerns(s.lastEvent, (b) => b.ssid === "event" && b.apName === "hall-1"));
  assert.equal(s.lastEvent.info.hidden, false);
}

// ── Realtime on Linux: the OS's list re-read every 350 ms; `ageMs` = since the beacon ──
{
  const s = new Sim();
  s.dt = 350;
  /** Read for `sec` seconds. `heardAt(t)` = when each BSS was last heard; entries older than 30 s are gone. */
  const read = (sec: number, list: (t: number) => [BssInfo, number][]) =>
    s.scan(
      ...Array.from({ length: Math.round((sec * 1000) / s.dt) }, (_, i) => {
        const t = s.t + i * s.dt;
        return list(t).filter(([, at]) => at <= t && t - at < 30000).map(([b, at]) => ({ ...b, ageMs: t - at }));
      }),
    );
  const cycle = (t: number) => t - (t % 7000); // each scan takes 7 s
  assert.deepEqual(read(100, (t) => [[a, cycle(t)], [bss("b"), cycle(t)], [bss("c", { rssiDbm: -84 }), cycle(t)]]), []);
  // one beacon of a phone stays listed for 30 s; the edge-of-range AP's last reading is a good one; b goes down
  const t0 = s.t;
  const names = read(150, (t) => [[a, cycle(t)], [bss("phone", { rssiDbm: -40 }), t0], [bss("c", { rssiDbm: -70 }), t0], [bss("b"), t0]]);
  assert.deepEqual(names, ["lost b"]);
  assert.ok(Math.abs(s.lastEvent.t - t0) <= 9000);
  // b returns on another channel while its old entry (stronger) is still listed: one move
  const t1 = s.t;
  assert.deepEqual(read(110, (t) => [[a, cycle(t)], [bss("b"), cycle(t)]]), ["back b"]);
  const t2 = s.t;
  assert.deepEqual(read(90, (t) => [[a, cycle(t)], (t / 350) % 2 < 1 && t - t2 < 30000 ? [bss("b"), t2] : [bss("b", CH100), Math.max(t2, cycle(t))]]), ["channel b"]);
  assert.ok(t2 > t1 && Math.abs(s.lastEvent.t - t2) <= 9000);
  // the clock is set back a little, then b goes down and only the AP it is connected to is left
  s.t -= 500;
  assert.deepEqual(read(20, (t) => [[a, cycle(t)], [bss("b", CH100), cycle(t)]]), []);
  assert.deepEqual(read(100, (t) => [[bss("a", { connected: true }), t]]), ["lost b"]);
}
{
  // no ages (macOS, Windows), slow interval
  const s = new Sim();
  s.dt = 30000;
  assert.deepEqual(s.scan(...times(16, a, bss("b"))), []);
  assert.deepEqual(s.scan(...times(6, a, bss("b", CH100), bss("c"))), ["channel b", "new c"]);
  assert.deepEqual(s.scan(...times(8, a, bss("c"))), ["lost b"]);
  assert.deepEqual(s.scan(...times(6, a, bss("b"), bss("c"))), ["back b", "channel b"]);
}

// CSV: header + one row per event, SSIDs can't become formulas
{
  const s = settled();
  s.scan(...times(10, a, bss("b", { ssid: "=1+1", apName: "hall, 1" })));
  const csv = changesCsv(s.events, csvCell).trim().split("\n");
  assert.equal(csv.length, 2);
  assert.match(csv[1], /,new,b,'=1\+1,"hall, 1",,-60,,,$/);
}

// load: 600 BSSs per scan stay well under the scan time
{
  const many = Array.from({ length: 600 }, (_, i) => bss(`m${i}`));
  const w = newWatcher();
  const t0 = performance.now();
  for (let i = 0; i < 100; i++) detect(w, many, i * 10000);
  assert.ok((performance.now() - t0) / 100 < 20, "detect() is slow");
}

console.log("changes ok");
