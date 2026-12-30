// The Timeline tab: latency, loss, signal, roams and AP changes on one time axis, recorded to disk.
import * as api from "./api";
import { concerns } from "./changes";
import { fmtMs, targetLabel } from "./checks";
import { GAP_MS, historyCsv, indexAt, insert, parseHistory, problems, type Kind, type Problem, type Rec } from "./history";
import { tl, type Key } from "./i18n";
import { eventKind } from "./link";
import type { ApEvent, BssInfo } from "./types";
import { $, csvCell, cssVar, esc, fmtAgo, load, placeTip, save, setHtml, ssidLabel } from "./util";

interface Host {
  targets(): string[];
  color(i: number): string;
  checksOn(): boolean;
  startChecks(): void;
  isWatched(b: BssInfo): boolean;
}

/** Read this much from before the range too: a problem shows only against how things were before it. */
const LEAD_MS = 600000;
const KEEP_MS = 7 * 86400000; // history.rs deletes what is older
const FLUSH_MS = 5000;
const PAD = { l: 52, r: 14, t: 6, b: 22 };
const [MS_LO, MS_HI] = [0.2, 5000]; // as in the Checks tab
const [DBM_LO, DBM_HI] = [-95, -30];
const LOSS_ROW = 7;
const MIN_MS = 60000; // the closest zoom

let host: Host;
let active = false;
let range = 3600000;
let end: number | null = null; // of the range; null = now
let zoom: { from: number; to: number } | null = null; // part of the range, from a drag or a click on a problem
let data: Rec[] = []; // of the range (and LEAD_MS), oldest first
let found: Problem[] = [];
let pending: Rec[] = []; // not on disk yet
let since: Rec[] | null = null; // recorded while a range is being read
let queue: Promise<unknown> = Promise.resolve(); // disk access, one at a time: a read sees all that was recorded before it
let loadGen = 0;
let diskError = "";
let loading = false;

// ───────────────────────── recording ─────────────────────────

export function record(r: Rec) {
  pending.push(r);
  since?.push(r);
  if (active && end === null) insert(data, r);
}

function flush() {
  if (!pending.length) return;
  const lines = pending.map((r) => JSON.stringify(r));
  pending = [];
  queue = queue.then(() => api.historyAppend(lines)).then(
    () => (diskError = ""),
    (e) => (diskError = tl("Not saved: {e}", { e: String(e) })),
  );
}

async function reload() {
  const g = ++loadGen;
  flush();
  const mine: Rec[] = (since = []);
  const to = end ?? Date.now();
  const from = to - range - LEAD_MS;
  loading = true;
  const read = queue.then(() => api.historyRead(from, to));
  queue = read.catch(() => {});
  let recs: Rec[] = [];
  let error = "";
  try {
    recs = parseHistory(await read);
  } catch (e) {
    error = tl("Can't read the history: {e}", { e: String(e) });
  }
  if (g !== loadGen) return;
  loading = false;
  if (error) diskError = error;
  data = recs.filter((r) => r.t >= from && r.t <= to);
  if (end === null) for (const r of mine) insert(data, r);
  since = null;
  analyze();
  render();
}

function analyze() {
  if (end === null) data.splice(0, indexAt(data, Date.now() - range - LEAD_MS));
  const from = (end ?? Date.now()) - range;
  found = problems(data).filter((p) => p.to >= from);
}

// ───────────────────────── view ─────────────────────────

function span(): { from: number; to: number } {
  const to = end ?? Date.now();
  return zoom ?? { from: to - range, to };
}

const clock = (t: number, sec = true) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", ...(sec ? { second: "2-digit" } : {}) });
const day = (t: number) => new Date(t).toLocaleDateString([], { month: "short", day: "numeric" });

/** The targets now checked, in their colours of the Checks tab, then earlier ones. */
function targetsIn(recs: Rec[]): string[] {
  const seen = new Set<string>();
  for (const r of recs) if (r.k === "check") seen.add(r.target);
  return [...host.targets().filter((t) => seen.delete(t)), ...seen];
}
const colorOf = (target: string, i: number) => {
  const now = host.targets().indexOf(target);
  return host.color(now >= 0 ? now : host.targets().length + i);
};

