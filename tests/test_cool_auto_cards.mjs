import assert from "node:assert/strict";
import test from "node:test";

import { Density, geometry } from "../custom_components/cool_auto/cards/density.js";
import { journeyDetail } from "../custom_components/cool_auto/cards/feed.js";
import { day, shift, summary, tripPage, tripRecord } from "../custom_components/cool_auto/cards/journal.js";
import { detailOf, LiveTrack } from "../custom_components/cool_auto/cards/live-track.js";
import { read, vehicleState } from "../custom_components/cool_auto/cards/server.js";
import { book, chapters, formatter } from "../custom_components/cool_auto/cards/views.js";

const vehicle = "acc:1";
const now = Date.parse("2026-03-29T22:40:00Z");
const row = (n, extra = {}) => ({
  key: (now - n * 60000) + "." + n, start: now - n * 60000, end: now - n * 60000 + 30000,
  km: 2, liters: 0.1, tags: [], ...extra,
});
const current = () => true;
function journal(rows) {
  return {
    async callWS({ type, vehicle: id, view, filters }) {
      assert.equal(type, "cool_auto/read");
      assert.equal(id, vehicle);
      assert.equal(view, "page");
      assert(!filters.visibility);
      const items = rows.filter((t) =>
        (!filters.before || t.start < filters.before.start) &&
        (!filters.date_from || day(t.start) >= filters.date_from) &&
        (!filters.date_to || day(t.start) <= filters.date_to) &&
        (!filters.tag || t.tags.some((tag) => tag.toLowerCase() === filters.tag)));
      const page = items.slice(0, Math.min(2, filters.limit));
      const last = page.at(-1);
      const before = page.length < items.length ? { key: last.key, start: last.start, vehicle: 1 } : null;
      return { tags: ["Práce"], items: page, before };
    },
  };
}

test("Journal stránkuje až po odfiltrování probíhající jízdy a minimální délky", async () => {
  const rows = [row(0, { active: true }), row(1, { km: 1 }), row(2), row(3), row(4), row(5)];
  const page = await tripPage(journal(rows), vehicle, { offset: 1, limit: 2, min_km: 1 }, current);
  assert.deepEqual(page.trips.map((t) => t.trip_id), [row(3).key, row(4).key]);
  assert.equal(page.more, true);
  const dated = await tripPage(journal([...rows, row(120)]), vehicle, {
    offset: 0, limit: 2, focus_date: "2026-03-29",
  }, current);
  assert.equal(dated.trips[0].trip_id, row(120).key);
  assert.equal(dated.offset, 5);
});

test("Po skrytí poslední stránky na serveru lze dál listovat v knize", async () => {
  const rows = [row(1), row(2), row(3)];
  const page = await tripPage(journal(rows), vehicle, { offset: 4, limit: 2 }, current);
  assert.equal(page.offset, 0);
  assert.equal(page.more, true);
  assert.deepEqual(page.trips.map((t) => t.trip_id), [rows[0].key, rows[1].key]);
});

test("Pražská půlnoc a vážená spotřeba včetně doložených částí spojené cesty", async () => {
  assert.equal(day(now), "2026-03-30");
  assert.equal(shift("2026-03-01", -1, true), "2026-02-01");
  const rows = [
    row(1, { km: 10, liters: 0.8, fuel_km: 8, missing_fuel: true, tags: ["Práce"] }),
    row(2, { km: 2, liters: 0.1, tags: ["Práce"] }),
    row(3, { km: 2, liters: null }),
    row(120), row(3000),
  ];
  const params = { offset: 0, limit: 2, min_km: 0, period: "day" };
  const page = await summary(journal(rows), vehicle, params, false, current, now);
  assert.equal(page.more, true);
  assert.equal(page.periods[0].start, "2026-03-29");
  assert.equal(page.periods[0].count, 1);
  assert.equal(page.periods[1].missing, 1);
  assert.equal(page.periods[1].average, 9);
  const km = await summary(journal(rows), vehicle, { ...params, tag: "práce", period: "month" }, true, current, now);
  assert.equal(km.periods[1].distance, 12);
  assert.equal(km.periods[1].start, "2026-03-01");
  assert.equal(tripRecord(rows[2]).trip_consumption, null);
  assert.equal(tripRecord(rows[0]).trip_consumption, 10);
});

const joined = {
  key: "g" + "a".repeat(32), start: 1000, end: 100000, count: 2, duration_ms: 2000,
  tags: ["Práce"], title: "<Cesta>", parts: [
    { start: 1000, end: 2000, measurements: [[1000, 0, 49, 16, 5], [2000, 27, 49.0001, 16, 4]],
      chapters: [{ kind: "idle", time: new Date(1000).toISOString(), duration: 1 }] },
    { start: 99000, end: 100000, points: [[99000, 50, 15, 5, 65], [100000, 50.0001, 15, 9, 2]] },
  ],
};

