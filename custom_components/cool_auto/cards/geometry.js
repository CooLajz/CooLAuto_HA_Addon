// Geometrie a časování tras pro přehrávání jízd.
// Tento modul je nezávislý na obou uživatelských rozhraních.
export const MAX_GAP = 45_000;
export const MAX_REPLAY_GAP = 300_000;
export const MAX_ESTIMATE_SPEED = 234;

// Lokální metry. Křivka prochází přesně původními body a nemění statistiky.
function vector(a, b, mojio) {
  if (!a || !b || a[1] == null || b[1] == null) return null
  const dt = b[0] - a[0]
  // Mojio už při sestavení stopy ověřilo návaznost, včetně výpadků
  // a hranic částí spojené jízdy. Páté pole u FMC003 znamená průtok.
  if (dt <= 0 || (mojio ? !b[4] : b[5] || dt > 5000)) return null
  const x = (b[2] - a[2]) * 111320 * Math.cos((a[1] * Math.PI) / 180),
    y = (b[1] - a[1]) * 111320
  const length = Math.hypot(x, y)
  if (!mojio && length > dt * 0.08 + 10) return null
  return { x, y, length }
}

// Směr je azimut od severu. Výpočet ve vektorech nemá zlom u 360°.
function tangent(base, neighbor, heading) {
  const { x, y, length } = base
  if (length < 1 || length > 450) return base
  const adjacent = neighbor && neighbor.length >= 1 && neighbor.length <= 300
  // Samotné GPS nedokládá průběh ostrého odbočení. Silniční stopa má
  // vlastní krátké oblouky v roadGeometry.
  if (adjacent && x * neighbor.x + y * neighbor.y < 0.45 * length * neighbor.length) return base

  let dx, dy
  const measured = Number.isFinite(heading) && heading >= 0 && heading <= 360 && length >= 3
  if (measured) {
    const rad = (heading * Math.PI) / 180
    dx = Math.sin(rad)
    dy = Math.cos(rad)
  }
  // Nesouhlas o více než 32° značí nevěrohodný směr pro mírný oblouk.
  const reliable = measured && x * dx + y * dy >= 0.848 * length
  if (!reliable) {
    if (!adjacent || length > 300) return base
    // Při nestejných rozestupech se tečna přiklání ke kratší tětivě.
    // Omezíme vliv velmi krátké sousední spojnice zatížené šumem GPS.
    const ratio = Math.min(5, Math.max(0.2, length / neighbor.length))
    dx = x / length + (ratio * neighbor.x) / neighbor.length
    dy = y / length + (ratio * neighbor.y) / neighbor.length
  }
  // Kubický oblouk. q = tan(úhel tečny vůči spojnici / 2).
  // Boční posun obou řídicích bodů o 4/3 limitu zaručí průhyb do limitu.
  const limit = reliable ? Math.min(18, 0.075 * length) : Math.min(11, 0.055 * length)
  const max = (2 * limit) / length
  const half = (x * dy - y * dx) / (length * Math.hypot(dx, dy) + x * dx + y * dy)
  const q = Math.max(-max, Math.min(max, half))
  return { x: (1 - q * q) * x - 2 * q * y, y: (1 - q * q) * y + 2 * q * x }
}
export function geometry(points, smooth) {
  return segmentGeometry(points, smooth, false)
}

export function mojioGeometry(points, smooth = false) {
  return segmentGeometry(points, smooth, true)
}

function segmentGeometry(points, smooth, mojio) {
  const vectors = points.map((a, i) => vector(a, points[i + 1], mojio))
  return vectors.map((v, i) => {
    if (!v) return null
    const a = points[i], b = points[i + 1]
    // Mojio má u cílového bodu společnou křivku mapy a přehrávače.
    // Návaznost a čas úseku ověřil vector i pro předpočítanou křivku.
    if (mojio && smooth && b[6]) return b[6]
    const lonScale = 111320 * Math.cos((a[1] * Math.PI) / 180)
    // Pátá položka je příznak návaznosti u Mojio, u FMC003 je šestá
    // vyhrazena pro přerušení spojené jízdy.
    const slot = mojio ? 5 : 6
    const u = smooth ? tangent(v, vectors[i - 1], a[slot]) : v,
      w = smooth ? tangent(v, vectors[i + 1], b[slot]) : v
    return [
      [a[1] + u.y / 333960, a[2] + u.x / (3 * lonScale)],
      [b[1] - w.y / 333960, b[2] - w.x / (3 * lonScale)],
    ]
  })
}

