import {
  tripsFrom,
  gpsPoint,
  decodeRoute,
  measurements,
  matchRoute,
  matchReplay,
  routeMatcher,
  recordedRoute,
  timeline,
  playbackSampleAt,
  speedGapAt,
  sampleAt,
  measuredPeak,
  speedScaleMaximum,
  MAX_REPLAY_GAP,
  estimateSpeedGaps,
  gpsSpeedConflicts,
  linesWithReliableSpeed,
  speedGaps,
} from "./measurements.js";

import { history, liveTrack } from "./live-track.js";
import { roadDetail } from "./roads.js";

import { tripPage, summary } from "./journal.js";

function trackDetail(trip, { readings, polyline }) {
  const detail = { route: decodeRoute(polyline ?? trip.polyline) };
  const data = measurements(readings, trip);
  const positions = data.positions.filter((p) => !(p.accuracy > 50));
  const gaps = speedGaps(data.samples);
  detail.positions = positions;
  if (detail.route.length < 2) {
    Object.assign(detail, recordedRoute(positions, data.samples));
  } else {
    const snap = routeMatcher(detail.route);
    detail.lines = matchRoute(detail.route, data.samples, snap);
    detail.positions = matchReplay(detail.route, positions, snap, gaps.length ? MAX_REPLAY_GAP : undefined);
  }
  detail.estimates = estimateSpeedGaps(detail.positions, gaps);
  const conflicts = gpsSpeedConflicts(detail.positions, data.samples, detail.lines);
  detail.lines = linesWithReliableSpeed(detail.lines, conflicts);
  if (conflicts.length)
    detail.estimates = [...detail.estimates, ...conflicts].sort((a, b) => a.start - b.start);
  detail.speedPeak = measuredPeak(data.samples);
  detail.samples = timeline(data.samples, detail.lines);
  return detail;
}

export function journeyDetail(parts, roads = false) {
  const detail = {
    route: [], segments: [], positions: [], samples: [], lines: [], estimates: [], connectors: [],
  };
  for (const part of parts) {
    const trip = tripsFrom([{ ...part, completed: true }])[0];
    if (!trip) continue;
    const track = roads
      ? roadDetail(part.road, measurements(part.readings, trip), part.fmc)
      : trackDetail(trip, part);
    // Smíšená geometrie by u spojených jízd mohla vynechat celou část.
    if (!track) return null;
    if (track.connectors) detail.connectors.push(...track.connectors);
    // Obě části potřebují svůj krajní bod, i když mají stejný čas.
    for (const key of ["positions", "samples", "estimates"]) {
      const previous = detail[key].at(-1);
      const last = previous?.end ?? previous?.time ?? -Infinity;
      const rows = track[key].filter((row) => (row.start ?? row.time) >= last);
      if (previous && rows.length) rows[0].breakBefore = true;
      detail[key].push(...rows);
    }
    for (const key of ["route", "lines"]) for (const row of track[key]) detail[key].push(row);
    detail.segments.push(...(track.segments ?? [track.route]).filter((segment) => segment.length));
    if (Number.isFinite(track.speedPeak))
      detail.speedPeak = Math.max(detail.speedPeak ?? 0, track.speedPeak);
  }
  return detail;
}