const AP_KIND: Record<ApEvent["kind"], Key> = { new: "New AP", lost: "AP lost", back: "AP back", ssid: "SSID", channel: "Channel", width: "Width", security: "Security" };

/** An event as one line of text, "" = not shown. */
function eventText(r: Rec): string {
  if (r.k === "source") return tl("Measuring from {name}", { name: r.name.replace(/^this computer/, tl("this computer")) }); // recorded in English;
  if (r.k === "roam") {
    const kind = eventKind(r.e);
    return kind === "roam" ? tl("Roam: {from} → {to}", { from: r.from, to: r.to }) : kind === "connect" ? tl("Connected: {ap}", { ap: r.to }) : tl("Disconnected: {ap}", { ap: r.from });
  }
  if (r.k !== "ap" || !concerns(r.e, host.isWatched)) return "";
  const b = r.e.info;
  return `${tl(AP_KIND[r.e.kind])}: ${b.apName || ssidLabel(b)} (${b.bssid})${r.e.to ? ` ${r.e.from} → ${r.e.to}` : ""}`;
}

export function render() {
  if (!active) return;
  const s = span();
  const today = day(Date.now());
  const date = day(s.from) !== today || day(s.to) !== today;
  $("tl-span").textContent = `${date ? day(s.from) + " " : ""}${clock(s.from, false)} – ${date && day(s.from) !== day(s.to) ? day(s.to) + " " : ""}${clock(s.to, false)}`;
  $("tl-live").hidden = end === null && !zoom;
  $("tl-live").textContent = tl(zoom ? "Reset zoom" : "Now|live");
  $<HTMLButtonElement>("tl-next").disabled = end === null && (!zoom || zoom.to > Date.now() - 1000);
  $<HTMLButtonElement>("tl-in").disabled = s.to - s.from <= MIN_MS;
  $<HTMLButtonElement>("tl-out").disabled = !zoom;
  $<HTMLButtonElement>("tl-prev").disabled = s.from < Date.now() - KEEP_MS;
  $("tl-error").textContent = diskError;
  $("tl-off").hidden = host.checksOn() || !api.hasBackend;
  const some = data.length && data[data.length - 1].t >= s.from;
  $("tl-empty").hidden = !!some;
  $("tl-empty").firstElementChild!.textContent = tl(loading ? "Loading…" : !api.hasBackend ? "Needs the app or a probe." : "Nothing recorded in this time.");

  const names = targetsIn(data);
  setHtml($("tl-legend"), names.map((t, i) => `<span><i style="background:${colorOf(t, i)}"></i>${esc(targetLabel(t))}</span>`).join(""));
  draw(s.from, s.to, names);
  drawOverview(s);

  const row = (p: Problem) => {
    const now = end === null && Date.now() - p.to < 20000;
    const on = zoom && zoom.from <= p.from && zoom.to >= p.to && zoom.to - zoom.from < range;
    const what = p.targets.map((t) => `${targetLabel(t.name)} ${tl(t.lost ? "failed" : "slow")}`);
    return (
      `<tr data-from="${p.from}" data-to="${p.to}" data-kbd tabindex="0" class="${on ? "sel" : ""}"><td>${date || range > 43200000 ? esc(day(p.from)) + " " : ""}${clock(p.from)}</td>` +
      `<td class="num">${now ? tl("ongoing") : fmtAgo(p.to - p.from + 5000)}</td><td title="${esc(what.join("\n"))}">${esc(what.slice(0, 2).join(", "))}${what.length > 2 ? ` +${what.length - 2}` : ""}</td>` +
      `<td><b>${esc(tl(p.side))}</b></td><td>${esc(p.why)}</td></tr>`
    );
  };
  setHtml($("tl-problems").querySelector("tbody")!, [...found].reverse().map(row).join("") || `<tr><td colspan="5">${loading ? "" : tl("No problems found.")}</td></tr>`, ["data-from"]);
}

