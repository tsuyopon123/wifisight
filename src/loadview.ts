// Utilization tab view: one row per channel in use. The numbers come from load.ts.
import { BUSY_PCT, CONGESTED_PCT, channelLoads, levelOf, type ChannelLoad, type Level } from "./load";
import type { Track } from "./types";
import { esc, setHtml } from "./util";

const WORD: Record<Level, string> = { clear: "Clear", busy: "Busy", congested: "Congested" };
const BANDS = ["2.4", "5", "6"] as const;

function rowTip(d: ChannelLoad): string {
  const from = d.from?.info;
  return [
    from ? `Reported by ${from.apName || from.ssid || from.bssid} (${from.rssiDbm} dBm)${d.far ? ": far away, may differ here" : ""}` : "No AP on this channel reports its load",
    d.overlap ? `${d.overlap} BSS on other channels overlap` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function row(d: ChannelLoad): string {
  const level = d.pct == null ? null : levelOf(d.pct);
  return `<li><button class="ld-row${d.far ? " far" : ""}"${level ? ` data-level="${level}"` : ""} data-bssid="${esc(d.from?.info.bssid ?? "")}" data-ch="${d.band}/${d.ch}" title="${esc(rowTip(d))}">
    <span class="ld-ch">ch ${d.ch}${d.connected ? ' <i class="ld-you" role="img" aria-label="connected"></i>' : ""}</span>
    <span class="ld-bar">${d.pct == null ? "" : `<i style="width:${Math.min(100, d.pct).toFixed(1)}%"></i>`}</span>
    <span class="ld-pct">${d.pct == null ? "" : `${Math.round(d.pct)}%`}</span>
    <span class="ld-word">${level ? WORD[level] : "No data"}</span>
    <span class="ld-n">${d.far ? "far AP" : `${d.bss} BSS`}</span>
  </button></li>`;
}

/** `shown`: BSSs of the latest scan that pass the filters; `heard`: all of them, for the connected channel's line. */
export function renderLoad(el: HTMLElement, shown: Track[], heard: Track[]) {
  const all = channelLoads(shown);
  const you = channelLoads(heard).filter((d) => d.connected);
  const yours = you
    .map((d) =>
      d.pct == null
        ? `<b class="ld-nodata" title="No AP on this channel reports its load">No data</b> <span>${d.band} GHz ch ${d.ch} · ${d.bss} BSS on this channel</span>`
        : `<b data-level="${levelOf(d.pct)}">${WORD[levelOf(d.pct)]}</b> <span>${d.band} GHz ch ${d.ch} · ${Math.round(d.pct)}%</span>`,
    )
    .join(" ");
  setHtml(
    el,
    `<div class="ld-top">
      ${yours ? `<p class="ld-yours">Your channel ${yours}</p>` : ""}
      <p class="ld-key" title="Share of time the channel is in use, as reported by APs (BSS Load)"><span data-level="clear">Clear</span><span data-level="busy">Busy ${BUSY_PCT}%+</span><span data-level="congested">Congested ${CONGESTED_PCT}%+</span></p>
    </div>
    <div class="ld-bands">${BANDS.map((band) => {
      const list = all.filter((d) => d.band === band);
      return `<section><h4>${band} GHz</h4>${list.length ? `<ul>${list.map(row).join("")}</ul>` : `<p class="ld-none">No BSS</p>`}</section>`;
    }).join("")}</div>`,
    ["data-ch"],
  );
}
