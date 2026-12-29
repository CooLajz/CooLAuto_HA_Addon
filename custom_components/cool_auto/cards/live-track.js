import {
  decodeRoute, gpsPoint, liveFuel, tripDistanceCounter, recordedRoute, measurements, measuredPeak, MAX_GAP,
} from "./measurements.js";
import { read, iso } from "./server.js";
import { tripRecord } from "./journal.js";

export function samplesOf(trip) {
  // Mojio a FMC003 mají odlišné pořadí sloupců. Páté pole FMC003 je průtok, ne přesnost.
  return trip.measurements ?? (trip.points ?? []).map(([ms, lat, lon, kmh]) =>
    [ms, kmh, lat, lon, null]);
}

function readingsOf(trip) {
  return samplesOf(trip).map(([time, speed, lat, lon, accuracy]) => ({
    attributes: {
      speed_kmh: speed, speed_time: iso(time), latitude: lat, longitude: lon,
      position_time: iso(time), gps_accuracy: accuracy,
    },
  }));
}

export function detailOf(data) {
  const chapters = [];
  const parts = (data.parts ?? [data]).map((part, index, list) => {
    const readings = readingsOf(part);
    for (const event of part.chapters ?? []) {
      if (event.kind === "idle" && event.duration > 0) chapters.push(event);
    }
    const next = list[index + 1];
    if (next && next.start > part.end) {
      const [lat, lon] = part.to_point ?? [];
      const [latitude, longitude] = gpsPoint({ latitude: lat, longitude: lon }) ??
        decodeRoute(part.polyline).at(-1) ??
        gpsPoint(readings.findLast((r) => gpsPoint(r.attributes))?.attributes) ?? [];
      chapters.push({
        kind: "pause", time: iso(part.end), duration: (next.start - part.end) / 1000,
        latitude, longitude,
      });
    }
    return {
      ...tripRecord(part), readings, polyline: part.polyline,
      road: part.road, fmc: Array.isArray(part.points),
    };
  });
  return data.parts ? { parts, chapters } : { ...parts[0], chapters };
}

export async function history(hass, vehicle, trip, roads = false) {
  return detailOf(await read(hass, vehicle, "detail", { key: trip.trip_id, ...(roads && { roads }) }));
}

const connections = new WeakMap();

// Otevřené karty jednoho vozu sdílejí živou stopu. Při návratu ji doplní server.
export function liveTrack(hass, vehicle, state, owner, onChange, previous) {
  const key = hass.connection ?? hass;
  if (!connections.has(key)) connections.set(key, new Map());
  const tracks = connections.get(key);
  const id = hass.user?.id + "/" + vehicle;
  let track = tracks.get(id);
  if (!track || track.start !== state.start || track.key !== state.live?.key) {
    track = new LiveTrack(hass, vehicle, state, previous);
    const current = track;
    track.remove = () => {
      if (tracks.get(id) === current) tracks.delete(id);
    };
    tracks.set(id, track);
  }
  track.listeners.set(owner, onChange);
  return track;
}

export class LiveTrack {
  constructor(hass, vehicle, state, previous) {
    this.hass = hass;
    this.vehicle = vehicle;
    this.start = state.start;
    this.key = state.live?.key;
    this.partial = !this.key;
    this.listeners = new Map();
    this.revision = 0;
    this.rows = previous && state.trips ? [previous] : [];
    this.saved = [];
    this.route = [];
    this.segments = [];
    this.lines = [];
    this.samples = [];
    this.positions = [];
    this.due = 0;
  }
  sync(state) {
    if (state === this.state && !this.suspended) return;
    this.suspended = false;
    this.state = state;
    if (!state.trips) this.rows = [];
    this.rows.push(state.reading);
    if (this.key && !this.busy && Date.now() >= this.due) this.restore();
    this.update();
  }
  async restore() {
    const request = this.busy = {};
    try {
      const trip = await read(this.hass, this.vehicle, "detail", { key: this.key });
      if (this.busy !== request) return;
      this.saved = readingsOf(trip);
      this.historyError = false;
    } catch {
      if (this.busy !== request) return;
      this.historyError = true;
    }
    this.busy = null;
    this.due = Date.now() + 15000;
    this.update();
  }
  update() {
    const { state, start } = this;
    const end = this.end = Math.max(Date.now(), start + 1);
    const trip = state.live ? tripRecord(state.live) : null;
    const rows = [...this.saved, ...this.rows];
    const { positions, samples } = measurements(rows, { start, end });
    this.positions = positions.filter((p) => !(p.accuracy > 50));
    this.samples = samples;
    Object.assign(this, recordedRoute(this.positions, samples));
    this.heading = this.positions.at(-1)?.heading;
    this.point = this.positions.at(-1)?.point;
    this.lastTime = this.positions.at(-1)?.time;
    this.v = samples.at(-1)?.v;
    this.speedPeak = measuredPeak(samples);
    this.peak = this.speedPeak == null ? trip?.trip_max_speed :
      Math.max(this.speedPeak, trip?.trip_max_speed ?? 0);
    const counter = tripDistanceCounter(rows, start, end, trip, state.last?.end);
    // Pokud pro rozjetou jízdu chybí počáteční tachometr, odhadneme jen doložené úseky.
    let measured = 0;
    for (let i = 1; i < samples.length; i++) {
      const dt = samples[i].time - samples[i - 1].time;
      if (dt <= MAX_GAP) measured += (samples[i].v + samples[i - 1].v) * dt / 7200000;
    }
    const km = trip?.trip_distance;
    const reported = Number.isFinite(km) && km >= 0 ? km : null;
    // Tachometr může být novější než poslední souhrn probíhající jízdy.
    const estimate = counter?.delta ?? (reported == null ? measured : 0);
    this.distanceEstimated = estimate > (reported ?? 0);
    this.distance = this.distanceEstimated ? estimate : reported;
    this.fuel = liveFuel(rows, start, end, trip, state.last?.end, state.average, counter);
    if (!this.fuel && this.distance > 0 && state.average > 0)
      this.fuel = { litres: this.distance * state.average / 100, average: state.average, source: "estimate" };
    this.revision++;
    for (const [owner, listener] of this.listeners)
      if (owner.liveActive !== false && owner.active !== false) listener();
  }
  suspendIfIdle() {
    for (const owner of this.listeners.keys())
      if (owner.liveActive !== false && owner.active !== false) return;
    this.suspended = true;
    this.busy = null;
    this.due = 0;
  }
  detach(owner) {
    this.listeners.delete(owner);
    this.suspendIfIdle();
    if (this.listeners.size) return;
    this.saved = this.rows = [];
    this.remove?.();
  }
}
