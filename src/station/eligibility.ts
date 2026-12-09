import type { Capture, Entry, Evidence } from "./ingest.js";
import { captureEntries } from "./ingest.js";
import { buildClock, insideWindow, mapTick, type ClockMap, type ClockLookup } from "./clock.js";
import type { CaptureEntry, NightPlan, Station } from "./schema.js";
import { assembleTracks, type ObservationTrack } from "./tracks.js";

export type Disposition =
  | "eligible"
  | "incomplete_capture"
  | "unbounded"
  | "contradictory"
  | "too_wide"
  | "uncertain_clock"
  | "outside_watch"
  | "sky_unreported"
  | "sky_overlap"
  | "shutter_closed"
  | "clouded"
  | "faint_trace"
  | "event_repeat"
  | "event_conflict"
  | "broken_chain"
  | "direction_break"
  | "ambiguous_join";

type Sky = Extract<CaptureEntry, { type: "sky" }>;
type Streak = Extract<CaptureEntry, { type: "streak" }>;

export interface Sighting {
  id: string;
  station: string;
  region: string;
  event: string;
  tickSeq: number;
  tick: number;
  /** Segment number within one camera-split track; null for the legacy single-point records. */
  part: number | null;
  azimuth: number;
  elevation: number;
  pixels: number;
  magnitude: number;
  clock: ClockLookup;
  state: Disposition;
  evidence: { streak: Evidence; sky: Evidence[] };
}

type SkyMemo = { state: "known" | "sky_unreported" | "sky_overlap"; candidates: Entry<Sky>[] };

function signature(record: Sky): string {
  return record.cloud + "/" + record.shutter;
}

class SkyLookup {
  private entering = 0;
  private leaving = 0;
  private readonly departures: Entry<Sky>[];
  private readonly active = new Map<string, Set<Entry<Sky>>>();

  constructor(private readonly sky: Entry<Sky>[]) {
    this.departures = sky.slice().sort((a, b) => a.record.endTick - b.record.endTick);
  }

  at(tick: number): SkyMemo {
    while (this.entering < this.sky.length && this.sky[this.entering].record.tick <= tick) {
      const entry = this.sky[this.entering++];
      const key = signature(entry.record);
      const group = this.active.get(key) ?? new Set<Entry<Sky>>();
      group.add(entry);
      this.active.set(key, group);
    }
    while (this.leaving < this.departures.length && this.departures[this.leaving].record.endTick <= tick) {
      const entry = this.departures[this.leaving++];
      const key = signature(entry.record);
      const group = this.active.get(key);
      if (group?.delete(entry) && group.size === 0) {
        this.active.delete(key);
      }
    }
    const candidates: Entry<Sky>[] = [];
    for (const group of this.active.values()) {
      const chosen = group.values().next().value;
      if (chosen) {
        candidates.push(chosen);
      }
      if (candidates.length === 2) {
        break;
      }
    }
    return {
      state: candidates.length === 0 ? "sky_unreported" : candidates.length === 1 ? "known" : "sky_overlap",
      candidates,
    };
  }
}

function streakValue(record: Streak): string {
  return JSON.stringify([
    record.tick, record.azimuth, record.elevation, record.pixels, record.magnitude, record.part ?? null,
  ]);
}

/**
 * Legacy single-point cameras repeat a whole event; the split-track cameras
 * re-send one numbered part. Records sharing an event and a part number are a
 * harmless re-delivery only when the whole reading is identical. A differing
 * reading, or mixing legacy records with numbered parts, quarantines the event.
 */
