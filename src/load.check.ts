import assert from "node:assert/strict";
import { test } from "node:test";
import { channelLoads, levelOf } from "./load.ts";
import type { Track } from "./types.ts";

const bss = (ch: number, rssiDbm: number, util: number | null, extra: object = {}) => {
  const freqMhz = 5000 + ch * 5;
  return {
    info: { bssid: `${ch}/${rssiDbm}`, band: "5", channel: ch, freqMhz, freqLowMhz: freqMhz - 10, freqHighMhz: freqMhz + 10, rssiDbm, connected: false,
      bssLoad: util == null ? null : { stationCount: 1, channelUtilizationPct: util, availableAdmissionCapacity: 0 }, ...extra },
  } as unknown as Track;
};

test("levels follow the rounded number on screen", () => {
  assert.deepEqual([0, 49.4, 49.5, 79.4, 79.5, 100].map(levelOf), ["clear", "clear", "busy", "busy", "congested", "congested"]);
});

test("the highest nearby report wins over a far one", () => {
  const [d] = channelLoads([bss(36, -50, 20), bss(36, -60, 40), bss(36, -80, 90)]);
  assert.equal(d.pct, 40);
  assert.equal(d.far, false);
  assert.equal(d.bss, 3);
});

test("only far reports: the strongest one, marked far", () => {
  const [d] = channelLoads([bss(36, -50, null), bss(36, -75, 30), bss(36, -85, 90)]);
  assert.equal(d.pct, 30);
  assert.equal(d.far, true);
});

test("no report is unknown, not 0 %", () => {
  const [d] = channelLoads([bss(36, -50, null)]);
  assert.equal(d.pct, null);
  assert.equal(d.from, null);
});

test("a wide BSS counts on its primary channel and only overlaps the others", () => {
  const list = channelLoads([bss(40, -50, 10), bss(36, -50, 70, { freqLowMhz: 5170, freqHighMhz: 5250 })]);
  assert.deepEqual(list.map((d) => [d.ch, d.pct, d.bss, d.overlap]), [[36, 70, 1, 0], [40, 10, 1, 1]]);
});
