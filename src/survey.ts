// Survey mode: floor plan + measured points → per SSID / AP / BSSID heatmap.

import * as api from "./api";
import {
  FLOOR_DBM,
  apKey,
  coChannel,
  estimatePos,
  idwGrid,
  layerValue,
  median,
  nearestGrid,
  niceLength,
  secondBest,
  snrAt,
  strongest,
  type Radio,
  type Sample,
} from "./heatmap";
import { checkError, fmtMs, summarize, targetLabel } from "./checks";
import { columnItems, popupMenu } from "./menu";
import { tl, type Key } from "./i18n";
import type { Band, BssInfo, CheckResult, Snapshot } from "./types";
import { $, CLASS_VARS, SIGNAL_STEPS, colorFor, cssVar, esc, keepFocus, load, placeTip, save, setHtml, setOn, showSsidKey, signalColor, ssidKey, ssidLabel } from "./util";

interface SurveyPoint {
  id: string;
  x: number; // 0..1 of image width
  y: number; // 0..1 of image height
  t: number;
  scans: number;
  rssi: Record<string, number>;
  noise?: Record<string, number>; // only where the OS reports noise
  checks?: Record<string, { ms: number | null; loss: number }>; // per target: median (null = no answer), lost share 0..1
  checksT?: number; // `t` of the scans they belong to; older than `t` if the point was measured again without them
}

interface SurveyProject {
  app: "wifisight";
  kind: "survey";
  version: 1;
  name: string;
  image: string; // data URL
  imageW: number;
  imageH: number;
  bss: Record<string, BssInfo>;
  points: SurveyPoint[];
  apPos?: Record<string, { x: number; y: number }>; // AP key → placed position (0..1), overrides the estimate
  mPerPx?: number; // metres per image pixel
  opacity?: number; // heatmap 0..1
  planGray?: boolean; // floor plan in black & white
  planTone?: number; // -100 (darker: more contrast) .. 100 (lighter: faded to white)
  maskFrac?: number; // coverage radius, fraction of the plan diagonal
}

export interface SurveyHost {
  /** BSS passes the current band toggles / filter text. */
  visible(b: BssInfo): boolean;
  /** Make sure the scan loop is running; returns true if a scan is currently in flight. */
  ensureRunning(): boolean;
  /** Scan loop running (not paused)? */
  running(): boolean;
  /** Scan interval (ms), for the time-per-point estimate. */
  intervalMs(): number;
  /** Connectivity check targets from the settings. */
  checkTargets(): string[];
  check(target: string): Promise<CheckResult>;
  /** No new scans until `release`; `ready` once the radio is back on its channel. */
  holdScans(): { ready: Promise<void>; release(): void };
  status(msg: string): void;
}

interface ApGroup {
  key: string;
  label: string;
  bssids: string[];
  ssids: string[];
  channels: number[];
  bands: string[];
  widths: number[];
  vendor: string;
  best: number;
  heard: number;
  pos: { x: number; y: number } | null; // image 0..1
}

// AP list columns: sortable, toggleable (persisted per machine). The ↺ action column is always shown.
const AP_COLS: { key: string; label: Key; num?: boolean; title?: Key; sort: (g: ApGroup) => number | string; html: (g: ApGroup) => string }[] = [
  { key: "ap", label: "AP", sort: (g) => g.label.toLowerCase(), html: (g) => `<span class="swatch" style="background:${colorFor(g.key)}"></span>${esc(g.label)}` },
  { key: "ssid", label: "SSID", sort: (g) => g.ssids.join(", ").toLowerCase(), html: (g) => esc(g.ssids.join(", ")) },
  { key: "vendor", label: "Vendor", sort: (g) => g.vendor.toLowerCase(), html: (g) => esc(g.vendor) },
  { key: "band", label: "Band", num: true, sort: (g) => g.bands.join(","), html: (g) => esc(g.bands.join(",")) },
  { key: "ch", label: "Ch", num: true, sort: (g) => g.channels[0], html: (g) => esc(g.channels.join(",")) },
  { key: "width", label: "Width", num: true, title: "Channel width (MHz)", sort: (g) => Math.max(...g.widths), html: (g) => esc(g.widths.join(",")) },
  { key: "best", label: "Best", num: true, title: "Strongest RSSI (dBm)", sort: (g) => g.best, html: (g) => `<i class="lvl" style="background:${signalColor(g.best)}"></i>${g.best}` },
  { key: "pts", label: "Pts", num: true, title: "Points that heard this AP", sort: (g) => g.heard, html: (g) => String(g.heard) },
  { key: "bss", label: "BSS", num: true, title: "Number of BSSIDs", sort: (g) => g.bssids.length, html: (g) => String(g.bssids.length) },
  { key: "pos", label: "Pos", title: "◆ placed / ✕ estimated", sort: (g) => (project?.apPos?.[g.key] ? 1 : 0), html: (g) => (project?.apPos?.[g.key] ? "◆" : "✕") },
];
const AP_VIEW_KEY = "wifisight.svAps";
// SSID is picked above the list, so its column starts hidden
let apView: { hidden: string[]; sort: string; asc: boolean } = { hidden: ["ssid", "vendor", "band", "width", "bss", "pos"], sort: "best", asc: false };

function saveApView() {
  save(AP_VIEW_KEY, JSON.stringify(apView));
}

type Metric = "signal" | "second" | "snr" | "cci" | "channel" | "latency" | "loss";

const SIGNAL_LEGEND = [...SIGNAL_STEPS.map((s) => `≥${s}`), `<${SIGNAL_STEPS[SIGNAL_STEPS.length - 1]}`];

// steps = class boundaries good → bad; `higher` = bigger is better
const METRICS: Record<Metric, { label: Key; unit: string; steps: number[]; higher: boolean; dbm: boolean; legend: string[] }> = {
  signal: { label: "Signal", unit: "dBm", steps: SIGNAL_STEPS, higher: true, dbm: true, legend: SIGNAL_LEGEND },
  second: { label: "2nd AP signal", unit: "dBm", steps: SIGNAL_STEPS, higher: true, dbm: true, legend: SIGNAL_LEGEND },
  snr: { label: "SNR", unit: "dB", steps: [25, 20, 15, 10], higher: true, dbm: false, legend: ["≥25", "≥20", "≥15", "≥10", "<10"] },
  cci: { label: "Co-channel APs", unit: "APs", steps: [0.5, 1.5, 2.5, 3.5], higher: false, dbm: false, legend: ["0", "1", "2", "3", "4+"] },
  // categorical: value = primary channel frequency (MHz, unique across bands), one colour per channel
  channel: { label: "Strongest channel", unit: "", steps: [], higher: true, dbm: false, legend: [] },
  // of a connectivity check target, not of a BSS: SSID, band and AP don't matter
  latency: { label: "Latency", unit: "ms", steps: [20, 50, 100, 200], higher: false, dbm: false, legend: ["≤20", "≤50", "≤100", "≤200", ">200"] },
  loss: { label: "Packet loss", unit: "%", steps: [1, 10, 20, 40], higher: false, dbm: false, legend: ["≤1", "≤10", "≤20", "≤40", ">40"] },
};
const isCheck = () => metric === "latency" || metric === "loss";

const CELL_PX = 6;
const DEFAULT_MASK = 0.15;
const DEFAULT_OPACITY = 0.47;
const NO_COVERAGE_DBM = -88;
// ponytail: fixed co-channel threshold (≈ preamble detect); make it a setting if designs differ.
const CCI_DBM = -82;
const MAX_ZOOM = 16;
// marks are small on the plan; the pointer target is bigger so a trackpad tap while walking still lands
const POINT_R = 7;
const HIT_R = 16;
// consecutive failed scans before a point gives up and waits for Retry
const MAX_FAILS = 3;
// long enough to reach the trackpad with the laptop on one arm
const TOAST_MS = 10000;
// ponytail: export capped at 4000 px on the long side; raise if plans need more detail.
const EXPORT_MAX = 4000;

let host: SurveyHost;
let project: SurveyProject | null = null;
let img: HTMLImageElement | null = null;
let metric: Metric = "signal";
// what the map and the AP list show: SSID and band narrow both; an AP (and one of its BSSIDs) narrows the map
let sel: { ssid: string | null; band: Band | null; ap: string | null; bssid: string | null } = { ssid: null, band: null, ap: null, bssid: null };
let checkTarget = ""; // what the latency and loss maps show
/** Latencies from here on, and no answer, weigh the same on the heatmap: red about halfway to a good neighbour. */
const MAX_MS = 400;
let selectedPoint: string | null = null;
let scansPerPoint = 1;
let instant = true; // record the latest scan right away instead of waiting for new ones
// latest scan, while it still describes where the user stands: dropped on resume, source switch and failed scans
let lastSnap: Snapshot | null = null;
let measuring: {
  id: string;
  isNew: boolean; // cancel removes a point that was never measured
  left: number;
  skip: number;
  fails: number;
  err: string;
  samples: Record<string, number[]>;
  noise: Record<string, number[]>;
  checking: string; // scans done, now the connectivity checks: what it is doing
} | null = null;
// a point whose measurement gave up after MAX_FAILS failed scans
let stalled: { id: string; msg: string; checks?: boolean } | null = null; // checks: only (some of) those are missing
// ponytail: undo is in memory only (lost on restart); the autosave covers crashes
let undos: { label: string; undo: () => void }[] = [];
let toastTimer: number | undefined;
let savedAt = 0;
let saveErr = "";
let active = false;
// scale calibration: first point picked, then both → waiting for the distance
let calib: { a?: { x: number; y: number }; b?: { x: number; y: number } } | null = null;
let audio: AudioContext | null = null;

