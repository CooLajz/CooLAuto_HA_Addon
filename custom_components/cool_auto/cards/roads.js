import {
  MAX_GAP, roadGeometry, interpolate, isStraight, displacement, lastAtOrBefore, replayRoad,
} from "./geometry.js";
import {
  gpsPoint, positionAt, estimateSpeedGaps, speedGaps, timeline, measuredPeak,
} from "./measurements.js";

function valid(point) {
  return Array.isArray(point) && gpsPoint({ latitude: point[0], longitude: point[1] });
}

// Pro čáru na mapě a výběr myší rozdělíme oblouky na kratší úseky.
// Přehrávač má k dispozici i přesnou křivku pro plynulé natočení vozu.
function arc(from, to, curve) {
  const steps = isStraight(from, to, curve) ? 1 : 8;
  const points = [from.slice(1)], fractions = [0];
  for (let i = 1; i < steps; i++) {
    points.push(interpolate(from, to, curve, i / steps));
    fractions.push(i / steps);
  }
  points.push(to.slice(1));
  fractions.push(1);
  return { points, fractions };
}

// Odhad počítáme z původních vzdáleností. Dílčí úseky oblouku mohou
// být kratší než práh, pod kterým považujeme pohyb GPS za šum.
function roadEstimates(sections, gaps) {
  if (!gaps.length) return [];
  const positions = [];
  for (const section of sections) {
    let last;
    for (const [time, lat, lon] of section) {
      if (time == null) {
        last = undefined;
        continue;
      }
      const point = [lat, lon];
      if (last && time - last.time > MAX_GAP) last.path = displacement(last.point, point);
      last = { time, point, breakBefore: !last };
      positions.push(last);
    }
  }
  return estimateSpeedGaps(positions, gaps);
}

// Geometrii ani rychlost neodvozujeme z mapových dlaždic. Časované vrcholy
// serveru jsou společné pro obrys, barevné úseky, výběr myší i pohyb značky.
export function roadDetail(road, data, fmc) {
  if (!Array.isArray(road?.segments) || !road.segments.length) return null;
  const connectors = road.connectors ?? [];
  if (!Array.isArray(connectors) ||
      !connectors.every((line) => Array.isArray(line) && line.length === 2 && line.every(valid)))
    return null;
  for (const section of road.segments) {
    if (!Array.isArray(section) || !section.length || !section.every((row) =>
      Array.isArray(row) && (row[0] === null || Number.isFinite(row[0])) && valid(row.slice(1)))) return null;
  }

  const gap = fmc ? 5000 : MAX_GAP;
  const estimates = [];
  const { segments: sections } = replayRoad(road, data.samples, estimates);
  const positions = [], segments = [], lines = [];
  for (const source of sections) {
    const { rows: section, points, curves } = roadGeometry(source);
    const path = [];
    let previous;
    for (const [i, [time]] of section.entries()) {
      const point = points[i];
      const edge = i && arc(section[i - 1], section[i], curves[i - 1]);
      if (edge) path.push(...edge.points.slice(1));
      else path.push(point);
      if (time == null) {
        previous = null;
        continue;
      }
      const last = positions.at(-1);
      if (last && time < last.time) return null;
      const connected = previous && time > previous.time;
      const position = { time, point };
      if (last && !connected) position.breakBefore = true;
      if (connected) {
        const { angle, meters } = displacement(last.point, point);
        if (meters > 0) last.heading = angle;
        position.heading = last.heading;
        // I delší přejezd má doloženou cestu pouze uvnitř jedné sekce.
        if (edge.points.length > 2 || time - last.time > MAX_GAP)
          last.path = { ...edge, meters, curve: curves[i - 1] };
      }
      positions.push(position);
      const index = lastAtOrBefore(data.samples, time);
      const a = data.samples[index], b = data.samples[index + 1];
      let v;
      if (a?.time === time) v = a.v;
      else if (a && b && b.time - a.time <= gap)
        v = a.v + ((b.v - a.v) * (time - a.time)) / (b.time - a.time);
      const current = { time, v, mapPoint: point };
      if (connected && v != null && previous.v != null && time - previous.time <= gap)
        lines.push({ ...edge, from: previous, to: current });
      previous = current;
    }
    segments.push(path);
  }

  // Neodstraňujeme přehrávání u zdroje, který má jen nečasovanou silnici.
  if (!positions.length && data.positions.length) return null;
  const route = segments.flat();
  if (valid(road.start)) route.unshift(road.start);
  if (valid(road.end)) route.push(road.end);
  const samples = timeline(data.samples.map(({ time, v }) => ({ time, v })), []).map((s) => {
    const p = positionAt(positions, s.time);
    return p ? { ...s, mapPoint: p.point, heading: p.heading } : s;
  });
  for (const span of roadEstimates(sections, speedGaps(data.samples)))
    if (!estimates.some((s) => s.start < span.end && s.end > span.start)) estimates.push(span);
  estimates.sort((a, b) => a.start - b.start);
  return { segments, connectors, positions, route, samples, lines, estimates, speedPeak: measuredPeak(samples) };
}