/** Lanes top to bottom, in CSS pixels. */
function layout(h: number, targets: number) {
  const loss = { y: PAD.t, h: Math.max(LOSS_ROW, targets * LOSS_ROW) };
  const events = 24;
  const rest = Math.max(60, h - PAD.b - loss.y - loss.h - events - 24);
  const latency = { y: loss.y + loss.h + 8, h: rest * 0.58 };
  const signal = { y: latency.y + latency.h + 12, h: rest * 0.42 };
  return { loss, latency, signal, events: { y: signal.y + signal.h + 6, h: events - 6 }, bottom: h - PAD.b };
}

const STEPS = [10, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600].map((s) => s * 1000);

function draw(from: number, to: number, names: string[]) {
  const canvas = $<HTMLCanvasElement>("tl-chart");
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const c = canvas.getContext("2d")!;
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, w, h);
  c.font = "11px " + cssVar("--sans");
  const [fg2, fg3, line, bg3, accent, warn, bad] = ["--fg-2", "--fg-3", "--line", "--bg-3", "--accent", "--warn", "--bad"].map(cssVar);
  const L = layout(h, names.length);
  const iw = w - PAD.l - PAD.r;
  const xOf = (t: number) => PAD.l + ((t - from) / (to - from)) * iw;
  const yMs = (ms: number) => L.latency.y + (1 - Math.log(Math.min(MS_HI, Math.max(MS_LO, ms)) / MS_LO) / Math.log(MS_HI / MS_LO)) * L.latency.h;
  const yDbm = (v: number) => L.signal.y + ((DBM_HI - Math.min(DBM_HI, Math.max(DBM_LO, v))) / (DBM_HI - DBM_LO)) * L.signal.h;
  const recs = data.slice(Math.max(0, indexAt(data, from - 30000)), indexAt(data, to + 30000));

  const clip = () => {
    c.save();
    c.beginPath();
    c.rect(PAD.l, 0, iw, h);
    c.clip();
  };
  // times without a recording, then the problems
  clip();
  c.fillStyle = bg3;
  let last = from;
  for (const t of [...recs.filter((r) => r.k === "check" || r.k === "link").map((r) => r.t), end === null ? Date.now() : to]) {
    if (t - last > GAP_MS) c.fillRect(xOf(last), PAD.t, xOf(t) - xOf(last), L.bottom - PAD.t);
    last = Math.max(last, t);
  }
  c.fillStyle = warn;
  c.globalAlpha = 0.16;
  for (const p of found) {
    const x0 = xOf(p.from - 2500), x1 = xOf(p.to + 2500);
    c.fillRect(x0, PAD.t, Math.max(2, x1 - x0), L.bottom - PAD.t);
  }
  c.restore();

  // axes
  c.lineWidth = 1;
  c.textBaseline = "middle";
  const grid = (y: number, label: string) => {
    c.strokeStyle = line;
    c.beginPath();
    c.moveTo(PAD.l, Math.round(y) + 0.5);
    c.lineTo(w - PAD.r, Math.round(y) + 0.5);
    c.stroke();
    c.fillStyle = fg3;
    c.textAlign = "right";
    c.fillText(label, PAD.l - 6, y);
  };
  for (const ms of [1, 10, 100, 1000]) grid(yMs(ms), String(ms));
  for (const v of [-40, -60, -80]) grid(yDbm(v), String(v));
  c.fillStyle = fg2;
  c.textAlign = "left";
  c.fillText(tl("Loss"), 4, L.loss.y + L.loss.h / 2);
  c.fillText("ms", 4, L.latency.y + 5);
  c.fillText("dBm", 4, L.signal.y + 5);
  c.fillText(tl("Events"), 4, L.events.y + L.events.h / 2);
  const step = STEPS.find((s) => (iw * s) / (to - from) >= 76) ?? STEPS[STEPS.length - 1];
  const tz = new Date(from).getTimezoneOffset() * 60000; // ticks on round local times
  c.textAlign = "center";
  for (let t = Math.ceil((from - tz) / step) * step + tz; t <= to; t += step) {
    const px = Math.round(xOf(t)) + 0.5;
    c.strokeStyle = line;
    c.beginPath();
    c.moveTo(px, PAD.t);
    c.lineTo(px, L.bottom);
    c.stroke();
    c.fillStyle = fg3;
    if (px > PAD.l + 18 && px < w - PAD.r - 18) c.fillText(clock(t, step < 60000), px, L.bottom + 12);
  }

  clip();
  // one line per target and one for the signal; of what falls on the same pixel, the worst
  const plot = (pts: { t: number; v: number | null }[], y: (v: number) => number, worst: (a: number, b: number) => number) => {
    const cols: { t: number; v: number | null }[] = [];
    for (const p of pts) {
      const prev = cols[cols.length - 1];
      if (prev?.v != null && p.v != null && Math.floor(xOf(prev.t)) === Math.floor(xOf(p.t))) prev.v = worst(prev.v, p.v);
      else cols.push({ ...p });
    }
    c.lineWidth = 1.5;
    c.lineJoin = "round";
    c.beginPath();
    const joined = (a?: { t: number; v: number | null }, b?: { t: number; v: number | null }) => a?.v != null && b?.v != null && b.t - a.t <= Math.max(20000, (2 * (to - from)) / iw);
    cols.forEach((p, i) => {
      if (p.v == null) return;
      if (joined(cols[i - 1], p)) c.lineTo(xOf(p.t), y(p.v));
      else {
        c.moveTo(xOf(p.t), y(p.v));
        if (!joined(p, cols[i + 1])) c.lineTo(xOf(p.t) + 1.5, y(p.v)); // alone: a dot
      }
    });
    c.stroke();
  };
  const checks = new Map<string, Kind<"check">[]>(names.map((n) => [n, []]));
  for (const r of recs) if (r.k === "check" && !r.err) checks.get(r.target)?.push(r);
  names.forEach((name, i) => {
    const list = checks.get(name)!;
    c.strokeStyle = c.fillStyle = colorOf(name, i);
    plot(list.map((r) => ({ t: r.t, v: r.ms })), yMs, Math.max);
    for (const r of list) if (r.ms == null) c.fillRect(xOf(r.t) - 1, L.loss.y + i * LOSS_ROW, Math.max(2.5, xOf(5000) - xOf(0)), LOSS_ROW - 2);
  });
  c.strokeStyle = fg2; // no target has it
  plot(recs.filter((r) => r.k === "link").map((r) => ({ t: r.t, v: r.rssi })), yDbm, Math.min);
  // events: a mark in their row, and for those of this connection a line through all lanes
  for (const r of recs) {
    if (!eventText(r)) continue;
    const px = xOf(r.t), y = L.events.y + L.events.h / 2;
    const own = r.k !== "ap";
    c.strokeStyle = c.fillStyle = r.k === "source" ? fg3 : r.k === "roam" ? (r.e.to ? accent : bad) : warn;
    if (own) {
      c.lineWidth = 1;
      c.setLineDash([3, 3]);
      c.beginPath();
      c.moveTo(px, PAD.t);
      c.lineTo(px, y);
      c.stroke();
      c.setLineDash([]);
    }
    c.beginPath();
    if (own) c.arc(px, y, 4, 0, Math.PI * 2);
    else {
      c.moveTo(px, y - 5);
      c.lineTo(px + 5, y + 4);
      c.lineTo(px - 5, y + 4);
      c.closePath();
    }
    c.fill();
  }
  c.restore();
}

