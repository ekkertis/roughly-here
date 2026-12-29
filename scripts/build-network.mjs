// Turns the cable map plus a land map into a small routable network, written to
// public/data/network.json. Run after fetch-cables:  node scripts/build-network.mjs
//
// The network answers "how far does data plausibly travel between two places":
// along cables at sea, and in a straight line wherever that line stays over land.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { feature } from 'topojson-client';
import { unwrap } from './lib/unwrap.mjs';
import { EARTH_RADIUS_KM as R, inOutline, isOverLand } from '../src/network/overland.js';

const require = createRequire(import.meta.url);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CABLES = resolve(ROOT, 'public', 'data', 'cables.json');
const OUT = resolve(ROOT, 'public', 'data', 'network.json');

const DEG = Math.PI / 180;
const STEP = 0.5;
const COLS = 360 / STEP;
const ROWS = 180 / STEP;
/** Cable ends closer than this are the same place. */
const NODE_MERGE_KM = 40;
/** Landings closer than this (and connected over land) share one land hub. */
const HUB_MERGE_KM = 70;

// Narrow maritime channels forced to water (0) in the unwidened overland-routing grid so
// straight land chords never bridge across Gibraltar, Red Sea, English Channel, Taiwan Strait, etc.
const WATER_BARRIERS = [
  [[-6.5, 35.8], [-5.2, 35.95], [-4.2, 36.1]], // Gibraltar
  [[-4.0, 49.8], [-1.0, 50.3], [1.4, 51.0], [2.4, 51.6]], // English Channel / Dover
  [[-6.3, 52.0], [-5.5, 53.3], [-5.6, 54.6]], // Irish Sea
  [[10.6, 57.9], [11.6, 56.8], [12.7, 55.6], [13.2, 54.6]], // Danish Straits
  [[10.5, 37.6], [12.0, 37.1], [13.4, 36.8]], // Sicily Strait
  [[15.4, 37.9], [15.7, 38.2], [15.9, 38.45]], // Messina
  [[26.0, 40.0], [27.5, 40.7], [29.0, 41.0], [29.3, 41.5]], // Dardanelles / Bosphorus
  [[32.5, 29.8], [33.5, 28.0], [36.5, 23.0], [40.0, 17.5], [43.3, 12.6], [44.8, 12.0]], // Red Sea / Bab-el-Mandeb
  [[55.5, 26.2], [56.4, 26.4], [57.4, 25.8]], // Hormuz
  [[98.8, 6.2], [100.3, 3.8], [101.6, 2.5], [103.5, 1.2], [105.0, 1.5]], // Malacca / Singapore
  [[105.1, -6.5], [105.85, -5.9], [106.3, -5.3]], // Sunda
  [[117.4, 22.5], [119.0, 24.0], [120.3, 25.9]], // Taiwan Strait
  [[119.0, 21.0], [121.0, 20.3], [123.0, 19.8]], // Luzon Strait
  [[128.0, 33.4], [129.3, 34.4], [130.6, 35.3]], // Korea Strait
  [[139.8, 41.45], [141.6, 41.55]], // Tsugaru
  [[141.2, 45.7], [143.0, 45.7]], // La Perouse
  [[173.4, -41.1], [174.4, -41.35], [175.1, -41.7]], // Cook Strait
  [[143.3, -39.5], [149.4, -39.1]], // Bass Strait
  [[141.5, -10.0], [143.5, -10.0]], // Torres Strait
  [[-83.2, 23.6], [-80.5, 23.8], [-79.2, 25.8]], // Florida Strait
  [[-87.2, 21.3], [-84.2, 22.1]], // Yucatan Channel
  [[-74.6, 19.6], [-73.0, 20.5]], // Windward Passage
  [[-68.3, 18.0], [-67.6, 18.9]], // Mona Passage
];