export class PeriodFeed {
  constructor(card, book) {
    this.card = card;
    this.book = book;
    book.summaries.add(this);
    this.hass = card.hass;
    this.offset = 0;
    this.request = 0;
    this.pending = true;
    this.resume();
  }
  suspend() {
    clearTimeout(this.timer);
    this.request++;
  }
  resume() {
    clearTimeout(this.timer);
    if (this.card && this.card.active !== false)
      this.timer = setTimeout(() => this.load(), Math.max(0, (this.due ?? 0) - Date.now()));
  }
  refreshList() {
    this.load();
  }
  get selectedPeriod() {
    return this.book.filter?.source === this ? this.book.filter.key : null;
  }
  togglePeriod(key) {
    if (!this.current?.periods.some((row) => row.start === key)) return;
    if (this.selectedPeriod === key) {
      this.book.setFilter(null);
      return;
    }
    this.book.setFilter({ source: this, key, period: this.card.period });
  }
  detach() {
    this.suspend();
    this.book.summaries.delete(this);
    if (this.selectedPeriod) this.book.setFilter(null);
    this.book.cleanup();
    this.card = null;
  }
  async load(offset = this.offset) {
    clearTimeout(this.timer);
    const card = this.card;
    this.due = null;
    if (!card || card.active === false) return;
    const request = ++this.request;
    let changed = this.pending || this.error || offset !== this.offset;
    const { vehicle, kind, period, minimum, count } = card;
    const filters = { period, limit: count, offset };
    if (kind === "spotreba") filters.min_km = minimum;
    if (this.book.tag) filters.tag = this.book.tag;
    try {
      const data = await summary(this.hass, vehicle, filters, kind === "kilometry",
        () => request === this.request);
      if (request !== this.request) return;
      if (!Array.isArray(data?.periods) || !data.periods.length) throw Error();
      if (this.book.tag && !data.tags?.some(({ id }) => id === this.book.tag)) {
        this.book.setTag(undefined);
        return;
      }
      if (this.selectedPeriod && !data.periods.some((row) => row.start === this.selectedPeriod))
        this.book.setFilter(null);
      const signature = JSON.stringify([
        data.periods,
        data.tags,
        this.book.tag,
        data.more,
      ]);
      changed ||= this.signature !== signature;
      this.signature = signature;
      this.offset = offset;
      this.current = data;
      this.error = false;
    } catch {
      if (request !== this.request) return;
      changed = !this.error;
      this.error = true;
    }
    this.pending = false;
    if (changed) renderCard(card);
    const delay = 30000;
    this.due = Date.now() + delay;
    this.timer = setTimeout(() => this.load(), delay);
  }
}

const connections = new WeakMap();

function renderCard(card) {
  if (card.active !== false) (card.requestRender ?? card.render).call(card);
}

// Karty historie jednoho vozu sdílejí výběr, dotazy i pozici v grafu pouze v tomto okně.
export function subscribe(card, vehicle) {
  const hass = card.hass,
    key = card.preview ? card : (hass.connection ?? hass);
  if (!connections.has(key)) connections.set(key, new Map());
  const feeds = connections.get(key);
  const id = hass.user?.id + "/" + vehicle;
  if (!feeds.has(id)) feeds.set(id, new Feed(vehicle, () => feeds.delete(id)));
  const feed = feeds.get(id);
  if (card.kind === "kilometry" || (card.kind === "spotreba" && card.period !== "trip"))
    return new PeriodFeed(card, feed);
  const firstBook = card.kind === "jizdy" && !feed.map;
  feed.cards.add(card);
  feed.hass = hass;
  if (firstBook) feed.setRoads(card.config?.smooth_route === true);
  if (
    card.kind === "jizdy" &&
    (!feed.limitSource || (feed.bookLimit == null && card.speedLimit != null))
  )
    feed.useBookLimit(card);
  if (card.kind === "jizdy" && !feed.scaleSource) feed.useBookScale(card);
  if (card.kind === "jizdy" && (!feed.minimumSource || (!feed.minimum && card.minimum)))
    feed.useBookMinimum(card);
  feed.schedule();
  return feed;
}

