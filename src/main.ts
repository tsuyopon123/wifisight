import * as api from "./api";
import { ChartView, type Tab } from "./charts";
import * as survey from "./survey";
import * as timeline from "./timeline";
import { LINK_MS } from "./history";
import { detailsText, renderDetails } from "./details";
import { bindColumns, renderBody, renderHead, sortTracks, toCsv, type TableState } from "./table";
import { renderLoad } from "./loadview";
import { eventKind, eventsCsv, gaps, linkChange, linkText } from "./link";
import { changesCsv, concerns, detect, newWatcher, recording } from "./changes";
import { checkError, DEFAULT_TARGETS, fmtMs, makeTarget, MAX_TARGETS, parseTargets, RECORDS, stats, targetLabel, type CheckSample } from "./checks";
import { installMenuBar, popupMenu, type MenuEntry } from "./menu";
import { actions, explain, isStale } from "./errors";
import { isJa, LANG_KEY, setLang, setLive, tl, tlBackend, type Key } from "./i18n";
import type { ApEvent, Band, BssInfo, LinkEvent, LinkInfo, Snapshot, Track } from "./types";
import { $, colorFor, csvCell, esc, fmtAgo, isLight, keepFocus, load, matchFilter, placeTip, save, setHtml, setOn, HIDDEN, ssidLabel } from "./util";

setLang(load(LANG_KEY) ?? ""); // first: it reads the English page

const ALL_BANDS: Band[] = ["2.4", "5", "6"];
/** Text people copy out of the app; the same list as `user-select: text` in styles.css. */
const SELECTABLE = "#details, #roams-table td, #changes-table td, .err-raw, #probe-status";
const onMac = navigator.userAgent.includes("Macintosh");

const state = {
  running: true,
  intervalMs: 0,
  iface: null as string | null,
  probe: null as string | null,
  mode: "scanner" as "scanner" | "survey" | "checks" | "timeline",
  bands: new Set<Band>(ALL_BANDS),
  filter: "",
  showHidden: true,
  onlyCurrent: false,
  charts: true,
  tab: "signal" as Tab,
  historyMs: 300000,
  tracks: new Map<string, Track>(),
  latestScan: 0,
  scanCount: 0,
  scanSeq: 0, // bumped per scan, failed scan and pause/resume, so the signal chart can tell "BSS missed" from "slow interval"
  lastInterface: "",
  connLabel: "",
  link: null as LinkInfo | null,
  linkEvents: [] as LinkEvent[], // the latest 1000; the Timeline keeps them on disk
  apEvents: [] as ApEvent[], // capped like linkEvents
  watch: load("wifisight.watch") ?? "", // filter for the AP change log: what to show, not what to record
  checksOn: load("wifisight.checks") === "1",
  checkTargets: parseTargets(load("wifisight.checkTargets") ?? DEFAULT_TARGETS),
  checks: new Map<string, CheckSample[]>(), // per target; an hour at most
  os: "",
  installable: false,
  location: null as string | null,
  lastError: "", // last scan failure, cleared by the next good scan
  table: { sortKey: "rssi", sortAsc: false, selected: null } as TableState,
};

let watcher = newWatcher();
const chart = new ChartView($<HTMLCanvasElement>("chart"));
const checksChart = new ChartView($<HTMLCanvasElement>("checks-chart"));
let checksHistoryMs = 300000;
let checksSince = 0; // when they were switched on
let timer: number | undefined;
let scanning = false;
let gen = 0; // bumped by dropScans; scans started before it are dropped
let linkBusy = false;
let checksGen = 0; // bumped when the results so far no longer apply
const checksBusy = new Set<string>();
let probeOs = ""; // of the probe in the settings, once it has answered
let linkGen = 0; // bumped when the interface / probe changes, so the switch isn't logged as a roam
let linkKnown = false; // the first answer after a reset only sets the baseline
let linkLow: number | null = null; // weakest signal since the Timeline's last record of the link
let linkRecorded = 0; // when that was
let linkSeen = false; // since the last reset

function passesFilters(t: Track, bands = true): boolean {
  return (!bands || state.bands.has(t.info.band)) && (state.showHidden || !t.info.hidden) && matchFilter(t, state.filter);
}

function visibleTracks(): Track[] {
  return [...state.tracks.values()].filter(
    (t) => passesFilters(t) && (!state.onlyCurrent || t.lastSeen >= state.latestScan),
  );
}

const isWatched = (b: BssInfo) => matchFilter({ info: b } as Track, state.watch);

const selectedTrack = () => (state.table.selected ? state.tracks.get(state.table.selected) : undefined);

function ingest(s: Snapshot, old: boolean) {
  const ts = s.timestampMs;
  state.scanSeq++;
  // MLO = the OS reports ≥2 connected BSSIDs of one AP MLD (Linux lists every link; macOS/Windows only one)
  const conn = s.bss.filter((b) => b.connected).sort((a, b) => a.freqMhz - b.freqMhz);
  const links = (b: (typeof conn)[0]) => (b.mld ? conn.filter((c) => c.mld === b.mld).length : 1);
  state.connLabel = conn.length
    ? `${tl("connected")}: ${conn[0].ssid} · ${conn.map((b) => `${b.band} GHz ch ${b.channel}`).join(" + ")}${links(conn[0]) > 1 ? " (MLO)" : ""}`
    : "";
  // the change log is for a radio that stays put; in a survey APs come and go because the user walks
  if (state.mode !== "survey" && !isStale(s)) logChanges(detect(watcher, s.bss, ts));
  for (const b of s.bss) {
    let t = state.tracks.get(b.bssid);
    if (!t) {
      t = { info: b, color: colorFor(b.bssid), history: [], firstSeen: ts, lastSeen: ts, minRssi: b.rssiDbm, maxRssi: b.rssiDbm, hidden: false };
      state.tracks.set(b.bssid, t);
    }
    t.info = b;
    t.mlo = b.connected && links(b) > 1;
    t.lastSeen = ts;
    t.minRssi = Math.min(t.minRssi, b.rssiDbm);
    t.maxRssi = Math.max(t.maxRssi, b.rssiDbm);
    t.history.push({ t: ts, rssi: b.rssiDbm, n: state.scanSeq });
  }
  // keep 60 min of history max
  const cutoff = ts - 3600000;
  for (const t of state.tracks.values()) {
    while (t.history.length && t.history[0].t < cutoff) t.history.shift();
  }
  state.latestScan = ts;
  state.scanCount++;
  state.lastInterface = s.interface;
  const warnings = s.warnings.map(tlBackend);
  setWarning(warnings.join(" · "), warnings.join("\n"));
  if (old) survey.onScanDropped();
  else survey.onSnapshot(s);
}

/** Status-bar warning; `detail` goes in the tooltip. */
function setWarning(text: string, detail = text) {
  $("st-warn").textContent = text;
  $("st-warn").title = detail;
}

