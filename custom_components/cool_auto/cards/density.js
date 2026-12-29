import { decodeRoute, gpsPoint, MAX_GAP } from "./measurements.js";
import { samplesOf } from "./live-track.js";

const EARTH = 40030229;
const project = ([lat, lon]) => [(lon + 180) / 360, (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2];
const radius = (y, m) => m * Math.cosh(Math.PI * (1 - 2 * y)) / EARTH;
const valid = (p) => p && gpsPoint({ latitude: p[0], longitude: p[1] });

export function geometry(data) {
  const segments = [];
  for (const part of data.parts ?? [data]) {
    const route = decodeRoute(part.polyline);
    if (route.length > 1) {
      segments.push(route);
      continue;
    }
    let previous;
    for (const [ms, , lat, lon, accuracy] of samplesOf(part)) {
      if (accuracy > 50 || !valid([lat, lon])) continue;
      if (!previous || ms - previous.ms > MAX_GAP ||
          Math.hypot(lat - previous.lat, (lon - previous.lon) * Math.cos(lat * Math.PI / 180)) * 111320 >
            Math.min(450, 45 + 65 * (ms - previous.ms) / 1000)) segments.push([]);
      segments.at(-1).push([lat, lon]);
      previous = { ms, lat, lon };
    }
  }
  return {
    segments,
    start: valid(data.from_point) || segments[0]?.[0],
    end: valid(data.to_point) || segments.at(-1)?.at(-1),
  };
}

// Sousední průjezdy zarovnáme k nejbližšímu bodu. Jeden úsek se za jednu
// jízdu započte jednou, včetně opačného směru. Mezi částmi nevznikne spojnice.
function network(meters) {
  const buckets = new Map(), points = [];
  return {
    points,
    nearest(x, y) {
      const r = radius(y, meters);
      const size = meters * 2 / EARTH;
      const col = Math.floor(x / size), row = Math.floor(y / size);
      let nearest, best = r * r;
      const span = Math.ceil(r / size);
      for (let i = col - span; i <= col + span; i++)
        for (let j = row - span; j <= row + span; j++)
          for (const p of buckets.get(i * 1e7 + j) ?? []) {
            const d = (x - p.x) ** 2 + (y - p.y) ** 2;
            if (d <= best) { best = d; nearest = p; }
          }
      if (nearest) return nearest;
      const p = { x, y, id: points.length, hits: 0 };
      points.push(p);
      const key = col * 1e7 + row;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(p);
      return p;
    },
  };
}

export class Density {
  routes = network(9);
  starts = network(150);
  ends = network(150);
  edges = new Map();
  maxima = {};
  bounds = {};
  addPoint(layer, p) {
    this.maxima[layer] = Math.max(this.maxima[layer] ?? 0, p.hits);
    const r = layer === "routes" ? 0 : radius(p.y, 150);
    const b = this.bounds[layer] ??= [1, 1, 0, 0];
    b[0] = Math.min(b[0], p.x - r);
    b[1] = Math.min(b[1], p.y - r);
    b[2] = Math.max(b[2], p.x + r);
    b[3] = Math.max(b[3], p.y + r);
  }
  add({ start, end, segments }) {
    for (const [layer, point] of [["starts", start], ["ends", end]]) {
      if (!point) continue;
      const p = this[layer].nearest(...project(point));
      p.hits++;
      this.addPoint(layer, p);
    }
    const seen = new Set();
    for (const segment of segments) {
      let last, anchor;
      for (const coord of segment) {
        const [x, y] = project(coord);
        const length = last ? Math.hypot(x - last[0], y - last[1]) / radius(y, 1) : 0;
        if (length > 5000) anchor = null;
        const n = !anchor ? 1 : Math.max(1, Math.ceil(length / 12));
        for (let j = 1; j <= n; j++) {
          const p = j === n ? this.routes.nearest(x, y) :
            this.routes.nearest(last[0] + (x - last[0]) * j / n, last[1] + (y - last[1]) * j / n);
          if (anchor && anchor !== p) {
            const key = Math.min(anchor.id, p.id) * 1e8 + Math.max(anchor.id, p.id);
            if (!seen.has(key)) {
              seen.add(key);
              const edge = this.edges.get(key) ?? { a: anchor, b: p, hits: 0 };
              edge.hits++;
              this.edges.set(key, edge);
              this.addPoint("routes", anchor);
              this.addPoint("routes", p);
              this.maxima.routes = Math.max(this.maxima.routes, edge.hits);
            }
          }
          anchor = p;
        }
        last = [x, y];
      }
    }
  }
  viewport(layer, [left, top, right, bottom]) {
    const points = [], groups = new Map();
    if (layer === "routes") {
      for (const { a, b, hits } of this.edges.values()) {
        if (Math.max(a.x, b.x) < left || Math.min(a.x, b.x) > right ||
            Math.max(a.y, b.y) < top || Math.min(a.y, b.y) > bottom) continue;
        if (!groups.has(hits)) groups.set(hits, []);
        groups.get(hits).push(a.x, a.y, b.x, b.y);
      }
    } else {
      for (const { x, y, hits } of this[layer].points) {
        const r = radius(y, 150);
        if (x + r >= left && x - r <= right && y + r >= top && y - r <= bottom)
          points.push([x, y, hits]);
      }
    }
    return { points, lines: [...groups].sort(([a], [b]) => a - b) };
  }
}