class Feed {
  constructor(vehicle, remove) {
    this.vehicle = vehicle;
    this.remove = remove;
    this.cards = new Set();
    this.summaries = new Set();
    this.filter = null;
    this.tags = [];
    this.minimum = 0;
    this.listId = 0;
    this.historyId = 0;
    this.invalidate();
  }
  get active() {
    for (const card of this.cards) if (card.active !== false) return true;
    return false;
  }
  get liveActive() {
    return !this.shownFilter && !this.offset && this.detailActive;
  }
  get detailActive() {
    for (const card of this.cards)
      if (card.active !== false && ["jizdy", "rychlost", "kapitoly"].includes(card.kind)) return true;
    return false;
  }
  get colorMaximum() {
    return speedScaleMaximum(this.bookScale, this.speedPeak ?? this.current?.trip_max_speed);
  }
  useBookScale(book) {
    const previous = this.bookScale;
    const next = book?.speedScale;
    this.scaleSource = book;
    this.bookScale = next;
    if (previous?.mode === next?.mode && previous?.maximum === next?.maximum) return;
    for (const card of this.cards) {
      if (card.kind === "rychlost" || card.kind === "jizdy") renderCard(card);
    }
  }
  liveForPage(filter, offset, minimum) {
    const item = this.liveItem;
    return !this.tag && !filter && offset === 0 && (!minimum || item?.trip_distance > minimum) ? item : null;
  }
  get liveEntry() {
    return this.liveForPage(this.shownFilter, this.offset, this.shownMinimum);
  }
  get graphTrips() {
    return this.liveEntry ? [this.liveEntry, ...this.trips] : this.trips;
  }
  syncLive(state) {
    this.state = state;
    if (!this.liveActive) return;
    if (state.live) {
      const current = this.liveItem;
      if (!current || current.finishing || current.track.key !== state.live.key) {
        current?.track.detach(this);
        const track = liveTrack(this.hass, this.vehicle, state, this,
          () => this.updateLiveEntry(), this.previousTracker);
        this.liveItem = { active: true, track, start: track.start, end: Date.now() };
        if (current && this.current === current) this.select(this.trips[0] ?? this.liveEntry);
      }
      const item = this.liveItem;
      item.track.sync(state);
      if (item.revision !== item.track.revision) this.updateLiveEntry();
    } else {
      this.previousTracker = state.reading;
      if (!this.liveItem || this.liveItem.finishing) return;
      this.liveItem.finishing = true;
      this.liveItem.finishedAt = Date.now();
      this.liveItem.track.detach(this);
      if (this.liveEntry) this.notify(true);
      this.refreshList();
    }
  }
  updateLiveEntry() {
    const item = this.liveItem;
    if (!item || item.finishing) return;
    const { track } = item;
    Object.assign(item, {
      revision: track.revision,
      start: track.start,
      end: track.end,
      trip_distance: track.distance,
      trip_duration: (track.end - track.start) / 1000,
      trip_consumption: track.fuel?.average,
      trip_fuel_used: track.fuel?.litres,
      trip_max_speed: track.peak,
      speed: track.v,
    });
    if (this.current === item) {
      if (this.liveEntry) {
        this.showLiveEntry(item);
        this.notify(true);
      } else if (!this.pageChanging) this.select(this.trips[0] ?? null);
    } else if (!this.current && this.loaded && this.liveEntry) this.select(item);
    else if (this.liveEntry) {
      // Nový živý vzorek nemění graf ani mapu vybrané historické jízdy.
      for (const card of this.cards)
        if (
          card.active !== false &&
          (card.kind === "jizdy" || (card.kind === "rychlost" && !item.listed))
        )
          renderCard(card);
    }
    item.listed = !!this.liveEntry;
  }
  showLiveEntry(item) {
    const { track } = item;
    this.route = track.route;
    this.segments = track.segments;
    this.lines = track.lines;
    this.speedPeak = track.speedPeak;
    if (this.liveSamples !== track.samples) {
      this.liveSamples = track.samples;
      this.samples = timeline(track.samples, track.lines);
    }
    this.positions = track.positions ?? [];
    this.heading = track.heading;
    this.livePoint = track.point;
    if (this.hover) {
      const { time } = this.hover;
      this.hover = speedGapAt(this.samples, time)
        ? playbackSampleAt(this.positions, this.samples, time)
        : sampleAt(this.samples, time);
    }
  }
  completedLiveTrip(trips) {
    const item = this.liveItem;
    if (!item?.finishing) return null;
    return trips.find((trip) => Math.abs(trip.start - item.start) < 2000);
  }
  get pageSize() {
    return Math.max(
      1,
      ...[...this.cards].map((c) => (c.kind === "rychlost" ? 1 : (c.count ?? 10))),
    );
  }
  get map() {
    return [...this.cards].some((c) => c.kind === "jizdy");
  }
  get chart() {
    return [...this.cards].some((c) => c.kind === "rychlost");
  }
  // Pro stejný vůz rozhoduje poslední upravená kniha. Bez knihy se použije
  // nastavení samotného grafu. Výslovné zrušení v knize je hodnota null.
  useBookLimit(book) {
    this.limitSource = book;
    const limit = book ? (book.speedLimit ?? null) : undefined;
    if (this.bookLimit === limit) return;
    this.bookLimit = limit;
    for (const card of this.cards) {
      if (card.kind === "rychlost") renderCard(card);
    }
  }
  useBookMinimum(book) {
    this.minimumSource = book;
    const minimum = book?.minimum ?? 0;
    if (minimum === this.minimum) return;
    this.minimum = minimum;
    if (!this.loaded) this.shownMinimum = minimum;
    if (this.loaded || this.busy || this.loading) this.reloadFirstPage();
  }
  async setRoads(enabled) {
    this.smoothRoute = enabled;
    if (!this.current || this.current.active || !this.original || this.loading) return;
    if (enabled && this.road === undefined) {
      if (this.roadLoading) return;
      const id = this.historyId;
      this.roadLoading = true;
      this.roadError = false;
      this.notify();
      try {
        const result = await history(this.hass, this.vehicle, this.current, true);
        if (id !== this.historyId) return;
        this.road = journeyDetail(result.parts ?? [result], true);
      } catch {
        if (id !== this.historyId) return;
        this.roadError = true;
      }
      this.roadLoading = false;
    }
    const selected = this.smoothRoute && this.road ? this.road : this.original;
    if (this.route !== selected.route) {
      const time = this.playhead;
      Object.assign(this, selected);
      this.hover = this.playbackSample = null;
      if (time != null) this.seek(time);
    }
    this.notify();
  }
  cancelSelection() {
    this.historyId++;
    this.roadLoading = false;
    this.pendingTrip = null;
    this.loading = false;
  }
  clearHistory() {
    this.pause();
    this.cancelSelection();
    this.playhead = null;
    this.playbackSample = null;
    this.positions = [];
    this.estimates = [];
    this.chapters = [];
    this.segments = null;
    this.connectors = [];
    this.original = this.road = undefined;
    this.roadError = false;
    this.liveSamples = null;
    this.samples = [];
    this.speedPeak = undefined;
    this.route = [];
    this.lines = [];
    this.heading = undefined;
    this.livePoint = null;
    this.historyError = false;
    this.hover = null;
  }
  detach(card) {
    this.cards.delete(card);
    if (card === this.limitSource)
      this.useBookLimit([...this.cards].find((c) => c.kind === "jizdy"));
    if (card === this.scaleSource)
      this.useBookScale([...this.cards].find((c) => c.kind === "jizdy"));
    if (card === this.minimumSource)
      this.useBookMinimum([...this.cards].find((c) => c.kind === "jizdy"));
    if (!this.map && !this.chart && ![...this.cards].some((c) => c.kind === "kapitoly")) {
      this.liveItem?.track.detach(this);
      if (this.current === this.liveItem) {
        this.current = this.trips[0];
        this.clearHistory();
        this.historyRequested = false;
      }
      this.liveItem = null;
    }
    this.suspend();
    this.cleanup();
  }
  suspend() {
    if (!this.detailActive) {
      this.pause();
      this.liveItem?.track.suspendIfIdle();
      if (this.pendingTrip) {
        this.resumeTrip = this.pendingTrip;
        this.cancelSelection();
        this.dirty = true;
        this.pageChanging = false;
        this.schedule();
      }
    }
    if (this.active) return;
    clearTimeout(this.timer);
    this.timer = null;
    this.listId++;
    this.busy = false;
    this.pageChanging = false;
    this.cancelSelection();
  }
  resume() {
    if (!this.timer && !this.busy && this.due > Date.now() && !this.dirty)
      this.plan(this.due - Date.now());
    this.schedule();
  }
  cleanup() {
    if (this.cards.size) return;
    this.invalidate();
    if (!this.summaries.size) this.remove();
  }
  invalidate() {
    clearTimeout(this.timer);
    this.listId++;
    this.timer = null;
    this.dirty = false;
    this.historyRequested = false;
    this.resumeTrip = this.due = null;
    this.busy = false;
    this.loaded = false;
    this.pending = true;
    this.error = false;
    this.offset = 0;
    this.requestedOffset = null;
    this.requestedDate = null;
    this.shownFilter = null;
    this.shownMinimum = 0;
    this.pageChanging = false;
    this.trips = [];
    this.current = null;
    this.total = null;
    this.requestedSize = 0;
    this.more = false;
    this.clearHistory();
  }
  setTag(tag) {
    if (this.tag === tag) return;
    this.tag = tag;
    this.historyRequested = false;
    this.reloadFirstPage();
    for (const summary of this.summaries) summary.load(0);
  }
  setFilter(next, focusDate = null) {
    const previous = this.filter;
    if (previous === next && !focusDate) return;
    this.filter = next;
    for (const summary of this.summaries) {
      if (summary === previous?.source || summary === next?.source) renderCard(summary.card);
    }
    this.reloadFirstPage(focusDate);
  }
  reloadFirstPage(focusDate = null) {
    clearTimeout(this.timer);
    this.listId++;
    this.busy = false;
    this.cancelSelection();
    this.requestedOffset = 0;
    this.requestedDate = focusDate;
    this.resumeTrip = null;
    this.dirty = true;
    if (this.active) this.load(0);
  }
  refreshList() {
    this.dirty = true;
    this.schedule();
  }
  schedule() {
    // Nový odběratel nesmí přepsat časovač právě načítané stránky.
    if (!this.active || this.busy) return;
    if (!this.loaded || this.dirty || this.pageSize > this.requestedSize || !this.timer) {
      this.plan(0);
    } else if (this.detailActive && !this.historyRequested && this.current && !this.loading) {
      this.select(this.current);
    }
  }
  plan(delay) {
    clearTimeout(this.timer);
    this.due = Date.now() + delay;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.load();
    }, delay);
  }
  notify(liveOnly = false) {
    // Sloupce spotřeby zobrazují pouze dokončené jízdy.
    for (const c of this.cards) if (!liveOnly || c.kind !== "spotreba") renderCard(c);
  }
  seek(time, keepVisible = false) {
    if (!this.positions.length && !this.chapters.length) return;
    this.playhead = time;
    const pause = this.chapters.find(
      (chapter) => chapter.kind === "pause" && chapter.point &&
        time >= chapter.stamp && time < chapter.stamp + chapter.duration * 1000,
    );
    this.playbackSample = pause
      ? { time, mapPoint: pause.point }
      : playbackSampleAt(this.positions, this.samples, time, this.estimates, true);
    this.highlight(this.playbackSample, keepVisible);
    this.updatePlayback();
  }
  seekChapter(chapter) {
    this.pause();
    this.seek(chapter.stamp, true);
    if (chapter.point) {
      this.playbackSample = { ...this.playbackSample, mapPoint: chapter.point };
      this.highlight(this.playbackSample, true);
    }
  }
  play(rate) {
    if (this.positions.length < 2 || !this.detailActive) return;
    if (this.playing) cancelAnimationFrame(this.frame);
    const begin = this.positions[0].time,
      end = this.positions.at(-1).time;
    if (this.playhead == null || this.playhead >= end) this.seek(begin);
    this.playing = true;
    let origin = this.playhead;
    const started = performance.now();
    let previous = origin;
    const tick = (now) => {
      let time = Math.min(end, origin + (now - started) * rate);
      if (this.skipPauses) {
        for (const pause of this.chapters) {
          const until = pause.stamp + pause.duration * 1000;
          if (pause.kind === "pause" && time >= pause.stamp && previous < until && time < until) {
            origin += until - time;
            time = Math.min(end, until);
          }
        }
      }
      previous = time;
      this.seek(time);
      if (time < end) this.frame = requestAnimationFrame(tick);
      else this.pause();
    };
    this.frame = requestAnimationFrame(tick);
    this.updatePlayback();
  }
  pause() {
    if (!this.playing) return;
    cancelAnimationFrame(this.frame);
    this.playing = false;
    this.updatePlayback();
  }
  updatePlayback() {
    for (const card of this.cards) if (card.active !== false) card.map?.updatePlayback();
  }
  highlight(sample, follow = false) {
    if (this.hover === sample && !follow) return;
    this.hover = sample;
    for (const c of this.cards)
      if (c.active !== false && c.kind !== "spotreba") c.highlight(sample, follow);
  }
  async load(offset = this.requestedOffset ?? this.offset, selectLast = false) {
    if (this.busy || !this.active) return;
    clearTimeout(this.timer);
    this.timer = this.due = null;
    this.dirty = false;
    this.busy = true;
    const id = ++this.listId;
    const size = this.pageSize;
    const { filter, minimum, tag, requestedDate } = this;
    const pageChanging =
      !!requestedDate || filter !== this.shownFilter || tag !== this.shownTag ||
      offset !== this.offset || minimum !== this.shownMinimum;
    this.pageChanging = pageChanging;
    this.requestedOffset = offset;
    if (pageChanging) this.cancelSelection();
    const params = { limit: size, offset };
    if (requestedDate) params.focus_date = requestedDate;
    if (minimum) params.min_km = minimum;
    if (tag) params.tag = tag;
    if (filter) params.period = filter.period === "month" ? filter.key.slice(0, 7) : filter.key;
    try {
      const page = await tripPage(this.hass, this.vehicle, params, () => id === this.listId);
      if (id !== this.listId || !this.cards.size) return;
      if (tag && Array.isArray(page.trips) && !page.tags?.some(({ id }) => id === tag)) {
        this.setTag(undefined);
        return;
      }
      offset = page.offset;
      const status = {
        error: false, pending: false, requestedOffset: null, requestedDate: null,
      };
      const records = page.trips;
      const identical = !pageChanging && !this.historyError && !this.pendingTrip &&
        !this.resumeTrip && !this.liveItem?.finishing && size === this.requestedSize &&
        records.length === this.trips.length && page.more === this.more && page.total === this.total &&
        JSON.stringify(page.tags) === JSON.stringify(this.tags) &&
        records.every((t, i) => t.history_key === this.trips[i].history_key);
      if (identical && this.loaded) {
        const changed = this.error || this.pending;
        Object.assign(this, status);
        if (this.detailActive && !this.historyRequested && this.current) this.select(this.current);
        else if (changed) this.notify();
        return;
      }
      if (!Array.isArray(records)) throw new Error("Chybí seznam jízd");
      const next = tripsFrom(records);
      const liveItem = this.liveItem;
      const liveEntry = liveItem?.finishing && Date.now() - liveItem.finishedAt > 300000
        ? null : this.liveForPage(filter, offset, minimum);
      const finished = !filter && offset === 0 && this.completedLiveTrip(next);
      const acceptPage = () => {
        Object.assign(this, {
          trips: next,
          offset,
          shownFilter: filter,
          shownTag: tag,
          tags: page.tags ?? [],
          shownMinimum: minimum,
          more: page.more,
          total: page.total,
          ...status,
          loaded: true,
          requestedSize: size,
          pageChanging: false,
        });
        if ((finished || (liveItem?.finishing && Date.now() - liveItem.finishedAt > 300000)) && this.liveItem === liveItem) this.liveItem = null;
        // Na starších stránkách ani ve filtru období se živý řádek
        // nezobrazuje. Samostatná živá karta si drží svůj odběr.
        if (filter || offset) this.liveItem?.track.suspendIfIdle();
        else if (pageChanging && this.detailActive) {
          queueMicrotask(() => {
            if (this.liveActive && this.listId === id) this.state && this.syncLive(this.state);
          });
        }
      };
      const target = this.pendingTrip ?? this.resumeTrip ?? this.current;
      const matching =
        target &&
        next.find((t) =>
          target.trip_id ? t.trip_id === target.trip_id : t.start === target.start,
        );
      const retain =
        this.resumeTrip ||
        (!pageChanging &&
          (this.pendingTrip || this.playhead != null || liveEntry || target !== this.trips[0]));
      const selected = (
        !pageChanging && target === liveEntry && liveEntry
          ? finished || liveEntry
          : (retain && matching) ||
            (selectLast ? next.at(-1) : next[0]) ||
            (!finished && liveEntry) ||
            null);
      const same =
        selected &&
        target &&
        selected.trip_id === target.trip_id &&
        selected.start === target.start &&
        selected.end === target.end &&
        selected.polyline === target.polyline &&
        selected.history_key === target.history_key;
      if (!pageChanging && this.pendingTrip && same && !selected.active) {
        next[next.indexOf(selected)] = Object.assign(this.pendingTrip, selected);
        acceptPage();
      } else if (selected === this.current && selected?.active) {
        acceptPage();
        this.notify();
      } else if (
        !pageChanging &&
        same &&
        target === this.current &&
        this.historyRequested &&
        !this.historyError &&
        selected.history_key
      ) {
        next[next.indexOf(selected)] = Object.assign(this.current, selected);
        acceptPage();
        this.notify();
      } else {
        this.select(selected, acceptPage);
      }
    } catch {
      if (id === this.listId) {
        this.error = true;
        this.pending = false;
        this.pageChanging = false;
        this.notify();
      }
    } finally {
      if (id === this.listId) this.busy = false;
      if (id === this.listId && this.cards.size) {
        const wait = this.dirty
          ? 0
          : this.error
            ? 30000
            : this.pageSize > size
              ? 0
              : (this.liveEntry?.finishing && Date.now() - this.liveEntry.finishedAt < 300000)
                ? 10000
                : 30000;
        if (this.active) this.plan(wait);
      }
    }
  }
  async select(trip, acceptPage) {
    this.cancelSelection();
    this.resumeTrip = null;
    const requested = Boolean(trip && this.detailActive);
    const show = (detail) => {
      acceptPage?.();
      this.clearHistory();
      this.current = trip;
      this.historyRequested = requested;
      if (trip?.active) this.showLiveEntry(trip);
      else if (detail) {
        Object.assign(this, detail);
        if (this.smoothRoute && this.road === undefined && this.original && !this.roadError)
          this.setRoads(true);
      }
      this.notify();
    };
    if (!requested || trip.active) {
      show();
      return;
    }
    const id = this.historyId;
    this.pendingTrip = trip;
    this.loading = true;
    const detail = { route: decodeRoute(trip.polyline) };
    try {
      const requestedRoad = !!this.smoothRoute;
      let result;
      try {
        result = await history(this.hass, this.vehicle, trip, requestedRoad);
      } catch (error) {
        if (!requestedRoad || id !== this.historyId || ["denied", "invalid_auth"].includes(error?.code))
          throw error;
        detail.roadError = true;
        result = await history(this.hass, this.vehicle, trip);
      }
      if (id !== this.historyId) return;
      const parts = result.parts ?? [result];
      detail.original = journeyDetail(parts);
      if (requestedRoad && !detail.roadError) detail.road = journeyDetail(parts, true);
      Object.assign(detail, this.smoothRoute && detail.road ? detail.road : detail.original);
      detail.chapters = result.chapters
        .map((chapter) => ({
          ...chapter,
          stamp: Date.parse(chapter.time),
          point: gpsPoint(chapter),
        }))
        .filter((chapter) => Number.isFinite(chapter.stamp) &&
          chapter.stamp >= trip.start && chapter.stamp < trip.end)
        .sort((a, b) => a.stamp - b.stamp);
      if (!detail.route.length) {
        detail.route = detail.chapters.map((chapter) => chapter.point).filter(Boolean);
        detail.segments = [];
      }
    } catch {
      if (id !== this.historyId) return;
      detail.historyError = true;
    }
    show(detail);
  }
}