function render() {
  survey.render();
  const rows = sortTracks(visibleTracks(), state.table);
  const now = Date.now();
  const thead = $("bss-table").querySelector("thead")!;
  keepFocus(thead, ["data-sort"], () => renderHead(thead, state.table));
  renderBody($("bss-table").querySelector("tbody")!, rows, state.table, now, state.latestScan);
  setEmpty(!state.scanCount ? (state.lastError ? "error" : "scanning") : rows.length ? null : state.tracks.size ? "filtered" : "none");
  renderNotice();
  renderChart();
  if ($<HTMLDialogElement>("dlg-changes").open) renderChanges();
  const sel = selectedTrack();
  $("details").hidden = !sel;
  if (sel) renderDetails($("details"), sel);
  const cur = rows.filter((t) => t.lastSeen >= state.latestScan).length;
  $("st-count").textContent = tl("{cur} current / {shown} shown / {total} total BSS", { cur, shown: rows.length, total: state.tracks.size });
  renderStatus();
  renderViewButton();
}

/** Lit while its menu hides networks, so an incomplete list isn't a mystery. */
function renderViewButton() {
  $("btn-view").classList.toggle("on", !state.showHidden || (state.mode === "scanner" && state.onlyCurrent));
}

function renderStatus() {
  const scan = state.latestScan
    ? `${state.lastInterface} · ${tl("scan #{n} at {time}", { n: state.scanCount, time: new Date(state.latestScan).toLocaleTimeString() })}${state.running ? "" : ` (${tl("paused")})`}${state.connLabel ? " · " + state.connLabel : ""}`
    : "";
  $("st-scan").textContent = [scan, state.link && linkText(state.link)].filter(Boolean).join(" · ");
  const n = state.linkEvents.filter((e) => eventKind(e) === "roam").length;
  $("st-roams").hidden = !state.linkEvents.length;
  $("st-roams").textContent = tl(n === 1 ? "{n} roam" : "{n} roams", { n });
  if ($<HTMLDialogElement>("dlg-roams").open) renderRoams();
  const c = shownChanges().length;
  $("st-changes").hidden = !state.scanCount && !state.apEvents.length;
  $("st-changes").textContent = tl(!c ? "No AP changes" : c === 1 ? "{n} AP change" : "{n} AP changes", { n: c }) + (notRecording() ? ` (${tl("not recording")})` : "");
}

/** Forget the current link (and drop polls in flight): the next answer comes from another radio. */
function resetLink() {
  state.link = null;
  linkGen++;
  linkKnown = false;
  linkLow = null;
  linkSeen = false;
}

/** Tell the Timeline where its measurements come from, from now on. */
const recordSource = () =>
  timeline.record({ k: "source", t: Date.now(), name: `${state.probe ? `probe ${state.probe}` : "this computer"}${state.iface ? `, ${state.iface}` : ""}` });

/** For the Timeline: every few seconds, and at once when the AP changed. */
function recordLink(l: LinkInfo | null, ev: LinkEvent | null) {
  // macOS and Windows also say "no link" when they lack location access: believe it only after there was one
  linkSeen ||= !!l;
  if (!linkSeen && !/linux$/.test(state.probe && !api.isProbePage ? probeOs : state.os)) return;
  const t = Date.now();
  const ap = l && (apName(l.bssid) || l.bssid);
  if (ev) {
    timeline.record({ k: "roam", t: ev.t, e: ev, from: ev.from ? apName(ev.from) || ev.from : "", to: ap ?? "" });
    linkLow = null;
  }
  if (l?.rssiDbm != null) linkLow = Math.min(linkLow ?? 0, l.rssiDbm);
  if (!ev && t - linkRecorded < LINK_MS - 500) return;
  timeline.record({ k: "link", t, rssi: l && linkLow, tx: l?.txMbps ?? null, ap });
  linkRecorded = t;
  linkLow = null;
}

/** Every second, independent of scanning: roaming tests run with scans paused (scans disturb roaming). */
async function pollLink() {
  if (linkBusy || !api.hasBackend) return;
  linkBusy = true;
  const g = linkGen;
  try {
    const l = await api.linkInfo(state.iface, state.probe);
    if (g !== linkGen) return;
    const ev = linkKnown ? linkChange(state.link, l, Date.now()) : null;
    if (ev && state.linkEvents.push(ev) > 1000) state.linkEvents.shift();
    state.link = l;
    linkKnown = true;
    recordLink(l, ev);
    renderStatus();
  } catch {
    // probe without /link, or a transient failure: keep the last state rather than log a fake disconnect
  } finally {
    linkBusy = false;
  }
}

/** Every 5 s, scanning or not. Each target on its own, so one that times out doesn't slow the others down. */
function pollChecks() {
  if (state.checksOn && api.hasBackend) state.checkTargets.forEach(runCheck);
}

async function runCheck(target: string) {
  if (checksBusy.has(target)) return;
  checksBusy.add(target);
  const g = checksGen;
  const t = Date.now();
  const scan = t < radioBusyUntil; // only at the start: one that times out nearly always meets the next scan
  let s: Omit<CheckSample, "t" | "scan">;
  try {
    const r = await api.netCheck(target, 1, state.probe);
    s = { ms: r.ok ? (r.ms[0] ?? null) : null, detail: r.detail };
  } catch (e) {
    s = { ms: null, detail: checkError(e), error: true };
  }
  if (g !== checksGen) return;
  checksBusy.delete(target);
  timeline.record({ k: "check", t, target, ms: s.ms == null ? null : Math.round(s.ms * 100) / 100, ...(scan && { scan }), ...(s.error && { err: true }) });
  state.checks.set(target, [...(state.checks.get(target) ?? []), { t, ...s, scan }].slice(-720));
  renderChecks();
}

/** The targets, or where they are checked from, changed: forget the results, but those of `keep`. */
function resetChecks(keep: string[] = []) {
  checksGen++;
  checksBusy.clear(); // an unreachable probe would block the new ones until its timeout
  for (const t of [...state.checks.keys()]) if (!keep.includes(t)) state.checks.delete(t);
  renderChecks();
}

function setTargets(targets: string[]) {
  state.checkTargets = targets;
  save("wifisight.checkTargets", targets.join("\n"));
  resetChecks(targets);
  pollChecks();
  survey.render(); // offers them too
}

/** The latest result, unless it is from before the checks were switched on again. */
function latest(target: string): CheckSample | undefined {
  const s = state.checks.get(target)?.slice(-1)[0];
  return s && s.t >= checksSince ? s : undefined;
}

function renderChecks() {
  const targets = state.checksOn ? state.checkTargets : [];
  const st = $("st-checks");
  st.hidden = !targets.length;
  const ok = targets.filter((t) => latest(t)?.ms != null).length;
  st.textContent = targets.some(latest) ? tl("checks {ok}/{all} OK", { ok, all: targets.length }) : tl("checks…");
  st.classList.toggle("warn", targets.some((t) => latest(t)?.ms === null));
  if (state.mode === "checks") renderChecksTab();
}