const canvas = () => $<HTMLCanvasElement>("sv-canvas");
// image rect on the canvas, in CSS px
let view = { x: 0, y: 0, w: 0, h: 0 };
let markers: { x: number; y: number; group: ApGroup }[] = [];
// zoom 1 = fit; pan = offset of the image centre from the canvas centre, CSS px
let zoom = 1;
let pan = { x: 0, y: 0 };
// hand tool: every drag pans, clicks don't add / select points (also: middle-button drag)
let hand = false;
// blurred heatmap at base size; rebuilt only when its inputs change
let heat: { key: string; canvas: HTMLCanvasElement } | null = null;

// ───────────────────────── data ─────────────────────────

function strip(b: BssInfo): BssInfo {
  return { ...b, ies: [], vendorIes: [] };
}

function visibleBssids(): string[] {
  if (!project) return [];
  return Object.values(project.bss)
    .filter((b) => host.visible(b))
    .map((b) => b.bssid);
}

/** BSSIDs passing the SSID / band picks: what the AP list shows. */
function scopeBssids(): string[] {
  const bss = project?.bss ?? {};
  return visibleBssids().filter((b) => (sel.ssid == null || ssidKey(bss[b]) === sel.ssid) && (sel.band == null || bss[b].band === sel.band));
}

/** BSSIDs the map is drawn from: the scope, narrowed to the picked AP / BSSID. */
function layerBssids(): string[] {
  const bss = project?.bss ?? {};
  return scopeBssids().filter((b) => (sel.ap == null || apKey(b, bss[b].apName) === sel.ap) && (sel.bssid == null || b === sel.bssid));
}

/** AP name, or its first BSSID with the last digit masked (the AP's other BSSIDs differ there). */
const apName = (b: BssInfo) => b.apName ?? b.bssid.slice(0, 16) + "x";

function apLabel(key: string): string {
  const b = Object.values(project?.bss ?? {}).find((x) => apKey(x.bssid, x.apName) === key);
  return b ? apName(b) : key;
}

/** Bands with a button (no "other") that carry the current SSID pick, most BSSIDs first. */
function bandsInScope(): Band[] {
  const bss = project?.bss ?? {};
  const n = new Map<Band, number>();
  for (const b of visibleBssids()) if (sel.ssid == null || ssidKey(bss[b]) === sel.ssid) n.set(bss[b].band, (n.get(bss[b].band) ?? 0) + 1);
  const pref: Band[] = ["5", "6", "2.4"]; // tie: the band clients usually end up on
  return pref.filter((b) => n.has(b)).sort((a, b) => n.get(b)! - n.get(a)! || pref.indexOf(a) - pref.indexOf(b));
}

/**
 * Keep the picks consistent with each other and with the toolbar filter (run before every render):
 * the channel map always has a band, and a focused AP / BSSID that the picks no longer cover is dropped.
 */
function normalizeSel() {
  const targets = checkedTargets();
  if (!targets.includes(checkTarget)) checkTarget = targets[0] ?? "";
  if (metric === "channel" && (sel.band == null || sel.band === "other")) sel.band = bandsInScope()[0] ?? "5";
  const bss = project?.bss ?? {};
  const scope = scopeBssids();
  if (sel.ap != null && !scope.some((b) => apKey(b, bss[b].apName) === sel.ap)) sel.ap = null;
  if (sel.bssid != null && (sel.ap == null || !scope.includes(sel.bssid))) sel.bssid = null;
}

const checksTime = (p: SurveyPoint) => new Date(p.checksT ?? p.t).toLocaleTimeString();

/** Targets that were checked at any point. */
const checkedTargets = () => [...new Set((project?.points ?? []).flatMap((p) => Object.keys(p.checks ?? {})))];

function layerLabel(): string {
  if (isCheck()) return targetLabel(checkTarget) || tl("no target");
  const parts = [sel.ssid == null ? tl("all SSIDs") : showSsidKey(sel.ssid), sel.band && `${sel.band} GHz`, sel.ap && `AP ${apLabel(sel.ap)}`, sel.bssid];
  return parts.filter(Boolean).join(" · ");
}

function samplesFor(bssids: string[]): Sample[] {
  return (project?.points ?? [])
    .filter((p) => p.scans > 0)
    .map((p) => ({ x: p.x, y: p.y, v: layerValue(p.rssi, bssids) }));
}

/** Metric value at one point; null = no data (grey dot, left out of the heatmap), Infinity = no answer (latency). */
function pointValue(p: SurveyPoint, bssids: string[], radios: Record<string, Radio>): number | null {
  if (!project || !p.scans) return null;
  if (isCheck()) {
    const c = p.checks?.[checkTarget];
    return !c ? null : metric === "loss" ? c.loss * 100 : (c.ms ?? Infinity);
  }
  const bss = project.bss;
  if (metric === "signal") return layerValue(p.rssi, bssids);
  if (metric === "second") return secondBest(p.rssi, bssids, (b) => apKey(b, bss[b].apName));
  if (metric === "snr") return snrAt(p.rssi, p.noise, bssids);
  if (metric === "channel") {
    // same cut-off as the signal map: a channel heard below it is not coverage
    const top = strongest(p.rssi, bssids);
    return top && p.rssi[top] >= NO_COVERAGE_DBM ? bss[top].freqMhz : null;
  }
  return coChannel(p.rssi, bssids, radios, CCI_DBM);
}

function radiosOf(): Record<string, Radio> {
  return Object.fromEntries(Object.values(project?.bss ?? {}).map((b) => [b.bssid, { ap: apKey(b.bssid, b.apName), lo: b.freqLowMhz, hi: b.freqHighMhz }]));
}

/** A value as the heatmap takes it: no answer, and any latency above, counts as MAX_MS. */
const onMap = (v: number) => (metric === "latency" ? Math.min(v, MAX_MS) : v);

const noData = (v: number | null): v is null => v == null || (METRICS[metric].dbm && v <= FLOOR_DBM);

/** Any BSS on the primary channel at `mhz`. */
const onFreq = (mhz: number) => Object.values(project?.bss ?? {}).find((b) => b.freqMhz === mhz);

/** Point value as shown on the map / in the list. */
function fmt(v: number): string {
  if (v === Infinity) return tl("no answer");
  return metric === "channel" ? String(onFreq(v)?.channel ?? v) : String(Math.round(v));
}

/** Colour of one value: its class for graded metrics, its own hue per channel for "channel". */
function valueColor(v: number): string {
  if (metric !== "channel") return classColor(classOf(v));
  // hues spread by the golden angle over every channel in the survey, so a channel keeps its colour across layers
  return `hsl(${(Math.max(0, surveyFreqs().indexOf(v)) * 137.508) % 360} 75% 50%)`;
}

// BSSs are only ever added to a survey (until another one is loaded), so the count tells when to rebuild
let freqCache: { p: SurveyProject | null; n: number; list: number[] } = { p: null, n: -1, list: [] };

/** Every primary-channel frequency in the survey, ascending. */
function surveyFreqs(): number[] {
  const all = Object.values(project?.bss ?? {});
  if (freqCache.p !== project || freqCache.n !== all.length)
    freqCache = { p: project, n: all.length, list: [...new Set(all.map((b) => b.freqMhz))].sort((a, b) => a - b) };
  return freqCache.list;
}

function apGroups(bssids: string[]): ApGroup[] {
  if (!project) return [];
  const bss = project.bss;
  const byKey = new Map<string, string[]>();
  for (const b of bssids) {
    const k = apKey(b, bss[b].apName);
    byKey.set(k, [...(byKey.get(k) ?? []), b]);
  }
  return [...byKey.entries()]
    .map(([key, list]) => {
      const s = samplesFor(list);
      const heard = s.filter((x) => x.v > FLOOR_DBM);
      const info = bss[list[0]];
      return {
        key,
        label: apName(info),
        bssids: list,
        ssids: [...new Set(list.map((b) => ssidLabel(bss[b])))],
        channels: [...new Set(list.map((b) => bss[b].channel))].sort((a, b) => a - b),
        bands: [...new Set(list.map((b) => bss[b].band))].sort(),
        widths: [...new Set(list.map((b) => bss[b].widthMhz))].sort((a, b) => a - b),
        vendor: info.vendor ?? "",
        best: Math.max(FLOOR_DBM, ...heard.map((x) => x.v)),
        heard: heard.length,
        pos: estimatePos(s),
      };
    })
    .filter((g) => g.heard > 0)
    .sort((a, b) => b.best - a.best);
}

async function autosave() {
  if (!project) return;
  try {
    await api.autosaveWrite(JSON.stringify(project));
    savedAt = Date.now();
    saveErr = "";
  } catch (e) {
    saveErr = String(e);
    host.status(tl("Survey autosave failed: {e}. Use Save… to keep your data.", { e: String(e) }));
  }
  renderSaved();
}

function renderSaved() {
  const el = $("sv-saved");
  el.classList.toggle("err", !!saveErr);
  el.title = saveErr;
  el.textContent = !project ? "" : saveErr ? tl("Autosave failed — use Save… to keep your data") : savedAt ? tl("Autosaved {time}", { time: new Date(savedAt).toLocaleTimeString() }) : "";
}

// ───────────────────────── undo ─────────────────────────

/** Record an undoable change and offer Undo in a toast. */
function pushUndo(label: string, undo: () => void) {
  undos.push({ label, undo });
  if (undos.length > 50) undos.shift();
  showToast(label);
}

function undoLast() {
  const u = undos.pop();
  hideToast();
  if (!u) return;
  u.undo();
  autosave();
  render();
  host.status(tl("Undone: {what}", { what: u.label }));
}

function showToast(label: string) {
  const el = $("sv-toast");
  el.innerHTML = `<span>${esc(label)}</span><button data-undo title="${tl("Undo (⌘Z / Ctrl+Z)")}">${tl("Undo")}</button>`;
  el.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(hideToast, TOAST_MS);
}

function hideToast() {
  window.clearTimeout(toastTimer);
  $("sv-toast").hidden = true;
}