// Šedá stopa může být v archivu i bez časů. Každou část zpracujeme
// samostatně, aby její krajní body neovlivnily směr jiné části.
export function baseGeometry(segment) {
  return mojioGeometry(
    segment.map(([lat, lon, heading], i) => [i, lat, lon, null, i > 0, heading]),
    true,
  )
}

// Poslední měření může být jen pár centimetrů před křižovatkou.
// Délku nájezdu proto omezují změny směru, nikoli počet bodů.
function roadCorners(section) {
  const distances = [0], corners = [{ end: 0 }]
  const difference = (a, b) => Math.abs((b - a + 540) % 360 - 180)
  let previous
  for (let i = 1; i < section.length; i++) {
    const a = section[i - 1], b = section[i]
    const { meters, angle } = displacement(a.slice(1), b.slice(1))
    const s = distances.at(-1)
    distances.push(s + meters)
    const connected = a[0] == null ? b[0] == null : b[0] != null && b[0] > a[0]
    const heading = connected && meters > .01 ? angle : null
    if (i > 1) {
      const turn = previous == null || heading == null ? 180 : difference(previous, heading)
      if (turn >= 150) {
        // Stání, hranice časování ani otočení nepřekračujeme.
        corners.push({ start: s, end: s })
      } else if (turn >= 15) {
        // Krátký háček (např. posun do pruhu při změně šířky silnice)
        // posuzujeme podle směru před celým háčkem a po něm.
        const last = corners.at(-1)
        if (last.incoming != null && s - last.start <= 2.25) {
          last.end = s
          last.round = difference(last.incoming, heading) <= 130
        } else {
          corners.push({ start: s, end: s, incoming: previous, round: turn >= 30 && turn <= 130 })
        }
      }
    }
    previous = heading
  }
  corners.push({ start: distances.at(-1) })
  return { distances, corners }
}

const mix = (a, b, t) => a.map((v, k) => v + (b[k] - v) * t)

// Tečny v místě nájezdu a výjezdu míří přesně po sousedních ulicích.
// Rozdělení kubické křivky v původních časech zachová i směr uvnitř oblouku.
function roundTurn(rows, first, fractions, length, after) {
  const last = rows.length - 1
  const a = rows[first].slice(1), b = rows[last].slice(1)
  const handle = (p, neighbor) => mix(p, neighbor, -length / (3 * displacement(p, neighbor).meters))
  const u = handle(a, rows[first - 1].slice(1)), v = handle(b, after.slice(1))
  const controls = []
  let previous = a, tangent = u
  for (let k = first + 1; k <= last; k++) {
    const t = fractions[k - first], dt = t - fractions[k - first - 1]
    const middle = mix(u, v, t)
    const left = mix(mix(a, u, t), middle, t), right = mix(middle, mix(v, b, t), t)
    const point = k === last ? b : mix(left, right, t)
    if (k < last) rows[k] = [rows[k][0], ...point]
    // Jedna třetina derivace v t je rozdíl pravého a levého bodu.
    controls.push([mix(previous, tangent, dt), point.map((x, i) => x - dt * (right[i] - left[i]))])
    previous = point
    tangent = point.map((x, i) => x + right[i] - left[i])
  }
  return { first, last, controls }
}