/** One colour per target, by its place in the list: hues spread by the golden angle stay apart. */
const checkColor = (i: number) => `hsl(${(210 + i * 137.508) % 360} 70% ${isLight() ? 42 : 60}%)`;

function renderChecksTab() {
  const targets = state.checkTargets;
  const on = state.checksOn && api.hasBackend;
  let scan = false;
  const now = Date.now();
  const series = targets.map((name, i) => {
    const samples = state.checks.get(name) ?? [];
    const l = latest(name);
    const s = stats(samples, now);
    scan ||= !!s?.scan;
    const mark = s?.scan ? "*" : "";
    const median = s ? fmtMs(s.ms) + mark : "–";
    const loss = s ? Math.round(s.loss * 100) + "%" + mark : "–";
    const cells = [
      !on ? "–" : !l ? "…" : l.error ? "–" : l.ms == null ? `<span class="warn">${tl("failed")}</span>` : fmtMs(l.ms),
      median,
      loss,
      esc(tlBackend(l?.detail ?? "")),
    ];
    return { name, color: checkColor(i), samples, cells, html: `<b>${esc(targetLabel(name))}</b><br>${tl("median {ms}, loss {loss} (last 60 s)", { ms: median, loss })}` };
  });
  // the rows stay when only results change, so that a click on × isn't lost to one that arrives in the middle of it
  const body = $("checks-table").querySelector("tbody")!;
  const row = (name: string, i: number) =>
    `<tr><td title="${esc(name)}"><span class="swatch" style="color:${checkColor(i)};background:currentColor"></span>${esc(targetLabel(name))}</td>` +
    `<td class="num"></td><td class="num"></td><td class="num"></td><td></td>` +
    `<td><button type="button" data-remove="${esc(name)}" title="${tl("Remove")}" aria-label="${tl("Remove {name}", { name: esc(targetLabel(name)) })}">×</button></td></tr>`;
  setHtml(body, targets.map(row).join(""), ["data-remove"]);
  series.forEach((s, i) => s.cells.forEach((html, c) => setHtml(body.rows[i].cells[c + 1], html)));
  $("checks-scan").hidden = !scan;
  const full = targets.length >= MAX_TARGETS;
  $<HTMLButtonElement>("check-submit").disabled = full;
  $("check-full").hidden = !full;
  // instead of the graph
  const empty = !api.hasBackend ? `<p>${tl("Needs the app or a probe.")}</p>`
    : !targets.length ? `<div><p>${tl("No targets.")}</p><button id="checks-defaults">${tl("Use the defaults")}</button></div>`
    : !on ? `<div><p>${tl("Checks are off.")}</p><button class="primary" id="checks-start">${tl("Start checking")}</button></div>`
    : "";
  $("checks-main").classList.toggle("off", !!empty);
  $("checks-empty").hidden = !empty;
  setHtml($("checks-empty"), empty);
  checksChart.latency(series, now, checksHistoryMs);
}

/** AP name (else SSID) of the scanned BSS (or AP MLD) with that address. */
function apName(bssid: string): string {
  const t = state.tracks.get(bssid) ?? [...state.tracks.values()].find((t) => t.info.mld === bssid);
  return (t && (t.info.apName || t.info.ssid)) || "";
}

/** "hall-1 (aa:bb:…)" from the scanned BSS (or AP MLD) with that address. */
function apLabel(bssid: string | null): string {
  if (!bssid) return "";
  const name = apName(bssid);
  return name ? `${name} (${bssid})` : bssid;
}

function renderRoams() {
  const gap = gaps(state.linkEvents);
  const pair = (a: number | null, b: number | null) => (a == null && b == null ? "" : `${a ?? "–"} → ${b ?? "–"}`);
  const r = (v: number | null) => (v == null ? null : Math.round(v));
  $("roams-table").querySelector("tbody")!.innerHTML = state.linkEvents.length
    ? [...state.linkEvents]
        .reverse()
        .map(
          (e) =>
            `<tr><td>${new Date(e.t).toLocaleTimeString()}</td><td>${tl(eventKind(e))}</td><td>${esc(apLabel(e.from))}</td><td>${esc(apLabel(e.to))}</td>` +
            `<td class="num">${pair(e.rssiBefore, e.rssiAfter)}</td><td class="num">${pair(r(e.txBefore), r(e.txAfter))}</td>` +
            `<td class="num">${gap.has(e) ? (gap.get(e)! / 1000).toFixed(0) + " s" : ""}</td></tr>`,
        )
        .join("")
    : `<tr><td colspan="7">${tl("No changes yet.")}</td></tr>`;
}

/** Why an empty AP change log says nothing right now; "" while it is recording. */
function notRecording(): string {
  if (state.mode === "survey") return tl("Not recording in Survey.");
  if (!state.running) return tl("Not recording while paused.");
  return recording(watcher, Date.now()) ? "" : tl("Not recording: no new scans.");
}

/** An event is logged once it is certain but carries the time it began, so keep the log sorted. */
function logChanges(events: ApEvent[]) {
  if (!events.length) return;
  for (const e of events) timeline.record({ k: "ap", t: e.t, e });
  const all = [...state.apEvents, ...events].sort((a, b) => a.t - b.t);
  let extra = all.length - 1000; // full: drop the oldest, those that Watch hides first
  state.apEvents = all.filter((e) => extra <= 0 || concerns(e, isWatched) || extra-- <= 0).slice(-1000);
}

/** The recorded changes that match Watch. */
const shownChanges = () => state.apEvents.filter((e) => concerns(e, isWatched));

const KIND_LABEL: Record<ApEvent["kind"], Key> = { new: "New", lost: "Lost", back: "Back", ssid: "SSID", channel: "Channel", width: "Width", security: "Security" };

function renderChanges() {
  const events = shownChanges().reverse();
  $("changes-note").textContent = notRecording();
  const row = (e: ApEvent) => {
    const b = e.info;
    const what = e.gapMs != null ? tl("gone for {time}", { time: fmtAgo(e.gapMs) }) : e.to ? `${e.from === HIDDEN ? tl(HIDDEN) : e.from} → ${e.to}` : "";
    return (
      `<tr><td>${new Date(e.t).toLocaleTimeString()}</td><td>${tl(KIND_LABEL[e.kind])}</td><td>${esc(b.apName ?? "")}</td><td>${esc(ssidLabel(b))}</td>` +
      `<td>${esc(b.bssid)}</td><td class="num">${b.rssiDbm}</td><td>${esc(what)}</td></tr>`
    );
  };
  setHtml($("changes-table").querySelector("tbody")!, events.map(row).join("") || `<tr><td colspan="7">${tl(state.apEvents.length ? "No matching changes." : "No changes yet.")}</td></tr>`);
}

const explainErr = (err: string) => explain(err, state.probe ?? "", state.os, api.isProbePage);