function loadProject(p: SurveyProject) {
  project = p;
  measuring = null;
  stalled = null;
  undos = [];
  hideToast();
  selectedPoint = null;
  calib = null;
  sel = { ssid: null, band: null, ap: null, bssid: null };
  zoom = 1;
  pan = { x: 0, y: 0 };
  heat = null;
  img = new Image();
  img.onload = () => render();
  img.src = p.image;
}

/** Ask before a new / opened survey replaces one that has points. */
async function confirmReplace(what: string): Promise<boolean> {
  const n = project?.points.length ?? 0;
  if (!n) return true;
  return api.ask(`${what} ${tl(n === 1 ? "It replaces “{name}” and its {n} point (also in the autosave). Save… first to keep a copy; you can also Undo right after." : "It replaces “{name}” and its {n} points (also in the autosave). Save… first to keep a copy; you can also Undo right after.", { name: project!.name, n })}`);
}

/** Swap in another survey, keeping the old one one Undo away. */
function replaceProject(next: SurveyProject) {
  const prev = project;
  loadProject(next);
  if (prev?.points.length) pushUndo(tl("Replaced “{name}”", { name: prev.name }), () => loadProject(prev));
  autosave();
}

function parseProject(text: string): SurveyProject {
  const p = JSON.parse(text) as SurveyProject;
  if (p?.kind !== "survey" || !p.image || !Array.isArray(p.points)) throw new Error(tl("not a WiFiSight survey file"));
  return p;
}

// ───────────────────────── measurement ─────────────────────────

function beep() {
  if (!audio || !$<HTMLInputElement>("sv-beep").checked) return;
  const t0 = audio.currentTime;
  [880, 1320].forEach((f, i) => {
    const o = audio!.createOscillator(),
      g = audio!.createGain();
    const t = t0 + i * 0.15;
    o.frequency.value = f;
    g.gain.setValueAtTime(0.2, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.12);
    o.connect(g).connect(audio!.destination);
    o.start(t);
    o.stop(t + 0.12);
  });
}

/** Fed every scan result from main.ts. */
export function onSnapshot(s: Snapshot) {
  if (measuring?.checking) return;
  lastSnap = s;
  if (!project || !measuring) return;
  if (measuring.skip > 0) {
    measuring.skip--; // scan started before the user got to the spot
    return render();
  }
  measuring.fails = 0;
  measuring.err = "";
  for (const b of s.bss) {
    project.bss[b.bssid] = strip(b);
    (measuring.samples[b.bssid] ??= []).push(b.rssiDbm);
    if (b.noiseDbm != null) (measuring.noise[b.bssid] ??= []).push(b.noiseDbm);
  }
  measuring.left--;
  const pt = project.points.find((p) => p.id === measuring!.id);
  if (measuring.left > 0 || !pt) return;
  const medians = (o: Record<string, number[]>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, median(v)]));
  pt.rssi = medians(measuring.samples);
  pt.noise = Object.keys(measuring.noise).length ? medians(measuring.noise) : undefined;
  pt.scans = scansPerPoint;
  pt.t = s.timestampMs;
  if ($<HTMLInputElement>("sv-checks").checked && host.checkTargets().length) runChecks(measuring, pt);
  else pointDone(pt);
}

function pointDone(pt: SurveyPoint, problem = "") {
  measuring = null;
  if (problem) stalled = { id: pt.id, msg: problem, checks: true };
  host.status(tl("Point {no}: {n} BSS", { no: project!.points.indexOf(pt) + 1, n: Object.keys(pt.rssi).length }));
  beep();
  autosave();
  render();
}

/** Latency and loss at a point whose scans are done. Scanning stops meanwhile, whatever happens to the point. */
async function runChecks(m: NonNullable<typeof measuring>, pt: SurveyPoint) {
  m.checking = tl("Waiting for the radio to finish scanning");
  lastSnap = null; // Instant must not use it for the next spot, a while from now
  autosave(); // the scans count even if the checks are cancelled
  render();
  const hold = host.holdScans();
  let poll = 0;
  // cancelled, deleted, started over, another survey opened: all of them replace `measuring`
  const gone = new Promise<void>((ok) => (poll = window.setInterval(() => measuring !== m && ok(), 100)));
  let problem = "";
  try {
    await Promise.race([hold.ready, gone]);
    if (measuring !== m) return;
    m.checking = tl("Measuring latency and loss");
    render();
    // Promise.all keeps the order of the list, not the one they answered in: the maps start with the first target
    const all = Promise.all(
      host.checkTargets().map(async (target) => {
        try {
          return [[target, summarize(await host.check(target))] as const];
        } catch (e) {
          problem = `${targetLabel(target)}: ${checkError(e)}`;
          return [];
        }
      }),
    );
    const done = await Promise.race([all, gone]);
    if (!done || measuring !== m) return;
    const checks = Object.fromEntries(done.flat());
    // all of them: an earlier result doesn't go with the new signal. Unless none could run (probe gone): nothing is lost
    if (Object.keys(checks).length) Object.assign(pt, { checks, checksT: pt.t });
  } finally {
    window.clearInterval(poll);
    hold.release();
  }
  pointDone(pt, problem);
}

/** Fed when main.ts voids every earlier scan (resume, interface / probe switch): nothing taken before counts. */
export function onScanReset() {
  lastSnap = null; // Instant waits for a scan taken from now on
  // a point being measured starts over, so it never mixes two spots or two radios (a new object: see runChecks)
  if (measuring) measuring = { ...measuring, left: scansPerPoint, fails: 0, err: "", samples: {}, noise: {}, checking: "" };
}

/** Fed when main.ts drops a scan that was in flight at a reset: it never arrives, so stop waiting it out. */
export function onScanDropped() {
  if (measuring && measuring.skip > 0) measuring.skip--;
}

/** Fed every failed scan from main.ts: counts toward giving up on the point being measured. */
export function onScanError(msg: string) {
  lastSnap = null; // the last good scan predates the failure
  if (!project || !measuring || measuring.checking) return;
  if (measuring.skip > 0) {
    measuring.skip--;
    return render();
  }
  measuring.fails++;
  measuring.err = msg;
  if (measuring.fails >= MAX_FAILS) {
    stalled = { id: measuring.id, msg };
    measuring = null;
    host.status(`${tl("Point not measured")}: ${msg}`);
  }
  render();
}

function measure(pt: SurveyPoint, isNew = false) {
  // created / resumed inside the click so WebKit allows playback later
  audio ??= new AudioContext();
  audio.resume();
  const inFlight = host.ensureRunning();
  measuring = { id: pt.id, isNew, left: scansPerPoint, skip: inFlight ? 1 : 0, fails: 0, err: "", samples: {}, noise: {}, checking: "" };
  stalled = null;
  selectedPoint = pt.id;
  if (instant && lastSnap) {
    measuring.skip = 0;
    return onSnapshot(lastSnap);
  }
  render();
}

/** Stop measuring. A point that never got a result is removed; a re-measured one keeps its old values. */
function cancelMeasure() {
  if (!project || !measuring) return;
  const m = measuring;
  measuring = null;
  const pt = project.points.find((p) => p.id === m.id);
  if (pt && !pt.scans && m.isNew) {
    project.points = project.points.filter((p) => p !== pt);
    if (selectedPoint === pt.id) selectedPoint = null;
    autosave();
  }
  host.status(tl(m.checking ? "Latency and loss not measured" : "Measuring cancelled"));
  render();
}

function deletePoint(id: string) {
  if (!project) return;
  const i = project.points.findIndex((p) => p.id === id);
  if (i < 0) return;
  const pt = project.points[i];
  project.points.splice(i, 1);
  if (measuring?.id === id) measuring = null;
  if (stalled?.id === id) stalled = null;
  if (selectedPoint === id) selectedPoint = null;
  pushUndo(tl("Point #{no} deleted", { no: i + 1 }), () => project?.points.splice(i, 0, pt));
  autosave();
  render();
}

// ───────────────────────── drawing ─────────────────────────

let colorCtx: CanvasRenderingContext2D | null = null;

