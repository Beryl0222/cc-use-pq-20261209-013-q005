import type { ClockLookup } from "./clock.js";
import type { Evidence } from "./ingest.js";
import type { NightPlan, Station } from "./schema.js";
import { directionAngle } from "../analysis/direction.js";
import type { Disposition, Sighting } from "./eligibility.js";

/**
 * A state that disqualifies an individual segment independently of how the
 * surrounding fragments could be joined. A short or unfinished segment is not
 * in this list: its pixels still count inside the assembled track, and its
 * truncated status is reported separately via openEnded.
 */
const SEGMENT_BLOCKERS: ReadonlySet<Disposition> = new Set<Disposition>([
  "incomplete_capture",
  "unbounded",
  "contradictory",
  "too_wide",
  "uncertain_clock",
  "outside_watch",
  "sky_unreported",
  "sky_overlap",
  "shutter_closed",
  "clouded",
  "event_repeat",
  "event_conflict",
]);

export interface TrackSegment {
  id: string;
  seq: number;
  tick: number;
  part: number | null;
  azimuth: number;
  elevation: number;
  pixels: number;
  magnitude: number;
  clock: ClockLookup;
  state: Disposition;
  evidence: { streak: Evidence; sky: Evidence[] };
}

export interface ObservationTrack {
  id: string;
  station: string;
  region: string;
  event: string;
  state: Disposition;
  /** Measured image-plane length; only the segments' own pixels are summed, never a head-to-tail span. */
  pixels: number;
  segments: TrackSegment[];
  /** Calibrated envelope covering every segment, or null when a segment lacks a calibrated time. */
  envelope: { centerMs: number; lowerMs: number; upperMs: number; evidence: Evidence[] } | null;
  /** True when the last segment is still being written: the capture ended without a closing frame. */
  openEnded: boolean;
  /** Set when a neighbouring crossing track offers an equally defensible alternative join. */
  ambiguity: { reason: "ambiguous_join"; with: string; pairs: { left: string; right: string; angleDeg: number }[] } | null;
  evidence: { streaks: Evidence[]; sky: Evidence[]; clock: Evidence[] };
}

function toSegment(sighting: Sighting): TrackSegment {
  return {
    id: sighting.id,
    seq: sighting.tickSeq,
    tick: sighting.tick,
    part: sighting.part,
    azimuth: sighting.azimuth,
    elevation: sighting.elevation,
    pixels: sighting.pixels,
    magnitude: sighting.magnitude,
    clock: sighting.clock,
    state: sighting.state,
    evidence: sighting.evidence,
  };
}

function trackId(station: string, segments: TrackSegment[]): string {
  if (segments.length === 1) {
    return station + ":" + segments[0].seq;
  }
  return station + ":track:" + segments[0].seq + "-" + segments[segments.length - 1].seq;
}

function buildEnvelope(segments: TrackSegment[]): ObservationTrack["envelope"] {
  const evidence: Evidence[] = [];
  let centerMs = 0;
  let lowerMs = Infinity;
  let upperMs = -Infinity;
  for (const segment of segments) {
    if (segment.clock.status !== "calibrated") {
      return null;
    }
    centerMs += segment.clock.centerMs;
    lowerMs = Math.min(lowerMs, segment.clock.lowerMs);
    upperMs = Math.max(upperMs, segment.clock.upperMs);
    for (const ref of segment.clock.evidence) {
      evidence.push(ref);
    }
  }
  return { centerMs: Math.round(centerMs / segments.length), lowerMs, upperMs, evidence };
}

type ChainFault = "broken_chain" | "direction_break" | null;

function chainFault(segments: TrackSegment[], plan: NightPlan): ChainFault {
  const segmented = segments[0].part !== null;
  for (let i = 0; i + 1 < segments.length; i++) {
    const current = segments[i];
    const next = segments[i + 1];
    if (segmented && (current.part === null || next.part !== current.part + 1)) {
      return "broken_chain";
    }
    if (next.tick <= current.tick) {
      return "broken_chain";
    }
    if (directionAngle(current.azimuth, current.elevation, next.azimuth, next.elevation) > plan.maxAngleDeg) {
      return "direction_break";
    }
  }
  return null;
}

/** Two interleaved tracks cross when their fragments alternate and a fragment
 * of each lies within both the time gate and the angle gate. Only the
 * split-track camera produces joinable fragments; legacy single-point records
 * are complete observations of their own and never pose a joining question. */