function wrapLon(lon) {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

function latToRow(lat) {
  return Math.min(ROWS - 1, Math.max(0, Math.floor((lat + 90) / STEP)));
}

function lonToCol(lon) {
  return ((Math.floor((lon + 180) / STEP) % COLS) + COLS) % COLS;
}

// ---------- land map ----------

function rasterise() {
  const topo = require('world-atlas/land-50m.json');
  const geo = feature(topo, topo.objects.land);
  const polygons = [];
  for (const f of geo.features ?? [geo]) {
    const g = f.geometry;
    if (g.type === 'Polygon') polygons.push(g.coordinates);
    else if (g.type === 'MultiPolygon') polygons.push(...g.coordinates);
  }
  const land = new Uint8Array(COLS * ROWS);
  for (const polygon of polygons) {
    const rings = polygon.map(unwrap);
    // every outline point is land, so islands smaller than a cell are not lost
    for (const ring of polygon) {
      for (const p of ring) {
        land[latToRow(p[1]) * COLS + lonToCol(p[0])] = 1;
      }
    }
    let lo = 90;
    let hi = -90;
    for (const ring of rings) for (const p of ring) { if (p[1] < lo) lo = p[1]; if (p[1] > hi) hi = p[1]; }
    const r0 = Math.max(0, Math.floor((lo + 90) / STEP));
    const r1 = Math.min(ROWS - 1, Math.ceil((hi + 90) / STEP));
    for (let r = r0; r <= r1; r++) {
      const lat = -90 + STEP * (r + 0.5);
      const xs = [];
      for (const ring of rings) {
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const a = ring[j];
          const b = ring[i];
          if ((a[1] > lat) !== (b[1] > lat)) xs.push(a[0] + ((lat - a[1]) / (b[1] - a[1])) * (b[0] - a[0]));
        }
      }
      xs.sort((p, q) => p - q);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const c0 = Math.ceil((xs[k] + 180) / STEP - 0.5);
        const c1 = Math.floor((xs[k + 1] + 180) / STEP - 0.5);
        for (let c = c0; c <= c1; c++) land[r * COLS + (((c % COLS) + COLS) % COLS)] = 1;
      }
    }
  }
  // Widened grid (1-cell coastal tolerance) for landing snapping and estimator land prior.
  const wide = new Uint8Array(COLS * ROWS);
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      let v = 0;
      for (let dr = -1; dr <= 1 && !v; dr++) {
        const rr = r + dr;
        if (rr < 0 || rr >= ROWS) continue;
        for (let dc = -1; dc <= 1; dc++) {
          if (land[rr * COLS + ((c + dc + COLS) % COLS)]) { v = 1; break; }
        }
      }
      wide[r * COLS + c] = v;
    }
  }
  // Unwidened routing grid with explicit narrow maritime barriers kept as open water (0).
  const routeLand = land.slice();
  for (const line of WATER_BARRIERS) {
    for (let i = 0; i + 1 < line.length; i++) {
      const [lon1, lat1] = line[i];
      const [lon2, lat2] = line[i + 1];
      let dl = lon2 - lon1;
      if (dl > 180) dl -= 360;
      else if (dl < -180) dl += 360;
      const steps = Math.max(2, Math.ceil(Math.max(Math.abs(dl), Math.abs(lat2 - lat1)) / (STEP * 0.5)));
      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        const r = latToRow(lat1 + (lat2 - lat1) * t);
        const c = lonToCol(wrapLon(lon1 + dl * t));
        routeLand[r * COLS + c] = 0;
      }
    }
  }
  return { wide, routeLand };
}

// ---------- geometry ----------

function vec(lat, lon) {
  const cl = Math.cos(lat * DEG);
  return [cl * Math.cos(lon * DEG), cl * Math.sin(lon * DEG), Math.sin(lat * DEG)];
}
function km(aLat, aLon, bLat, bLon) {
  const a = vec(aLat, aLon);
  const b = vec(bLat, bLon);
  return R * Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2])));
}

function makeOverLand(routeGrid) {
  const isLand = (lat, lon) => routeGrid[latToRow(lat) * COLS + lonToCol(lon)] === 1;
  return (aLat, aLon, bLat, bLon) => {
    const a = vec(aLat, aLon);
    const b = vec(bLat, bLon);
    // Landing stations are already validated against the coastal wide grid; check interior path only.
    return isOverLand(a[0], a[1], a[2], b[0], b[1], b[2], isLand, false);
  };
}

function toBase64(bits) {
  const bytes = Buffer.alloc(Math.ceil(bits.length / 8));
  for (let i = 0; i < bits.length; i++) if (bits[i]) bytes[i >> 3] |= 1 << (i & 7);
  return bytes.toString('base64');
}