function rgb(color: string): [number, number, number] {
  // any CSS colour → #rrggbb via the canvas parser
  colorCtx ??= document.createElement("canvas").getContext("2d")!;
  colorCtx.fillStyle = "#000";
  colorCtx.fillStyle = color;
  const h = String(colorCtx.fillStyle).replace("#", "");
  const n = parseInt(h.length === 3 ? [...h].map((c) => c + c).join("") : h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function classOf(v: number): number {
  const m = METRICS[metric];
  const i = m.steps.findIndex((t) => (m.higher ? v >= t : v <= t));
  return i < 0 ? 4 : i;
}

/** Class index → its signal colour. */
const classColor = (i: number) => cssVar(CLASS_VARS[i]);

export function render() {
  if (!active) return;
  normalizeSel();
  renderSide();
  renderStatus();
  draw();
}

/** Banner over the map: measuring progress, a failed point, or the scale-calibration step. */
function renderStatus() {
  const el = $("sv-status");
  let html = "";
  let err = false;
  const no = (id: string) => (project?.points.findIndex((p) => p.id === id) ?? -1) + 1;
  if (measuring) {
    const done = scansPerPoint - measuring.left;
    const dots = Array.from({ length: scansPerPoint }, (_, i) => `<i class="${i < done ? "done" : ""}"></i>`).join("");
    const sub = measuring.checking
      ? `${measuring.checking} — ${tl("stay on the spot")}`
      : !host.running()
        ? tl("Scanning is paused")
        : measuring.err
          ? tl("Scan failed: {err} — retrying ({n}/{max})", { err: measuring.err, n: measuring.fails, max: MAX_FAILS })
          : measuring.skip
            ? tl("Waiting for the scan in progress to finish…")
            : `${tl("Scan {n} of {all}", { n: Math.min(done + 1, scansPerPoint), all: scansPerPoint })} — ${tl("stay on the spot")}`;
    err = !!measuring.err;
    html =
      `<span class="dots" aria-hidden="true">${dots}</span><span class="msg">${tl("Measuring point #{no}", { no: no(measuring.id) })}<small>${esc(sub)}</small></span>` +
      `<span class="btns">${host.running() || measuring.checking ? "" : `<button data-st="resume" class="primary">${tl("Resume")}</button>`}<button data-st="cancel" title="${tl("Cancel (Esc)")}">${tl("Cancel")}</button></span>`;
  } else if (stalled) {
    err = true;
    html =
      `<span class="msg">${tl(stalled.checks ? "Point #{no} has no result for some checks" : "Point #{no} not measured", { no: no(stalled.id) })}<small>${esc(stalled.msg)}</small></span>` +
      `<span class="btns"><button data-st="retry" class="primary">${tl("Retry")}</button>${stalled.checks ? `<button data-st="keep" title="${tl("Keep the point as it is (Esc)")}">${tl("Keep")}</button>` : `<button data-st="discard" title="${tl("Delete this point (Undo brings it back)")}">${tl("Delete")}</button>`}</span>`;
  } else if (calib) {
    const step = tl(!calib.a ? "Click the first of two points with a known distance" : !calib.b ? "Click the second point" : "Enter the real distance in the sidebar");
    html = `<span class="msg">${tl("Set scale")}<small>${step}</small></span><span class="btns"><button data-st="calib-cancel" title="${tl("Cancel (Esc)")}">${tl("Cancel")}</button></span>`;
  }
  el.hidden = !html;
  el.classList.toggle("err", err);
  setHtml(el, html, ["data-st"]);
}

function heatmap(samples: Sample[], w: number, h: number): HTMLCanvasElement | null {
  const m = METRICS[metric];
  if (!samples.length || (m.dbm && !samples.some((s) => s.v > FLOOR_DBM))) return null;
  const mask = project?.maskFrac ?? DEFAULT_MASK;
  const cols = Math.ceil(w / CELL_PX),
    rows = Math.ceil(h / CELL_PX);
  // channel hues depend on every frequency in the survey (see valueColor)
  const hues = metric === "channel" ? surveyFreqs().join(",") : "";
  const key = `${metric}|${mask}|${hues}|${cols}x${rows}|${samples.map((s) => `${s.x},${s.y},${s.v}`).join(";")}`;
  if (heat?.key === key) return heat.canvas;
  const px = samples.map((s) => ({ v: s.v, x: s.x * w, y: s.y * h }));
  // averaging channel numbers means nothing: categorical metrics take the nearest point
  const grid = (metric === "channel" ? nearestGrid : idwGrid)(px, cols, rows, CELL_PX, Math.hypot(w, h) * mask);
  const off = document.createElement("canvas");
  off.width = cols;
  off.height = rows;
  const octx = off.getContext("2d")!;
  const data = octx.createImageData(cols, rows);
  const colors = new Map<number, [number, number, number]>();
  for (let i = 0; i < grid.length; i++) {
    const v = grid[i];
    if (Number.isNaN(v) || (m.dbm && v < NO_COVERAGE_DBM)) continue;
    const c = metric === "channel" ? v : classOf(v);
    if (!colors.has(c)) colors.set(c, rgb(valueColor(v)));
    data.data.set([...colors.get(c)!, 255], i * 4);
  }
  octx.putImageData(data, 0, 0);
  const out = document.createElement("canvas");
  out.width = cols * CELL_PX;
  out.height = rows * CELL_PX;
  const hctx = out.getContext("2d")!;
  // blurring channel colours would invent in-between hues that read as other channels
  if (metric === "channel") hctx.imageSmoothingEnabled = false;
  else hctx.filter = `blur(${CELL_PX}px)`;
  hctx.drawImage(off, 0, 0, out.width, out.height);
  heat = { key, canvas: out };
  return out;
}

function draw() {
  if (!active) return;
  const cv = canvas();
  const wrap = cv.parentElement!;
  const dpr = window.devicePixelRatio || 1;
  const cw = wrap.clientWidth,
    ch = wrap.clientHeight;
  cv.width = Math.round(cw * dpr);
  cv.height = Math.round(ch * dpr);
  const ctx = cv.getContext("2d")!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cw, ch);
  $("sv-empty").hidden = !!project;
  markers = [];
  $("sv-zoom").hidden = !project;
  if (!project || !img?.complete || !img.naturalWidth) return;

  const k = mapScale();
  const ah = areaH(ch);
  const fit = Math.min(cw / project.imageW, ah / project.imageH);
  const baseW = project.imageW * fit,
    baseH = project.imageH * fit;
  view.w = baseW * zoom;
  view.h = baseH * zoom;
  // keep the canvas centre over the image
  pan.x = Math.max(-view.w / 2, Math.min(view.w / 2, pan.x));
  pan.y = Math.max(-view.h / 2, Math.min(view.h / 2, pan.y));
  view.x = (cw - view.w) / 2 + pan.x;
  view.y = (ah - view.h) / 2 + pan.y;
  $("sv-zoom-fit").textContent = `${Math.round(zoom * 100)}%`;
  paint(ctx, ch, view, baseW, baseH, k, true);
}

/** On-screen size of map labels and marks (--map-label in styles.css). */
function mapScale(): number {
  return (parseFloat(cssVar("--map-label")) || 11) / 11;
}

/** Height the plan fits into: the canvas minus a strip at the bottom for the legend, so at "fit" it never covers points. */
function areaH(ch: number): number {
  return Math.max(120, ch - Math.round(42 * mapScale() + 20));
}

/** Draw plan, heatmap, APs, points and legend into `ctx`. `k` scales marks and text; `live` = on-screen (hit targets, calibration). */
function paint(ctx: CanvasRenderingContext2D, ch: number, v: typeof view, baseW: number, baseH: number, k: number, live: boolean) {
  const p = project!;
  const tone = p.planTone ?? 0;
  ctx.save();
  ctx.filter = p.planGray ? "grayscale(1)" : "none";
  ctx.drawImage(img!, v.x, v.y, v.w, v.h);
  // darker: multiply the plan onto itself (white stays white, light grey lines get darker), up to 2 extra passes
  ctx.globalCompositeOperation = "multiply";
  for (let a = -tone / 50; a > 0; a--) {
    ctx.globalAlpha = Math.min(1, a);
    ctx.drawImage(img!, v.x, v.y, v.w, v.h);
  }
  ctx.restore();
  if (tone > 0) {
    ctx.fillStyle = `rgba(255,255,255,${tone / 110})`;
    ctx.fillRect(v.x, v.y, v.w, v.h);
  }

  const bssids = layerBssids();
  const radios = radiosOf();
  const values = p.points.map((pt) => pointValue(pt, bssids, radios));
  // channel map: a measured point without coverage still claims its area, as blank (NaN), so neighbours don't paint over it
  const samples = p.points.flatMap((pt, i) =>
    values[i] != null ? [{ x: pt.x, y: pt.y, v: onMap(values[i]!) }] : metric === "channel" && pt.scans ? [{ x: pt.x, y: pt.y, v: NaN }] : [],
  );
  const hm = heatmap(samples, baseW, baseH);
  if (hm) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(v.x, v.y, v.w, v.h);
    ctx.clip();
    ctx.globalAlpha = p.opacity ?? DEFAULT_OPACITY;
    const s = v.w / baseW;
    ctx.drawImage(hm, v.x, v.y, hm.width * s, hm.height * s);
    ctx.restore();
  }

  ctx.font = `${11 * k}px ` + getComputedStyle(document.body).fontFamily;
  // point labels always sit right-below their dot; AP name pills move around them (and each other)
  const ptLabel = (pt: SurveyPoint, i: number) =>
    live && measuring?.id === pt.id ? `#${i + 1} ${scansPerPoint - measuring.left}/${scansPerPoint}` : `#${i + 1} ${noData(values[i]) ? "–" : fmt(values[i]!)}`;
  const taken: Box[] = p.points.flatMap((pt, i) => {
    const x = v.x + pt.x * v.w,
      y = v.y + pt.y * v.h;
    const r = POINT_R * k;
    return [
      { x: x - r, y: y - r, w: 2 * r, h: 2 * r },
      { x: x + 10 * k, y: y + 3 * k, w: ctx.measureText(ptLabel(pt, i)).width, h: 12 * k },
    ];
  });

  // APs: ✕ = estimated, ◆ = placed by the user
  for (const g of apGroups(bssids)) {
    const placed = p.apPos?.[g.key];
    const pos = placed ?? g.pos;
    if (!pos) continue;
    const x = v.x + pos.x * v.w,
      y = v.y + pos.y * v.h;
    if (live) markers.push({ x, y, group: g });
    const c = colorFor(g.key);
    const r = 6 * k;
    ctx.beginPath();
    if (placed) {
      ctx.moveTo(x, y - r - 2 * k);
      ctx.lineTo(x + r + 2 * k, y);
      ctx.lineTo(x, y + r + 2 * k);
      ctx.lineTo(x - r - 2 * k, y);
      ctx.closePath();
      ctx.fillStyle = c;
      ctx.fill();
      ctx.lineWidth = 1.5 * k;
      ctx.strokeStyle = "#fff";
      ctx.stroke();
    } else {
      ctx.moveTo(x - r, y - r);
      ctx.lineTo(x + r, y + r);
      ctx.moveTo(x + r, y - r);
      ctx.lineTo(x - r, y + r);
      ctx.lineCap = "round";
      ctx.lineWidth = 5.5 * k;
      ctx.strokeStyle = "rgba(0,0,0,0.75)";
      ctx.stroke();
      ctx.lineWidth = 3 * k;
      ctx.strokeStyle = c;
      ctx.stroke();
      ctx.lineCap = "butt";
    }
    // label as a pill in the AP colour, so it reads on any plan / heatmap colour
    const tw = ctx.measureText(g.label).width;
    const pill = (lx: number, cy: number): Box => ({ x: lx - 3 * k, y: cy - 7 * k, w: tw + 6 * k, h: 14 * k });
    // right-up, right-down, left-up, left-down: first spot that covers no point or other label
    const spots: [number, number][] = [
      [x + 10 * k, y - 9 * k],
      [x + 10 * k, y + 9 * k],
      [x - 10 * k - tw, y - 9 * k],
      [x - 10 * k - tw, y + 9 * k],
    ];
    const [lx, cy] = spots.find(([a, b]) => !taken.some((t) => overlaps(t, pill(a, b)))) ?? spots[0];
    taken.push(pill(lx, cy));
    ctx.beginPath();
    ctx.roundRect(lx - 3 * k, cy - 7 * k, tw + 6 * k, 14 * k, 3 * k);
    ctx.fillStyle = c;
    ctx.fill();
    ctx.lineWidth = 1 * k;
    ctx.strokeStyle = "rgba(0,0,0,0.6)";
    ctx.stroke();
    ctx.fillStyle = Number(c.match(/(\d+)%\)$/)?.[1] ?? 50) >= 50 ? "#000" : "#fff";
    ctx.textBaseline = "middle";
    ctx.fillText(g.label, lx, cy);
    ctx.textBaseline = "alphabetic";
  }

  // measured points
  p.points.forEach((pt, i) => {
    const x = v.x + pt.x * v.w,
      y = v.y + pt.y * v.h;
    const val = values[i];
    const isMeasuring = live && measuring?.id === pt.id;
    const failed = live && stalled?.id === pt.id && !stalled.checks;
    ctx.beginPath();
    ctx.arc(x, y, POINT_R * k, 0, Math.PI * 2);
    ctx.fillStyle = noData(val) ? "#888" : valueColor(val);
    ctx.fill();
    ctx.lineWidth = (live && pt.id === selectedPoint ? 3 : 1.5) * k;
    ctx.strokeStyle = "#000";
    ctx.stroke();
    if (isMeasuring || failed) {
      // ring around the spot being measured (accent) or the one that failed (danger)
      ctx.beginPath();
      ctx.arc(x, y, (POINT_R + 5) * k, 0, Math.PI * 2);
      ctx.lineWidth = 3 * k;
      ctx.strokeStyle = cssVar(failed ? "--danger" : "--accent");
      ctx.setLineDash(isMeasuring ? [5, 3] : []);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    halo(ctx, ptLabel(pt, i), x + 10 * k, y + 13 * k, k);
  });

  // calibration line
  if (live && calib?.a) {
    const a = { x: v.x + calib.a.x * v.w, y: v.y + calib.a.y * v.h };
    ctx.fillStyle = ctx.strokeStyle = cssVar("--accent");
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(a.x, a.y, 4, 0, Math.PI * 2);
    ctx.fill();
    if (calib.b) {
      const b = { x: v.x + calib.b.x * v.w, y: v.y + calib.b.y * v.h };
      ctx.beginPath();
      ctx.arc(b.x, b.y, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
  }

  legend(ctx, ch, v, k, live, values);
}

type Box = { x: number; y: number; w: number; h: number };
const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

function halo(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, k: number) {
  ctx.lineWidth = 3 * k;
  ctx.lineJoin = "round"; // miter spikes on glyph corners otherwise
  ctx.strokeStyle = "rgba(255,255,255,0.85)";
  ctx.strokeText(text, x, y);
  ctx.fillStyle = "#000";
  ctx.fillText(text, x, y);
}

/** Colour key (and scale bar when calibrated) in the bottom-left corner. */
function legend(ctx: CanvasRenderingContext2D, ch: number, v: typeof view, k: number, live: boolean, values: (number | null)[]) {
  const m = METRICS[metric];
  const pad = 6 * k,
    sw = 10 * k,
    lh = 15 * k;
  const title = `${tl(m.label)}${m.unit ? ` (${m.unit})` : ""} · ${layerLabel()}`;
  // ponytail: channel key is one row; wrap it if surveys show more than ~12 channels
  const keys =
    metric === "channel"
      ? [...new Set(values.filter((x): x is number => x != null))].sort((a, b) => a - b).map((f) => ({ t: `ch ${fmt(f)}`, c: valueColor(f) }))
      : m.legend.map((t, i) => ({ t, c: classColor(i) }));
  const items = keys.map((it) => ({ ...it, w: sw + 4 * k + ctx.measureText(it.t).width + 8 * k }));
  const w = Math.max(ctx.measureText(title).width, items.reduce((s, it) => s + it.w, 0)) + pad * 2;
  const h = lh * 2 + pad * 2;
  // on screen: pinned to the map's bottom-left corner whatever the zoom / pan (at "fit" the plan leaves
  // that strip free, see areaH); export: in the band under the plan
  const x0 = 10 * k,
    y0 = ch - 10 * k - h;
  ctx.fillStyle = "rgba(255,255,255,0.88)";
  ctx.fillRect(x0, y0, w, h);
  ctx.fillStyle = "#000";
  ctx.textBaseline = "middle";
  ctx.fillText(title, x0 + pad, y0 + pad + lh / 2);
  let x = x0 + pad;
  const y = y0 + pad + lh * 1.5;
  for (const it of items) {
    ctx.fillStyle = it.c;
    ctx.fillRect(x, y - sw / 2, sw, sw);
    ctx.fillStyle = "#000";
    ctx.fillText(it.t, x + sw + 4 * k, y);
    x += it.w;
  }

  const mPerPx = project!.mPerPx;
  if (mPerPx) {
    const mPerView = (mPerPx * project!.imageW) / v.w; // metres per canvas px
    const len = niceLength(150 * k * mPerView);
    const bw = len / mPerView;
    // on screen: beside the legend on the same white panel style; export: above the legend
    const label = `${len} m`;
    const bx = live ? x0 + w + 8 * k + pad : x0;
    const by = live ? y0 + h / 2 + 4 * k : y0 - 12 * k;
    if (live) {
      ctx.fillStyle = "rgba(255,255,255,0.88)";
      ctx.fillRect(bx - pad, y0, bw + 6 * k + ctx.measureText(label).width + pad * 2, h);
    }
    ctx.strokeStyle = "#000";
    ctx.lineWidth = 2 * k;
    ctx.beginPath();
    ctx.moveTo(bx, by - 4 * k);
    ctx.lineTo(bx, by);
    ctx.lineTo(bx + bw, by);
    ctx.lineTo(bx + bw, by - 4 * k);
    ctx.stroke();
    if (live) {
      ctx.fillStyle = "#000";
      ctx.fillText(label, bx + bw + 6 * k, by - 2 * k);
    } else halo(ctx, label, bx + bw + 6 * k, by - 2 * k, k);
  }
  ctx.textBaseline = "alphabetic";
}

async function exportPng() {
  if (!project || !img) return;
  const s = Math.min(1, EXPORT_MAX / Math.max(project.imageW, project.imageH));
  const w = Math.round(project.imageW * s),
    h = Math.round(project.imageH * s);
  const k = Math.max(1, Math.max(w, h) / 1200);
  // white band under the plan for the legend / scale bar / title, so they don't cover measurements
  const band = Math.round(72 * k);
  const out = document.createElement("canvas");
  out.width = w;
  out.height = h + band;
  const ctx = out.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, w, h + band);
  paint(ctx, h + band, { x: 0, y: 0, w, h }, w, h, k, false);
  ctx.font = `bold ${13 * k}px ` + getComputedStyle(document.body).fontFamily;
  ctx.textAlign = "right";
  halo(ctx, `${project.name} · ${new Date().toLocaleDateString()}`, w - 10 * k, h + band - 12 * k, k);
  const blob = await new Promise<Blob | null>((ok) => out.toBlob(ok, "image/png"));
  if (!blob) return host.status(tl("PNG export failed"));
  const tag = (isCheck() ? [metric, checkTarget] : [metric, sel.ssid, sel.band, sel.ap && apLabel(sel.ap), sel.bssid])
    .filter(Boolean)
    .join("-")
    .replace(/[^\w.-]+/g, "_");
  await api.saveFile(`${project.name}-${tag}.png`, new Uint8Array(await blob.arrayBuffer()), "png");
}

function renderSide() {
  const ssidSel = $<HTMLSelectElement>("sv-ssid");
  const bssidSel = $<HTMLSelectElement>("sv-bssid");
  const aps = $("sv-aps");
  const pts = $("sv-points");
  const mask = project?.maskFrac ?? DEFAULT_MASK;
  $<HTMLInputElement>("sv-opacity").value = String(Math.round((project?.opacity ?? DEFAULT_OPACITY) * 100));
  $<HTMLInputElement>("sv-gray").checked = !!project?.planGray;
  $<HTMLInputElement>("sv-tone").value = String(project?.planTone ?? 0);
  $<HTMLInputElement>("sv-mask").value = String(Math.round(mask * 100));
  $<HTMLSelectElement>("sv-metric").value = metric;
  // a channel map only makes sense within one band: "All" is off there
  $("sv-band")
    .querySelectorAll<HTMLButtonElement>("button")
    .forEach((b) => {
      setOn(b, (b.dataset.band || null) === sel.band);
      b.disabled = !b.dataset.band && metric === "channel";
    });
  $("sv-band-hint").hidden = metric !== "channel";
  $("sv-target-row").hidden = !isCheck();
  for (const id of ["sv-ssid", "sv-band"]) $(id).closest<HTMLElement>(".sv-row")!.hidden = isCheck();
  setHtml(
    $("sv-target"),
    checkedTargets()
      .map((t) => `<option value="${esc(t)}"${t === checkTarget ? " selected" : ""}>${esc(targetLabel(t))}</option>`)
      .join("") || `<option value="">${tl("Not measured yet")}</option>`,
  );
  renderScale();
  $<HTMLInputElement>("sv-checks").disabled = !host.checkTargets().length;
  for (const id of ["sv-save", "sv-export", "sv-scale-set"]) $<HTMLButtonElement>(id).disabled = !project;
  renderSaved();
  const secs = Math.round((scansPerPoint * host.intervalMs()) / 1000);
  $("sv-eta").textContent = instant ? tl("instant") : tl("≈ {n} s / point", { n: secs });
  $("sv-aps-n").textContent = $("sv-points-n").textContent = "";
  if (!project) {
    ssidSel.innerHTML = `<option value="">${tl("All SSIDs")}</option>`;
    $("sv-bssid-row").hidden = true;
    aps.innerHTML = "";
    pts.innerHTML = `<li class="sv-none">${tl("Open a floor plan to start.")}</li>`;
    return;
  }
  const bss = project.bss;
  const opt = (v: string, label: string, on: boolean) => `<option value="${esc(v)}"${on ? " selected" : ""}>${esc(label)}</option>`;
  // SSIDs with how many APs carry them, so the busy ones stand out
  const apsPer = new Map<string, Set<string>>();
  for (const b of visibleBssids()) {
    const s = ssidKey(bss[b]);
    if (!apsPer.has(s)) apsPer.set(s, new Set());
    apsPer.get(s)!.add(apKey(b, bss[b].apName));
  }
  if (sel.ssid != null && !apsPer.has(sel.ssid)) apsPer.set(sel.ssid, new Set()); // keep the pick visible while the filter hides it
  ssidSel.innerHTML =
    opt("", tl("All SSIDs"), sel.ssid == null) +
    [...apsPer.keys()]
      .sort()
      .map((s) => opt(s, `${showSsidKey(s)} (${apsPer.get(s)!.size} AP)`, s === sel.ssid))
      .join("");
  // BSSIDs only for the picked AP: hundreds of rows otherwise
  const apBssids = sel.ap == null ? [] : scopeBssids().filter((b) => apKey(b, bss[b].apName) === sel.ap).sort();
  $("sv-bssid-row").hidden = apBssids.length < 2;
  bssidSel.innerHTML =
    opt("", tl("All BSSIDs of this AP"), sel.bssid == null) + apBssids.map((b) => opt(b, `${b} · ${ssidLabel(bss[b])} · ch ${bss[b].channel}`, b === sel.bssid)).join("");
  const groups = apGroups(scopeBssids());
  $("sv-ap-focus").innerHTML = sel.ap == null ? "" : `${tl("Map shows <b>{ap}</b> only", { ap: esc(apLabel(sel.ap)) })} <button data-unfocus>${tl("Show all")}</button>`;
  $("sv-ap-focus").hidden = sel.ap == null;

  const cols = AP_COLS.filter((c) => !apView.hidden.includes(c.key));
  const sc = AP_COLS.find((c) => c.key === apView.sort) ?? AP_COLS[0];
  const dir = apView.asc ? 1 : -1;
  const rows = groups.slice().sort((a, b) => {
    const x = sc.sort(a),
      y = sc.sort(b);
    return (x < y ? -1 : x > y ? 1 : b.best - a.best) * dir;
  });
  const arrow = (k: string) => (apView.sort === k ? `<span class="arrow">${apView.asc ? "▲" : "▼"}</span>` : "");
  $("sv-aps-n").textContent = rows.length ? String(rows.length) : "";
  $("sv-points-n").textContent = project.points.length ? String(project.points.length) : "";
  const apHtml =
    `<tr>${cols.map((c) => `<th data-sort="${c.key}" data-kbd tabindex="0" class="${c.num ? "num" : ""}" title="${esc(tl(c.title ?? c.label))}">${tl(c.label)}${arrow(c.key)}</th>`).join("")}<th class="act"></th></tr>` +
    rows
      .map(
        (g) =>
          `<tr data-ap="${esc(g.key)}" data-kbd tabindex="0" class="${sel.ap === g.key ? "sel" : ""}">` +
          cols.map((c) => `<td class="${c.num ? "num" : ""}" title="${c.html(g).replace(/<[^>]+>/g, "")}">${c.html(g)}</td>`).join("") +
          `<td>${project!.apPos?.[g.key] ? `<button data-unplace="${esc(g.key)}" title="${tl("Use the estimated position")}" aria-label="${tl("Use the estimated position")}">↺</button>` : ""}</td></tr>`,
      )
      .join("") +
    (rows.length ? "" : `<tr><td class="sv-none" colspan="${cols.length + 1}">${tl(sel.ssid != null || sel.band ? "No AP heard for this SSID / band." : "No AP heard.")}</td></tr>`);
  keepFocus(aps, ["data-sort", "data-ap", "data-unplace"], () => (aps.innerHTML = apHtml));

  // each point's value for the current layer / metric, so weak spots can be found from the list
  const lb = layerBssids();
  const radios = radiosOf();
  const m = METRICS[metric];
  const unit = ({ dB: " dB", ms: " ms", "%": "%" } as Record<string, string>)[m.unit] ?? "";
  const valHtml = (p: SurveyPoint) => {
    const v = pointValue(p, lb, radios);
    return noData(v)
      ? `<span class="val none" title="${tl(m.label)}: ${tl("no data")}">–</span>`
      : `<span class="val" title="${tl(m.label)}"><i class="lvl" style="background:${valueColor(v)}"></i>${fmt(v)}${Number.isFinite(v) ? unit : ""}</span>`;
  };
  const ptHtml = project.points.length
    ? project.points
        .map((p, i) => {
          const [cls, status] =
            measuring?.id === p.id
              ? ["busy", measuring.checking ? tl("Checking…") : tl("Measuring {n}/{all}…", { n: scansPerPoint - measuring.left, all: scansPerPoint })]
              : stalled?.id === p.id && !stalled.checks
                ? ["err", tl("Scan failed")]
                : p.scans
                  ? ["", `${isCheck() && p.checks ? checksTime(p) : new Date(p.t).toLocaleTimeString()} · ${Object.keys(p.rssi).length} BSS`]
                  : ["muted", tl("Not measured")];
          return `<li data-point="${esc(p.id)}" data-kbd tabindex="0" class="${p.id === selectedPoint ? "sel" : ""}"><span class="no">${i + 1}</span>${valHtml(p)}<span class="st ${cls}">${status}</span>
        <button data-remeasure="${esc(p.id)}" title="${tl("Measure again (R)")}" aria-label="${tl("Measure point {no} again", { no: i + 1 })}">↻</button><button data-del="${esc(p.id)}" title="${tl("Delete (Del)")}" aria-label="${tl("Delete point {no}", { no: i + 1 })}">×</button></li>`;
        })
        .join("")
    : `<li class="sv-none">${tl("Click the map where you stand to measure the first point.")}</li>`;
  keepFocus(pts, ["data-point", "data-remeasure", "data-del"], () => (pts.innerHTML = ptHtml));
  if (selectedPoint) pts.querySelector(`li[data-point="${CSS.escape(selectedPoint)}"]`)?.scrollIntoView({ block: "nearest" });
}

function renderScale() {
  const mask = project?.maskFrac ?? DEFAULT_MASK;
  const diagM = project?.mPerPx ? Math.hypot(project.imageW, project.imageH) * project.mPerPx : 0;
  $("sv-mask-v").textContent = diagM ? `${(mask * diagM).toFixed(1)} m` : `${Math.round(mask * 100)}%`;
  $("sv-scale-text").textContent = !project?.mPerPx
    ? tl("not set")
    : `${(project.imageW * project.mPerPx).toFixed(1)} × ${(project.imageH * project.mPerPx).toFixed(1)} m`;
  $("sv-scale-set").textContent = tl(calib ? "Cancel" : "Set…");
  $("sv-scale-input").hidden = !calib?.b;
}

// ───────────────────────── interaction ─────────────────────────

function hit(x: number, y: number): { point?: SurveyPoint; marker?: ApGroup } | null {
  if (!project) return null;
  // nearest within reach, so close neighbours still pick the one under the pointer
  let best: { point?: SurveyPoint; marker?: ApGroup } | null = null;
  let bd = HIT_R;
  for (const p of project.points) {
    const d = Math.hypot(view.x + p.x * view.w - x, view.y + p.y * view.h - y);
    if (d < bd) [best, bd] = [{ point: p }, d];
  }
  if (best) return best;
  for (const m of markers) {
    const d = Math.hypot(m.x - x, m.y - y);
    if (d < bd) [best, bd] = [{ marker: m.group }, d];
  }
  return best;
}

function tooltip(h: { point?: SurveyPoint; marker?: ApGroup }): string {
  const bss = project!.bss;
  if (h.marker) {
    const g = h.marker;
    const how = project!.apPos?.[g.key] ? tl("placed") : tl("estimated position — drag to place");
    return `<b>${esc(g.label)}</b> (${how})<br>${esc(g.ssids.join(", "))} · ch ${esc(g.channels.join(","))}<br>${tl("best {dbm} dBm at {n} point(s)", { dbm: g.best, n: g.heard })}`;
  }
  const p = h.point!;
  const set = new Set(layerBssids());
  const top = Object.entries(p.rssi)
    .filter(([b]) => set.has(b))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([b, v]) => {
      const n = p.noise?.[b];
      return esc(`${v} dBm${n != null ? ` (SNR ${v - n})` : ""} · ${ssidLabel(bss[b])} · ch${bss[b].channel} · ${b}`);
    });
  const checks = Object.entries(p.checks ?? {}).map(([t, c]) => esc(`${t}: ${fmtMs(c.ms)}, ${tl("{n}% lost", { n: Math.round(c.loss * 100) })}${p.checksT === p.t ? "" : ` (${checksTime(p)})`}`));
  return `<b>${tl("Point #{no}", { no: project!.points.indexOf(p) + 1 })}</b> <small>${tl("drag to move")}</small><br>${[...(top.length ? top : [tl("nothing heard")]), ...checks].join("<br>")}`;
}