/** The strip below the chart: signal, roams and problems of the whole range, and a frame around what the chart shows. */
function drawOverview(shown: { from: number; to: number }) {
  const canvas = $<HTMLCanvasElement>("tl-over");
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return;
  canvas.width = Math.round(w * dpr); // clears it too
  canvas.height = Math.round(h * dpr);
  const c = canvas.getContext("2d")!;
  c.scale(dpr, dpr);
  const from = (end ?? Date.now()) - range;
  const iw = w - PAD.l - PAD.r;
  const xOf = (t: number) => PAD.l + ((t - from) / range) * iw;
  c.fillStyle = cssVar("--bg-2");
  c.fillRect(PAD.l, 0, iw, h);
  c.fillStyle = cssVar("--warn");
  c.globalAlpha = 0.55;
  for (const p of found) {
    const x = Math.max(PAD.l, xOf(p.from));
    c.fillRect(x, 0, Math.max(2, xOf(p.to) - x), h);
  }
  c.globalAlpha = 1;
  c.fillStyle = cssVar("--accent");
  const low: number[] = []; // the weakest signal of each pixel
  for (const r of data.slice(indexAt(data, from))) {
    if (r.k === "roam") c.fillRect(xOf(r.t) - 0.75, 0, 1.5, h);
    if (r.k !== "link" || r.rssi == null) continue;
    const i = Math.floor(xOf(r.t));
    low[i] = Math.min(low[i] ?? 0, r.rssi);
  }
  c.strokeStyle = cssVar("--fg-2");
  c.beginPath();
  let prev = -Infinity;
  low.forEach((v, x) => {
    const y = 3 + ((DBM_HI - Math.min(DBM_HI, Math.max(DBM_LO, v))) / (DBM_HI - DBM_LO)) * (h - 6);
    // at 15 min a pixel is shorter than a reading's interval
    if (x - prev <= Math.max(1, Math.ceil((GAP_MS * iw) / range))) c.lineTo(x, y);
    else c.moveTo(x, y);
    prev = x;
  });
  c.stroke();
  const frame = $("tl-window");
  frame.style.left = `${xOf(shown.from)}px`;
  frame.style.width = `${Math.max(6, xOf(shown.to) - xOf(shown.from))}px`;
  frame.classList.toggle("all", !zoom);
}

