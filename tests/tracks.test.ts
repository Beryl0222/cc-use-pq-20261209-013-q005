import assert from "node:assert/strict";
import test from "node:test";
import { reconcile } from "../src/analysis/coincidences.js";
import { screen } from "../src/station/eligibility.js";
import { explain, reviewNight } from "../src/ledger/night.js";
import { capture, close, encode, open, plan, sky, streak, sync } from "./support.js";
import type { CaptureRecord } from "../src/station/schema.js";

function splitCapture(
  station: string,
  rows: { tick: number; event: string; part: number; azimuth?: number; elevation?: number; pixels?: number }[],
  night = plan(),
): ReturnType<typeof capture> {
  const seqOf = (index: number) => index + 3;
  const entries: CaptureRecord[] = [
    open(station),
    sync(1, 0),
    sky(2, 0, 10000),
    ...rows.map((row, index) => streak(
      seqOf(index), row.tick, row.event, row.azimuth ?? 359, row.pixels ?? 15,
      row.elevation ?? 30, row.part,
    )),
    sync(seqOf(rows.length), 10000),
    close(seqOf(rows.length) + 1),
  ];
  return capture(station, encode(...entries), 7, night);
}

test("continuous numbered segments rebuild one observation across due north", () => {
  const night = plan();
  const file = splitCapture("Pine", [
    { tick: 2000, event: "arc", part: 1, azimuth: 359, pixels: 12 },
    { tick: 2100, event: "arc", part: 2, azimuth: 0.5, pixels: 12 },
    { tick: 2200, event: "arc", part: 3, azimuth: 1, pixels: 12 },
  ], night);
  const report = screen(file, night.stations.find(s => s.id === "Pine")!, night);
  assert.equal(report.tracks.length, 1);
  const track = report.tracks[0];
  assert.equal(track.id, "Pine:track:3-5");
  assert.equal(track.state, "eligible");
  assert.equal(track.pixels, 36);
  assert.equal(track.openEnded, false);
  assert.equal(track.ambiguity, null);
  assert.deepEqual(track.segments.map(segment => segment.id), ["Pine:3", "Pine:4", "Pine:5"]);
  assert.ok(track.envelope);
  assert.equal(track.evidence.streaks.length, 3);
});

test("a lone short fragment cannot qualify even when its head-to-tail span looks long", () => {
  const night = plan();
  // minTrackPixels is 20; the fragment measures only 8 pixels. A large gap to
  // the next event must not be interpreted as image-plane track length.
  const file = splitCapture("Pine", [
    { tick: 2000, event: "lone", part: 1, azimuth: 359, pixels: 8 },
    { tick: 5000, event: "other", part: 1, azimuth: 100, pixels: 60 },
  ], night);
  const report = screen(file, night.stations.find(s => s.id === "Pine")!, night);
  const states = Object.fromEntries(report.tracks.map(track => [track.event, track.state]));
  assert.equal(states.lone, "faint_trace");
  assert.equal(states.other, "eligible");
  assert.equal(report.tracks.find(track => track.event === "lone")!.pixels, 8);
});

test("a missing part number breaks the chain instead of inventing a join", () => {
  const night = plan();
  const file = splitCapture("Pine", [
    { tick: 2000, event: "arc", part: 1, azimuth: 359, pixels: 30 },
    { tick: 2100, event: "arc", part: 3, azimuth: 1, pixels: 30 },
  ], night);
  const report = screen(file, night.stations.find(s => s.id === "Pine")!, night);
  assert.equal(report.tracks[0].state, "broken_chain");
});

test("a sharp direction turn between segments breaks the chain", () => {
  const night = plan();
  const file = splitCapture("Pine", [
    { tick: 2000, event: "arc", part: 1, azimuth: 10, pixels: 30 },
    { tick: 2100, event: "arc", part: 2, azimuth: 80, pixels: 30 },
  ], night);
  const report = screen(file, night.stations.find(s => s.id === "Pine")!, night);
  assert.equal(report.tracks[0].state, "direction_break");
});