function crossingAmbiguity(tracks: ObservationTrack[], plan: NightPlan): void {
  for (let i = 0; i < tracks.length; i++) {
    for (let j = i + 1; j < tracks.length; j++) {
      const a = tracks[i];
      const b = tracks[j];
      if (a.station !== b.station) {
        continue;
      }
      if (!isSplitTrack(a) || !isSplitTrack(b)) {
        continue;
      }
      const merged = [...a.segments, ...b.segments].sort((x, y) => x.tick - y.tick || x.id.localeCompare(y.id, "en"));
      let alternates = false;
      for (let k = 1; k < merged.length; k++) {
        if (trackOf(merged[k], a, b) !== trackOf(merged[k - 1], a, b)) {
          alternates = true;
          break;
        }
      }
      if (!alternates) {
        continue;
      }
      const pairs: { left: string; right: string; angleDeg: number }[] = [];
      for (const left of a.segments) {
        for (const right of b.segments) {
          if (left.clock.status !== "calibrated" || right.clock.status !== "calibrated") {
            continue;
          }
          const lowGap = Math.max(
            left.clock.lowerMs - right.clock.upperMs,
            right.clock.lowerMs - left.clock.upperMs,
            0,
          );
          if (lowGap > plan.maxPairGapMs) {
            continue;
          }
          const angle = directionAngle(left.azimuth, left.elevation, right.azimuth, right.elevation);
          if (angle <= plan.maxAngleDeg) {
            pairs.push({ left: left.id, right: right.id, angleDeg: Number(angle.toFixed(6)) });
          }
        }
      }
      if (pairs.length > 0) {
        a.ambiguity = { reason: "ambiguous_join", with: b.id, pairs };
        b.ambiguity = { reason: "ambiguous_join", with: a.id, pairs };
      }
    }
  }
}

function trackOf(segment: TrackSegment, a: ObservationTrack, b: ObservationTrack): string {
  return a.segments.some(item => item.id === segment.id) ? a.id : b.id;
}

function isSplitTrack(track: ObservationTrack): boolean {
  return track.segments.length > 1 && track.segments.every(segment => segment.part !== null);
}

function trackState(
  segments: TrackSegment[], fault: ChainFault, pixels: number, station: Station, complete: boolean,
): Disposition {
  const blocked = segments.find(segment => SEGMENT_BLOCKERS.has(segment.state));
  if (blocked) {
    return blocked.state;
  }
  if (!complete) {
    return "incomplete_capture";
  }
  if (fault) {
    return fault;
  }
  return pixels < station.minTrackPixels ? "faint_trace" : "eligible";
}

export function assembleTracks(
  sightings: Sighting[],
  station: Station,
  plan: NightPlan,
  complete: boolean,
  lastStreakSeq: number | null,
): ObservationTrack[] {
  const usable = sightings.filter(sighting => sighting.state !== "event_repeat" && sighting.state !== "event_conflict");
  const eventNames = [...new Set(usable.map(sighting => sighting.event))].sort();
  const tracks: ObservationTrack[] = [];
  for (const event of eventNames) {
    const rows = usable.filter(sighting => sighting.event === event);
    const segments = rows.map(toSegment).sort((a, b) => {
      if (a.part !== null && b.part !== null) {
        return a.part - b.part || a.tick - b.tick;
      }
      return a.tick - b.tick || a.id.localeCompare(b.id, "en");
    });
    const fault = chainFault(segments, plan);
    const pixels = segments.reduce((total, segment) => total + segment.pixels, 0);
    const state = trackState(segments, fault, pixels, station, complete);
    const lastSeq = segments[segments.length - 1].seq;
    const streaks = segments.map(segment => segment.evidence.streak);
    const sky = segments.flatMap(segment => segment.evidence.sky);
    const clock: Evidence[] = [];
    for (const segment of segments) {
      if (segment.clock.status === "calibrated") {
        clock.push(...segment.clock.evidence);
      }
    }
    tracks.push({
      id: trackId(station.id, segments),
      station: station.id,
      region: station.region,
      event,
      state,
      pixels,
      segments,
      envelope: buildEnvelope(segments),
      openEnded: !complete && lastSeq === lastStreakSeq,
      ambiguity: null,
      evidence: { streaks, sky, clock },
    });
  }
  crossingAmbiguity(tracks, plan);
  for (const track of tracks) {
    if (track.ambiguity && track.state !== "incomplete_capture") {
      track.state = "ambiguous_join";
    }
  }
  return tracks.sort((a, b) => {
    const aTick = a.segments[0].tick;
    const bTick = b.segments[0].tick;
    return aTick - bTick || a.id.localeCompare(b.id, "en");
  });
}