const EMPTY = {
  scanning: () => `<p>${tl("Scanning…")}</p>`,
  filtered: () => `<div><p>${tl("No BSS matches the current filters.")}</p><button data-empty="reset" class="primary">${tl("Reset filters")}</button></div>`,
  none: () => `<div><p>${tl("No networks found.")}</p><button data-empty="settings" class="primary">${tl("Check probe / interface…")}</button></div>`,
  error: () => {
    const x = explainErr(state.lastError);
    return `<div><p class="err-title">${esc(x.title)}</p><p>${esc(x.hint)}</p>${actions(x.act, "data-empty")}<p class="err-raw">${esc(state.lastError)}</p></div>`;
  },
};

function setEmpty(kind: keyof typeof EMPTY | null) {
  const el = $("empty");
  el.hidden = !kind;
  setHtml(el, kind ? EMPTY[kind]() : "");
}

/** Bar under the toolbar: scans failing after they worked, or location access off (macOS hides SSIDs / BSSIDs). */
function renderNotice() {
  const el = $("notice");
  let html = "";
  if (state.lastError && state.scanCount) {
    const x = explainErr(state.lastError);
    html = `<p><b>${esc(x.title)}${isJa() ? "。" : "."}</b> ${esc(x.hint)} ${tl("Showing the last good scan.")}</p>${actions(x.act, "data-notice")}`;
  } else if (state.location === "denied" || state.location === "restricted") {
    html = `<p><b>${tl("Location access is off")}</b> — ${tl("macOS hides SSIDs and BSSIDs. Turn it on in System Settings › Privacy & Security › Location Services.")}</p>${actions("location", "data-notice")}`;
  } else if (state.location === "notDetermined") {
    html = `<p>${tl("<b>Allow location access</b> so macOS shows SSIDs and BSSIDs.")}</p>${actions("location", "data-notice")}`;
  }
  el.hidden = !html;
  setHtml(el, html);
  $("btn-run").title = tl(state.running && state.lastError ? "Scanning, but every scan is failing — see the message above (Space pauses)" : "Start / pause scanning (Space)");
}

function resetFilters() {
  state.filter = "";
  state.showHidden = true;
  state.onlyCurrent = false;
  state.bands = new Set(ALL_BANDS);
  $<HTMLInputElement>("filter").value = "";
  document.querySelectorAll<HTMLElement>("#band-filter button").forEach((b) => setOn(b, true));
  render();
}

function renderChart() {
  const load = state.tab === "load";
  $("load").hidden = !load;
  $("chart").hidden = load;
  if (load) {
    const current = (t: Track) => t.lastSeen >= state.latestScan;
    renderLoad($("load"), visibleTracks().filter(current), [...state.tracks.values()].filter(current));
  } else chart.draw(state.tab, visibleTracks(), state.table.selected, Date.now(), state.historyMs, state.latestScan);
  $("history-field").style.visibility = state.tab === "signal" ? "visible" : "hidden";
}

/** Until when the radio may be away from its channel: scans disturb connectivity checks. */
let radioBusyUntil = 0;
const holds = new Set<symbol>();
let held = false; // no scan has succeeded since the last hold
const SCAN_MS = 8000; // ponytail: the longest a radio scans (6 GHz); ask the driver if that is too coarse
let oldUntil = 0; // until then the OS may still list what it heard before the last hold

/** Is a scan over when the call returns? If not, it returned what the OS had from before, and the radio scans on. */
function scansFinish(): boolean {
  if (state.probe) return probeOs !== "" && probeOs !== "windows"; // Windows: a fixed wait, too short with 6 GHz
  return api.isProbePage ? state.os !== "windows" : state.os === "macos";
}

/** No new scans until `release`; `ready` once the radio is back on its channel. */
function holdScans(): { ready: Promise<void>; release(): void } {
  const h = Symbol();
  holds.add(h);
  const idle = async () => {
    while (holds.has(h) && Date.now() < radioBusyUntil) await new Promise((r) => setTimeout(r, 100));
  };
  return {
    ready: idle(),
    release() {
      held = true;
      if (!holds.delete(h) || holds.size || !state.running) return;
      window.clearTimeout(timer); // the scan that ended meanwhile has set it
      scanOnce();
    },
  };
}

async function scanOnce() {
  if (scanning || holds.size) return;
  scanning = true;
  const started = Date.now();
  radioBusyUntil = Infinity;
  const t0 = performance.now();
  const g = gen;
  try {
    const s = await api.scan(state.iface, state.probe, state.intervalMs >= 30000);
    if (g === gen) {
      state.lastError = "";
      if (held) oldUntil = started + SCAN_MS;
      held = false;
      ingest(s, Date.now() < oldUntil && !scansFinish()); // old: heard at the previous spot of the survey
      if (state.probe && !probeOs) showProbeStatus(); // it was down when asked
    }
  } catch (e) {
    if (g === gen) {
      state.scanSeq++;
      state.lastError = String(e);
      const x = explainErr(state.lastError);
      setWarning(x.title, state.lastError);
      survey.onScanError(x.title);
    }
  } finally {
    if (g !== gen) survey.onScanDropped();
    scanning = false;
    radioBusyUntil = scansFinish() ? Date.now() : started + SCAN_MS;
    render();
  }
  if (state.running) {
    const wait = g === gen ? Math.max(300, state.intervalMs - (performance.now() - t0)) : 0;
    timer = window.setTimeout(scanOnce, wait);
  }
}

/** Void every scan so far, finished or in flight: the user may have moved, or the radio changed. */
function dropScans() {
  gen++;
  watcher = newWatcher();
  survey.onScanReset();
}

function setRunning(on: boolean) {
  state.running = on;
  state.scanSeq++;
  setLive($("btn-run"), () => tl(on ? "Pause" : "Start"));
  $("btn-run").classList.toggle("paused", !on);
  window.clearTimeout(timer);
  if (on) {
    dropScans(); // the user may have moved while paused
    scanOnce();
  }
  render();
}

/** One BSS for JSON export: its info plus the signal history as [time, dBm] pairs. */
const trackJson = (t: Track) => ({ firstSeen: t.firstSeen, lastSeen: t.lastSeen, info: t.info, history: t.history.map((s) => [s.t, s.rssi]) });

// ───────────────────────── events ─────────────────────────

function bind() {
  bindWindow();
  // a click on text that can't be selected leaves the old selection, and the details pane waits for it to go
  document.addEventListener("mousedown", (e) => {
    if (!e.button && !(e.target as HTMLElement).closest(SELECTABLE)) getSelection()?.removeAllRanges();
  });
  bindToolbar();
  bindTable();
  bindChart();
  bindMenu();
  bindSettings();
  bindChecks();
  bindExports();
  bindKeys();
}

/** What to redo when the language changes, besides the page (setLang) and render(). */
const onLang: (() => void)[] = [];