/** What was measured around `t`. */
function tipHtml(t: number, perPx: number): string {
  const reach = Math.max(7500, perPx * 2);
  const near = data.slice(indexAt(data, t - reach), indexAt(data, t + reach));
  const closest = <T extends Rec>(l: T[]) => l.reduce<T | null>((a, b) => (a && Math.abs(a.t - t) <= Math.abs(b.t - t) ? a : b), null);
  const out = [`<b>${clock(t)}</b>`];
  targetsIn(data).forEach((name, i) => {
    const r = closest(near.filter((r): r is Kind<"check"> => r.k === "check" && r.target === name));
    if (r) out.push(`<span class="tl-key" style="background:${colorOf(name, i)}"></span>${esc(targetLabel(name))}: ${r.err ? tl("error") : r.ms == null ? tl("no answer") : fmtMs(r.ms)}`);
  });
  const l = closest(near.filter((r): r is Kind<"link"> => r.k === "link"));
  if (l) out.push(l.ap ? `${esc(l.ap)}: ${l.rssi ?? "–"} dBm${l.tx != null ? ` · tx ${Math.round(l.tx)} Mbps` : ""}` : tl("Not connected"));
  const ev = data.slice(indexAt(data, t - perPx * 6), indexAt(data, t + perPx * 6)).map(eventText).filter(Boolean);
  out.push(...ev.slice(0, 6).map(esc));
  if (ev.length > 6) out.push(tl("+{n} more", { n: ev.length - 6 }));
  return out.length > 1 ? out.join("<br>") : "";
}

let frame = 0;

/** Shows this part of the range: a minute at least, moved back inside if it sticks out. The whole range = no zoom. */
function setZoom(from: number, to: number) {
  const max = end ?? Date.now();
  const size = Math.max(MIN_MS, to - from);
  const at = Math.max(max - range, Math.min(max - size, (from + to - size) / 2));
  zoom = size < range ? { from: at, to: at + size } : null;
  frame ||= requestAnimationFrame(() => {
    frame = 0;
    render();
  });
}

