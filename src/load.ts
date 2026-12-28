// Utilization tab: how busy each channel in use is, in words (pure, no DOM). Self-check: node src/load.check.ts
import type { Band, Track } from "./types";

export type Level = "clear" | "busy" | "congested";
export const BUSY_PCT = 50;
export const CONGESTED_PCT = 80;
/** A weaker AP's report says little about this spot. */
export const NEAR_DBM = -70;

/** By the rounded %, so the word always matches the number shown. */
export const levelOf = (pct: number): Level => (Math.round(pct) >= CONGESTED_PCT ? "congested" : Math.round(pct) >= BUSY_PCT ? "busy" : "clear");

export interface ChannelLoad {
  band: Band;
  ch: number;
  /** BSSs whose primary channel this is */
  bss: number;
  /** BSSs on other channels whose width reaches into this one */
  overlap: number;
  /** null: no AP on this channel reports it */
  pct: number | null;
  /** where pct comes from */
  from: Track | null;
  /** pct comes from an AP weaker than NEAR_DBM */
  far: boolean;
  connected: boolean;
}

/**
 * One entry per primary channel in use, in channel order. An AP reports the load of its primary 20 MHz channel only,
 * so the value isn't spread over the rest of a wide channel. The highest nearby report counts; without one, the strongest AP's.
 */
export function channelLoads(tracks: Track[]): ChannelLoad[] {
  const groups = new Map<string, Track[]>();
  for (const t of tracks) {
    const k = `${t.info.band}/${t.info.channel}`;
    groups.set(k, [...(groups.get(k) ?? []), t]);
  }
  const pct = (t: Track) => t.info.bssLoad!.channelUtilizationPct;
  return [...groups.values()]
    .map((on) => {
      const { band, channel: ch, freqMhz: f } = on[0].info;
      const reports = on.filter((t) => t.info.bssLoad);
      const near = reports.filter((t) => t.info.rssiDbm > NEAR_DBM);
      const from = near.length
        ? near.reduce((a, b) => (pct(b) > pct(a) ? b : a))
        : reports.reduce<Track | null>((a, b) => (!a || b.info.rssiDbm > a.info.rssiDbm ? b : a), null);
      return {
        band,
        ch,
        bss: on.length,
        overlap: tracks.filter((t) => t.info.band === band && t.info.channel !== ch && t.info.freqLowMhz < f + 10 && t.info.freqHighMhz > f - 10).length,
        pct: from && pct(from),
        from,
        far: !!from && !near.length,
        connected: on.some((t) => t.info.connected),
      };
    })
    .sort((a, b) => a.ch - b.ch);
}