/** What a desktop window does and a web page doesn't. Only in the app, not on the page a probe serves. */
function bindWindow() {
  if (!api.isTauri) return;
  const root = document.documentElement;
  // no "Reload" / "Look Up" menu; text fields, and selected text where it can be selected, keep theirs (copy, paste)
  document.addEventListener("contextmenu", (e) => {
    const el = e.target as HTMLElement;
    const text = el.closest(SELECTABLE) && getSelection()?.toString();
    if (!import.meta.env.DEV && !text && !el.closest("input, textarea")) e.preventDefault();
  });
  window.addEventListener("blur", () => root.classList.add("inactive"));
  window.addEventListener("focus", () => root.classList.remove("inactive"));
  if (!onMac) return;
  // the toolbar is the title bar: room for the window buttons, except in fullscreen, where they're gone
  root.classList.add("mac");
  document.querySelector<HTMLElement>(".toolbar")!.dataset.tauriDragRegion = "deep";
  api.onFullscreen((on) => root.classList.toggle("fullscreen", on)).catch(console.error);
  const menuBar = () =>
    installMenuBar({
      settings: () => $("btn-settings").click(),
      csv: exportCsv,
      json: exportJson,
      clear: confirmClear,
      scanner: () => setMode("scanner"),
      survey: () => setMode("survey"),
      checks: () => setMode("checks"),
      timeline: () => setMode("timeline"),
    }).catch(console.error);
  menuBar();
  onLang.push(menuBar);
}

/** Scan controls, mode switch, source (probe / interface) and the filters. */
function bindToolbar() {
  $("btn-run").onclick = () => setRunning(!state.running);
  $<HTMLSelectElement>("sel-interval").onchange = (e) => {
    state.intervalMs = Number((e.target as HTMLSelectElement).value);
    survey.render(); // time per point depends on it
  };
  $<HTMLSelectElement>("sel-history").onchange = (e) => {
    state.historyMs = Number((e.target as HTMLSelectElement).value);
    renderChart();
  };
  $("mode-seg").onclick = (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("button[data-mode]");
    if (b) setMode(b.dataset.mode as typeof state.mode);
  };
  $<HTMLInputElement>("probe").onchange = (e) => {
    state.probe = (e.target as HTMLInputElement).value.trim() || null;
    save("wifisight.probe", state.probe ?? "");
    state.iface = null;
    probeOs = "";
    // now, not after loadInterfaces: a poll in between would log local → probe as a roam,
    // and a survey point would mix the old radio's signal with the new one's latency
    resetLink();
    resetChecks();
    dropScans();
    recordSource();
    loadInterfaces().then(clearSession);
  };
  $<HTMLSelectElement>("sel-iface").onchange = (e) => {
    state.iface = (e.target as HTMLSelectElement).value || null;
    clearSession();
    recordSource();
  };
  $("band-filter").onclick = (e) => {
    const b = (e.target as HTMLElement).closest("button");
    if (!b) return;
    const band = b.dataset.band as Band;
    if (state.bands.has(band)) state.bands.delete(band);
    else state.bands.add(band);
    setOn(b, state.bands.has(band));
    render();
  };
  $<HTMLInputElement>("filter").oninput = (e) => {
    state.filter = (e.target as HTMLInputElement).value;
    render();
  };
  const showCharts = (on: boolean) => {
    state.charts = on;
    $("splitter").hidden = $("bottom").hidden = !on;
    save("wifisight.charts", on ? "1" : "0");
  };
  showCharts(load("wifisight.charts") !== "0");
  const toggle = (key: "showHidden" | "onlyCurrent") => () => {
    state[key] = !state[key];
    render();
  };
  $("btn-view").onclick = () => {
    const items: MenuEntry[] = [{ text: tl("Hidden SSIDs"), checked: state.showHidden, action: toggle("showHidden") }];
    if (state.mode === "scanner") {
      items.push({ text: tl("Only Current Networks"), checked: state.onlyCurrent, action: toggle("onlyCurrent") });
      items.push("-", { text: tl("Charts"), checked: state.charts, action: () => showCharts(!state.charts) });
    }
    popupMenu(items, $("btn-view"));
  };
}

/** BSS table: sort / select / hide from charts, column layout, details pane. */
function bindTable() {
  const table = $("bss-table");
  const resizing = bindColumns(table, render);
  table.onclick = (e) => {
    const target = e.target as HTMLElement;
    const th = target.closest("th");
    if (th) {
      if (resizing() || target.closest(".rz")) return;
      const k = th.dataset.sort!;
      if (state.table.sortKey === k) state.table.sortAsc = !state.table.sortAsc;
      else {
        state.table.sortKey = k;
        state.table.sortAsc = ["ssid", "bssid", "vendor", "ap", "band", "ch", "sec", "cc"].includes(k);
      }
      render();
      return;
    }
    const tog = target.closest<HTMLElement>("[data-toggle]");
    if (tog) {
      const t = state.tracks.get(tog.dataset.toggle!);
      if (t) t.hidden = !t.hidden;
      render();
      return;
    }
    const tr = target.closest<HTMLElement>("tr[data-bssid]");
    if (tr) select(tr.dataset.bssid!);
  };
  $("details").addEventListener("click", async (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-act]");
    const act = btn?.dataset.act;
    const t = selectedTrack();
    if (act === "copy") {
      await navigator.clipboard.writeText(detailsText($("details")));
      btn!.textContent = tl("Copied");
      setTimeout(() => (btn!.textContent = tl("Copy text")), 1500);
    } else if (act === "close") {
      select(null);
    } else if (act === "json" && t) {
      const name = `bss-${t.info.bssid.replace(/:/g, "")}-${stamp()}.json`;
      await api.saveFile(name, JSON.stringify(trackJson(t), null, 2), "json");
    }
  });
}

/** Chart tabs, hover / click on the chart, and the table / chart splitter. */
function bindChart() {
  $("tabs").onclick = (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("button[data-tab]");
    if (!b) return;
    state.tab = b.dataset.tab as Tab;
    document.querySelectorAll("#tabs button[data-tab]").forEach((x) => setOn(x, x === b));
    renderChart();
  };
  const canvas = $<HTMLCanvasElement>("chart");
  bindTip(canvas, $("tooltip"), chart);
  canvas.onclick = (e) => {
    const h = chart.hitTest(e.offsetX, e.offsetY);
    if (h?.bssid) select(h.bssid, true);
  };
  $("load").onclick = (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-bssid]");
    if (b?.dataset.bssid) select(b.dataset.bssid, true);
  };
  new ResizeObserver(() => renderChart()).observe(canvas.parentElement!);

  const main = $("main");
  $("splitter").onpointerdown = (e) => {
    e.preventDefault(); // no text selection while dragging
    const el = e.target as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const rect = main.getBoundingClientRect();
    el.onpointermove = (ev) => {
      const pct = Math.min(85, Math.max(15, ((ev.clientY - rect.top) / rect.height) * 100));
      main.style.setProperty("--top", `${pct}%`);
    };
    el.onpointerup = () => (el.onpointermove = null);
  };
}