/** Greedy clustering with optional admissibility predicate (e.g. must be connected over land). */
function cluster(points, radius, canJoin = null) {
  const centres = [];
  const of = new Int32Array(points.length);
  const buckets = new Map();
  const cell = 2; // degrees
  const key = (lat, lon) => `${Math.floor(lat / cell)},${Math.floor((((lon + 180) % 360) + 360) % 360 / cell)}`;
  points.forEach(([lat, lon], i) => {
    let found = -1;
    let bestD = Infinity;
    const cols = Math.ceil(radius / 111 / Math.max(0.05, Math.cos(lat * DEG)) / cell);
    const total = 360 / cell;
    const r0 = Math.floor(lat / cell);
    const c0 = Math.floor((((lon + 180) % 360) + 360) % 360 / cell);
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -cols; dc <= cols; dc++) {
        const list = buckets.get(`${r0 + dr},${(((c0 + dc) % total) + total) % total}`);
        if (!list) continue;
        for (const k of list) {
          const d = km(lat, lon, centres[k][0], centres[k][1]);
          if (d <= radius && d < bestD && (!canJoin || canJoin(lat, lon, centres[k][0], centres[k][1]))) {
            bestD = d;
            found = k;
          }
        }
      }
    }
    if (found < 0) {
      found = centres.length;
      centres.push([lat, lon]);
      const kk = key(lat, lon);
      if (!buckets.has(kk)) buckets.set(kk, []);
      buckets.get(kk).push(found);
    }
    of[i] = found;
  });
  return { centres, of };
}

// Short island crossings can fit entirely inside the 40 km node-merge
// radius. Preserve both terminals and fetch the missing island outline from
// the finer public-domain atlas, without widening the mainland over the sea.
function islandOutlines(cables) {
  const links = cables.filter(c => c.islandStart);
  if (!links.length) return [];
  const topo = require('world-atlas/land-10m.json');
  const geo = feature(topo, topo.objects.land);
  const polygons = (geo.features ?? [geo]).flatMap(f => f.geometry.type === 'Polygon'
    ? [f.geometry.coordinates] : f.geometry.coordinates);
  return links.map(c => {
    const [x, y] = c.lines[0];
    const poly = polygons.find(([r]) => r.length < 2000 && inOutline(x, y, r));
    if (!poly) throw new Error('No island at the start of ' + c.id);
    return { x, y, ring: poly[0].map(([a, b]) => [+a.toFixed(5), +b.toFixed(5)]) };
  });
}

// ---------- build ----------

const cables = await readFile(CABLES, 'utf8').then((text) => JSON.parse(text).cables, () => []);
if (!cables.length) console.log('No public/data/cables.json: building the land map only.');
console.log('Rasterising land ...');
const { wide: grid, routeLand } = rasterise();
const outlines = islandOutlines(cables);
const terminal = (lat, lon) => outlines.find(o => o.x === lon && o.y === lat);
const mainland = makeOverLand(routeLand);
const overLand = (a, b, c, d) => !terminal(a, b) && !terminal(c, d) && mainland(a, b, c, d);
const isLandAt = (lat, lon) => !!terminal(lat, lon) || grid[latToRow(lat) * COLS + lonToCol(lon)] === 1;

// every in-service cable line becomes an edge between its two ends (preserving original cable lineIndex for rendering)
const ends = [];
const rawEdges = [];
cables.forEach((cable, ci) => {
  if (cable.planned || cable.displayOnly) return;
  // Every split produced by the map builder has its own line index, so
  // routing and rendering agree even when a branch uses half a trunk.
  cable.lines.forEach((line, li) => {
    let len = 0;
    for (let i = 0; i + 3 < line.length; i += 2) len += km(line[i + 1], line[i], line[i + 3], line[i + 2]);
    if (!(len > 0)) return;
    const a = ends.push([line[1], line[0]]) - 1;
    const b = ends.push([line.at(-1), line.at(-2)]) - 1;
    rawEdges.push([a, b, len, ci, li]);
  });
});

const localPorts = new Set(cables.filter(c => c.islandStart).flatMap(c =>
  [String(c.lines[0].slice(0, 2)), String(c.lines[0].slice(-2))]));
const nodes = cluster(ends, NODE_MERGE_KM, (a, b, c, d) =>
  (a === c && b === d) || (!localPorts.has([b, a].join()) && !localPorts.has([d, c].join())));