test("FMC003, Mojio, kapitoly a přerušení trasy na zastávce", () => {
  const detail = detailOf(joined);
  assert.equal(detail.chapters[0].kind, "idle");
  assert.equal(detail.chapters[1].duration, 97);
  assert.equal(detail.chapters[1].latitude, 49.0001);
  const track = journeyDetail(detail.parts);
  assert.equal(track.segments.length, 2);
  assert.equal(track.positions.length, 4);
  assert.equal(track.positions[2].breakBefore, true);
  assert.equal(track.samples.at(-1).v, 9);
  const t = { ...tripRecord(joined), start: 1000, end: 100000 };
  const feed = { ...track, current: t, trips: [t], chapters: detail.chapters.map((c) => ({...c, stamp: Date.parse(c.time)})),
    tags: [{id:"práce",name:"Práce"}] };
  const card = { feed, count: 10, fmt: formatter({}), hass: {user:{is_admin:true}} };
  const html = book(card) + chapters(card);
  assert.match(html, /&lt;Cesta&gt;/);
  assert.match(html, /data-tag="práce"/);
  assert.doesNotMatch(html, /Upravit|Pojmenovat|edit-book|name-pause/);
});

test("Heatmapa zachová přestávku, start i cíl a počítá průjezd jednou za jízdu", () => {
  const trip = geometry(joined);
  assert.equal(trip.segments.length, 2);
  const map = new Density();
  map.add(trip);
  map.add(trip);
  assert.deepEqual(map.maxima, { starts: 2, ends: 2, routes: 2 });
  const result = map.viewport("routes", [0, 0, 1, 1]);
  assert.equal(result.lines[0][1].length, 8);
  assert.equal(map.viewport("starts", [0, 0, 1, 1]).points.length, 1);
});

test("Současné čtení sdílí jeden požadavek a po dokončení čte znovu", async () => {
  let count = 0;
  const hass = { callWS: async () => ++count };
  assert.deepEqual(await Promise.all([read(hass, vehicle, "state"), read(hass, vehicle, "state")]), [1, 1]);
  assert.equal(await read(hass, vehicle, "state"), 2);
  assert.equal(await read(hass, "acc:2", "state"), 3);
});

test("Živá jízda zobrazuje tachometr, přesnou nulu a spotřebu z průběžných dat", () => {
  const start = Date.now() - 15000;
  const data = { trips: true, sample: { ignition: 1, measured_ms: start, obd_kmh: 0, gnss_kmh: 9,
    fuel_total_l: 4, fuel_ms: start, odometer_km: 1200, odometer_ms: start },
    position: { lat: 49, lon: 16, measured_ms: start } };
  const car = vehicleState(data);
  const track = new LiveTrack({}, vehicle, car);
  track.sync(car);
  assert.equal(track.v, 0);
  assert.equal(track.fuel, null);
  const time = start + 14000;
  track.sync(vehicleState({ ...data, sample: { ...data.sample, measured_ms: time, obd_kmh: 36,
    odometer_km: 1200.1, odometer_ms: time, fuel_total_l: 4.009, fuel_ms: time } }, car));
  assert.equal(track.v, 36);
  assert.ok(Math.abs(track.fuel.average - 9) < 0.001);
  track.sync({ ...track.state, live: { start, end: time, km: 0.05 } });
  assert.equal(track.distance, 0.1);
  assert.equal(track.distanceEstimated, true);
  track.sync({ ...track.state, live: { start, end: time, km: 0.11 } });
  assert.equal(track.distance, 0.11);
  assert.equal(track.distanceEstimated, false);
  assert.ok(vehicleState({ sample: { ignition: 0, measured_ms: time } }).parked);
});

test("Karta HA použije časovanou stopu serveru včetně tunelu a původní měření nemění", async () => {
  const { playbackSampleAt, positionAt } = await import("../custom_components/cool_auto/cards/measurements.js");
  const start = [49, 16], a = [49.001, 16], bend = [49.004, 16], b = [49.004, 16.012], end = [49.004, 16.013];
  const trip = {
    start: 0, end: 140000, key: "0.1",
    measurements: [[0, 60, ...start, 3], [5000, 60, ...a, 3], [135000, 60, ...b, 3], [140000, 60, ...end, 3]],
    road: { start: [48.9999, 16], end, connectors: [[[48.9999, 16], start]], segments: [
      [[0, ...start], [5000, ...a]],
      [[null, ...a], [null, ...bend], [null, ...b]],
      [[135000, ...b], [140000, ...end]],
    ] },
  };
  const raw = structuredClone(trip);
  const ha = journeyDetail([detailOf(trip)], true);
  assert.deepEqual(ha.positions.map((p) => Math.round(p.time)), [0, 5000, 40012, 40872, 41731, 135000, 140000]);
  assert.deepEqual([0, 1, 5, 6].map((i) => ha.positions[i].point), [start, a, b, end]);
  const apex = positionAt(ha.positions, 40872);
  assert.ok(apex.point[0] < bend[0] && apex.point[1] > bend[1]);
  assert.ok(Math.abs(apex.heading - 45) < .1);
  assert.deepEqual(ha.connectors, trip.road.connectors);
  assert.deepEqual(ha.route[0], trip.road.start);
  assert.deepEqual(ha.segments[0][0], start);
  assert.equal(ha.lines.length, 2);
  const current = playbackSampleAt(ha.positions, ha.samples, 70000, ha.estimates);
  assert.ok(current.mapPoint[1] > 16.003);
  assert.equal(current.speedEstimate, true);
  assert.equal(current.v, 33.5);
  assert.deepEqual(trip, raw);
  trip.road.segments.splice(1, 1);
  const split = journeyDetail([detailOf(trip)], true);
  assert.equal(split.segments.length, 2);
  assert.equal(positionAt(split.positions, 70000), null);
  assert.deepEqual(split.estimates, []);
});