test("interleaved crossing tracks with two defensible joins keep the doubt", () => {
  const night = plan();
  const file = splitCapture("Pine", [
    { tick: 2000, event: "alpha", part: 1, azimuth: 359, pixels: 25 },
    { tick: 2050, event: "beta", part: 1, azimuth: 359.5, pixels: 25 },
    { tick: 2100, event: "alpha", part: 2, azimuth: 1, pixels: 25 },
    { tick: 2150, event: "beta", part: 2, azimuth: 0.5, pixels: 25 },
  ], night);
  const report = screen(file, night.stations.find(s => s.id === "Pine")!, night);
  assert.equal(report.tracks.length, 2);
  for (const track of report.tracks) {
    assert.equal(track.state, "ambiguous_join");
    assert.equal(track.ambiguity?.reason, "ambiguous_join");
    assert.ok(track.ambiguity.pairs.length >= 1);
  }
  // Held tracks never enter cross-station reconciliation.
  const groups = reconcile(report.tracks, night);
  assert.deepEqual(groups, []);
});

test("the last unfinished segment is open ended and cannot be signed as complete", () => {
  const night = plan();
  const bytes = encode(
    open("Pine"), sync(1, 0), sky(2, 0, 10000),
    streak(3, 2000, "arc", 359, 15, 30, 1),
    streak(4, 2100, "arc", 1, 15, 30, 2),
    sync(5, 10000),
  );
  const file = capture("Pine", bytes, 5, night);
  assert.equal(file.complete, false);
  const report = screen(file, night.stations.find(s => s.id === "Pine")!, night);
  const track = report.tracks[0];
  assert.equal(track.state, "incomplete_capture");
  assert.equal(track.openEnded, true);
  assert.equal(track.pixels, 30);
});

test("identical re-delivered parts collapse once and keep the first evidence", () => {
  const night = plan();
  const bytes = encode(
    open("Pine"), sync(1, 0), sky(2, 0, 10000),
    streak(3, 2000, "arc", 359, 25, 30, 1),
    streak(4, 2100, "arc", 1, 25, 30, 2),
    streak(5, 2100, "arc", 1, 25, 30, 2),
    sync(6, 10000), close(7),
  );
  const file = capture("Pine", bytes, 3, night);
  assert.equal(file.repeats, 0);
  const report = screen(file, night.stations.find(s => s.id === "Pine")!, night);
  const states = report.sightings.map(sighting => sighting.state);
  assert.deepEqual(states, ["eligible", "eligible", "event_repeat"]);
  assert.equal(report.tracks.length, 1);
  assert.equal(report.tracks[0].segments.length, 2);
  assert.equal(report.tracks[0].state, "eligible");
});

test("a part arriving with different readings quarantines the whole event", () => {
  const night = plan();
  const bytes = encode(
    open("Pine"), sync(1, 0), sky(2, 0, 10000),
    streak(3, 2000, "arc", 359, 15, 30, 1),
    streak(4, 2100, "arc", 1, 15, 30, 2),
    streak(5, 2100, "arc", 2, 15, 30, 2),
    sync(6, 10000), close(7),
  );
  const report = screen(capture("Pine", bytes, 4, night), night.stations.find(s => s.id === "Pine")!, night);
  assert.ok(report.sightings.every(sighting => sighting.state === "event_conflict"));
  assert.deepEqual(report.tracks, []);
});

test("cross-station confirmation uses time-synchronised segment pairs", () => {
  const night = plan();
  const pine = splitCapture("Pine", [
    { tick: 2000, event: "arc", part: 1, azimuth: 359, pixels: 25 },
    { tick: 2200, event: "arc", part: 2, azimuth: 1, pixels: 25 },
  ], night);
  // Bluff sees only the second segment's time window; its first fragment is
  // far away in time and cannot be made to match by an average direction.
  const bluff = splitCapture("Bluff", [
    { tick: 1200, event: "arc", part: 1, azimuth: 359, pixels: 25 },
    { tick: 2208, event: "arc", part: 2, azimuth: 1, pixels: 25 },
  ], night);
  const review = reviewNight(night, [pine, bluff, capture("West", encode(
    open("West"), sync(1, 0), sky(2, 0, 10000),
    streak(3, 8000, "loner", 200, 40), sync(4, 10000), close(5),
  ), 11, night)]);
  const confirmed = review.groups.find(group => group.state === "confirmed")!;
  assert.deepEqual(confirmed.members, ["Bluff:track:3-4", "Pine:track:3-4"]);
  const link = confirmed.links[0];
  assert.equal(link.pairs.length, 1);
  assert.deepEqual([link.pairs[0].left, link.pairs[0].right].sort(), ["Bluff:4", "Pine:4"]);
});

