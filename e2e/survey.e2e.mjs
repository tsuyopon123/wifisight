// Survey E2E: drives the real UI in headless Chrome over CDP, with the Tauri backend replaced by a mock
// (window.__TAURI_INTERNALS__), and checks measuring / undo behaviour that unit checks can't see.
// Run: npm run e2e   (Chrome from $CHROME, else the usual install paths)
import { launch, sleep } from "./harness.mjs";

const BSSID = "aa:bb:cc:dd:ee:01";

const MOCK = `(() => {
  localStorage.setItem("wifisight.lang", "en"); // whatever the OS speaks
  const m = (window.__mock = { rssi: { en0: -50, en1: -50 }, fail: false, failN: { en0: 0, en1: 0 }, delay: 300, autosave: null, scans: 0, errors: 0, extra: 0, over: {}, skew: 0, stale: false, load: null, connected: false,
    link: { bssid: "${BSSID}", ssid: "event-net", rssiDbm: -70, txMbps: 866.7, rxMbps: null, mcs: 11, nss: 2 } });
  const bss = (rssi) => ({ bssid: "${BSSID}", ssid: "event-net", hidden: false, vendor: null, locallyAdministered: false, apName: "hall-1", model: null,
    band: "5", freqMhz: 5180, channel: 36, centerChannel: 36, centerFreqMhz: 5180, widthMhz: 20, freqLowMhz: 5170, freqHighMhz: 5190,
    rssiDbm: rssi, noiseDbm: null, snrDb: null, phyModes: ["a", "n", "ac"], generation: "Wi-Fi 5 (802.11ac)", maxRateMbps: 433.3, spatialStreams: 1,
    basicRates: [], supportedRates: [], security: { label: "WPA2-Personal", akms: ["PSK"], pairwise: ["CCMP"], group: "CCMP", groupMgmt: null, pmf: "disabled", wpa1: false, rsn: true },
    beaconIntervalTu: 100, capability: null, country: "JP", bssLoad: m.load == null ? null : { stationCount: 1, channelUtilizationPct: m.load, availableAdmissionCapacity: 0 }, bssColor: null, txPowerDbm: null,
    features: { rrm11k: false, ft11r: false, bssTransition11v: false, wmm: true, wps: false, passpoint: false, interworking: false, oweTransition: false, mbo: false, multipleBssid: false, multiLink: false, twtRequired: false },
    roamingConsortium: [], vendorIes: [], ies: [], ageMs: null, connected: m.connected });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  window.__TAURI_INTERNALS__ = {
    transformCallback: () => 0,
    unregisterCallback() {},
    convertFileSrc: (p) => p,
    async invoke(cmd, args) {
      switch (cmd) {
        case "platform_info": return { os: window.__os ?? "macos", arch: "aarch64", version: "e2e", locationStatus: null, ouiEntries: 1, installable: false };
        case "list_interfaces": return [{ id: "en0", name: "en0", description: "", mac: null }, { id: "en1", name: "en1", description: "", mac: null }];
        case "scan": {
          const iface = (args && args.iface) || "en0";
          let rssi = m.rssi[iface]; // what the radio hears where the scan started
          if (window.__os === "windows") { // returns the list from before; the scan takes 3 s
            m.list ??= rssi;
            rssi = m.list;
            if (!m.scanning) m.scanning = setTimeout(() => { m.list = m.rssi[iface]; m.scanning = 0; }, 3000);
          }
          m.busy = true;
          await sleep(m.delay);
          m.busy = false;
          if (m.failN[iface] > 0) { m.failN[iface]--; m.errors++; throw "mock scan failed"; }
          if (m.fail) { m.errors++; throw "mock scan failed"; }
          m.scans++;
          return { timestampMs: Date.now() + m.skew, interface: iface, bss: [{ ...bss(rssi), ...m.over }, ...Array.from({ length: m.extra }, (_, i) => ({ ...bss(-60), bssid: "02:00:00:00:00:" + i.toString(16).padStart(2, "0") }))], warnings: m.stale ? ["scan failed (mock); showing cached results"] : [] };
        }
        case "link_info": return m.link;
        case "net_check": {
          // while a survey point is checked (5 pings) no scan may run
          if (args.count > 1) { m.checking = (m.checking ?? 0) + 1; m.overlap ||= !!m.busy; }
          const scans = m.scans;
          await sleep(args.count > 1 ? (args.target.startsWith("dns") ? 400 : 700) : 20); // dns, second in the list, answers first
          if (args.count > 1) { m.checking--; m.overlap ||= !!m.busy || m.scans !== scans; }
          if (args.target.startsWith("http")) throw "probe p: HTTP 400: bad target";
          const ms = args.target.startsWith("dns") || m.down ? null : 12;
          return { ok: ms != null, ms: ms == null ? [null] : Array.from({ length: args.count }, (_, i) => (i === 1 ? null : ms)), detail: ms == null ? "NXDOMAIN" : "10.0.0.1" };
        }
        case "history_append": m.history = (m.history ?? "") + args.lines + "\\n"; return null;
        case "history_read": m.reads = (m.reads ?? 0) + 1; return m.history ?? "";
        case "history_clear": m.history = ""; return null;
        case "save_text": m.saved = args.contents; return args.name;
        case "autosave_read": return m.autosave;
        case "autosave_write": m.autosave = args.contents; return null;
        default:
          if (cmd.startsWith("plugin:dialog|")) return "Yes";
          throw "unmocked command: " + cmd;
      }
    },
  };
})();`;