test("Vyhlazení OSM zachová pauzy, části bez silnice a nečasovaný archiv", async () => {
  const { positionAt } = await import("../custom_components/cool_auto/cards/measurements.js");
  const a = [49, 16], b = [49.0002, 16.0002], c = [49.0003, 16.0005];
  const part = (t) => ({
    start: t, end: t + 4000, points: [[t, ...a, 18], [t + 4000, ...c, 28]],
    road: { start: a, end: c, segments: [[[t, ...a], [t + 2000, ...b], [t + 4000, ...c]]] },
  });
  const { parts } = detailOf({ parts: [part(1000), part(7000)] });
  const joined = journeyDetail(parts, true);
  assert.equal(joined.segments.length, 2);
  assert.equal(joined.positions[3].breakBefore, true);
  assert.equal(positionAt(joined.positions, 6000), null);
  assert.ok(joined.segments[0].length > 3);
  assert.deepEqual(positionAt(joined.positions, 2000).point, joined.segments[0][4]);
  assert.deepEqual(joined.samples.map((s) => s.v), journeyDetail(parts).samples.map((s) => s.v));
  delete parts[1].road;
  assert.equal(journeyDetail(parts, true), null);
  assert.ok(journeyDetail(parts).route.length);
  const archive = detailOf({ start: 1000, end: 5000, measurements: [],
    road: { segments: [[[null, ...a], [null, ...b]]] } });
  assert.equal(journeyDetail([archive], true).positions.length, 0);
  assert.equal(journeyDetail([archive], true).segments[0].length, 2);
});

test("Karta HA natáčí vůz plynule po oblouku a zachová naměřené rychlosti", async () => {
  const { positionAt } = await import("../custom_components/cool_auto/cards/measurements.js");
  const a = [48.9998, 16], p = [49, 16], b = [49, 16.0003];
  const rows = [[0, ...a], [4000, ...p], [8000, ...b]];
  const trip = detailOf({
    start: 0, end: 8000, key: "0.1",
    points: rows.map((row, i) => [...row, [24, 16, 20][i]]),
    road: { start: a, end: b, segments: [rows] },
  });
  const raw = journeyDetail([trip]);
  const ha = journeyDetail([trip], true);
  assert.deepEqual(ha.samples.map((s) => s.v), raw.samples.map((s) => s.v));
  assert.deepEqual(ha.lines.flatMap((line, i) => line.points.slice(i ? 1 : 0)), ha.segments[0]);
  const apex = positionAt(ha.positions, 4000);
  assert.ok(Math.abs(apex.heading - 45) < .001);
  assert.ok(apex.point[0] < 49 && apex.point[1] > 16);
  assert.deepEqual(ha.samples.find(s => s.time === 4000).mapPoint, apex.point);
  let previous = 0;
  for (let time = 0; time <= 8000; time += 20) {
    const { heading } = positionAt(ha.positions, time);
    assert.ok(heading >= previous - .001 && heading - previous < 1);
    previous = heading;
  }
  assert.equal(previous, 90);
  assert.deepEqual(positionAt(ha.positions, 4000), apex);
  assert.deepEqual(journeyDetail([trip]), raw);
});

test("Krátké díly oblouku nevytvoří falešnou nulu v odhadu rychlosti", () => {
  const x = 111320 * Math.cos(49 * Math.PI / 180);
  const a = [49 - 175 / 111320, 16], b = [49, 16 + 175 / x];
  const trip = detailOf({
    start: 0, end: 70000, key: "0.1",
    measurements: [[0, 18, ...a, 3], [70000, 18, ...b, 3]],
    road: { start: a, end: b, segments: [[
      [0, ...a], [34000, 49 - 5 / 111320, 16], [35000, 49, 16],
      [36000, 49, 16 + 5 / x], [70000, ...b],
    ]] },
  });
  const ha = journeyDetail([trip], true);
  assert.deepEqual(ha.estimates, [{ start: 0, end: 70000, v: 18 }]);
  assert.equal(ha.lines.length, 0);
});