/** Zooms by `k` (> 1 = in), keeping the time `t` where it is. */
function zoomBy(k: number, t?: number) {
  const s = span();
  t ??= (s.from + s.to) / 2;
  const size = Math.max(MIN_MS, (s.to - s.from) / k);
  const from = t - ((t - s.from) / (s.to - s.from)) * size;
  setZoom(from, from + size);
}

/** ‹ and ›: by the range, or when zoomed by half of what is shown, on into the ranges before and after. */
function step(dir: 1 | -1) {
  const max = end ?? Date.now();
  if (!zoom) return go(max + dir * range);
  const by = (dir * (zoom.to - zoom.from)) / 2;
  const next = { from: zoom.from + by, to: zoom.to + by };
  if (next.from >= max - range && (next.to <= max || end === null)) return setZoom(next.from, next.to);
  go((next.from + next.to + range) / 2);
  setZoom(next.from, next.to);
}

/** Reads the range that ends at `to` (null = now). */
function go(to: number | null) {
  end = to != null && to < Date.now() ? to : null;
  zoom = null;
  reload();
}

function bindChart() {
  const canvas = $<HTMLCanvasElement>("tl-chart");
  const tip = $("tl-tip"), cursor = $("tl-cursor"), box = $("tl-box");
  const at = (x: number) => {
    const s = span();
    const f = (x - PAD.l) / (canvas.clientWidth - PAD.l - PAD.r);
    return s.from + Math.min(1, Math.max(0, f)) * (s.to - s.from);
  };
  let drag: { x: number; t: number } | null = null;
  canvas.onpointerdown = (e) => {
    if (e.button) return;
    canvas.setPointerCapture(e.pointerId);
    drag = { x: e.offsetX, t: at(e.offsetX) };
  };
  canvas.onpointermove = (e) => {
    const inside = e.offsetX >= PAD.l && e.offsetX <= canvas.clientWidth - PAD.r;
    cursor.hidden = !inside;
    cursor.style.left = `${e.offsetX}px`;
    box.hidden = !drag || Math.abs(e.offsetX - drag.x) < 5;
    if (drag) {
      box.style.left = `${Math.min(drag.x, e.offsetX)}px`;
      box.style.width = `${Math.abs(e.offsetX - drag.x)}px`;
    }
    const s = span();
    const html = inside && box.hidden ? tipHtml(at(e.offsetX), (s.to - s.from) / (canvas.clientWidth - PAD.l - PAD.r)) : "";
    tip.hidden = !html;
    if (!html) return;
    tip.innerHTML = html;
    placeTip(tip, e, canvas.clientWidth);
  };
  canvas.onpointerup = (e) => {
    const d = drag;
    drag = null;
    box.hidden = true;
    if (!d || Math.abs(e.offsetX - d.x) < 5) return;
    const t = at(e.offsetX);
    setZoom(Math.min(d.t, t), Math.max(d.t, t));
  };
  canvas.onpointercancel = () => {
    drag = null;
    box.hidden = true;
  };
  canvas.ondblclick = () => {
    zoom = null;
    render();
  };
  canvas.onwheel = (e) => {
    e.preventDefault();
    if (drag) return;
    const unit = e.deltaMode === 1 ? 16 : 1;
    const s = span();
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      const by = ((e.deltaX * unit) / (canvas.clientWidth - PAD.l - PAD.r)) * (s.to - s.from);
      if (zoom) setZoom(s.from + by, s.to + by);
    } else zoomBy(Math.exp(-e.deltaY * unit * (e.ctrlKey ? 0.01 : 0.002)), at(e.offsetX)); // a trackpad pinch arrives as ctrl+wheel
  };
  canvas.onpointerleave = () => (tip.hidden = cursor.hidden = true);
  new ResizeObserver(render).observe(canvas.parentElement!);
}

