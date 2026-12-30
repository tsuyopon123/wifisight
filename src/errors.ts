// Backend error strings → what happened and what to do about it.

import { tl } from "./i18n.ts";
import type { Snapshot } from "./types";

export type Act = "settings" | "location" | undefined;

export interface Explained {
  title: string;
  hint: string;
  act?: Act;
}

/** Action buttons for an explained error; `attr` names the data attribute the click handler reads. */
export const actions = (act: Act, attr: string) =>
  act === "location"
    ? `<div class="acts"><button ${attr}="location" class="primary">${tl("Request location access")}</button><button ${attr}="settings">${tl("Settings…")}</button></div>`
    : act === "settings"
      ? `<div class="acts"><button ${attr}="settings" class="primary">${tl("Check probe / interface…")}</button></div>`
      : "";

/**
 * The list is what the OS had cached, not a new scan (warnings: crates/wifi-scan/src/*.rs), or macOS
 * hides everything (no location access): a BSS that isn't in it may well be there.
 */
export const isStale = ({ bss, warnings }: Pick<Snapshot, "bss" | "warnings">) =>
  warnings.some((w) => /cached results|TRIGGER_SCAN failed|did not complete/i.test(w) || (!bss.length && /hidden by macOS/.test(w)));

/** `probe`: the probe in use ("" = local Wi-Fi); `os`: platform of this app; `probePage`: running as the probe's /ui page. */
export function explain(err: string, probe: string, os: string, probePage: boolean): Explained {
  const e = err.toLowerCase();
  // api.ts DESKTOP_ONLY; just "desktop app" would also match Windows' "Let desktop apps access your location"
  if (e.includes("only available in the desktop app"))
    return { title: tl("Scanning needs the desktop app"), hint: tl("This browser preview can't reach Wi-Fi. Run the app (npm run tauri dev) to scan.") };
  if (e.includes("probe")) {
    // probe_get: "unreachable" = no connection; "HTTP 500: …" = the probe answered but its scan failed
    if (/bad response|: http 404:/.test(e))
      return { title: tl("{probe} isn't a WiFiSight probe", { probe }), hint: tl("Check the address and port, and that it runs a current wifisight-cli serve."), act: "settings" };
    if (/: http \d{3}:/.test(e))
      return {
        title: tl("Probe {probe} can't scan", { probe }),
        hint: e.includes("permission")
          ? tl("The probe needs CAP_NET_ADMIN to scan (the wifisight-probe service grants it) — check the service on the probe.")
          : tl("Check that Wi-Fi is on at the probe, or pick another interface in Settings."),
        act: "settings",
      };
    return {
      title: tl("Can't reach probe {probe}", { probe }),
      hint: probePage
        ? tl("Check that this device can still reach it on the network and that wifisight-cli serve is running there.")
        : tl("Check that this computer can reach it on the network and that wifisight-cli serve is running there — or clear Probe in Settings to use this computer's Wi-Fi."),
      act: "settings",
    };
  }
  if (e.includes("permission")) {
    if (os === "macos")
      return { title: tl("Location access is off"), hint: tl("macOS only lets apps scan Wi-Fi with Location Services on: System Settings › Privacy & Security › Location Services."), act: "location" };
    if (os === "windows")
      return { title: tl("Location access is off"), hint: tl("To scan Wi-Fi, turn on Location services, then “Let desktop apps access your location”, in Settings › Privacy & security › Location."), act: "settings" };
    return { title: tl("Scanning isn't permitted"), hint: tl("Active scans need CAP_NET_ADMIN: sudo setcap cap_net_admin+ep <path to wifisight>, or run NetworkManager."), act: "settings" };
  }
  if (e.includes("no wi-fi interface"))
    return { title: tl("No Wi-Fi interface found"), hint: tl("Turn Wi-Fi on, or pick another interface or a probe in Settings."), act: "settings" };
  return { title: tl("Scan failed"), hint: tl("Retrying every interval. Check that Wi-Fi is on, or pick another interface / probe in Settings."), act: "settings" };
}
