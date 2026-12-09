import { sha256 } from "../wire/frames.js";
import type { ObservationTrack } from "../station/tracks.js";
import type { NightPlan } from "../station/schema.js";
import { directionAngle } from "./direction.js";

export type Eligible = ObservationTrack & { envelope: NonNullable<ObservationTrack["envelope"]> };

export interface SegmentPair {
  left: string;
  right: string;
  centerGapMs: number;
  upperGapMs: number;
  angleDeg: number;
  certainty: "within_limits" | "time_uncertain";
}

export interface CandidateLink {
  left: string;
  right: string;
  centerGapMs: number;
  upperGapMs: number;
  angleDeg: number;
  certainty: "within_limits" | "time_uncertain";
  pairs: SegmentPair[];
}

export interface Coincidence {
  id: string;
  state: "confirmed" | "isolated" | "needs_review";
  reason: "coincident" | "single_station" | "competing_sightings" | "incomplete_links" | "uncertain_links";
  members: string[];
  stations: string[];
  fromMs: number;
  throughMs: number;
  links: CandidateLink[];
}

const MAX_WINDOW_PAIRS = 1_000_000;

export function positionAngle(a: { azimuth: number; elevation: number }, b: { azimuth: number; elevation: number }): number {
  return directionAngle(a.azimuth, a.elevation, b.azimuth, b.elevation);
}

/**
 * A station only corroborates what it actually saw: links are built from
 * segment pairs whose calibrated time bands can coincide and whose line of
 * sight agrees. Two tracks whose whole-track middle directions merely look
 * similar, without any time-synchronised segment pair, never connect here.
 */
function link(a: Eligible, b: Eligible, plan: NightPlan): CandidateLink | undefined {
  if (a.station === b.station || a.region !== b.region) {
    return;
  }
  const pairs: SegmentPair[] = [];
  for (const leftSegment of a.segments) {
    for (const rightSegment of b.segments) {
      if (leftSegment.clock.status !== "calibrated" || rightSegment.clock.status !== "calibrated") {
        continue;
      }
      const leftClock = leftSegment.clock;
      const rightClock = rightSegment.clock;
      const lowGap = Math.max(
        leftClock.lowerMs - rightClock.upperMs,
        rightClock.lowerMs - leftClock.upperMs,
        0,
      );
      const angle = directionAngle(leftSegment.azimuth, leftSegment.elevation, rightSegment.azimuth, rightSegment.elevation);
      if (lowGap > plan.maxPairGapMs || angle > plan.maxAngleDeg) {
        continue;
      }
      const upperGapMs = Math.max(
        Math.abs(leftClock.lowerMs - rightClock.upperMs),
        Math.abs(leftClock.upperMs - rightClock.lowerMs),
      );
      pairs.push({
        left: leftSegment.id,
        right: rightSegment.id,
        centerGapMs: Math.abs(leftClock.centerMs - rightClock.centerMs),
        upperGapMs,
        angleDeg: Number(angle.toFixed(6)),
        certainty: upperGapMs > plan.maxPairGapMs ? "time_uncertain" : "within_limits",
      });
    }
  }
  if (pairs.length === 0) {
    return;
  }
  pairs.sort((x, y) => x.left.localeCompare(y.left, "en") || x.right.localeCompare(y.right, "en"));
  const [left, right] = [a.id, b.id].sort();
  return {
    left,
    right,
    centerGapMs: Math.min(...pairs.map(pair => pair.centerGapMs)),
    upperGapMs: Math.max(...pairs.map(pair => pair.upperGapMs)),
    angleDeg: Number(Math.min(...pairs.map(pair => pair.angleDeg)).toFixed(6)),
    certainty: pairs.some(pair => pair.certainty === "time_uncertain") ? "time_uncertain" : "within_limits",
    pairs,
  };
}

class Groups {
  private readonly parents: number[];
  private readonly sizes: number[];

  constructor(size: number) {
    this.parents = Array.from({ length: size }, (_, index) => index);
    this.sizes = Array(size).fill(1);
  }

  root(index: number): number {
    while (this.parents[index] !== index) {
      this.parents[index] = this.parents[this.parents[index]];
      index = this.parents[index];
    }
    return index;
  }

  join(first: number, second: number): void {
    let a = this.root(first);
    let b = this.root(second);
    if (a === b) {
      return;
    }
    if (this.sizes[a] < this.sizes[b]) {
      [a, b] = [b, a];
    }
    this.parents[b] = a;
    this.sizes[a] += this.sizes[b];
  }
}

function state(members: Eligible[], stations: string[], links: CandidateLink[]): {
  state: Coincidence["state"];
  reason: Coincidence["reason"];
} {
  if (members.length <= 1) {
    return { state: "isolated", reason: "single_station" };
  }
  if (stations.length < members.length) {
    return { state: "needs_review", reason: "competing_sightings" };
  }
  if (links.length !== members.length * (members.length - 1) / 2) {
    return { state: "needs_review", reason: "incomplete_links" };
  }
  if (links.some(edge => edge.certainty === "time_uncertain")) {
    return { state: "needs_review", reason: "uncertain_links" };
  }
  return { state: "confirmed", reason: "coincident" };
}

function buildGroup(members: Eligible[], edges: CandidateLink[]): Coincidence {
  const ids = members.map(member => member.id).sort();
  const stations = [...new Set(members.map(member => member.station))].sort();
  const ordered = edges.sort((a, b) => a.left.localeCompare(b.left, "en") || a.right.localeCompare(b.right, "en"));
  const fromMs = members.reduce((min, item) => Math.min(min, item.envelope.lowerMs), Infinity);
  const throughMs = members.reduce((max, item) => Math.max(max, item.envelope.upperMs), -Infinity);
  return {
    id: "sky-" + sha256(JSON.stringify(ids)).slice(0, 20),
    ...state(members, stations, ordered),
    members: ids,
    stations,
    fromMs,
    throughMs,
    links: ordered,
  };
}

export function reconcile(tracks: ObservationTrack[], plan: NightPlan): Coincidence[] {
  const eligible = tracks.filter((t): t is Eligible => t.state === "eligible" && t.envelope !== null);
  eligible.sort((a, b) => a.envelope.lowerMs - b.envelope.lowerMs || a.id.localeCompare(b.id, "en"));

  const groups = new Groups(eligible.length);
  const links: { index: number; value: CandidateLink }[] = [];
  let inspected = 0;
  for (const [i, entry] of eligible.entries()) {
    for (let j = i + 1; j < eligible.length; j++) {
      const other = eligible[j];
      if (other.envelope.lowerMs > entry.envelope.upperMs + plan.maxPairGapMs) {
        break;
      }
      if (++inspected > MAX_WINDOW_PAIRS) {
        throw new Error("observation density exceeds the review limit");
      }
      const candidate = link(entry, other, plan);
      if (candidate) {
        groups.join(i, j);
        links.push({ index: i, value: candidate });
      }
    }
  }

  const byRoot = new Map<number, { members: Eligible[]; links: CandidateLink[] }>();
  for (const [i, entry] of eligible.entries()) {
    const root = groups.root(i);
    const group = byRoot.get(root) ?? { members: [], links: [] };
    group.members.push(entry);
    byRoot.set(root, group);
  }
  for (const edge of links) {
    const root = groups.root(edge.index);
    byRoot.get(root)!.links.push(edge.value);
  }
  return [...byRoot.values()]
    .map(group => buildGroup(group.members, group.links))
    .sort((a, b) => a.fromMs - b.fromMs || a.id.localeCompare(b.id, "en"));
}