/** Export menu, the empty-state / notice buttons, help, theme. */
function bindMenu() {
  $("btn-menu").onclick = () =>
    popupMenu(
      [
        { text: tl("Table as CSV…"), action: exportCsv },
        { text: tl("Session Log (JSON)…"), action: exportJson },
        "-",
        { text: tl("Clear Session…"), action: confirmClear },
      ],
      $("btn-menu"),
    );
  $("empty").onclick = (e) => {
    const act = (e.target as HTMLElement).closest<HTMLElement>("[data-empty]")?.dataset.empty;
    if (act === "reset") resetFilters();
    else if (act === "settings") $("btn-settings").click();
    else if (act === "location") requestLocation();
  };
  $("notice").onclick = (e) => {
    const act = (e.target as HTMLElement).closest<HTMLElement>("[data-notice]")?.dataset.notice;
    if (act === "settings") $("btn-settings").click();
    else if (act === "location") requestLocation();
  };
  // the macOS prompt / System Settings answer arrives asynchronously and doesn't reliably fire `focus`, so poll until granted
  window.setInterval(async () => {
    if (state.location == null || state.location === "authorized") return;
    state.location = (await api.platformInfo()).locationStatus;
    renderNotice();
  }, 1000);
  $("btn-help").onclick = () => $<HTMLDialogElement>("dlg-help").showModal();
  const theme = $<HTMLSelectElement>("sel-theme");
  theme.value = document.documentElement.dataset.theme ?? "";
  theme.onchange = () => setTheme(theme.value);
  const lang = $<HTMLSelectElement>("sel-lang");
  lang.value = load(LANG_KEY) ?? "";
  lang.onchange = () => {
    save(LANG_KEY, lang.value);
    setLang(lang.value);
    onLang.forEach((f) => f());
    render();
    renderChecks();
  };
  // "Follow system": CSS switches by itself; BSS colours are computed per theme, so redo them
  window.matchMedia?.("(prefers-color-scheme: light)").addEventListener("change", () => {
    if (document.documentElement.dataset.theme) return;
    recolor();
    render();
    timeline.render();
  });
  const dlg = $<HTMLDialogElement>("dlg-clear");
  dlg.onclose = () => {
    if (dlg.returnValue === "ok") clearSession();
    dlg.returnValue = ""; // Esc keeps the last value: don't clear on it next time
  };
}

/** Not api.ask(): the OS dialog's default button is always the confirming one, so Return would clear. Here it's Cancel. */
function confirmClear() {
  $<HTMLDialogElement>("dlg-clear").showModal();
}

/** Settings dialog: OUI database, location, updates; and the status-bar shortcuts into it. */
function bindSettings() {
  const open = () => $<HTMLDialogElement>("dlg-settings").showModal();
  $("btn-settings").onclick = open;
  $("st-update").onclick = open;
  $("btn-oui").onclick = async () => {
    const st = $("oui-status");
    setLive(st, () => tl("Downloading IEEE OUI registry…"));
    try {
      const n = await api.updateOui();
      setLive(st, () => tl("Loaded {n} OUIs. Applies from the next scan.", { n: n.toLocaleString() }));
    } catch (e) {
      setLive(st, () => String(e));
    }
  };
  $("btn-loc").onclick = () => requestLocation();
  $("btn-update").onclick = () => checkForUpdate(true);
  for (const [id, key] of [["chk-autoupdate", "wifisight.autoUpdate"], ["chk-beta", "wifisight.beta"]]) {
    $<HTMLInputElement>(id).onchange = (e) => save(key, (e.target as HTMLInputElement).checked ? "1" : "0");
  }
}

/** From elsewhere than the Checks tab: switched on there, unless there is nothing to check. */
function startChecks() {
  if (!state.checkTargets.length) return setMode("checks");
  if (!state.checksOn) $("chk-checks").click();
}

/** The Checks tab. */
function bindChecks() {
  const on = $<HTMLInputElement>("chk-checks");
  on.checked = state.checksOn;
  on.onchange = () => {
    state.checksOn = on.checked;
    checksSince = Date.now();
    save("wifisight.checks", on.checked ? "1" : "0");
    resetChecks(state.checkTargets);
    pollChecks();
  };
  const kind = $<HTMLSelectElement>("check-kind");
  const host = $<HTMLInputElement>("check-host");
  const record = $<HTMLSelectElement>("check-record");
  const server = $<HTMLInputElement>("check-server");
  const error = $("check-error");
  record.innerHTML = RECORDS.map((r) => `<option>${r}</option>`).join("");
  const setKind = () => {
    const [label, example] = {
      ping4: [tl("Host"), tl("name, IPv4 or gateway")],
      ping6: [tl("Host"), tl("name, IPv6 or gateway")],
      dns: [tl("Name"), record.value === "PTR" ? "192.0.2.1" : "example.com"],
      http: ["URL", "https://example.com/"],
    }[kind.value]!;
    $("check-host-label").textContent = label;
    host.placeholder = example;
    document.querySelectorAll<HTMLElement>("#check-add .dns-only").forEach((e) => (e.hidden = kind.value !== "dns"));
  };
  const say = (text: string) => {
    error.textContent = text;
    error.hidden = !text;
  };
  kind.onchange = record.onchange = setKind;
  setKind();
  onLang.push(setKind);
  host.oninput = () => say("");
  $("check-add").onsubmit = (e) => {
    e.preventDefault();
    try {
      const target = makeTarget(kind.value, host.value, record.value, server.value);
      if (state.checkTargets.includes(target)) throw tl("Already in the list.");
      setTargets([...state.checkTargets, target]);
      host.value = "";
      say("");
    } catch (err) {
      say(String(err));
    }
    host.focus();
  };
  $("checks-table").onclick = (e) => {
    const t = (e.target as HTMLElement).dataset.remove;
    if (t == null) return;
    const i = state.checkTargets.indexOf(t);
    setTargets(state.checkTargets.filter((x) => x !== t));
    const rest = document.querySelectorAll<HTMLElement>("#checks-table [data-remove]");
    (rest[i] ?? rest[i - 1] ?? host).focus();
  };
  $("checks-empty").onclick = (e) => {
    const id = (e.target as HTMLElement).id;
    if (id === "checks-start") on.click();
    if (id === "checks-defaults") setTargets(parseTargets(DEFAULT_TARGETS));
  };
  $("st-checks").onclick = () => setMode("checks");
  $<HTMLSelectElement>("checks-history").onchange = (e) => {
    checksHistoryMs = Number((e.target as HTMLSelectElement).value);
    renderChecks();
  };
  const canvas = $("checks-chart");
  bindTip(canvas, $("checks-tip"), checksChart);
  new ResizeObserver(() => renderChecks()).observe(canvas.parentElement!);
}

