// Utilization tab view: one row per channel in use. The numbers come from load.ts.
import { BUSY_PCT, CONGESTED_PCT, channelLoads, levelOf, type ChannelLoad, type Level } from "./load";
import { tl, type Key } from "./i18n";
import type { Track } from "./types";
import { esc, setHtml } from "./util";

const WORD: Record<Level, Key> = { clear: "Clear|channel", busy: "Busy", congested: "Congested" };
const BANDS = ["2.4", "5", "6"] as const;

function rowTip(d: ChannelLoad): string {
  const from = d.from?.info;
  return [
    from ? tl(d.far ? "Reported by {ap} ({dbm} dBm): far away, may differ here" : "Reported by {ap} ({dbm} dBm)", { ap: from.apName || from.ssid || from.bssid, dbm: from.rssiDbm }) : tl("No AP on this channel reports its load"),
    d.overlap ? tl("{n} BSS on other channels overlap", { n: d.overlap }) : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function row(d: ChannelLoad): string {
  const level = d.pct == null ? null : levelOf(d.pct);
  return `<li><button class="ld-row${d.far ? " far" : ""}"${level ? ` data-level="${level}"` : ""} data-bssid="${esc(d.from?.info.bssid ?? "")}" data-ch="${d.band}/${d.ch}" title="${esc(rowTip(d))}">
    <span class="ld-ch">ch ${d.ch}${d.connected ? ' <i class="ld-you" role="img" aria-label="${tl("Connected")}"></i>' : ""}</span>
    <span class="ld-bar">${d.pct == null ? "" : `<i style="width:${Math.min(100, d.pct).toFixed(1)}%"></i>`}</span>
    <span class="ld-pct">${d.pct == null ? "" : `${Math.round(d.pct)}%`}</span>
    <span class="ld-word">${tl(level ? WORD[level] : "No data")}</span>
    <span class="ld-n">${d.far ? tl("far AP") : `${d.bss} BSS`}</span>
  </button></li>`;
}

/** `shown`: BSSs of the latest scan that pass the filters; `heard`: all of them, for the connected channel's line. */
export function renderLoad(el: HTMLElement, shown: Track[], heard: Track[]) {
  const all = channelLoads(shown);
  const you = channelLoads(heard).filter((d) => d.connected);
  const yours = you
    .map((d) =>
      d.pct == null
        ? `<b class="ld-nodata" title="${tl("No AP on this channel reports its load")}">${tl("No data")}</b> <span>${d.band} GHz ch ${d.ch} · ${tl("{n} BSS on this channel", { n: d.bss })}</span>`
        : `<b data-level="${levelOf(d.pct)}">${tl(WORD[levelOf(d.pct)])}</b> <span>${d.band} GHz ch ${d.ch} · ${Math.round(d.pct)}%</span>`,
    )
    .join(" ");
  setHtml(
    el,
    `<div class="ld-top">
      ${yours ? `<p class="ld-yours">${tl("Your channel")} ${yours}</p>` : ""}
      <p class="ld-key" title="${tl("Share of time the channel is in use, as reported by APs (BSS Load)")}"><span data-level="clear">${tl("Clear|channel")}</span><span data-level="busy">${tl("Busy")} ${BUSY_PCT}%+</span><span data-level="congested">${tl("Congested")} ${CONGESTED_PCT}%+</span></p>
    </div>
    <div class="ld-bands">${BANDS.map((band) => {
      const list = all.filter((d) => d.band === band);
      return `<section><h4>${band} GHz</h4>${list.length ? `<ul>${list.map(row).join("")}</ul>` : `<p class="ld-none">${tl("No BSS")}</p>`}</section>`;
    }).join("")}</div>`,
    ["data-ch"],
  );
}
