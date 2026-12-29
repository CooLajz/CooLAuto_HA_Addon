import { LiveTrack, liveTrack } from "./live-track.js";
import { gpsPoint } from "./measurements.js";
import { speed, vehicleName, zoneButton, fuelSummary } from "./views.js";

export function syncDrive(card, force, previous) {
  const { hass, vehicle, feed, car } = card;
  const render = () => card.requestRender();
  if (!(feed instanceof LiveTrack) || feed.start !== car.start || feed.key !== car.live?.key) {
    if (feed instanceof LiveTrack) feed.detach(card);
    card.feed = liveTrack(hass, vehicle, car, card, render, previous);
  }
  card.feed.sync(car);
  if (force || card.feed !== feed) render();
}

export function updateLive(card, force = false) {
  const { car, feed } = card;
  if (car.active) {
    syncDrive(card, force, feed?.tracker);
    return;
  }
  if (feed instanceof LiveTrack) feed.detach(card);
  const tracker = car.reading;
  const isParked = car.parked;
  const status = isParked
    ? "Zaparkováno"
    : car.known
      ? "Stojí"
      : "Poslední známá poloha";
  const name = vehicleName(card);
  const point = gpsPoint(tracker.attributes);
  const old = feed?.positionOnly && feed.route[0];
  const unchanged = point && old && old[0] === point[0] && old[1] === point[1];
  if (
    !force &&
    feed?.positionOnly &&
    feed.status === status &&
    feed.name === name &&
    (unchanged || (!point && !old))
  ) {
    feed.tracker = tracker;
    return;
  }
  card.feed = {
    positionOnly: true,
    tracker,
    name,
    status,
    isParked,
    route: unchanged ? feed.route : point ? [point] : [],
  };
  card.render();
}

export function liveView(card) {
  const { feed, fmt } = card;
  if (feed.positionOnly) {
    const color = feed.isParked ? "var(--green)" : "var(--muted)";
    return (
      `<header><div><h2>${feed.name}</h2>
      <span><i class="dot" style="--color:${color}"></i>${feed.status}</span></div>
      ${feed.route.length ? zoneButton(card) : ""}</header>` +
      (feed.route.length
        ? '<div class="map-slot"></div>'
        : '<div class="empty">Poloha vozu není dostupná.</div>')
    );
  }
  const start = Number.isFinite(feed.start) ? "od " + fmt.time(feed.start) : "";
  const time = feed.lastTime ? "GPS " + fmt.seconds(feed.lastTime) : "";
  return (
    `<header><div><h2>${vehicleName(card)}</h2>
    <span><i class="dot" style="--color:var(--green)"></i>Živá jízda ${start}</span></div>
    <div class="live-speed"><b>${speed(feed.v)}</b><span>${time}</span></div></header>` +
    (feed.route.length
      ? '<div class="map-slot"></div>'
      : '<div class="empty">Čeká se na polohu z této jízdy…</div>') +
    fuelSummary(feed.fuel) +
    ((feed.partial || feed.historyError) && !feed.busy
      ? '<div class="note">Začátek trasy nemusí být na serveru úplný.</div>'
      : "")
  );
}