/** What is under the mouse on a chart. */
function bindTip(canvas: HTMLElement, tip: HTMLElement, chart: ChartView) {
  canvas.onmousemove = (e) => {
    const h = chart.hitTest(e.offsetX, e.offsetY);
    if (!h) {
      tip.hidden = true;
      return;
    }
    tip.innerHTML = h.html;
    tip.hidden = false;
    placeTip(tip, e, canvas.clientWidth);
  };
  canvas.onmouseleave = () => (tip.hidden = true);
}

async function exportCsv() {
  const rows = sortTracks(visibleTracks(), state.table);
  await api.saveFile(`wifisight-${stamp()}.csv`, toCsv(rows), "csv");
}

async function exportJson() {
  const data = {
    app: "wifisight",
    exportedAt: new Date().toISOString(),
    interface: state.lastInterface,
    tracks: [...state.tracks.values()].map(trackJson),
    link: state.link,
    linkEvents: state.linkEvents,
    apEvents: state.apEvents.map(({ info, was: _, ...e }) => ({ ...e, bssid: info.bssid, ssid: info.ssid, apName: info.apName, rssiDbm: info.rssiDbm })),
    checks: Object.fromEntries(state.checks),
  };
  await api.saveFile(`wifisight-${stamp()}.json`, JSON.stringify(data), "json");
}

/** The roaming log and the AP change log. */
function bindExports() {
  $("st-roams").onclick = () => {
    renderRoams();
    $<HTMLDialogElement>("dlg-roams").showModal();
  };
  $("roams-clear").onclick = () => {
    state.linkEvents = [];
    renderStatus();
    renderRoams();
  };
  $("roams-csv").onclick = () => api.saveFile(`wifisight-roams-${stamp()}.csv`, eventsCsv(state.linkEvents, apLabel, csvCell), "csv");
  $("st-changes").onclick = () => {
    renderChanges();
    $<HTMLDialogElement>("dlg-changes").showModal();
  };
  const watch = $<HTMLInputElement>("changes-watch");
  watch.value = state.watch;
  watch.oninput = () => {
    state.watch = watch.value;
    save("wifisight.watch", state.watch || null);
    renderStatus();
    renderChanges();
  };
  $("changes-clear").onclick = () => {
    state.apEvents = [];
    renderStatus();
    renderChanges();
  };
  $("changes-csv").onclick = () => api.saveFile(`wifisight-ap-changes-${stamp()}.csv`, changesCsv(shownChanges(), csvCell), "csv");
}

function bindKeys() {
  document.addEventListener("keydown", (e) => {
    const t = e.target as HTMLElement;
    // WebView2's own keys: a reload would throw the session away
    if (api.isTauri && !onMac && !import.meta.env.DEV && (e.key === "F5" || (e.ctrlKey && /^[rp]$/i.test(e.key)))) return e.preventDefault();
    if (document.querySelector("dialog[open]")) return;
    if ((onMac ? e.metaKey : e.ctrlKey) && !e.shiftKey && e.key === "f") {
      e.preventDefault();
      return $<HTMLInputElement>("filter").select();
    }
    const tab = $("mode-seg").querySelector<HTMLElement>(`button:nth-child(${Number(e.key) || 0})`);
    if ((e.metaKey || e.ctrlKey) && tab) {
      e.preventDefault();
      return tab.click();
    }
    if (t.matches("input, select, textarea") || e.metaKey || e.ctrlKey || e.altKey) return;
    // sortable headers, survey rows: Enter / Space act like a click
    if ((e.key === "Enter" || e.key === " ") && t.matches("[data-kbd]")) {
      e.preventDefault();
      return t.click();
    }
    if (e.key === " ") {
      if (t.matches("button, summary, a")) return; // let a focused button take its own Space
      e.preventDefault();
      return setRunning(!state.running);
    }
    if (e.key === "?") return $("btn-help").click();
    if (state.mode !== "scanner") return;
    if (e.key === "v") {
      const sel = selectedTrack();
      if (sel) {
        sel.hidden = !sel.hidden;
        render();
      }
    } else if (e.key === "Escape") {
      select(null);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const rows = sortTracks(visibleTracks(), state.table);
      const i = rows.findIndex((t) => t.info.bssid === state.table.selected);
      const n = e.key === "ArrowDown" ? Math.min(rows.length - 1, i + 1) : Math.max(0, i - 1);
      if (rows[n]) select(rows[n].info.bssid, true);
    } else if (["1", "2", "3", "4", "5"].includes(e.key)) {
      (document.querySelectorAll<HTMLElement>("#tabs button[data-tab]")[Number(e.key) - 1])?.click();
    }
  });
}

function setMode(mode: typeof state.mode) {
  if (state.mode === "survey") watcher = newWatcher(); // back from walking: start over from what is heard here
  state.mode = mode;
  document.querySelectorAll<HTMLElement>("#mode-seg button").forEach((x) => setOn(x, x.dataset.mode === mode));
  document.body.dataset.mode = mode;
  $("main").hidden = mode !== "scanner";
  $("survey").hidden = mode !== "survey";
  $("checks").hidden = mode !== "checks";
  $("timeline").hidden = mode !== "timeline";
  survey.setActive(mode === "survey");
  renderViewButton();
  if (mode === "scanner") render();
  if (mode === "checks") renderChecks();
  timeline.setActive(mode === "timeline");
}

const THEMES = ["", "dark", "light"]; // "" = follow the OS

function applyTheme(t: string) {
  if (!THEMES.includes(t)) t = ""; // e.g. a theme saved by an older version
  if (t) document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
  api.setWindowTheme(t).catch(console.error);
}

/** BSS colours are computed for the current theme: redo them after it changes. */
function recolor() {
  for (const tr of state.tracks.values()) tr.color = colorFor(tr.info.bssid);
}

function setTheme(t: string) {
  applyTheme(t);
  $<HTMLSelectElement>("sel-theme").value = t;
  save("wifisight.theme", t);
  recolor();
  render();
  timeline.render();
}

async function requestLocation() {
  await api.requestLocation();
  state.location = (await api.platformInfo()).locationStatus;
  renderNotice();
}

function select(bssid: string | null, scroll = false) {
  state.table.selected = state.table.selected === bssid && !scroll ? null : bssid;
  render();
  if (scroll && bssid) document.querySelector(`tr[data-bssid="${bssid}"]`)?.scrollIntoView({ block: "nearest" });
}

function clearSession() {
  state.tracks.clear();
  state.latestScan = 0;
  state.scanCount = 0;
  state.table.selected = null;
  state.lastInterface = "";
  state.connLabel = "";
  resetLink();
  resetChecks();
  state.lastError = "";
  $("st-warn").textContent = "";
  dropScans();
  window.clearTimeout(timer);
  if (state.running) scanOnce();
  render();
}

