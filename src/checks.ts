// Connectivity checks (ping / DNS / HTTP): targets, samples and their statistics (pure, no DOM).
// Self-check: node src/checks.check.ts
import { tl } from "./i18n.ts";
import type { CheckResult } from "./types";

/** One target per line; the syntax is parsed by the backend (crates/wifi-scan/src/net.rs). */
export const DEFAULT_TARGETS = [
  "ping4 gateway",
  "ping4 1.1.1.1",
  "ping6 2606:4700:4700::1111",
  "dns example.com A",
  "dns example.com AAAA",
  // these also tell a captive portal (they answer 204, a portal doesn't)
  "http http://ipv4.google.com/generate_204",
  "http http://ipv6.google.com/generate_204",
].join("\n");
export const MAX_TARGETS = 10;
export const RECORDS = ["A", "AAAA", "CNAME", "HTTPS", "MX", "NS", "PTR", "SOA", "SRV", "TXT"];
/** How far back the median and the loss look. */
export const WINDOW_MS = 60000;
const MIN_CALM = 3;

export interface CheckSample {
  t: number;
  ms: number | null; // null = no answer
  detail: string;
  error?: boolean; // it could not be run (bad target, old probe): not a loss
  scan: boolean; // started while the radio was scanning, away from its channel
}

export const parseTargets = (text: string) =>
  [...new Set(text.split("\n").map((l) => l.trim().replace(/\s+/g, " ")))].filter((l) => l && !l.startsWith("#")).slice(0, MAX_TARGETS);

/** The target for what was entered in the form; throws what is wrong with it. */
export function makeTarget(kind: string, host: string, record: string, server: string): string {
  host = host.trim();
  server = server.trim().replace(/^@/, "");
  if (!host) throw tl("Enter a target.");
  if (/\s/.test(host + server)) throw tl("One target, no spaces.");
  if (kind === "dns") return `dns ${host} ${record}` + (server && ` @${server}`);
  if (kind !== "http") return `${kind} ${host}`;
  if (!/^https?:\/\//i.test(host)) host = "http://" + host;
  try {
    return `http ${new URL(host).href}`; // the scheme in lower case, as the backend wants it
  } catch {
    throw tl("Not a valid URL.");
  }
}

/** A target as shown: "http http://…" says it twice. */
export const targetLabel = (t: string) => t.replace(/^http (?=http)/, "");

export function medianMs(ms: (number | null)[]): number | null {
  const s = ms.filter((v) => v != null).sort((a, b) => a - b);
  const m = s.length >> 1;
  return !s.length ? null : s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Median and lost share (0..1) of one run with several attempts. */
export const summarize = (r: CheckResult) => ({ ms: medianMs(r.ms), loss: r.ms.length ? r.ms.filter((v) => v == null).length / r.ms.length : 1 });

/**
 * Median and loss over the last minute. Scans add delay and loss, so samples taken during one only count
 * when there are hardly any others (`scan`).
 */
export function stats(samples: CheckSample[], now: number): { ms: number | null; loss: number; scan: boolean } | null {
  const recent = samples.filter((s) => !s.error && now - s.t <= WINDOW_MS);
  if (!recent.length) return null;
  const calm = recent.filter((s) => !s.scan);
  const scan = calm.length < Math.min(MIN_CALM, recent.length);
  return { ...summarize({ ok: true, ms: (scan ? recent : calm).map((s) => s.ms), detail: "" }), scan };
}

export const fmtMs = (v: number | null) => (v == null ? "–" : `${v < 10 ? v.toFixed(1) : Math.round(v)} ms`);

/** A failed call, without the "probe host: HTTP 400:" in front of the reason. */
export const checkError = (e: unknown) => {
  const s = String(e).replace(/^Error: /, "");
  return /: HTTP 404:/.test(s) ? tl("Update wifisight-cli on the probe.") : s.replace(/^probe .*?: HTTP \d{3}: /, "");
};