let failed = 0;
const h = await launch();
const { base, send, ev, waitFor, click } = h;
try {
  // viewport point of (fx, fy) on the 800×600 test plan at zoom "fit" (mirrors draw() / areaH() in survey.ts)
  const planPoint = (fx, fy) =>
    ev(`(() => {
      const cv = document.getElementById("sv-canvas"), r = cv.getBoundingClientRect();
      const cw = cv.parentElement.clientWidth, ch = cv.parentElement.clientHeight;
      const ah = Math.max(120, ch - 62), fit = Math.min(cw / 800, ah / 600), w = 800 * fit, h = 600 * fit;
      return { x: r.left + (cw - w) / 2 + ${fx} * w, y: r.top + (ah - h) / 2 + ${fy} * h };
    })()`);

  function check(name, got, want) {
    const ok = got === want;
    if (!ok) failed++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  }

  // ───────── setup: app + survey with an 800×600 plan ─────────
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  const { identifier: mockId } = await send("Page.addScriptToEvaluateOnNewDocument", { source: MOCK });
  await send("Page.navigate", { url: base });
  await waitFor("window.__mock && window.__mock.scans > 0", 15000);
  const openPlan = async () => {
    await ev(`document.querySelector('#mode-seg button[data-mode="survey"]').click()`);
    await ev(`(async () => {
      const c = document.createElement("canvas");
      c.width = 800; c.height = 600;
      const g = c.getContext("2d");
      g.fillStyle = "#fff"; g.fillRect(0, 0, 800, 600); g.strokeRect(10, 10, 780, 580);
      const blob = await new Promise((r) => c.toBlob(r, "image/png"));
      const dt = new DataTransfer();
      dt.items.add(new File([blob], "hall.png", { type: "image/png" }));
      const input = document.getElementById("sv-file-plan");
      input.files = dt.files;
      input.dispatchEvent(new Event("change"));
    })()`);
    await waitFor(`!document.getElementById("sv-zoom").hidden && !!window.__mock.autosave`);
    await sleep(200);
  };
  await openPlan();

  const scaleText = () => ev(`document.getElementById("sv-scale-text").textContent`);
  async function setScale(metres) {
    await ev(`document.getElementById("sv-scale-set").click()`);
    await click(await planPoint(0.25, 0.5));
    await click(await planPoint(0.75, 0.5)); // 400 px apart on the plan
    await waitFor(`!document.getElementById("sv-scale-input").hidden`);
    await ev(`(() => { const i = document.getElementById("sv-scale-m"); i.value = "${metres}"; document.getElementById("sv-scale-ok").click(); })()`);
  }
  const undo = () => ev(`document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, ctrlKey: true, bubbles: true }))`);

  {
    console.log("── A1: undo of Set scale");
    await setScale(10);
    check("scale after setting 10 m", await scaleText(), "20.0 × 15.0 m");
    await setScale(20);
    check("scale after setting 20 m", await scaleText(), "40.0 × 30.0 m");
    await undo();
    check("undo → previous scale", await scaleText(), "20.0 × 15.0 m");
    await undo();
    check("undo again → not set", await scaleText(), "not set");
  }

  {
    console.log("── A2: Instant mode must not record a scan from before the click");
    const nPoints = () => ev(`JSON.parse(window.__mock.autosave).points.filter((p) => p.scans > 0).length`);
    const lastRssi = () => ev(`(() => { const p = JSON.parse(window.__mock.autosave).points; return p[p.length - 1].rssi["${BSSID}"]; })()`);
    const freshScan = async () => {
      const n = await ev("window.__mock.scans");
      await waitFor(`window.__mock.scans > ${n}`);
      await sleep(50); // let main.ts ingest it
    };
    async function measureAt(fx, fy, label) {
      const before = await nPoints();
      const s0 = await ev("window.__mock.scans");
      await click(await planPoint(fx, fy));
      await waitFor(`JSON.parse(window.__mock.autosave).points.filter((p) => p.scans > 0).length > ${before}`, 10000);
      check(label, await lastRssi(), -80);
      return (await ev("window.__mock.scans")) - s0; // scans that finished between the click and the record
    }

    // 0) scanning normally: Instant still records the latest scan right away (no waiting for a 1.5 s scan)
    await ev(`window.__mock.rssi = { en0: -80, en1: -80 }; window.__mock.delay = 1500`);
    await freshScan();
    await freshScan(); // the first may have started before -80 was set
    // counted in scans, not ms: CDP input alone can take most of a second on a busy runner
    const waited = await measureAt(0.3, 0.6, "while scanning → latest scan");
    check("while scanning → recorded without waiting for another scan", waited, 0);
    await ev(`window.__mock.rssi = { en0: -50, en1: -50 }; window.__mock.delay = 300`);

    // 1) paused, then the user walks to a new spot (-80 there) and clicks: the scan from before the pause is stale
    await freshScan();
    await ev(`document.getElementById("btn-run").click()`); // pause
    await sleep(1000); // the scan in flight at pause time still lands
    await ev(`window.__mock.rssi = { en0: -80, en1: -80 }`);
    await measureAt(0.3, 0.3, "after pause → measures at the new spot");
    check("clicking resumed scanning", await ev(`document.getElementById("btn-run").textContent`), "Pause");

    // 1b) paused and resumed while a scan from before the pause was still running; it lands, then the user clicks
    await ev(`window.__mock.rssi = { en0: -50, en1: -50 }; window.__mock.delay = 1500`);
    await freshScan();
    await waitFor(`window.__mock.busy`);
    await ev(`document.getElementById("btn-run").click()`); // pause mid-scan (that scan hears -50)
    await ev(`window.__mock.rssi = { en0: -80, en1: -80 }`);
    await ev(`document.getElementById("btn-run").click()`); // resume before it finishes
    await freshScan(); // the pre-pause scan lands
    await measureAt(0.4, 0.6, "resumed mid-scan → the pre-pause scan isn't used");

    // 1c) 1 scan / point: click while a scan runs (it gets skipped), then pause + resume before it lands.
    //     Resume drops that scan, so the first scan after resume must be the one recorded.
    await ev(`(() => { const s = document.getElementById("sv-n"); s.value = "1"; s.dispatchEvent(new Event("change")); })()`);
    await freshScan();
    await waitFor(`window.__mock.busy`);
    const before1c = await nPoints();
    await click(await planPoint(0.5, 0.6));
    await ev(`document.getElementById("btn-run").click(); document.getElementById("btn-run").click()`); // pause, resume
    const atResume = await ev("window.__mock.scans");
    await waitFor(`JSON.parse(window.__mock.autosave).points.filter((p) => p.scans > 0).length > ${before1c}`, 10000);
    check("resume while waiting out a scan → scans finished until recorded (dropped + 1st new)", (await ev("window.__mock.scans")) - atResume, 2);
    await ev(`(() => { const s = document.getElementById("sv-n"); s.value = "0"; s.dispatchEvent(new Event("change")); })()`);
    await ev(`window.__mock.delay = 300`);

    // 2) switch to another interface: the last scan came from the old one
    await ev(`window.__mock.rssi = { en0: -50, en1: -80 }; window.__mock.delay = 800`);
    await freshScan();
    await ev(`(() => { const s = document.getElementById("sel-iface"); s.value = "en1"; s.dispatchEvent(new Event("change")); })()`);
    await measureAt(0.5, 0.3, "after switching interface → measures with the new one");

    // 3) scans failing: the last good scan is from before the failures
    await ev(`window.__mock.rssi = { en0: -50, en1: -50 }; window.__mock.delay = 300`);
    await freshScan();
    const errs = await ev("window.__mock.errors");
    await ev(`window.__mock.fail = true`);
    await waitFor(`window.__mock.errors > ${errs}`);
    await sleep(20);
    await ev(`window.__mock.fail = false; window.__mock.rssi = { en0: -80, en1: -80 }; window.__mock.delay = 800`);
    await measureAt(0.7, 0.3, "after a failed scan → waits for a good one");

    // ── second review
    const setN = (v) => ev(`(() => { const s = document.getElementById("sv-n"); s.value = "${v}"; s.dispatchEvent(new Event("change")); })()`);
    const setIface = (v) => ev(`(() => { const s = document.getElementById("sel-iface"); s.value = "${v}"; s.dispatchEvent(new Event("change")); })()`);
    const banner = () => ev(`document.getElementById("sv-status").hidden ? "" : document.getElementById("sv-status").textContent`);
    async function waitUntil(expr, ms) {
      try {
        await waitFor(expr, ms);
        return true;
      } catch {
        return false;
      }
    }
    const measuredExpr = (n) => `JSON.parse(window.__mock.autosave).points.filter((p) => p.scans > 0).length > ${n}`;

    // R1) pause + resume while a scan runs, then click before it lands: resume dropped that scan, so don't wait it out
    await setN("1");
    await ev(`window.__mock.rssi = { en0: -80, en1: -80 }; window.__mock.delay = 1500`);
    await freshScan();
    await waitFor(`window.__mock.busy`);
    await ev(`document.getElementById("btn-run").click(); document.getElementById("btn-run").click()`); // pause, resume
    let n0 = await nPoints();
    let s0 = await ev("window.__mock.scans");
    await click(await planPoint(0.6, 0.6));
    await waitFor(measuredExpr(n0), 10000);
    check("R1 resume, then click mid-scan → scans finished until recorded (dropped + 1st new)", (await ev("window.__mock.scans")) - s0, 2);

    // R2) 3 scans / point: 2 taken on en0, then switch to en1 → the point is measured on en1 only (no mixed radios)
    await setN("3");
    await ev(`window.__mock.rssi = { en0: -50, en1: -80 }; window.__mock.delay = 600`);
    await setIface("en0");
    await freshScan();
    n0 = await nPoints();
    await click(await planPoint(0.7, 0.6));
    await waitFor(`document.getElementById("sv-status").textContent.includes("Scan 3 of 3")`, 8000); // 2 samples in
    await setIface("en1");
    await waitFor(measuredExpr(n0), 15000);
    check("R2 interface switch mid-point → only the new radio's samples", await lastRssi(), -80);

    // R3) failures pile up on a dead source (2/3), then switch: the new source starts from 0, one transient failure is fine
    await setN("1");
    await ev(`window.__mock.rssi = { en0: -80, en1: -80 }; window.__mock.delay = 300; window.__mock.failN = { en0: 0, en1: 99 }`);
    n0 = await nPoints();
    await click(await planPoint(0.3, 0.8));
    await waitFor(`document.getElementById("sv-status").textContent.includes("(2/3)")`, 8000);
    await ev(`window.__mock.failN = { en0: 1, en1: 0 }`);
    await setIface("en0");
    const r3 = await waitUntil(measuredExpr(n0), 8000);
    check("R3 switch after failures → measured despite one failure on the new source", r3, true);
    if (!r3) await ev(`document.querySelector('#sv-status [data-st="discard"]')?.click()`);

    // R4) pause while a point is measured, then resume with the toolbar: the banner drops "paused" at once
    await ev(`window.__mock.failN = { en0: 0, en1: 0 }; window.__mock.delay = 1500`);
    await freshScan();
    n0 = await nPoints();
    await click(await planPoint(0.5, 0.8));
    await ev(`document.getElementById("btn-run").click()`); // pause
    const paused = await banner();
    await ev(`document.getElementById("btn-run").click()`); // resume
    const resumed = await banner();
    check("R4 banner while paused says so", paused.includes("Scanning is paused"), true);
    check("R4 banner right after resume no longer says paused", resumed.includes("Scanning is paused"), false);
    await waitFor(measuredExpr(n0), 10000);
    await setN("0");
    await ev(`window.__mock.delay = 300`);
  }

  // ───────── connectivity checks ─────────
  {
    const text = (id) => ev(`document.getElementById("${id}").textContent`);
    const set = (id, v) => ev(`(() => { const i = document.getElementById("${id}"); typeof ${JSON.stringify(v)} === "boolean" ? (i.checked = ${JSON.stringify(v)}) : (i.value = ${JSON.stringify(v)}); i.dispatchEvent(new Event("change")); })()`);
    check("E1 off by default", await ev(`document.getElementById("st-checks").hidden`), true);
    const tabShown = () => ev(`["main", "survey", "checks", "timeline"].filter((id) => !document.getElementById(id).hidden).join()`);
    const key = async (k) => {
      for (const type of ["rawKeyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: k, code: `Digit${k}`, windowsVirtualKeyCode: 48 + +k, modifiers: 2 });
      await sleep(100);
      return tabShown();
    };
    check("E1b the tab opens with Ctrl+3 and offers to start", [await key("3"), await ev(`!!document.getElementById("checks-start").offsetParent && !!document.getElementById("checks-table").offsetParent && !document.getElementById("checks-chart").offsetParent`)].join(), "checks,true");
    await ev(`document.getElementById("checks-start").click()`);
    check("E1c started", await ev(`[document.getElementById("chk-checks").checked, localStorage.getItem("wifisight.checks")].join()`), "true,1");
    check("E1d back with Ctrl+2", await key("2"), "survey");
    // the list: × removes, the form adds
    const clear = () => ev(`(() => { for (let b; (b = document.querySelector("#checks-table [data-remove]")); ) b.click(); })()`);
    const add = (kind, host, record = "A", server = "") => ev(`(() => {
      const put = (id, v) => { const e = document.getElementById(id); e.value = v; e.dispatchEvent(new Event("change")); };
      put("check-kind", "${kind}"); put("check-record", "${record}"); put("check-host", "${host}"); put("check-server", "${server}");
      document.getElementById("check-submit").click();
      return document.getElementById("check-error").textContent;
    })()`);
    const saved = () => ev(`localStorage.getItem("wifisight.checkTargets")`);
    const targets = [["ping4", "gateway"], ["dns", "<b>x", "AAAA", "@gateway"], ["http", "y"]];
    await key("3");
    check("E1e every default has a row", await ev(`document.querySelectorAll("#checks-table tbody tr").length`), 7);
    await clear();
    check("E1f all removed: the defaults are offered", [await saved(), await ev(`document.getElementById("checks-defaults").offsetParent != null`)].join(), ",true");
    for (const t of targets) await add(...t);
    check("E1g added and saved", await saved(), "ping4 gateway\ndns <b>x AAAA @gateway\nhttp http://y/");
    check("E1h refused", [await add("ping4", ""), await add("ping4", "gateway"), await add("http", "http://")].join("|"), "Enter a target.|Already in the list.|Not a valid URL.");
    const shows = (kind) => ev(`(() => { const e = document.getElementById("check-kind"); e.value = "${kind}"; e.dispatchEvent(new Event("change")); return ["check-record", "check-server"].map((id) => document.getElementById(id).offsetParent != null).join(); })()`);
    check("E1i record and server are for DNS only", [await shows("dns"), await shows("ping6")].join("|"), "true,true|false,false");
    await key("2");
    await waitFor(`document.getElementById("st-checks").textContent.includes("/")`, 3000);
    await sleep(100);
    check("E2 status bar", await text("st-checks"), "checks 1/3 OK");
    await ev(`document.getElementById("st-checks").click()`);
    await sleep(100);
    check("E2b which opens the tab; what is only for networks steps aside", [await tabShown(), await ev(`["filter", "band-filter", "btn-menu"].some((id) => document.getElementById(id).offsetParent)`)].join(), "checks,false");
    const rows = await ev(`[...document.querySelectorAll("#checks-table tbody tr")].map((tr) => [...tr.cells].map((td) => td.textContent.replace("*", "")).join("|")).join("\\n")`);
    check("E3 results, escaped; one that can't run isn't a loss", rows, "ping4 gateway|12 ms|12 ms|0%|10.0.0.1|×\ndns <b>x AAAA @gateway|failed|–|100%|NXDOMAIN|×\nhttp://y/|–|–|–|bad target|×");
    check("E3a the rows stay when results come in, so a click on × isn't lost", await ev(`(async () => {
      const b = document.querySelector("#checks-table [data-remove]");
      window.__mock.down = true;
      document.getElementById("chk-checks").click();
      document.getElementById("chk-checks").click();
      await new Promise((r) => setTimeout(r, 200));
      window.__mock.down = false;
      return [document.querySelector("#checks-table .warn").textContent, b.isConnected].join();
    })()`), "failed,true");
    // the line of the first target and the ✕ of the second are drawn in the colours of the table
    check("E3b graph", await ev(`(() => {
      const cv = document.getElementById("checks-chart"), d = cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data;
      return [...document.querySelectorAll("#checks-table .swatch")].map((e) => { const [r, g, b] = getComputedStyle(e).color.match(/\\d+/g).map(Number); for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 200 && Math.abs(d[i] - r) + Math.abs(d[i + 1] - g) + Math.abs(d[i + 2] - b) < 12) return true; return false; }).join();
    })()`), "true,true,false");
    // fail, answer, fail; every edit of the list checks again, and keeps the results of the targets that stay
    // (results that come in during a scan hardly count, so none may run here)
    await ev(`document.getElementById("btn-run").click()`);
    await waitFor(`!window.__mock.busy`, 3000);
    for (const down of [true, false, true]) {
      await ev(`window.__mock.down = ${down}`);
      if (down) await ev(`document.querySelector('[data-remove="http http://y/"]').click()`);
      else await add("http", "y");
      await sleep(150);
    }
    const loss = await ev(`parseInt(document.querySelector("#checks-table tbody tr").cells[3].textContent)`);
    check("E3c editing the list keeps the results of the others", loss > 0 && loss < 100, true);
    check("E3d both failures and the single answer between them are drawn", await ev(`(() => {
      const cv = document.getElementById("checks-chart"), k = devicePixelRatio, data = cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data;
      const [ping, dns] = [...document.querySelectorAll("#checks-table .swatch")].map((e) => getComputedStyle(e).color.match(/\\d+/g).map(Number));
      const drawn = (c, from, to) => { for (let i = from * k * cv.width * 4; i < to * k * cv.width * 4; i += 4) if (data[i + 3] > 200 && c.every((v, j) => Math.abs(data[i + j] - v) < 5)) return true; return false; };
      return [drawn(ping, 0, 34), drawn(dns, 0, 34), drawn(ping, 40, cv.height / k)].join();
    })()`), "true,true,true");
    await ev(`document.getElementById("btn-run").click()`);
    await set("chk-checks", false);
    check("E3e switched on again an hour later, the old results aren't shown as current", await ev(`(() => {
      const now = Date.now, on = document.getElementById("chk-checks");
      Date.now = () => now() + 3600e3;
      try { on.click(); return document.getElementById("st-checks").textContent + document.querySelector("#checks-table tbody tr").cells[1].textContent; } finally { Date.now = now; }
    })()`), "checks……");
    await ev(`window.__mock.down = false`);
    await clear();
    for (const t of targets) await add(...t);
    await key("2");
    await set("chk-checks", false);

    const points = () => ev(`JSON.parse(window.__mock.autosave).points`);
    const scansGoOn = async () => {
      const n = await ev("window.__mock.scans");
      return waitFor(`window.__mock.scans > ${n + 1}`, 5000).then(() => true, () => false);
    };
    const MEASURING = `document.getElementById("sv-status").textContent.includes("Measuring point")`;
    const measured = () => waitFor(`!${MEASURING}`, 8000);
    const n0 = (await points()).length;
    await set("sv-checks", true);
    await click(await planPoint(0.15, 0.85));
    await waitFor(`window.__mock.checking`, 5000);
    check("E4 banner while checking", (await ev(`document.getElementById("sv-status").textContent`)).includes("Measuring latency and loss"), true);
    await measured();
    check("E5 median and loss saved with the point", JSON.stringify((await points())[n0].checks), JSON.stringify({ "ping4 gateway": { ms: 12, loss: 0.2 }, "dns <b>x AAAA @gateway": { ms: null, loss: 1 } }));
    await sleep(700); // the next scan clears the status bar, not this
    check("E6 the one that failed to run is reported", await ev(`document.querySelector("#sv-status .msg").innerText`), `Point #${n0 + 1} has no result for some checks\nhttp://y/: bad target`);
    await ev(`document.querySelector('#sv-status [data-st="keep"]').click()`);
    check("E7 no scan during the checks, scans go on after", [await ev("!!window.__mock.overlap"), await scansGoOn()].join(), "false,true");
    await set("sv-metric", "loss");
    check("E8 loss map", [await text("sv-target"), await ev(`[...document.querySelectorAll("#sv-points .val")].pop().textContent`)].join("|"), "ping4 gatewaydns <b>x AAAA @gateway|20%");
    await set("sv-metric", "latency");
    await set("sv-target", "dns <b>x AAAA @gateway");
    check("E8b no answer is the worst latency, not a gap", await ev(`(() => {
      const v = [...document.querySelectorAll("#sv-points .val")].pop();
      const i = document.createElement("i");
      i.style.background = getComputedStyle(document.documentElement).getPropertyValue("--bad");
      return v.textContent + "|" + (v.querySelector(".lvl").style.background === i.style.background);
    })()`), "no answer|true");
    await set("sv-metric", "signal");

    // the checks took a while: Instant must wait for a new scan at the next spot, not take the one from before them
    const n = await ev(`document.getElementById("sv-n").value`);
    await set("sv-n", "0");
    await ev(`window.__mock.delay = 800`);
    await click(await planPoint(0.5, 0.85));
    await waitFor(`window.__mock.checking`, 5000);
    await set("sv-checks", false);
    await waitFor(`!window.__mock.checking`, 5000);
    await sleep(150);
    await click(await planPoint(0.6, 0.85));
    check("E8c Instant waits for a scan taken after the checks", await ev(MEASURING), true);
    await measured();
    // re-measured without the checks: the earlier results stay
    const before = (await points())[n0].checks;
    await ev(`document.querySelectorAll("#sv-points [data-remeasure]")[${n0}].click()`);
    await measured();
    const again = (await points())[n0];
    check("E8d re-measuring without them keeps the earlier checks, marked as older", [JSON.stringify(again.checks), again.checksT < again.t].join("|"), `${JSON.stringify(before)}|true`);
    await ev(`window.__mock.delay = 300`);
    await set("sv-n", n);
    await set("sv-checks", true);

    await click(await planPoint(0.85, 0.85));
    await waitFor(`window.__mock.checking`, 5000);
    await ev(`document.querySelector('#sv-status [data-st="cancel"]').click()`);
    const p = (await points())[n0 + 3];
    check("E9 cancelled: the scans stay, scanning goes on", [p.scans, p.checks, await scansGoOn()].join(), "1,,true");
    await click(await planPoint(0.85, 0.1));
    await waitFor(`window.__mock.checking`, 5000);
    await ev(`document.getElementById("btn-run").click()`); // pause
    await measured();
    check("E10 paused meanwhile: finished, and still paused", [!!(await points())[n0 + 4].checks, await scansGoOn()].join(), "true,false");
    await ev(`document.getElementById("btn-run").click()`);
    check("E11 resumes", await scansGoOn(), true);
    const banner = () => ev(`document.getElementById("sv-status").hidden`);
    const shown = await banner();
    await undo();
    check("E12 undoing the point takes its banner along", [shown, await banner()].join(), "false,true");
    await set("sv-checks", false);
  }

  // ───────── link poll: roaming log ─────────
  {
    check("L1 nothing logged while the AP stays (interface switches included)", await ev(`document.getElementById("st-roams").hidden`), true);
    await ev(`window.__mock.link = { ...window.__mock.link, bssid: "aa:bb:cc:dd:ee:02", rssiDbm: -48, txMbps: 1200 }`);
    await waitFor(`!document.getElementById("st-roams").hidden`, 5000);
    check("L2 status bar counts the roam", await ev(`document.getElementById("st-roams").textContent`), "1 roam");
    check("L3 status bar shows the rates", (await ev(`document.getElementById("st-scan").textContent`)).includes("tx 1200 Mbps · MCS 11 (2 streams)"), true);
    await ev(`document.getElementById("st-roams").click()`);
    const row = await ev(`[...document.querySelectorAll("#roams-table tbody td")].slice(1).map((td) => td.textContent).join("|")`);
    check("L4 log row names the old AP from the scan", row, "roam|hall-1 (aa:bb:cc:dd:ee:01)|aa:bb:cc:dd:ee:02|-70 → -48|867 → 1200|");
    await ev(`document.getElementById("dlg-roams").close()`);
  }

  // ───────── scanner: a rescan keeps the list's scroll position ─────────
  {
    await ev(`window.__mock.extra = 80; document.querySelector('#mode-seg button[data-mode="scanner"]').click()`);
    await waitFor(`document.querySelectorAll("#bss-table tbody tr").length > 80`, 5000);
    const th = await ev(`(() => { const r = document.querySelector('#bss-table th[data-sort]').getBoundingClientRect(); return { x: r.left + 10, y: r.top + r.height / 2 }; })()`);
    await click(th); // sort: leaves focus on the header, which every render rebuilds
    await ev(`(() => { const w = document.getElementById("table-wrap"); w.style.width = "500px"; w.scrollTop = 400; w.scrollLeft = 300; })()`);
    const n = await ev("window.__mock.scans");
    await waitFor(`window.__mock.scans > ${n + 1}`, 5000);
    await sleep(50);
    check("S1 header focused after sorting", await ev(`document.activeElement.matches("#bss-table th")`), true);
    check("S2 rescan keeps the list scrolled", await ev(`(({ scrollTop, scrollLeft }) => [scrollTop, scrollLeft])(document.getElementById("table-wrap"))`).then(JSON.stringify), "[400,300]");
    // the details pane isn't redrawn while text in it is selected: a click elsewhere has to end that
    await ev(`document.querySelector("#bss-table tbody tr[data-bssid]").click()`);
    await ev(`getSelection().selectAllChildren(document.querySelector("#details .sub"))`);
    await click(await ev(`(() => { const r = document.getElementById("st-count").getBoundingClientRect(); return { x: r.left + 5, y: r.top + r.height / 2 }; })()`));
    check("S3 a click outside the details clears the selection in it", await ev(`getSelection().isCollapsed`), true);
  }

  // ───────── Utilization tab ─────────
  {
    // the channel in words, and a click on it selects the AP that reported it
    await ev(`(() => { const m = window.__mock; m.extra = 0; m.load = 84; m.connected = true; m.rssi.en0 = m.rssi.en1 = -50; document.querySelector('#tabs [data-tab="load"]').click(); })()`);
    await waitFor(`document.querySelector('.ld-row[data-level="congested"]')`);
    check("U1 a busy channel is named", await ev(`document.querySelector(".ld-row .ld-word").textContent + " " + document.querySelector(".ld-row .ld-pct").textContent`), "Congested 84%");
    check("U2 the connected channel comes first", await ev(`document.querySelector(".ld-yours b").textContent`), "Congested");
    await ev(`document.querySelector(".ld-row").click()`);
    check("U3 a click selects the reporting AP", await ev(`document.querySelector("#bss-table tr.sel")?.dataset.bssid`), BSSID);
    await ev(`window.__mock.load = null`);
    await waitFor(`document.querySelector(".ld-nodata")`);
    check("U4 no report: the BSS count, not a verdict", await ev(`document.querySelector(".ld-yours").textContent.trim() + "|" + document.querySelectorAll(".ld-yours [data-level]").length`), "Your channel No data 5 GHz ch 36 · 1 BSS on this channel|0");
    await ev(`window.__mock.connected = false`);
  }

  // ───────── language ─────────
  {
    const pick = (v) => ev(`(() => { const s = document.getElementById("sel-lang"); s.value = "${v}"; s.dispatchEvent(new Event("change")); })()`);
    const seen = () => ev(`[document.documentElement.lang, document.getElementById("btn-run").textContent, document.querySelector('#bss-table [data-sort="rssi"]').textContent.replace(/[▲▼]/, ""), document.getElementById("filter").placeholder.slice(0, 6), document.getElementById("probe-status").textContent.slice(0, 5), document.getElementById("check-submit").textContent].join("|")`);
    const en = await seen();
    await pick("ja");
    check("J1 Japanese, without a restart", await seen(), "ja|一時停止|RSSI|フィルター |外部の P|追加");
    await pick("en");
    check("J2 and back", [await seen(), en].join("\n"), [en, "en|Pause|Signal|Filter|Exter|Add"].join("\n"));
  }

  // ───────── scanner: AP change log ─────────
  {
    const text = (id) => ev(`document.getElementById("${id}").textContent`);
    const rows = () => ev(`[...document.querySelectorAll("#changes-table tbody tr")].map((tr) => [...tr.cells].slice(1).map((td) => td.textContent).join("|")).join("\\n")`);
    const watch = (v) => ev(`(() => { const i = document.getElementById("changes-watch"); i.value = ${JSON.stringify(v)}; i.dispatchEvent(new Event("input")); })()`);
    // an AP counts as there after 90 s and a change is logged after 35 s: let the scans' clock run 10 s per scan
    await ev(`window.__mock.delay = 10`);
    const minutes = async () => {
      for (let i = 0; i < 11; i++) {
        await ev("window.__mock.skew += 10000");
        const from = await ev("window.__mock.scans");
        await waitFor(`window.__mock.scans > ${from}`, 8000);
      }
    };
    await minutes();
    check("C1 nothing logged yet", await text("st-changes"), "No AP changes");
    await ev(`document.getElementById("st-changes").click()`);
    await ev(`window.__mock.over = { ssid: "<b>net", channel: 100, freqMhz: 5500, rssiDbm: -50 }`);
    await minutes();
    check("C2 open dialog shows the changes, SSID escaped", await rows(), [`Channel|hall-1|<b>net|${BSSID}|-50|5 GHz ch 36 → 5 GHz ch 100`, `SSID|hall-1|<b>net|${BSSID}|-50|event-net → <b>net`].join("\n"));
    await watch("ssid:other");
    check("C3 Watch hides what doesn't match", [await text("st-changes"), await ev(`document.querySelector("#changes-table tbody").innerText.trim()`)].join(), "No AP changes,No matching changes.");
    await watch("ssid:event-net");
    check("C4 and shows what matched before the change", await text("st-changes"), "2 AP changes");
    await watch("");
    await ev(`document.getElementById("dlg-changes").close()`);
    await ev(`document.querySelector('#mode-seg button[data-mode="survey"]').click(); window.__mock.over = { rssiDbm: -50 }`);
    await minutes();
    check("C5 not recorded in Survey", await text("st-changes"), "2 AP changes (not recording)");
    await ev(`document.querySelector('#mode-seg button[data-mode="scanner"]').click()`);
    await minutes();
    check("C6 back in Scanner it starts over: the move made meanwhile isn't a change", await text("st-changes"), "2 AP changes");
    await ev(`document.getElementById("btn-run").click()`); // pause
    await sleep(100);
    check("C7 says so while paused", await text("st-changes"), "2 AP changes (not recording)");
    await ev(`window.__mock.over = { channel: 44, freqMhz: 5220, rssiDbm: -50 }; document.getElementById("btn-run").click()`);
    await minutes();
    check("C8 a pause starts over too", await text("st-changes"), "2 AP changes");
    await ev(`document.getElementById("st-changes").click()`);
    await watch("ssid:mine");
    await ev(`document.getElementById("changes-watch").focus()`);
    for (const type of ["keyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await sleep(100);
    check("C9 Esc in Watch closes the dialog and keeps the filter", await ev(`document.getElementById("dlg-changes").open + " " + localStorage.getItem("wifisight.watch")`), "false ssid:mine");
    await ev(`window.__mock.stale = true; document.getElementById("btn-run").click(); document.getElementById("btn-run").click()`); // start over
    await minutes();
    check("C10 only cached results: says that it can't tell", await text("st-changes"), "No AP changes (not recording)");
  }

  // ───────── timeline ─────────
  {
    const rows = () => ev(`[...document.querySelectorAll("#tl-problems tbody tr")].map((tr) => [...tr.cells].slice(1).map((td) => td.textContent).join("|")).join("\\n")`);
    const lines = () => ev(`(window.__mock.history ?? "").trim().split("\\n").map((l) => JSON.parse(l))`);
    const recorded = await lines();
    check("T1 the roam is recorded with the AP names of the time", recorded.filter((r) => r.k === "roam").map((r) => r.from + ">" + r.to).join(), "hall-1>aa:bb:cc:dd:ee:02");
    check("T2 so are the signal, the checks, the AP changes and the switch of the interface", ["link", "check", "ap", "source"].every((k) => recorded.some((r) => r.k === k)), true);
    // an outage behind the gateway 30 min ago, recorded before this start of the app
    await ev(`(() => {
      const m = window.__mock, t0 = Date.now() - 3000000, out = [];
      for (let s = 0; s < 1800; s += 5) {
        const t = t0 + s * 1000, bad = s >= 1200 && s < 1260;
        out.push({ k: "link", t, rssi: -55, tx: 400, ap: "hall-1" }, { k: "check", t, target: "ping4 gateway", ms: 3 }, { k: "check", t, target: "ping4 192.0.2.1", ms: bad ? null : 12 });
      }
      m.history = out.map((r) => JSON.stringify(r)).join("\\n") + '\\n{"k":"li\\n';
    })()`);
    for (const type of ["rawKeyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: "4", code: "Digit4", windowsVirtualKeyCode: 52, modifiers: 2 });
    await waitFor(`!document.getElementById("timeline").hidden && document.querySelector("#tl-problems tr[data-from]")`);
    check("T3 Ctrl+4 shows it, with the problem and where to look", await rows(), "1m00s|ping4 192.0.2.1 failed|Upstream|gateway is fine");
    const pick = (v) => ev(`(() => { const s = document.getElementById("sel-lang"); s.value = "${v}"; s.dispatchEvent(new Event("change")); })()`);
    await pick("ja");
    check("T3b in Japanese, the reason too", await rows(), "1 分 00 秒|ping4 192.0.2.1 失敗|上流|gateway は正常");
    await pick("en");
    check("T3c and back", await rows(), "1m00s|ping4 192.0.2.1 failed|Upstream|gateway is fine");
    const shown = () => ev(`document.getElementById("tl-span").textContent`);
    const all = await shown();
    await ev(`document.querySelector("#tl-problems tr[data-from]").click()`);
    await sleep(100);
    check("T4 a click on it zooms in", [(await shown()) !== all, await ev(`document.getElementById("tl-live").textContent`), (await rows()).includes("Upstream")].join(), "true,Reset zoom,true");
    await ev(`document.getElementById("tl-live").click()`);
    const box = await ev(`(({ left, top, width, height }) => ({ left, top, width, height }))(document.getElementById("tl-chart").getBoundingClientRect())`);
    const y = box.top + box.height / 2;
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.left + 44 + (box.width - 58) * 0.4, y });
    check("T5 the tooltip has the values", await ev(`["ping4 gateway: 3.0 ms", "hall-1: -55 dBm"].every((s) => document.getElementById("tl-tip").textContent.includes(s))`), true);
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.left + 300, y, button: "left", buttons: 1, clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.left + 500, y, button: "left", buttons: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.left + 500, y, button: "left", buttons: 0, clickCount: 1 });
    await sleep(100);
    check("T6 a drag zooms in", await ev(`document.getElementById("tl-live").hidden + " " + document.getElementById("tl-box").hidden`), "false true");
    const wheel = (deltaX, deltaY) => send("Input.dispatchMouseEvent", { type: "mouseWheel", x: box.left + 400, y, deltaX, deltaY }).then(() => sleep(100));
    await ev(`document.getElementById("tl-live").click()`);
    const full = await shown();
    await wheel(0, -500);
    const near = await shown();
    await wheel(-200, 0);
    check("T6b the wheel zooms in, and sideways it moves", [near !== full, (await shown()) !== near, (await shown()) !== full].join(), "true,true,true");
    await ev(`document.getElementById("tl-prev").click()`);
    await sleep(100);
    check("T6c ‹ moves the zoom past the start of the range, and keeps it", await ev(`document.getElementById("tl-live").textContent`), "Reset zoom");
    await wheel(0, 3000);
    check("T6d zoomed out all the way: that range", await ev(`document.getElementById("tl-live").textContent + " " + document.getElementById("tl-out").disabled`), "Now true");
    await ev(`document.getElementById("tl-in").click()`);
    await sleep(100);
    check("T6e the + button", await ev(`document.getElementById("tl-out").disabled`), false);
    const frame = () => ev(`(({ left, right, top }) => ({ left, right, y: top + 16 }))(document.getElementById("tl-window").getBoundingClientRect())`);
    const pull = async (x0, x1, y) => {
      for (const [type, x, buttons] of [["mouseMoved", x0, 0], ["mousePressed", x0, 1], ["mouseMoved", x1, 1], ["mouseReleased", x1, 0]])
        await send("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" && !buttons ? "none" : "left", buttons, clickCount: 1 });
      await sleep(100);
    };
    const f0 = await frame();
    await pull((f0.left + f0.right) / 2, (f0.left + f0.right) / 2 + 60, f0.y);
    const f1 = await frame();
    check("T6f the frame in the strip moves", [f1.left - f0.left, f1.right - f0.right].map(Math.round).join(), "60,60");
    await pull(f1.right - 2, f1.right - 102, f1.y);
    const f2 = await frame();
    check("T6g its end resizes it", [f2.left - f1.left, f2.right - f1.right].map((v) => Math.abs(v) < 4 ? 0 : Math.round(v / 10) * 10).join(), "0,-100");
    await ev(`document.getElementById("tl-csv").click()`);
    await waitFor("window.__mock.saved");
    const csv = await ev("window.__mock.saved");
    check("T7 CSV of what is shown", [csv.startsWith("time,kind,"), csv.includes("ping4 gateway,ok,3")].join(), "true,true");
    for (let i = 0; i < 2; i++) await ev(`document.getElementById("tl-live").click()`).then(() => sleep(100)); // Reset zoom, Now
    const reads = await ev("window.__mock.reads");
    await ev(`document.getElementById("tl-prev").click()`);
    await waitFor(`window.__mock.reads > ${reads}`);
    await sleep(100);
    check("T8 earlier: read again, and nothing there", await ev(`[document.getElementById("tl-empty").textContent.trim(), document.getElementById("tl-next").disabled].join()`), "Nothing recorded in this time.,false");
    await ev(`document.getElementById("tl-clear").click()`);
    await waitFor(`!window.__mock.history.includes("192.0.2.1")`);
    check("T9 cleared, and back to now", await ev(`document.getElementById("tl-next").disabled`), true);
    // no link from the start: on macOS that may only mean no location access
    const setIface = (v) => ev(`(() => { const s = document.getElementById("sel-iface"); s.value = "${v}"; s.dispatchEvent(new Event("change")); })()`);
    await ev(`window.__mock.link = null`);
    await sleep(1200);
    await setIface("en1");
    const t = await ev("Date.now()");
    await sleep(11000);
    check("T10 a link never seen isn't recorded as missing", (await lines()).filter((r) => r.k === "link" && r.t > t).length, 0);
    await setIface("");
  }

  // ───────── Windows: a scan returns the list from before it, and the radio scans on for up to 8 s ─────────
  {
    await send("Page.addScriptToEvaluateOnNewDocument", { source: `window.__os = "windows"; localStorage.setItem("wifisight.svChecks", "1"); localStorage.setItem("wifisight.checkTargets", "ping4 gateway")` });
    await send("Page.navigate", { url: base });
    await waitFor("window.__mock && window.__mock.scans > 1", 15000);
    await openPlan();
    const t = Date.now();
    await click(await planPoint(0.3, 0.3));
    await waitFor(`window.__mock.checking`, 12000);
    check("W1 the checks wait out the scan", Date.now() - t > 4000, true);
    await ev(`window.__mock.rssi.en0 = -80`); // on the way to the next spot
    await waitFor(`document.getElementById("sv-status").hidden`, 5000);
    const n = await ev("window.__mock.scans");
    await waitFor(`window.__mock.scans > ${n + 2}`, 5000);
    await click(await planPoint(0.7, 0.3));
    await waitFor(`JSON.parse(window.__mock.autosave).points.filter((p) => p.scans > 0).length > 1`, 15000);
    check("W2 Instant after the checks doesn't take the list from before them", await ev(`JSON.parse(window.__mock.autosave).points.map((p) => p.rssi["${BSSID}"])`).then(JSON.stringify), "[-50,-80]");
  }

  // ───────── without Tauri (the page a probe serves): menus are HTML ─────────
  {
    await send("Page.removeScriptToEvaluateOnNewDocument", { identifier: mockId });
    await send("Page.navigate", { url: base });
    await waitFor(`!window.__mock && document.getElementById("st-platform")?.textContent.startsWith("browser")`);
    const at = (sel) => ev(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    const menu = () => ev(`[...document.querySelectorAll(".menu-pop button")].map((b) => (b.ariaChecked === "true" ? "✓" : "") + b.textContent).join("|")`);
    const view = await at("#btn-view");
    await click(view);
    check("M1 View menu", await menu(), "✓Hidden SSIDs|Only Current Networks|✓Charts");
    await click(await at(".menu-pop button:last-child"));
    check("M2 picking an item closes the menu and acts", [await menu(), await ev(`document.getElementById("bottom").hidden`)].join(), ",true");
    await click(view);
    check("M3 the check mark follows", await menu(), "✓Hidden SSIDs|Only Current Networks|Charts");
    await click(view);
    check("M4 a second click on the button closes it", await menu(), "");
    await click(view);
    await click({ x: 400, y: 400 });
    check("M5 a click elsewhere closes it", await menu(), "");
    await click(await at("#btn-menu"));
    await click(await at(".menu-pop button:last-child"));
    check("M6 Clear Session asks first, with Cancel focused", await ev(`document.getElementById("dlg-clear").open && document.activeElement.value`), "cancel");
    await click(await at("#dlg-clear .danger-solid"));
    await sleep(100);
    check("M6b a later Esc can't repeat the Clear", await ev(`(({ open, returnValue }) => [open, returnValue].join())(document.getElementById("dlg-clear"))`), "false,");
    const dragged = (button) =>
      ev(`(() => {
        const rz = document.querySelector("#bss-table th .rz"), th = rz.parentElement;
        const at = (type, target, x) => target.dispatchEvent(new MouseEvent(type, { bubbles: true, button: ${button}, clientX: x }));
        at("mousedown", rz, 100), at("mousemove", window, 160), at("mouseup", window, 160);
        return !!th.style.width;
      })()`);
    check("M7 the right button doesn't resize a column", await dragged(2), false);
    check("M8 the left button does", await dragged(0), true);
  }
} catch (e) {
  failed++;
  console.error(e);
} finally {
  await h.close();
}
console.log(failed ? `${failed} check(s) failed` : "all checks passed");
process.exit(failed ? 1 : 0);