function repeatedSightings(capture: Capture): Map<number, "event_repeat" | "event_conflict"> {
  const marks = new Map<number, "event_repeat" | "event_conflict">();
  const events = new Map<string, Entry<Streak>[]>();
  for (const entry of captureEntries(capture, "streak")) {
    const group = events.get(entry.record.event) ?? [];
    group.push(entry);
    events.set(entry.record.event, group);
  }
  for (const group of events.values()) {
    if (group.length < 2) {
      continue;
    }
    if (new Set(group.map(entry => streakValue(entry.record))).size === 1) {
      for (const entry of group.slice(1)) {
        marks.set(entry.record.seq, "event_repeat");
      }
      continue;
    }
    const byPart = new Map<number | null, Entry<Streak>[]>();
    for (const entry of group) {
      const key = entry.record.part ?? null;
      const rows = byPart.get(key) ?? [];
      rows.push(entry);
      byPart.set(key, rows);
    }
    const mixed = byPart.has(null) && [...byPart.keys()].some(part => part !== null);
    let conflict = mixed;
    for (const rows of byPart.values()) {
      if (rows.length < 2) {
        continue;
      }
      if (new Set(rows.map(streakValueOf)).size === 1) {
        for (const entry of rows.slice(1)) {
          marks.set(entry.record.seq, "event_repeat");
        }
      } else {
        conflict = true;
      }
    }
    if (conflict) {
      for (const entry of group) {
        marks.set(entry.record.seq, "event_conflict");
      }
    }
  }
  return marks;
}

function streakValueOf(entry: Entry<Streak>): string {
  return streakValue(entry.record);
}

function disposition(
  complete: boolean, entry: Streak, clock: ClockLookup, sky: SkyMemo,
  station: Station, plan: NightPlan, repeat?: "event_repeat" | "event_conflict",
): Disposition {
  if (repeat) {
    return repeat;
  }
  if (!complete) {
    return "incomplete_capture";
  }
  if (clock.status !== "calibrated") {
    return clock.status;
  }
  if (Math.max(clock.upperMs - clock.centerMs, clock.centerMs - clock.lowerMs) > station.maxClockErrorMs) {
    return "uncertain_clock";
  }
  if (!station.windows.some(window => insideWindow(window, clock.lowerMs, clock.upperMs))) {
    return "outside_watch";
  }
  if (sky.state !== "known") {
    return sky.state;
  }
  const measurement = sky.candidates[0].record;
  if (measurement.shutter === "closed") {
    return "shutter_closed";
  }
  if (measurement.cloud > plan.maxCloudPercent) {
    return "clouded";
  }
  return entry.pixels < station.minTrackPixels ? "faint_trace" : "eligible";
}

export interface Screening {
  station: string;
  clock: ClockMap;
  sightings: Sighting[];
  tracks: ObservationTrack[];
}

export function screen(capture: Capture, station: Station, plan: NightPlan): Screening {
  if (capture.station !== station.id) {
    throw new Error("capture station differs from screening station");
  }
  const clock = buildClock(capture);
  const repeatBySeq = repeatedSightings(capture);
  const sky = new SkyLookup(captureEntries(capture, "sky"));
  const sightings = captureEntries(capture, "streak").map(({ record, evidence }) => {
    const time = mapTick(clock, record.tick);
    const coverage = sky.at(record.tick);
    return {
      id: station.id + ":" + record.seq,
      station: station.id,
      region: station.region,
      event: record.event,
      tickSeq: record.seq,
      tick: record.tick,
      part: record.part ?? null,
      azimuth: record.azimuth,
      elevation: record.elevation,
      pixels: record.pixels,
      magnitude: record.magnitude,
      clock: time,
      state: disposition(capture.complete, record, time, coverage, station, plan, repeatBySeq.get(record.seq)),
      evidence: { streak: evidence, sky: coverage.candidates.map(sky => sky.evidence) },
    };
  });
  const streakSeqs = captureEntries(capture, "streak").map(entry => entry.record.seq);
  const lastStreakSeq = streakSeqs.length ? streakSeqs[streakSeqs.length - 1] : null;
  const tracks = assembleTracks(sightings, station, plan, capture.complete, lastStreakSeq);
  return { station: station.id, clock, sightings, tracks };
}