test("similar middle directions without a time-synchronised pair are not the same event", () => {
  const night = plan();
  const pine = splitCapture("Pine", [
    { tick: 2000, event: "arc", part: 1, azimuth: 359, pixels: 25 },
    { tick: 2100, event: "arc", part: 2, azimuth: 1, pixels: 25 },
  ], night);
  const bluff = splitCapture("Bluff", [
    { tick: 5000, event: "arc", part: 1, azimuth: 359, pixels: 25 },
    { tick: 5100, event: "arc", part: 2, azimuth: 1, pixels: 25 },
  ], night);
  const review = reviewNight(night, [pine, bluff]);
  assert.equal(review.groups.filter(group => group.state === "isolated").length, 2);
  assert.equal(review.counts.confirmed, 0);
});

test("segment assembly is independent of read chunk width and delivery order", () => {
  const night = plan();
  const bytes = encode(
    open("Pine"), sync(1, 0), sky(2, 0, 10000),
    streak(3, 2000, "arc", 359, 15, 30, 1),
    streak(4, 2100, "arc", 1, 15, 30, 2),
    sync(5, 10000), close(6),
  );
  const first = screen(capture("Pine", bytes, 1, night), night.stations.find(s => s.id === "Pine")!, night);
  const second = screen(capture("Pine", bytes, 4096, night), night.stations.find(s => s.id === "Pine")!, night);
  assert.deepEqual(JSON.parse(JSON.stringify(first.tracks)), JSON.parse(JSON.stringify(second.tracks)));
  assert.equal(first.tracks[0].id, "Pine:track:3-4");
});

test("explaining a segment id returns every constituent segment and its original frames", () => {
  const night = plan();
  const pine = splitCapture("Pine", [
    { tick: 2000, event: "arc", part: 1, azimuth: 359, pixels: 25 },
    { tick: 2100, event: "arc", part: 2, azimuth: 1, pixels: 25 },
  ], night);
  const bluff = splitCapture("Bluff", [
    { tick: 2008, event: "arc", part: 1, azimuth: 359, pixels: 25 },
    { tick: 2108, event: "arc", part: 2, azimuth: 1, pixels: 25 },
  ], night);
  const review = reviewNight(night, [pine, bluff]);
  const why = explain(review, "Pine:4");
  assert.equal(why.requestedSegment, "Pine:4");
  assert.equal(why.track.id, "Pine:track:3-4");
  assert.deepEqual(why.segments.map(segment => segment.id), ["Pine:3", "Pine:4"]);
  assert.equal(why.group?.state, "confirmed");
  // Two streak frames, two sky frames and the two shared sync anchors,
  // deduplicated by byte span.
  assert.equal(why.evidence.length, 5);
  // Each segment points at its own streak and sky frames plus both anchors.
  assert.deepEqual(why.segments.map(segment => segment.evidence.length), [4, 4]);
});

test("legacy single-point records keep independent reviews and never form a join doubt", () => {
  const night = plan();
  const bytes = encode(
    open("Pine"), sync(1, 0), sky(2, 0, 10000),
    streak(3, 2000, "first", 359, 40),
    streak(4, 2050, "second", 359.5, 40),
    sync(5, 10000), close(6),
  );
  const report = screen(capture("Pine", bytes, 9, night), night.stations.find(s => s.id === "Pine")!, night);
  assert.equal(report.tracks.length, 2);
  assert.ok(report.tracks.every(track => track.ambiguity === null));
  assert.deepEqual(report.tracks.map(track => track.id), ["Pine:3", "Pine:4"]);
  assert.ok(report.tracks.every(track => track.segments.length === 1 && track.segments[0].part === null));
});
