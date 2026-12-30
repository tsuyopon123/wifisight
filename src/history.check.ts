import assert from "node:assert/strict";
import { historyCsv, insert, parseHistory, problems, type Rec } from "./history.ts";

const T0 = 1_800_000_000_000;
const GW = "ping4 gateway", NET = "ping4 1.1.1.1", WEB = "http http://example.com/";
type Ms = number | null;
interface Opt { rssi?: (s: number) => number | null; scan?: boolean; targets?: Record<string, (s: number) => Ms> }

/** `secs` seconds with a sample every 5 s. */
function rec(secs: number, { rssi = () => -55, scan, targets = {} }: Opt): Rec[] {
  const out: Rec[] = [];
  for (let s = 0; s < secs; s += 5) {
    const r = rssi(s);
    out.push({ k: "link", t: T0 + s * 1000, rssi: r, tx: 400, ap: r == null ? null : "hall-1" });
    for (const [target, f] of Object.entries(targets)) out.push({ k: "check", t: T0 + s * 1000, target, ms: f(s), ...(scan ? { scan: true as const } : {}) });
  }
  return out;
}
const within = (a: number, b: number, bad: Ms, ok: Ms) => (s: number) => (s >= a && s < b ? bad : ok);
const brief = (r: Rec[]) => problems(r).map((p) => [(p.from - T0) / 1000, (p.to - T0) / 1000, ...p.targets.map((t) => `${t.name} ${t.lost}/${t.slow}`)].join("|"));
const roam = (s: number, from: string | null, to: string | null): Rec =>
  ({ k: "roam", t: T0 + s * 1000, from: from ?? "", to: to ?? "", e: { t: T0 + s * 1000, from, to, rssiBefore: -80, rssiAfter: -50, txBefore: 10, txAfter: 400 } });

// targets that fail together are one problem; those that answer aren't in it
assert.deepEqual(brief(rec(600, { targets: { [GW]: () => 3, [NET]: within(300, 330, null, 10), [WEB]: within(305, 330, null, 50) } })), [`300|325|${NET} 6/0|${WEB} 5/0`]);
// slow counts as well
assert.deepEqual(brief(rec(600, { targets: { [GW]: () => 3, [NET]: within(300, 330, 900, 10) } })), [`300|325|${NET} 0/6`]);
// no problem: one lost ping, two while scanning, slow while scanning, a target that never answered
assert.deepEqual(brief(rec(600, { targets: { [NET]: within(300, 305, null, 10) } })), []);
assert.deepEqual(brief(rec(600, { scan: true, targets: { [NET]: within(300, 310, null, 10) } })), []);
assert.deepEqual(brief(rec(600, { scan: true, targets: { [NET]: within(300, 330, 900, 10) } })), []);
assert.equal(brief(rec(600, { scan: true, targets: { [NET]: within(300, 330, null, 10) } })).length, 1);
assert.deepEqual(brief(rec(600, { targets: { [NET]: () => 10, "ping6 ::1": () => null } })), []);
// two outages far apart are two problems, close together one
assert.equal(brief(rec(600, { targets: { [NET]: (s) => ((s >= 200 && s < 220) || (s >= 400 && s < 420) ? null : 10) } })).length, 2);
assert.equal(brief(rec(600, { targets: { [NET]: (s) => ((s >= 200 && s < 220) || (s >= 225 && s < 240) ? null : 10) } })).length, 1);
// after a switch to another radio a target has to answer first; a run doesn't reach across a break
{
  const r = rec(600, { targets: { [NET]: (s) => (s < 300 ? 10 : null) } });
  insert(r, { k: "source", t: T0 + 299000, name: "probe:wlan0" });
  assert.deepEqual(brief(r), []);
}
{
  const r = rec(400, { targets: { [NET]: (s) => (s === 195 || s === 300 ? null : 10) } }).filter((x) => x.t <= T0 + 195000 || x.t >= T0 + 300000);
  assert.deepEqual(brief(r), []);
}

// parsing: sorted, without cut-off lines
assert.deepEqual(parseHistory('{"k":"source","t":2,"name":"b"}\n{"k":"sou\n\n{"k":"source","t":1,"name":"a"}\nnull\n').map((r) => r.t), [1, 2]);
// insertion keeps the order
{
  const r = rec(20, {});
  insert(r, { k: "source", t: T0 + 7000, name: "x" });
  assert.deepEqual(r.map((x) => (x.t - T0) / 1000), [0, 5, 7, 10, 15]);
}
const csv = historyCsv([...rec(5, { targets: { [NET]: () => null } }), roam(6, "a", "b")], (v) => String(v ?? "")).trim().split("\n");
assert.deepEqual(csv.slice(1).map((l) => l.replace(/^[^,]*,/, "")), ["link,hall-1,connected,,-55,400", `check,${NET},no answer,,,`, "roam,b,roam from a,,-50,400"]);