async function readFile(input: HTMLInputElement, as: "text" | "dataURL"): Promise<string | null> {
  const f = input.files?.[0];
  input.value = "";
  if (!f) return null;
  const r = new FileReader();
  const done = new Promise<string>((ok, ng) => {
    r.onload = () => ok(r.result as string);
    r.onerror = () => ng(r.error);
  });
  if (as === "text") r.readAsText(f);
  else r.readAsDataURL(f);
  return done;
}

function zoomAt(factor: number, cx: number, cy: number) {
  const nz = Math.max(1, Math.min(MAX_ZOOM, zoom * factor));
  if (!project || nz === zoom) return;
  const u = (cx - view.x) / view.w,
    v = (cy - view.y) / view.h;
  const w = (view.w / zoom) * nz,
    h = (view.h / zoom) * nz;
  const cv = canvas();
  pan = { x: cx - u * w - (cv.clientWidth - w) / 2, y: cy - v * h - (areaH(cv.clientHeight) - h) / 2 };
  zoom = nz;
  draw();
}

function zoomCentre(factor: number) {
  const cv = canvas();
  zoomAt(factor, cv.clientWidth / 2, cv.clientHeight / 2);
}

function setHand(on: boolean) {
  hand = on;
  setOn($("sv-hand"), on);
  canvas().style.cursor = on ? "grab" : "crosshair";
}