let nodeLat = nodes.centres.map((c) => +c[0].toFixed(2));
let nodeLon = nodes.centres.map((c) => +c[1].toFixed(2));
let rawNetworkEdges = [];
for (const [a, b, len, ci, li] of rawEdges) {
  const na = nodes.of[a];
  const nb = nodes.of[b];
  if (na === nb) continue;
  const gc = km(nodeLat[na], nodeLon[na], nodeLat[nb], nodeLon[nb]);
  // Guarantee no edge is ever shorter than the great-circle distance between its merged cluster nodes.
  const edgeKm = Math.max(Math.round(len), Math.ceil(gc));
  rawNetworkEdges.push([na, nb, edgeKm, ci, li]);
}

// Prune sea-only floating components (components with zero ashore nodes).
const adjList = Array.from({ length: nodeLat.length }, () => []);
for (const [na, nb] of rawNetworkEdges) {
  adjList[na].push(nb);
  adjList[nb].push(na);
}
const ashoreMask = nodeLat.map((lat, i) => isLandAt(lat, nodeLon[i]));
const keepNode = new Uint8Array(nodeLat.length);
const seen = new Uint8Array(nodeLat.length);
for (let i = 0; i < nodeLat.length; i++) {
  if (seen[i]) continue;
  const comp = [];
  const stack = [i];
  seen[i] = 1;
  let hasLand = false;
  while (stack.length) {
    const u = stack.pop();
    comp.push(u);
    if (ashoreMask[u]) hasLand = true;
    for (const v of adjList[u]) {
      if (!seen[v]) {
        seen[v] = 1;
        stack.push(v);
      }
    }
  }
  if (hasLand) for (const u of comp) keepNode[u] = 1;
}
const remap = new Int32Array(nodeLat.length).fill(-1);
const nextLat = [];
const nextLon = [];
for (let i = 0; i < nodeLat.length; i++) {
  if (!keepNode[i]) continue;
  remap[i] = nextLat.length;
  nextLat.push(nodeLat[i]);
  nextLon.push(nodeLon[i]);
}
nodeLat = nextLat;
nodeLon = nextLon;
const edges = [];
for (const [na, nb, edgeKm, ci, li] of rawNetworkEdges) {
  const ra = remap[na];
  const rb = remap[nb];
  if (ra < 0 || rb < 0 || ra === rb) continue;
  edges.push(ra, rb, edgeKm, ci, li);
}

// Nodes ashore are grouped into land hubs (only merging across land so cross-strait cities stay separate).
const ashore = [];
nodeLat.forEach((lat, i) => { if (isLandAt(lat, nodeLon[i])) ashore.push(i); });
const hubs = cluster(ashore.map((i) => [nodeLat[i], nodeLon[i]]), HUB_MERGE_KM, overLand);
const nodeHub = new Array(nodeLat.length).fill(-1);
const hubNode = new Array(hubs.centres.length).fill(-1);
ashore.forEach((node, k) => {
  nodeHub[node] = hubs.of[k];
  if (hubNode[hubs.of[k]] < 0) hubNode[hubs.of[k]] = node;
});
const H = hubNode.length;
console.log(`Linking ${H} land hubs ...`);
const adj = new Uint8Array((H * (H - 1)) / 2);
let links = 0;
for (let a = 0, k = 0; a < H; a++) {
  for (let b = a + 1; b < H; b++, k++) {
    if (overLand(nodeLat[hubNode[a]], nodeLon[hubNode[a]], nodeLat[hubNode[b]], nodeLon[hubNode[b]])) {
      adj[k] = 1;
      links++;
    }
  }
}

const islands = outlines.map(({ x, y, ring }) => {
  const index = nodeLat.findIndex((v, i) => v === y && nodeLon[i] === x);
  if (index < 0 || nodeHub[index] < 0) throw new Error('Disconnected island landing');
  return { hub: nodeHub[index], ring };
});

const out = {
  islands,
  cableCount: cables.length,
  grid: { step: STEP, cols: COLS, rows: ROWS, bits: toBase64(grid) },
  landGrid: { step: STEP, cols: COLS, rows: ROWS, bits: toBase64(routeLand) },
  nodeLat,
  nodeLon,
  nodeHub,
  hubNode,
  hubAdj: toBase64(adj),
  edges,
};
const json = JSON.stringify(out);
await mkdir(dirname(OUT), { recursive: true });
await writeFile(OUT, json);
console.log(`${nodeLat.length} nodes (${ashore.length} ashore, ${H} hubs, ${links} land links), ${edges.length / 5} cable edges`);
console.log(`Wrote ${OUT} (${(Buffer.byteLength(json) / 1024).toFixed(0)} KB)`);
