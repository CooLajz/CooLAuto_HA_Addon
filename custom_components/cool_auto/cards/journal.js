import { iso, read } from "./server.js";

// Den v Journalu se řídí časem v Praze, včetně změn letního času.
const local = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Prague", year: "numeric", month: "2-digit", day: "2-digit",
});
export const day = (ms) => local.format(ms);
const utc = (date) => Date.parse(date + "T00:00:00Z");
export function shift(date, n, monthly = false) {
  const d = new Date(utc(date));
  if (monthly) d.setUTCMonth(d.getUTCMonth() + n, 1);
  else d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const tagId = (name) => name.toLocaleLowerCase("cs-CZ");
function labels(names) {
  const tags = new Map();
  for (const name of names ?? []) tags.set(tagId(name), { id: tagId(name), name });
  return [...tags.values()];
}
export function tripRecord(row) {
  const duration = (row.duration_ms ?? row.end - row.start) / 1000;
  const km = row.fuel_km ?? (row.missing_speed ? null : row.km);
  const rate = km > 0 && Number.isFinite(row.liters) ? 100 * row.liters / km : null;
  return {
    trip_id: row.key, completed: !row.active, active: !!row.active,
    trip_start: iso(row.start), trip_end: iso(row.end),
    trip_duration: duration, elapsed_duration: (row.end - row.start) / 1000,
    trip_distance: row.km, trip_max_speed: row.peak, start_odometer_km: row.start_odometer_km,
    trip_average_speed: duration > 0 && Number.isFinite(row.km) && !row.missing_speed
      ? 3600 * row.km / duration : null,
    trip_consumption: rate, trip_fuel_used: row.liters,
    fuel_distance: km, missing_fuel: row.missing_fuel, missing_speed: row.missing_speed,
    partCount: row.count, part: row.part, journey_name: row.title, tag_ids: (row.tags ?? []).map(tagId),
    history_key: JSON.stringify(row),
  };
}

// Kurzor serveru obsahuje i číslo vozu. Doplní ho HA až po ověření oprávnění.
export async function* pages(hass, vehicle, filters, current = () => true) {
  let before;
  while (current()) {
    const data = await read(hass, vehicle, "page", { filters: { ...filters, before } });
    if (!current()) return;
    if (!Array.isArray(data.items)) throw Error("Chybí seznam jízd.");
    yield data;
    if (!data.before) break;
    const { key, start } = data.before;
    if (before?.key === key || !data.items.length) throw Error("Chybná stránka Journalu.");
    before = { key, start };
  }
}

export async function tripPage(hass, vehicle, params, current) {
  let { offset, limit, period, min_km, tag, focus_date } = params;
  const filters = { limit: 64, tag, min_km };
  if (period) {
    const month = period.length === 7;
    filters.date_from = month ? period + "-01" : period;
    filters.date_to = shift(shift(filters.date_from, 1, month), -1);
  }
  let tags = [], total = 0, nearest = Infinity, found = false;
  const rows = [];
  for await (const page of pages(hass, vehicle, filters, current)) {
    tags = labels(page.tags);
    for (const row of page.items) {
      if (row.active || (min_km && !(row.km > min_km))) continue;
      if (focus_date) {
        const delta = utc(day(row.start)) - utc(focus_date);
        if (Math.abs(delta) <= nearest && !found) {
          nearest = Math.abs(delta);
          offset = total;
        }
        if (delta <= 0) found = true;
      }
      if (focus_date || (total >= offset && rows.length < limit)) rows.push(row);
      total++;
    }
    if (!period && (!focus_date || found) && total > offset + limit) break;
  }
  // Poslední stránka může po skrytí nebo spojení jízd na serveru zaniknout.
  if (!focus_date && offset > 0 && !rows.length && current())
    return tripPage(hass, vehicle, { ...params, offset: 0 }, current);
  const items = focus_date ? rows.slice(offset, offset + limit) : rows;
  return { trips: items.map(tripRecord), tags, complete: true, offset,
    more: total > offset + limit, total: period ? total : undefined };
}

export async function summary(hass, vehicle, params, byDistance, current, now = Date.now()) {
  const { period, offset, limit, tag, min_km } = params;
  const monthly = period === "month";
  const today = day(now);
  const end = shift(monthly ? today.slice(0, 7) + "-01" : today, -offset, monthly);
  const periods = Array.from({ length: limit }, (_, i) => ({
    start: shift(end, i - limit + 1, monthly), count: 0, missing: 0, distance: 0,
    litres: 0, average: null,
  }));
  const index = new Map(periods.map((row) => [row.start, row]));
  const filters = { limit: 64, date_from: periods[0].start, tag,
    date_to: shift(shift(end, 1, monthly), -1) };
  let tags = [];
  for await (const page of pages(hass, vehicle, filters, current)) {
    tags = labels(page.tags);
    for (const trip of page.items) {
      if (trip.active) continue;
      const date = day(trip.start);
      const row = index.get(monthly ? date.slice(0, 7) + "-01" : date);
      if (!row) continue;
      const distance = byDistance ? trip.km : trip.fuel_km ?? trip.km;
      if (!byDistance && Number.isFinite(trip.km) && trip.km <= min_km) continue;
      if (!Number.isFinite(distance) || (trip.missing_speed && (byDistance || !trip.fuel_km)) ||
          (!byDistance && (!(distance > 0) || !Number.isFinite(trip.liters)))) {
        row.missing++;
        continue;
      }
      row.count++;
      row.distance += distance;
      if (!byDistance) {
        row.litres += trip.liters;
        row.average = 100 * row.litres / row.distance;
      }
    }
  }
  if (!current()) return;
  for (const p of periods) if (p.missing && !p.count) p.distance = null;
  const older = filters.date_from > "1970-01-01" && (await read(hass, vehicle, "page", {
    filters: { tag, limit: 1, date_to: shift(filters.date_from, -1) },
  })).items.length > 0;
  return { periods, tags, more: older, complete: true };
}