function zoomFit() {
  zoom = 1;
  pan = { x: 0, y: 0 };
  draw();
}

const toImage = (ox: number, oy: number) => ({ x: (ox - view.x) / view.w, y: (oy - view.y) / view.h });
const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

function clickAt(ox: number, oy: number) {
  if (!project) return;
  const { x, y } = toImage(ox, oy);
  const inside = x >= 0 && x <= 1 && y >= 0 && y <= 1;
  if (calib) {
    if (!inside || calib.b) return;
    if (!calib.a) {
      calib.a = { x, y };
      host.status(tl("Scale: click the second point"));
    } else {
      calib.b = { x, y };
      host.status(tl("Scale: enter the real distance between the two points"));
    }
    render();
    if (calib.b) $<HTMLInputElement>("sv-scale-m").focus();
    return;
  }
  const hh = hit(ox, oy);
  if (stalled && !hh) stalled = null; // moving on: the failed point stays in the list as "Not measured"
  if (hh?.marker) {
    sel = { ...sel, ap: hh.marker.key, bssid: null };
    return render();
  }
  if (hh?.point) {
    selectedPoint = hh.point.id;
    return render();
  }
  if (!inside) return;
  if (measuring) {
    host.status(tl("Still measuring the previous point — wait for it or press Esc to cancel"));
    flashStatus();
    return;
  }
  const pt: SurveyPoint = { id: crypto.randomUUID(), x, y, t: Date.now(), scans: 0, rssi: {} };
  project.points.push(pt);
  pushUndo(tl("Point #{no} added", { no: project.points.length }), () => {
    if (!project) return;
    project.points = project.points.filter((p) => p !== pt);
    if (measuring?.id === pt.id) measuring = null;
    if (stalled?.id === pt.id) stalled = null;
    if (selectedPoint === pt.id) selectedPoint = null;
  });
  measure(pt, true);
}

