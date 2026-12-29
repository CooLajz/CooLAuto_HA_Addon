import { vehicles, read, validateVehicle } from "./server.js";
import { pages, day, shift } from "./journal.js";
import { Density, geometry } from "./density.js";
import { VisibleCard } from "./activity.js";
import { styles } from "./styles.js";
import { vehicleName } from "./views.js";

const date = new Intl.DateTimeFormat("cs-CZ", { dateStyle: "medium", timeZone: "UTC" });
function periodLabel(first, last) {
  const label = (day) => date.format(new Date(day + "T00:00:00Z"));
  return first === last ? label(first) : label(first) + " – " + label(last);
}

export class HeatmapCard extends VisibleCard {
  static getConfigElement() {
    return document.createElement("cool-auto-editor");
  }
  static async getStubConfig(hass) {
    const cars = await vehicles(hass).catch(() => []);
    return { vehicle: cars.find((car) => car.trips)?.vehicle ?? "", limit_days: true, days: 30 };
  }
  constructor() {
    super();
    this.kind = "heatmap";
    this.layer = "routes";
    const root = this.attachShadow({ mode: "open" });
    root.innerHTML =
      "<style>" +
      styles +
      "</style>" +
      '<ha-card><div class="content heatmap"><header><div><h2>Heatmapa jízd</h2><span></span></div></header>' +
      '<div class="heat-body"></div><div class="note heat-status" aria-live="polite"></div></div></ha-card>';
    this.range = root.querySelector("header span");
    this.body = root.querySelector(".heat-body");
    this.status = root.querySelector(".heat-status");
  }
  setConfig(config) {
    validateVehicle(config.vehicle);
    const days = config.limit_days === false ? null : (config.days ?? 30);
    if (days !== null && (!Number.isSafeInteger(days) || days < 1))
      throw new Error("Zadejte kladný celý počet dní.");
    if (this.vehicle === config.vehicle && this.days === days) return;
    this.release();
    this.vehicle = config.vehicle;
    this.days = days;
    this.refresh();
  }
  set hass(value) {
    const previous = this._hass;
    const changed =
      previous?.connection !== value.connection || previous?.user?.id !== value.user?.id;
    if (changed) this.release();
    this._hass = value;
    if (!this.active) return;
    this.theme();
    if (changed) this.refresh();
  }
  theme() {
    this.toggleAttribute(
      "light",
      !(this.hass.themes?.darkMode ?? matchMedia("(prefers-color-scheme: dark)").matches),
    );
  }
  get hass() {
    return this._hass;
  }
  getCardSize() {
    return 8;
  }
  getGridOptions() {
    return { rows: "auto", min_rows: 5, columns: 12, min_columns: 6 };
  }
  resume() {
    if (!this.hass) return;
    this.theme();
    this.refresh();
  }
  suspend() {
    clearTimeout(this.timer);
    this.request = null;
  }
  release() {
    this.suspend();
    this.feed = this.car = this.density = this.signature = undefined;
    this.geometry = new Map();
    this.range.textContent = "";
    this.rangeLabel = null;
    this.status.ariaBusy = "false";
    this.status.textContent = "";
    if (this.tabs) this.tabs.hidden = true;
    this.map?.destroy();
    this.map = null;
    this.body.replaceChildren();
  }
  setLayer(layer) {
    if (this.layer === layer) return;
    this.layer = layer;
    this.mapClass.markLayer(this.tabs, layer);
    this.render();
  }
  schedule(delay) {
    clearTimeout(this.timer);
    if (!this.active) return;
    this.timer = setTimeout(() => this.refresh(), delay);
  }
  retrySoon() {
    this.schedule(5000);
  }
  async read({ layer, viewport }) {
    return { key: this.feed.key, ...this.density.viewport(layer, viewport) };
  }
  async refresh() {
    clearTimeout(this.timer);
    if (this.request || !this.active || !this.hass || this.days === undefined) return;
    if (!this.vehicle) {
      this.status.textContent = "V nastavení vyberte vozidlo.";
      return;
    }
    const request = this.request = {};
    const current = () => this.request === request && this.active;
    if (!this.feed) {
      this.status.ariaBusy = "true";
      this.status.textContent = "Načítání heatmapy…";
    }
    try {
      const last = day(Date.now());
      const from = this.days === null ? undefined : shift(last, 1 - Math.min(this.days, 1 + Math.floor(Date.parse(last) / 86400000)));
      const rows = [];
      const cars = await vehicles(this.hass);
      if (!current()) return;
      this.car = cars.find((car) => car.vehicle === this.vehicle && car.trips);
      if (!this.car) throw Error();
      const filters = { date_from: from, date_to: last, limit: 64 };
      if (!this.feed) filters.include_polyline = true;
      for await (const page of pages(this.hass, this.vehicle, filters, current)) {
        rows.push(...page.items.filter((row) => !row.active));
      }
      if (!current()) return;
      const first = from ?? (rows.length ? day(rows.at(-1).start) : last);
      const wanted = new Map(rows.map((row) => [
        JSON.stringify([row.key, row.end, row.km, row.peak, row.from_point, row.to_point]), row,
      ]));
      const signature = JSON.stringify([first, last, ...wanted.keys()]);
      for (const key of this.geometry.keys()) {
        if (!wanted.has(key)) this.geometry.delete(key);
      }
      const missing = [...wanted].filter(([key]) => !this.geometry.has(key));
      let completed = wanted.size - missing.length;
      const worker = async () => {
        while (missing.length && current()) {
          const [key, row] = missing.shift();
          let shape = row.polyline && geometry(row);
          if (!shape?.segments.length) {
            shape = geometry(await read(this.hass, this.vehicle, "detail", { key: row.key }));
          }
          if (!current()) return;
          this.geometry.set(key, shape);
          this.status.textContent = "Načítání tras " + (++completed) + " / " + wanted.size;
        }
      };
      await Promise.all([worker(), worker()]);
      if (!current()) return;
      if (signature !== this.signature) {
        const density = new Density();
        let count = 0;
        for (const key of wanted.keys()) {
          density.add(this.geometry.get(key));
          if (++count % 8 === 0) {
            await new Promise((resolve) => setTimeout(resolve, 0));
            if (!current()) return;
          }
        }
        this.density = density;
        this.signature = signature;
        this.feed = { key: String(Date.now()), first, last, bounds: density.bounds, maxima: density.maxima };
      }
      this.render();
      this.schedule(60000);
    } catch {
      if (!current()) return;
      this.release();
      this.status.textContent = "Heatmapa není dostupná. Další pokus proběhne automaticky.";
      this.schedule(30000);
    } finally {
      if (this.request === request) this.request = null;
    }
  }
  render() {
    const data = this.feed;
    if (!this.active || !data) return;
    let period = periodLabel(data.first, data.last);
    if (this.days === null) period = "Celá historie · " + period;
    const label = vehicleName(this) + " · " + period;
    if (this.rangeLabel !== label) this.range.innerHTML = this.rangeLabel = label;
    const hasLayer = !!data.bounds?.[this.layer];
    const hasPoints = Object.keys(data.bounds ?? {}).length > 0;
    if (hasPoints && !this.mapClass) {
      this.loadMap(this.body);
      return;
    }
    if (hasPoints && !this.map) {
      if (!this.tabs) {
        this.tabs = this.mapClass.tabs((layer) => this.setLayer(layer));
        this.body.before(this.tabs);
        this.mapClass.markLayer(this.tabs, this.layer);
      }
      this.body.replaceChildren();
      const node = document.createElement("div");
      node.className = "map";
      node.setAttribute("aria-label", "Četnost jízd na mapě");
      this.map = new this.mapClass(node, this);
      this.body.append(node, this.map.key);
    }
    if (this.tabs && this.tabs.hidden === hasPoints) this.tabs.hidden = !hasPoints;
    if (this.map && !hasPoints) {
      this.map.destroy();
      this.map = null;
      this.body.replaceChildren();
    } else this.map?.update(data);
    const message = hasLayer ? "" : "V této vrstvě nejsou údaje za vybrané období.";
    if (this.status.textContent !== message) this.status.textContent = message;
    if (this.status.ariaBusy === "true") this.status.ariaBusy = "false";
  }
}