function bindOverview() {
  const canvas = $<HTMLCanvasElement>("tl-over");
  const width = () => canvas.clientWidth - PAD.l - PAD.r;
  const first = () => (end ?? Date.now()) - range;
  const at = (x: number) => first() + Math.min(1, Math.max(0, (x - PAD.l) / width())) * range;
  /** What a drag from `x` does: move an end of the frame, move the frame, or draw a new one. */
  const part = (x: number) => {
    const s = span();
    const [a, b] = [s.from, s.to].map((t) => PAD.l + ((t - first()) / range) * width());
    if (Math.abs(x - a) <= 7 && x <= (a + b) / 2) return "from";
    if (Math.abs(x - b) <= 7) return "to";
    return zoom && x > a && x < b ? "move" : "new";
  };
  let drag: { part: ReturnType<typeof part>; x: number; t: number; from: number; to: number } | null = null;
  canvas.onpointerdown = (e) => {
    if (e.button) return;
    canvas.setPointerCapture(e.pointerId);
    drag = { part: part(e.offsetX), x: e.offsetX, t: at(e.offsetX), ...span() };
  };
  canvas.onpointermove = (e) => {
    if (!drag) {
      canvas.style.cursor = { from: "ew-resize", to: "ew-resize", move: "grab", new: "crosshair" }[part(e.offsetX)];
      return;
    }
    const t = at(e.offsetX);
    if (drag.part === "move") {
      const by = ((e.offsetX - drag.x) / width()) * range;
      setZoom(drag.from + by, drag.to + by);
    } else if (drag.part === "from") setZoom(Math.min(t, drag.to - MIN_MS), drag.to);
    else if (drag.part === "to") setZoom(drag.from, Math.max(t, drag.from + MIN_MS));
    else if (Math.abs(e.offsetX - drag.x) >= 5) setZoom(Math.min(t, drag.t), Math.max(t, drag.t));
  };
  canvas.onpointerup = canvas.onpointercancel = () => (drag = null);
}

export function init(h: Host, stamp: () => string) {
  host = h;
  const sel = $<HTMLSelectElement>("tl-range");
  const saved = load("wifisight.timelineRange");
  if ([...sel.options].some((o) => o.value === saved)) sel.value = saved!;
  range = Number(sel.value);
  sel.onchange = () => {
    range = Number(sel.value);
    save("wifisight.timelineRange", sel.value);
    go(end);
  };
  $("tl-prev").onclick = () => step(-1);
  $("tl-next").onclick = () => step(1);
  $("tl-in").onclick = () => zoomBy(2);
  $("tl-out").onclick = () => zoomBy(0.5);
  $("tl-live").onclick = () => {
    if (!zoom) return go(null);
    zoom = null;
    render();
  };
  $("tl-start").onclick = () => {
    host.startChecks();
    render();
  };
  $("tl-problems").onclick = (e) => {
    const tr = (e.target as HTMLElement).closest<HTMLElement>("tr[data-from]");
    if (!tr) return;
    const from = Number(tr.dataset.from), to = Number(tr.dataset.to);
    const around = Math.max(120000, (to - from) / 2);
    setZoom(from - around, to + around);
  };
  $("tl-csv").onclick = () => {
    const s = span();
    const recs = data.slice(indexAt(data, s.from), indexAt(data, s.to + 1)).filter((r) => r.k !== "ap" || eventText(r));
    return api.saveFile(`wifisight-timeline-${stamp()}.csv`, historyCsv(recs, csvCell), "csv");
  };
  $("tl-clear").onclick = async () => {
    if (!(await api.ask(tl("Delete the whole recording?")))) return;
    pending = [];
    queue = queue.then(() => api.historyClear()).catch((e) => (diskError = tl("Not deleted: {e}", { e: String(e) })));
    go(null);
  };
  bindChart();
  bindOverview();
  window.setInterval(() => {
    flush();
    if (!active) return;
    analyze();
    render();
  }, FLUSH_MS);
  // closing or hiding the app: don't lose the last seconds
  document.addEventListener("visibilitychange", flush);
  window.addEventListener("pagehide", flush);
}

/** After a change of the language: the reasons are texts too. */
export function relang() {
  analyze();
  render();
}

export function setActive(on: boolean) {
  if (on === active) return;
  active = on;
  if (!on) return;
  data = [];
  found = [];
  reload();
}