// Mapa, přehrávač i výběr myší používají jediný tvar pro celou silniční stopu.
export function roadGeometry(section) {
  const { distances, corners } = roadCorners(section)
  const rows = [], turns = []
  let next = 0
  function at(i, distance) {
    const a = section[i], b = section[i + 1]
    const f = (distance - distances[i]) / (distances[i + 1] - distances[i])
    const time = a[0] == null ? null : a[0] + (b[0] - a[0]) * f
    return [time, ...mix(a.slice(1), b.slice(1), f)]
  }
  for (const [j, corner] of corners.entries()) {
    if (!corner.round) continue
    const before = corners[j - 1], after = corners[j + 1]
    // Při 90° má osmimetrový nájezd odchylku od nejbližší ulice nejvýše
    // dva metry. Mezi blízkými odbočkami necháme kousek přímé spojnice.
    const cut = Math.min(
      8 - (corner.end - corner.start) / 2,
      (corner.start - before.end) * (before.round ? .48 : .95),
      (after.start - corner.end) * (after.round ? .48 : .95),
    )
    if (cut < .5) continue
    const start = corner.start - cut, end = corner.end + cut
    // Při shodě s měřením nevkládáme druhý bod se stejným časem.
    const epsilon = .0001
    while (distances[next] < start - epsilon) rows.push(section[next++])
    const first = rows.length, fractions = [0]
    rows.push(distances[next] <= start + epsilon ? section[next++] : at(next - 1, start))
    while (distances[next] < end - epsilon) {
      fractions.push((distances[next] - start) / (end - start))
      rows.push(section[next++])
    }
    fractions.push(1)
    rows.push(distances[next] <= end + epsilon ? section[next++] : at(next - 1, end))
    turns.push(roundTurn(rows, first, fractions, end - start, section[next]))
  }
  while (next < section.length) rows.push(section[next++])
  const points = rows.map(row => row.slice(1))
  const curves = baseGeometry(points)
  for (const { first, last, controls } of turns) {
    // Okolní přímky nesmějí začít zatáčet proti směru oblouku.
    curves[first - 1][1] = mix(points[first - 1], points[first], 2 / 3)
    for (const [i, pair] of controls.entries()) curves[first + i] = pair
    curves[last][0] = mix(points[last], points[last + 1], 1 / 3)
  }
  return { rows, points, curves }
}

export function cubic(a, u, v, b, t) {
  // Shodné souřadnice mají zůstat přesně stejné i mezi snímky.
  if (a === b && u === a && v === a) return a
  const r = 1 - t
  return r ** 3 * a + 3 * r * r * t * u + 3 * r * t * t * v + t ** 3 * b
}
export function interpolate(a, b, curve, t) {
  if (!curve) return [a[1], a[2]]
  return [0, 1].map((k) => cubic(a[k + 1], curve[0][k], curve[1][k], b[k + 1], t))
}

// Derivace stejné Bézierovy křivky, po které se pohybuje značka.
export function curveHeading(a, b, curve, t, minimum = 0.5) {
  if (!curve) return undefined
  const [u, v] = curve
  const r = 1 - t
  const delta = (k) =>
    r * r * (u[k] - a[k + 1]) + 2 * r * t * (v[k] - u[k]) + t * t * (b[k + 1] - v[k])
  const east = delta(1) * Math.cos((a[1] * Math.PI) / 180)
  const north = delta(0)
  if (Math.hypot(east, north) * 333960 < minimum) return undefined
  return ((Math.atan2(east, north) * 180) / Math.PI + 360) % 360
}

// Přímé úseky mají řídicí body přesně v třetinách spojnice. Samotné
// porovnání azimutu nestačí, uprostřed oblouku se často shoduje s tětivou.
export function isStraight(a, b, curve) {
  return curve?.every((point, i) => point.every((x, k) =>
    Math.abs(3 * x - (2 - i) * a[k + 1] - (1 + i) * b[k + 1]) < 1e-10,
  ))
}

// Na mapě je sever nahoře. Použijeme nejkratší rozdíl zeměpisných délek.
export function displacement(a, b) {
  const east = (((b[1] - a[1] + 540) % 360) - 180) * Math.cos(((a[0] + b[0]) * Math.PI) / 360);
  const north = b[0] - a[0];
  return {
    meters: Math.hypot(east, north) * 111320,
    angle: ((Math.atan2(east, north) * 180) / Math.PI + 360) % 360,
  };
}

// Při společném čase konce a začátku patří poloha i rychlost už nové části.
export function lastAtOrBefore(rows, time) {
  let lo = 0,
    hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].time <= time) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

