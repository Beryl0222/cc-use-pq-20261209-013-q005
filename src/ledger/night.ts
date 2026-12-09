import { readCapture, type Capture, type Evidence } from "../station/ingest.js";
import { screen, type Sighting, type Screening } from "../station/eligibility.js";
import type { ObservationTrack } from "../station/tracks.js";
import type { NightPlan } from "../station/schema.js";
import { exposure, jointExposure, type RegionExposure, type StationExposure } from "../analysis/exposure.js";
import { reconcile, type Coincidence } from "../analysis/coincidences.js";

export interface CaptureInput {
  station: string;
  path: string;
}

export interface ManifestSource {
  station: string;
  bytes: number;
  digest: string;
  closeSeq: number | null;
  complete: boolean;
}

export interface NightReview {
  version: 1;
  night: string;
  sources: ManifestSource[];
  absentStations: string[];
  screens: Screening[];
  tracks: ObservationTrack[];
  groups: Coincidence[];
  exposure: { stations: StationExposure[]; regions: RegionExposure[] };
  status: "ready" | "partial";
  counts: {
    eligible: number;
    held: number;
    confirmed: number;
    isolated: number;
    needsReview: number;
  };
  diagnostics: Pick<Capture, "station" | "faults" | "repeats">[];
}

export function sourceSummary(capture: Capture): ManifestSource {
  return {
    station: capture.station,
    bytes: capture.bytes,
    digest: capture.digest,
    closeSeq: capture.closeSeq,
    complete: capture.complete,
  };
}

export function reviewNight(plan: NightPlan, captures: Capture[]): NightReview {
  const byStation = new Map(captures.map(capture => [capture.station, capture]));
  if (byStation.size !== captures.length || captures.some(c => !plan.stations.some(s => s.id === c.station))) {
    throw new Error("unexpected or repeated capture station");
  }
  const absentStations: string[] = [];
  const screens: Screening[] = [];
  const tracks: ObservationTrack[] = [];
  const exposures: StationExposure[] = [];
  const sources: ManifestSource[] = [];
  const diagnostics: NightReview["diagnostics"] = [];
  for (const station of plan.stations) {
    const capture = byStation.get(station.id);
    if (!capture) {
      absentStations.push(station.id);
      continue;
    }
    sources.push(sourceSummary(capture));
    const checked = screen(capture, station, plan);
    screens.push(checked);
    tracks.push(...checked.tracks);
    exposures.push(exposure(capture, station, plan, checked.clock));
    diagnostics.push({ station: station.id, faults: capture.faults, repeats: capture.repeats });
  }
  const orderedTracks = tracks.slice().sort((a, b) => {
    const aTick = a.segments[0].tick;
    const bTick = b.segments[0].tick;
    return aTick - bTick || a.id.localeCompare(b.id, "en");
  });
  const groups = reconcile(orderedTracks, plan);
  const eligible = orderedTracks.filter(entry => entry.state === "eligible").length;
  return {
    version: 1,
    night: plan.night,
    sources,
    absentStations,
    screens,
    tracks: orderedTracks,
    groups,
    exposure: { stations: exposures, regions: jointExposure(exposures) },
    status: absentStations.length || sources.some(c => !c.complete) ? "partial" : "ready",
    counts: {
      eligible,
      held: orderedTracks.length - eligible,
      confirmed: groups.filter(group => group.state === "confirmed").length,
      isolated: groups.filter(group => group.state === "isolated").length,
      needsReview: groups.filter(group => group.state === "needs_review").length,
    },
    diagnostics,
  };
}

export async function loadNight(plan: NightPlan, inputs: CaptureInput[], chunkSize: number): Promise<NightReview> {
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > 1024 * 1024) {
    throw new Error("chunk size must be between one byte and one MiB");
  }
  const known = new Set(plan.stations.map(station => station.id));
  const used = new Set<string>();
  const captures: Capture[] = [];
  for (const input of inputs) {
    if (!known.has(input.station) || used.has(input.station)) {
      throw new Error("unknown or duplicate source for station " + input.station);
    }
    used.add(input.station);
    captures.push(await readCapture(input.path, input.station, plan, chunkSize));
  }
  return reviewNight(plan, captures);
}

export function findTrack(review: NightReview, id: string): ObservationTrack {
  const direct = review.tracks.find(track => track.id === id);
  if (direct) {
    return direct;
  }
  const containing = review.tracks.find(track => track.segments.some(segment => segment.id === id));
  if (containing) {
    return containing;
  }
  throw new Error("sighting not found: " + id);
}

export function findSighting(review: NightReview, id: string): Sighting {
  for (const screen of review.screens) {
    const sighting = screen.sightings.find(row => row.id === id);
    if (sighting) {
      return sighting;
    }
  }
  throw new Error("sighting not found: " + id);
}

export interface SegmentExplanation {
  id: string;
  part: number | null;
  tick: number;
  state: string;
  evidence: Evidence[];
}

export interface Explanation {
  track: ObservationTrack;
  requestedSegment: string | null;
  group: Coincidence | null;
  segments: SegmentExplanation[];
  evidence: Evidence[];
}

export function explain(review: NightReview, id: string): Explanation {
  const track = findTrack(review, id);
  const requestedSegment = track.segments.some(segment => segment.id === id) ? id : null;
  const group = review.groups.find(row => row.members.includes(track.id)) ?? null;
  const evidence: Evidence[] = [];
  const segments: SegmentExplanation[] = track.segments.map(segment => {
    const refs: Evidence[] = [segment.evidence.streak, ...segment.evidence.sky];
    if (segment.clock.status === "calibrated") {
      refs.push(...segment.clock.evidence);
    }
    evidence.push(...refs);
    return {
      id: segment.id,
      part: segment.part,
      tick: segment.tick,
      state: segment.state,
      evidence: refs,
    };
  });
  const unique = new Map(evidence.map(ref => [ref.station + "/" + ref.span.from, ref]));
  return {
    track,
    requestedSegment,
    group,
    segments,
    evidence: [...unique.values()].sort((a, b) => a.span.from - b.span.from),
  };
}