async function loadInterfaces() {
  showProbeStatus();
  try {
    const ifs = await api.listInterfaces(state.probe);
    $("sel-iface").innerHTML =
      `<option value=""></option>` + ifs.map((i) => `<option value="${esc(i.id)}">${esc(i.name)}${i.mac ? " — " + esc(i.mac) : ""}</option>`).join("");
    setLive($("sel-iface").querySelector("option")!, () => tl("(default)"));
  } catch (e) {
    $("sel-iface").innerHTML = `<option value=""></option>`;
    setLive($("sel-iface").querySelector("option")!, () => tl(api.hasBackend ? "(none found)" : "(desktop app only)"));
    setWarning(explainErr(String(e)).title, String(e));
  }
}

const PROBE_HINT = [...$("probe-status").childNodes];

/** Under the Probe field: which probe answered (version, OS), or why none did. */
async function showProbeStatus() {
  const el = $("probe-status");
  const p = state.probe;
  if (!p) {
    setLive(el, PROBE_HINT);
    return;
  }
  setLive(el, () => tl("Connecting to {probe}…", { probe: p }));
  try {
    const i = await api.probeInfo(p);
    if (p !== state.probe) return; // changed while waiting
    probeOs = i?.os ?? "";
    setLive(el, () => (i?.app === "wifisight-probe" ? `${tl("Connected")}: ${i.app} ${i.version} (${i.os})` : tl("{probe} answered, but it isn't a WiFiSight probe.", { probe: p })));
  } catch (e) {
    if (p !== state.probe) return;
    // probe_get: a body that isn't JSON, or an HTTP error for "/" (a probe always answers it) = another web server
    setLive(el, () => (/bad response|: HTTP \d{3}:/.test(String(e)) ? tl("{probe} answered, but it isn't a WiFiSight probe.", { probe: p }) : `${tl("Not reachable")}: ${e}`));
  }
}

/**
 * manual = the Settings button: report every outcome and offer to install.
 * On launch, only mark a newer version in the status bar; installing is always the user's click.
 */
async function checkForUpdate(manual: boolean) {
  const st = $("update-status");
  const btn = $<HTMLButtonElement>("btn-update");
  if (manual) setLive(st, () => tl("Checking…"));
  btn.disabled = true;
  let failed: Key = "Update check failed";
  try {
    const update = await api.checkUpdate($<HTMLInputElement>("chk-beta").checked);
    if (!update) {
      $("st-update").hidden = true; // e.g. a beta found earlier, before "Include beta releases" was turned off
      if (manual) setLive(st, () => tl("Up to date."));
      return;
    }
    setLive(st, () => tl("v{v} is available.", { v: update.version }));
    setLive($("st-update"), () => tl("v{v} available", { v: update.version }));
    $("st-update").hidden = false;
    if (!manual) return;
    if (!state.installable) {
      if (await api.ask(tl("WiFiSight v{v} is available. Open the download page?", { v: update.version }))) await api.openReleases();
      return;
    }
    if (!(await api.ask(tl("WiFiSight v{v} is available. Update and restart now?\nSurvey data is autosaved.", { v: update.version })))) return;
    failed = "Update failed";
    let total = 0;
    let got = 0;
    await update.downloadAndInstall((e) => {
      if (e.event === "Started") total = e.data.contentLength ?? 0;
      else if (e.event === "Progress") got += e.data.chunkLength;
      const msg = tl("Downloading update…") + (total ? ` ${Math.floor((got / total) * 100)}%` : "");
      const now = e.event === "Finished" ? tl("Installing update…") : msg;
      setLive(st, () => now);
      $("st-warn").textContent = now;
    });
    await api.relaunch(); // Windows: the NSIS installer has already closed the app
  } catch (e) {
    if (manual) setLive(st, () => `${tl(failed)}: ${e}`);
    // replace "Installing update…" in the status bar, which stays while scanning is paused
    if (failed === "Update failed") $("st-warn").textContent = st.textContent;
  } finally {
    btn.disabled = !api.isTauri;
  }
}

function stamp() {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function init() {
  bind();
  const info = await api.platformInfo();
  state.os = info.os;
  state.location = info.locationStatus;
  state.installable = info.installable;
  for (const id of ["btn-update", "chk-autoupdate", "chk-beta"]) $<HTMLInputElement>(id).disabled = !api.isTauri;
  $("st-platform").textContent = `${info.os}${info.arch ? "/" + info.arch : ""} · v${info.version}`;
  setLive($("oui-status"), () =>
    api.isProbePage
      ? tl("Vendor names come from the probe (wifisight-cli --oui).")
      : info.ouiEntries
        ? tl("{n} OUIs loaded.", { n: info.ouiEntries.toLocaleString() })
        : tl("Not loaded."),
  );
  $<HTMLButtonElement>("btn-oui").disabled = !api.isTauri;
  document.querySelectorAll<HTMLElement>(".loc-row").forEach((el) => (el.hidden = !info.locationStatus));
  if (api.isTauri && !info.ouiEntries) $("btn-oui").click(); // first run: fetch vendor DB without making the user hunt for it
  const probeInput = $<HTMLInputElement>("probe");
  probeInput.disabled = !api.isTauri;
  // the probe page always talks to the probe that served it
  state.probe = api.isProbePage ? location.host : (api.isTauri && load("wifisight.probe")) || null;
  probeInput.value = state.probe ?? "";
  await loadInterfaces();
  await survey.init({
    // Survey picks its band in its own sidebar (the toolbar toggles are hidden there)
    visible: (b) => passesFilters({ info: b } as Track, false),
    ensureRunning: () => {
      const inFlight = scanning; // a scan started before the click doesn't belong to the new spot
      if (!state.running) setRunning(true);
      return inFlight;
    },
    running: () => state.running,
    intervalMs: () => state.intervalMs,
    checkTargets: () => (api.hasBackend ? state.checkTargets : []),
    check: (target) => api.netCheck(target, 5, state.probe),
    holdScans,
    status: (msg) => ($("st-warn").textContent = msg),
  });
  onLang.push(timeline.render);
  timeline.init({ targets: () => state.checkTargets, color: checkColor, checksOn: () => state.checksOn && state.checkTargets.length > 0, startChecks, isWatched }, stamp);
  if (api.hasBackend) recordSource();
  render();
  scanOnce();
  setInterval(pollChecks, 5000);
  renderChecks();
  pollChecks();
  setInterval(pollLink, 1000);
  pollLink();
  // on by default; launch only marks the status bar, never prompts
  const autoUpdate = load("wifisight.autoUpdate") !== "0";
  $<HTMLInputElement>("chk-beta").checked = load("wifisight.beta") === "1"; // off by default
  $<HTMLInputElement>("chk-autoupdate").checked = autoUpdate;
  if (api.isTauri && autoUpdate) checkForUpdate(false);
  // refresh "last seen" ages and the time axis between scans
  setInterval(() => {
    if (state.tab === "signal") renderChart();
    if (state.mode === "checks") renderChecks();
  }, 1000);
}

applyTheme(load("wifisight.theme") ?? "");
init();
