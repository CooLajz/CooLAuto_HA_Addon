// Sdílejí se pouze právě probíhající dotazy a stav viditelných karet.
const requests = new WeakMap();
const monitors = new WeakMap();
function pool(registry, hass) {
  const connection = hass.connection ?? hass;
  if (!registry.has(connection)) registry.set(connection, new Map());
  return registry.get(connection);
}
function request(hass, message) {
  const pending = pool(requests, hass);
  const key = JSON.stringify([hass.user?.id, message]);
  if (!pending.has(key))
    pending.set(key, hass.callWS(message).finally(() => pending.delete(key)));
  return pending.get(key);
}

export const vehicles = (hass) => request(hass, { type: "cool_auto/vehicles" });
export const read = (hass, vehicle, view, extra = {}) =>
  request(hass, { type: "cool_auto/read", vehicle, view, ...extra });

export function validateVehicle(vehicle) {
  if (vehicle && !/^[a-zA-Z0-9_-]{1,64}:[1-9][0-9]{0,18}$/.test(vehicle))
    throw new Error("V nastavení vyberte vozidlo CooL Auto.");
}

export function observe(card) {
  if (card.unwatch || !card.active || !card.vehicle || !card.hass) return;
  const { hass, vehicle } = card;
  const cars = pool(monitors, hass);
  const key = hass.user?.id + "/" + vehicle;
  let monitor = cars.get(key);
  if (!monitor) {
    monitor = { listeners: new Set() };
    cars.set(key, monitor);
  }
  const listeners = monitor.listeners;
  card.unwatch = () => {
    card.unwatch = null;
    listeners.delete(card);
    if (!listeners.size) {
      clearTimeout(monitor.timer);
      cars.delete(key);
    }
  };
  listeners.add(card);
  if (monitor.status) card.receive(...monitor.status);
  if (listeners.size !== 1) return;

  async function poll() {
    try {
      const data = await read(hass, vehicle, "state");
      monitor.status = [vehicleState(data, monitor.status?.[0]), null];
    } catch (error) {
      monitor.status = [null, error.code === "denied" ? "Vozidlo není přístupné."
        : error.code === "invalid_auth" ? "Obnovte přihlášení k CooL Auto."
        : "CooL Auto není dostupné. Spojení se obnoví automaticky."];
    }
    const [state] = monitor.status;
    if (listeners.size)
      monitor.timer = setTimeout(poll, state?.active ? 2000 : state ? 10000 : 30000);
    for (const listener of [...listeners]) listener.receive(...monitor.status);
  }
  poll();
}

export const iso = (ms) => Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;

export function vehicleState(data, previous) {
  const { sample, position, recent = [] } = data;
  const s = sample ?? {};
  const speed = s.obd_kmh ?? s.gnss_kmh ?? s.speed_kmh;
  const live = recent.find((t) => t.active);
  const last = recent.find((t) => !t.active);
  const parked = s.parked ?? (s.ignition === false || s.ignition === 0 || !!s.sleep_mode);
  const fresh = Math.abs(Date.now() - s.measured_ms) <= 300000;
  const active = !!live || (!parked && fresh && (s.driving ?? !!(s.movement || s.ignition)));
  const start = live?.start ?? s.drive_start_ms ??
    (active && previous?.active ? previous.start : s.measured_ms);
  return {
    name: data.name, trips: data.trips, active, start, live, last,
    parked: !active && parked, parkedSince: s.parked_ms,
    known: !!sample || !!live, ignition: s.ignition, voltage: s.voltage_v,
    average: s.average_l_100km,
    reading: { attributes: {
      speed_kmh: speed, speed_time: iso(s.speed_ms ?? s.measured_ms),
      latitude: position?.lat, longitude: position?.lon,
      gps_accuracy: position?.accuracy, position_time: iso(position?.measured_ms),
      heading: s.heading, heading_time: iso(s.measured_ms),
      odometer_km: s.odometer_km, odometer_time: iso(s.odometer_ms ?? s.measured_ms),
      fuel_total_l: s.fuel_total_l, fuel_time: iso(s.fuel_ms),
    } },
  };
}