// Průměr měření za přesně stejný interval jako posun GPS. Dlouhou mezeru
// mezi měřeními necháme původnímu výpočtu odhadů.
export function meanSpeed(samples, start, end) {
  const index = lastAtOrBefore(samples, start);
  if (index < 0 || end > samples.at(-1).time) return undefined;
  let time = start, integral = 0;
  for (let i = index + 1; time < end; i++) {
    const from = samples[i - 1], to = samples[i];
    const length = to.time - from.time;
    if (to.breakBefore || length > MAX_GAP) return undefined;
    const next = Math.min(end, to.time);
    const middle = (time + (next - time) / 2 - from.time) / length;
    integral += (from.v + (to.v - from.v) * middle) * (next - time);
    time = next;
  }
  return integral / (end - start);
}

// Archiv určuje cestu, sousední GPS body čas průjezdu. Od délky cesty
// odečteme vzdálenost pokrytou měřením a zbytek rozdělíme mezi výpadky.
function timePassage(section, start, end, samples, estimates) {
  const path = section.map(([, lat, lon]) => [lat, lon])
  const meters = [0]
  for (let i = 1; i < path.length; i++)
    meters.push(meters.at(-1) + displacement(path[i - 1], path[i]).meters)
  const length = meters.at(-1)
  const average = (3600 * length) / (end - start)
  if (!(average > 0 && average <= MAX_ESTIMATE_SPEED)) return null

  const intervals = []
  let time = start, measured = 0, missing = 0
  function until(next) {
    if (next <= time) return
    const speed = samples.length ? meanSpeed(samples, time, next) : undefined
    if (speed == null) missing += next - time
    else measured += ((next - time) * speed) / 3600
    intervals.push({ start: time, end: next, speed })
    time = next
  }
  for (let i = Math.max(0, lastAtOrBefore(samples, start)); i < samples.length && samples[i].time < end; i++)
    until(samples[i].time)
  until(end)
  const remaining = missing ? (3600 * (length - measured)) / missing : 0
  const fallback = remaining > 0 && remaining <= MAX_ESTIMATE_SPEED ? remaining : average
  const total = measured + (missing * fallback) / 3600
  // Neurychlíme krátký pohyb mezi zastávkami nad fyzikální limit průjezdu.
  if (!total || intervals.some(({ speed }) => ((speed ?? fallback) * length) / total > MAX_ESTIMATE_SPEED))
    return null

  // Zachováme vrcholy silnice i časy měření. Při stání mají dva různé
  // časy tutéž polohu. Konce průjezdu převezmeme přesně ze sousedních částí.
  const rows = []
  let j = 1, from = 0
  for (const { start: a, end: b, speed } of intervals) {
    const v = ((speed ?? fallback) * length) / total
    const to = b === end ? length : Math.min(length, from + ((b - a) * v) / 3600)
    if (
      speed == null && a >= samples[0]?.time && b <= samples.at(-1)?.time &&
      !estimates.some((span) => span.start < b && span.end > a)
    ) {
      estimates.push({ start: a, end: b, v: Math.round(v * 10) / 10 })
    }
    while (j < path.length - 1 && meters[j] < to) {
      if (meters[j] > from)
        rows.push([a + ((b - a) * (meters[j] - from)) / (to - from), ...path[j]])
      j++
    }
    if (b < end) {
      const f = (to - meters[j - 1]) / (meters[j] - meters[j - 1] || 1)
      rows.push([b, ...path[j - 1].map((p, k) => p + f * (path[j][k] - p))])
    }
    from = to
  }
  return rows
}

// Pouze serverem ověřený úsek vložený mezi dva časované průjezdy téže
// jízdy. Samostatný archiv ani mezera bez silnice nemají časovou osu.
export function replayRoad(road, samples, estimates) {
  const segments = []
  const joins = (p, q) => Number.isFinite(p?.[0]) && p[1] === q[1] && p[2] === q[2]
  for (let i = 0; i < road.segments.length; i++) {
    const section = road.segments[i]
    const before = segments.at(-1), after = road.segments[i + 1]
    const a = before?.at(-1), b = after?.[0]
    if (
      section.length >= 3 && joins(a, section[0]) && joins(b, section.at(-1)) &&
      section.every(([t]) => t == null) &&
      b[0] - a[0] > MAX_GAP && b[0] - a[0] <= MAX_REPLAY_GAP
    ) {
      const rows = timePassage(section, a[0], b[0], samples, estimates)
      if (rows) {
        segments[segments.length - 1] = before.concat(rows, after)
        i++
        continue
      }
    }
    segments.push(section)
  }
  return { ...road, segments }
}