/** Nudge the banner when a click is refused, so the eye finds why. */
function flashStatus() {
  $("sv-status").animate?.([{ transform: "translateX(-50%) scale(1.06)" }, { transform: "translateX(-50%) scale(1)" }], { duration: 220, easing: "cubic-bezier(0.16, 1, 0.3, 1)" });
}

function cancelCalib() {
  calib = null;
  host.status("");
  render();
}

function applyScale() {
  const input = $<HTMLInputElement>("sv-scale-m");
  const m = Number(input.value);
  if (!project || !calib?.a || !calib.b) return;
  const px = Math.hypot((calib.b.x - calib.a.x) * project.imageW, (calib.b.y - calib.a.y) * project.imageH);
  input.setCustomValidity(!(m > 0) ? tl("Enter a distance greater than 0") : px < 1 ? tl("The two points are too close together") : "");
  if (!input.reportValidity()) return;
  const prev = project.mPerPx; // undefined = no scale yet
  project.mPerPx = m / px;
  calib = null;
  pushUndo(tl("Scale set: {m} m", { m }), () => project && (project.mPerPx = prev));
  autosave();
  render();
}

export function setActive(on: boolean) {
  active = on;
  render();
}

export async function init(h: SurveyHost) {
  host = h;
  bindCanvas();
  bindSidebar();
  bindApList();
  bindPoints();
  bindKeys();
  bindFiles();
  // restore the last session
  try {
    const text = await api.autosaveRead();
    if (text) loadProject(parseProject(text));
  } catch {
    /* no or unreadable autosave */
  }
}

/** The map: click to measure, drag points / APs / the view, wheel to pan and zoom, hover tooltips. */
function bindCanvas() {
  const cv = canvas();
  const tip = $("sv-tip");

  // drag: empty area = pan, point = move it, AP marker = place the AP. Moved < 4px = click.
  let drag: {
    kind: "pan" | "point" | "ap";
    id: string;
    x: number;
    y: number;
    px: number;
    py: number;
    moved: boolean;
    click: boolean;
    from: { x: number; y: number } | null;
  } | null = null;
  cv.onpointerdown = (e) => {
    if ((e.button !== 0 && e.button !== 1) || !project) return;
    e.preventDefault(); // middle button: no autoscroll
    cv.setPointerCapture(e.pointerId);
    const panOnly = hand || e.button === 1;
    const hh = calib || panOnly ? null : hit(e.offsetX, e.offsetY);
    const kind = hh?.point ? "point" : hh?.marker ? "ap" : "pan";
    const id = hh?.point?.id ?? hh?.marker?.key ?? "";
    const pt = hh?.point;
    // where it was, for Undo
    const from = pt ? { x: pt.x, y: pt.y } : kind === "ap" ? project.apPos?.[id] ?? null : null;
    drag = { kind, id, x: e.offsetX, y: e.offsetY, px: pan.x, py: pan.y, moved: false, click: !panOnly, from };
    if (panOnly) cv.style.cursor = "grabbing";
  };
  cv.onauxclick = (e) => e.preventDefault();
  cv.onpointerup = (e) => {
    const d = drag;
    drag = null;
    if (!d) return;
    if (!d.click) cv.style.cursor = hand ? "grab" : "crosshair";
    if (!d.moved) return d.click ? clickAt(e.offsetX, e.offsetY) : undefined;
    if (d.kind === "point" && d.from) {
      const pt = project?.points.find((q) => q.id === d.id);
      const from = d.from;
      if (pt) pushUndo(tl("Point #{no} moved", { no: project!.points.indexOf(pt) + 1 }), () => Object.assign(pt, from));
    } else if (d.kind === "ap") {
      const from = d.from;
      pushUndo(tl(from ? "AP moved" : "AP placed"), () => {
        if (!project?.apPos) return;
        if (from) project.apPos[d.id] = from;
        else delete project.apPos[d.id];
      });
    }
    if (d.kind !== "pan") {
      autosave();
      render();
    }
  };
  cv.onpointercancel = () => (drag = null);
  cv.onwheel = (e) => {
    if (!project) return;
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 16 : 1;
    // trackpad pinch arrives as ctrl+wheel; ⌘/Ctrl + mouse wheel zooms too. Plain wheel / two-finger swipe pans.
    if (e.ctrlKey || e.metaKey) return zoomAt(Math.exp(-e.deltaY * unit * (e.ctrlKey ? 0.01 : 0.002)), e.offsetX, e.offsetY);
    pan = { x: pan.x - e.deltaX * unit, y: pan.y - e.deltaY * unit };
    draw();
  };

  cv.onpointermove = (e) => {
    if (drag && project) {
      if (!drag.moved && Math.hypot(e.offsetX - drag.x, e.offsetY - drag.y) < 4) return;
      drag.moved = true;
      tip.hidden = true;
      const at = toImage(e.offsetX, e.offsetY);
      const pos = { x: clamp01(at.x), y: clamp01(at.y) };
      if (drag.kind === "pan") {
        cv.style.cursor = "grabbing";
        pan = { x: drag.px + e.offsetX - drag.x, y: drag.py + e.offsetY - drag.y };
      } else if (drag.kind === "point") {
        const p = project.points.find((q) => q.id === drag!.id);
        if (p) Object.assign(p, pos);
      } else {
        (project.apPos ??= {})[drag.id] = pos;
      }
      return draw();
    }
    const hh = calib ? null : hit(e.offsetX, e.offsetY);
    cv.style.cursor = !project ? "default" : hand ? "grab" : hh ? "move" : "crosshair";
    if (!hh) {
      tip.hidden = true;
      return;
    }
    tip.innerHTML = tooltip(hh);
    tip.hidden = false;
    placeTip(tip, e, cv.clientWidth);
  };
  cv.onmouseleave = () => (tip.hidden = true);
  new ResizeObserver(() => draw()).observe(cv.parentElement!);
}

/** Sidebar width, zoom buttons, layer picks, display sliders, scale calibration. */
function bindSidebar() {
  // sidebar width: drag the splitter, double-click to reset (persisted per machine)
  const surveyEl = $("survey");
  const setSide = (w: string | null) => (w ? surveyEl.style.setProperty("--side", w) : surveyEl.style.removeProperty("--side"));
  setSide(load("wifisight.svSide"));
  const split = $("sv-splitter");
  split.onpointerdown = (e) => {
    e.preventDefault();
    split.setPointerCapture(e.pointerId);
    const rect = surveyEl.getBoundingClientRect();
    split.onpointermove = (ev) => setSide(`${Math.round(Math.max(260, Math.min(rect.width - 320, rect.right - ev.clientX)))}px`);
    split.onpointerup = () => {
      split.onpointermove = null;
      save("wifisight.svSide", surveyEl.style.getPropertyValue("--side"));
    };
  };
  split.ondblclick = () => {
    setSide(null);
    save("wifisight.svSide", null);
  };
  $("sv-zoom-in").onclick = () => zoomCentre(1.5);
  $("sv-hand").onclick = () => setHand(!hand);
  $("sv-zoom-out").onclick = () => zoomCentre(1 / 1.5);
  $("sv-zoom-fit").onclick = zoomFit;

  $<HTMLSelectElement>("sv-ssid").onchange = (e) => {
    sel.ssid = (e.target as HTMLSelectElement).value || null;
    // channel map: move to a band this SSID uses if the current one has none of it
    if (metric === "channel" && !bandsInScope().includes(sel.band!)) sel.band = null;
    render();
  };
  $("sv-band").onclick = (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button");
    if (!b || b.disabled) return;
    sel.band = (b.dataset.band as Band) || null;
    render();
  };
  $<HTMLSelectElement>("sv-bssid").onchange = (e) => {
    sel.bssid = (e.target as HTMLSelectElement).value || null;
    render();
  };
  $<HTMLSelectElement>("sv-metric").onchange = (e) => {
    metric = (e.target as HTMLSelectElement).value as Metric; // channel → normalizeSel picks a band
    render();
  };
  $<HTMLSelectElement>("sv-target").onchange = (e) => {
    checkTarget = (e.target as HTMLSelectElement).value;
    render();
  };
  $("sv-ap-focus").onclick = (e) => {
    if (!(e.target as HTMLElement).closest("[data-unfocus]")) return;
    sel = { ...sel, ap: null, bssid: null };
    render();
  };
  $<HTMLSelectElement>("sv-n").onchange = (e) => {
    const v = Number((e.target as HTMLSelectElement).value);
    instant = v === 0;
    scansPerPoint = Math.max(1, v);
    renderSide();
  };

  // display sliders: redraw while dragging, save on release
  const opacity = $<HTMLInputElement>("sv-opacity");
  const mask = $<HTMLInputElement>("sv-mask");
  opacity.oninput = () => {
    if (!project) return;
    project.opacity = Number(opacity.value) / 100;
    draw();
  };
  mask.oninput = () => {
    if (!project) return;
    project.maskFrac = Number(mask.value) / 100;
    renderScale();
    draw();
  };
  opacity.onchange = mask.onchange = () => autosave();
  const tone = $<HTMLInputElement>("sv-tone");
  tone.oninput = () => {
    if (!project) return;
    project.planTone = Number(tone.value);
    draw();
  };
  tone.onchange = () => autosave();
  tone.ondblclick = () => {
    tone.value = "0";
    tone.oninput!(new Event("input"));
    autosave();
  };
  $<HTMLInputElement>("sv-gray").onchange = (e) => {
    if (!project) return;
    project.planGray = (e.target as HTMLInputElement).checked;
    draw();
    autosave();
  };

  const checksBox = $<HTMLInputElement>("sv-checks");
  checksBox.checked = load("wifisight.svChecks") === "1";
  checksBox.onchange = () => save("wifisight.svChecks", checksBox.checked ? "1" : "0");
  const beepBox = $<HTMLInputElement>("sv-beep");
  beepBox.checked = load("wifisight.beep") === "1";
  beepBox.onchange = () => save("wifisight.beep", beepBox.checked ? "1" : "0");

  // scale calibration
  $("sv-scale-set").onclick = () => {
    if (!project) return;
    calib = calib ? null : {};
    host.status(calib ? tl("Scale: click the first of two points with a known distance") : "");
    render();
  };
  $("sv-scale-ok").onclick = applyScale;
  $("sv-scale-cancel").onclick = cancelCalib;
  $("sv-scale-m").onkeydown = (e) => {
    if (e.key === "Enter") applyScale();
  };
  $<HTMLInputElement>("sv-scale-m").oninput = (e) => (e.target as HTMLInputElement).setCustomValidity("");
}

function bindApList() {
  // AP list: click header = sort, Columns / right-click header = show/hide columns
  try {
    const saved = JSON.parse(load(AP_VIEW_KEY) ?? "null");
    if (saved?.sort) apView = saved;
  } catch {
    /* default view */
  }
  const openCols = (at: HTMLElement | MouseEvent) =>
    popupMenu(
      columnItems(AP_COLS.slice(1), apView.hidden, (k) => {
        apView.hidden = apView.hidden.includes(k) ? apView.hidden.filter((x) => x !== k) : [...apView.hidden, k];
        saveApView();
        renderSide();
      }),
      at,
    );
  $("sv-ap-cols").onclick = () => openCols($("sv-ap-cols"));
  $("sv-aps").oncontextmenu = (e) => {
    if (!(e.target as HTMLElement).closest("th")) return;
    e.preventDefault();
    openCols(e);
  };

  $("sv-aps").onclick = (e) => {
    const t = e.target as HTMLElement;
    const th = t.closest<HTMLElement>("th[data-sort]");
    if (th) {
      const k = th.dataset.sort!;
      if (apView.sort === k) apView.asc = !apView.asc;
      else apView = { ...apView, sort: k, asc: !AP_COLS.find((c) => c.key === k)!.num };
      saveApView();
      return renderSide();
    }
    if (t.dataset.unplace && project?.apPos) {
      const k = t.dataset.unplace;
      const was = project.apPos[k];
      delete project.apPos[k];
      pushUndo(tl("AP back to its estimated position"), () => project && ((project.apPos ??= {})[k] = was));
      autosave();
      return render();
    }
    const tr = t.closest<HTMLElement>("tr[data-ap]");
    if (!tr) return;
    sel = { ...sel, ap: sel.ap === tr.dataset.ap ? null : tr.dataset.ap!, bssid: null };
    render();
  };
}

/** Points list, the status banner over the map and the Undo toast. */
function bindPoints() {
  $("sv-points").onclick = (e) => {
    const t = e.target as HTMLElement;
    const pt = (id?: string) => project?.points.find((p) => p.id === id);
    if (t.dataset.del) return deletePoint(t.dataset.del);
    if (t.dataset.remeasure) {
      if (measuring) return host.status(tl("Still measuring the previous point — wait for it or press Esc to cancel"));
      const p = pt(t.dataset.remeasure);
      if (p) measure(p);
      return;
    }
    const li = t.closest<HTMLElement>("li[data-point]");
    if (li) {
      selectedPoint = li.dataset.point!;
      render();
    }
  };
  $("sv-status").onclick = (e) => {
    const act = (e.target as HTMLElement).closest<HTMLElement>("[data-st]")?.dataset.st;
    if (act === "cancel") cancelMeasure();
    else if (act === "resume") {
      host.ensureRunning();
      render();
    } else if (act === "calib-cancel") {
      cancelCalib();
    } else if (act === "retry" && stalled) {
      const p = project?.points.find((q) => q.id === stalled!.id);
      if (p) measure(p, !p.scans);
    } else if (act === "keep") {
      stalled = null;
      render();
    } else if (act === "discard" && stalled) {
      deletePoint(stalled.id);
    }
  };
  $("sv-toast").onclick = (e) => {
    if ((e.target as HTMLElement).closest("[data-undo]")) undoLast();
  };
}

function bindKeys() {
  document.addEventListener("keydown", (e) => {
    const t = e.target as HTMLElement;
    if (!active || !project || t.matches("input, select, textarea") || document.querySelector("dialog[open]")) return;
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && (e.key === "z" || e.key === "Z")) {
      e.preventDefault();
      return undoLast();
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "Escape") {
      if (measuring) return cancelMeasure();
      if (calib) return cancelCalib();
      if (stalled) {
        stalled = null;
        return render();
      }
      if (selectedPoint) {
        selectedPoint = null;
        return render();
      }
      return;
    }
    if ((e.key === "r" || e.key === "R") && selectedPoint && !measuring) {
      const p = project.points.find((q) => q.id === selectedPoint);
      if (p) measure(p, !p.scans);
      return;
    }
    if (e.key === "+" || e.key === "=") return zoomCentre(1.5);
    if (e.key === "-") return zoomCentre(1 / 1.5);
    if (e.key === "0") return zoomFit();
    if (e.key === "h" || e.key === "H") return setHand(!hand);
    if (!selectedPoint || t.matches("button")) return;
    if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      deletePoint(selectedPoint);
    }
  });
}

function bindFiles() {
  // floor plan / project files
  $("sv-open-plan").onclick = $("sv-empty-open").onclick = () => $("sv-file-plan").click();
  $("sv-open").onclick = () => $("sv-file-proj").click();
  $("sv-export").onclick = () => exportPng();
  $<HTMLInputElement>("sv-file-plan").onchange = async (e) => {
    const input = e.target as HTMLInputElement;
    const name = input.files?.[0]?.name.replace(/\.[^.]+$/, "") ?? "survey";
    const url = await readFile(input, "dataURL");
    if (!url) return;
    if (!(await confirmReplace(tl("Start a new survey?")))) return;
    const im = new Image();
    im.onload = () => replaceProject({ app: "wifisight", kind: "survey", version: 1, name, image: url, imageW: im.naturalWidth, imageH: im.naturalHeight, bss: {}, points: [] });
    im.onerror = () => host.status(tl("Could not load that image (use PNG / JPEG)"));
    im.src = url;
  };
  $<HTMLInputElement>("sv-file-proj").onchange = async (e) => {
    try {
      const text = await readFile(e.target as HTMLInputElement, "text");
      if (!text) return;
      const next = parseProject(text);
      if (!(await confirmReplace(tl("Open “{name}”?", { name: next.name })))) return;
      replaceProject(next);
    } catch (err) {
      host.status(`${tl("Could not open that file")}: ${err instanceof SyntaxError ? tl("not valid JSON") : String(err).replace(/^Error: /, "")}`);
    }
  };
  $("sv-save").onclick = async () => {
    if (!project) return;
    await api.saveFile(`${project.name}.survey.json`, JSON.stringify(project), "json");
  };
}
