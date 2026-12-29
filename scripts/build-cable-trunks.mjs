// Generates approximate ocean-only submarine cable corridors between factual public landing
// cities (scripts/cable-trunks.json) over Natural Earth land-50m (public domain), and merges them
// idempotently into public/data/cables.json alongside OpenStreetMap cables (ODbL 1.0).
//
//   node scripts/build-cable-trunks.mjs
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { feature } from 'topojson-client';
import { splitJunctions } from './lib/junctions.mjs';
import { unwrap } from './lib/unwrap.mjs';

const require = createRequire(import.meta.url);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TRUNKS_PATH = resolve(ROOT, 'scripts', 'cable-trunks.json');
const CABLES_PATH = resolve(ROOT, 'public', 'data', 'cables.json');

const DEG = Math.PI / 180;
const EARTH_KM = 6371;
const STEP = 0.25;
const COLS = 360 / STEP; // 1440
const ROWS = 180 / STEP; // 720
const TOTAL = COLS * ROWS;
const SIMPLIFY_TOL_KM = 25;
const MAX_SEG_DEG = 4.0;
const COAST_PENALTY = 1.22;
const MAX_DETOUR_RATIO = 2.8;

// Narrow maritime channel centerlines carved to 1-cell ocean paths so 0.25° land rasterization
// never pinches straits shut without erasing surrounding peninsulas (Malaysia, Sinai, Java, etc.).
const STRAIT_LINES = [
  // Gibraltar
  [[-6.3, 35.95], [-5.5, 35.95], [-4.8, 36.05]],
  // Gulf of Suez (Red Sea west fork)
  [[32.55, 29.95], [32.7, 29.2], [33.3, 28.4], [33.85, 27.6], [34.2, 27.0]],
  // Gulf of Aqaba (Red Sea east fork)
  [[34.95, 29.55], [34.75, 28.8], [34.5, 28.05], [34.3, 27.4]],
  // Bab-el-Mandeb
  [[42.7, 13.4], [43.35, 12.65], [43.8, 12.1], [44.6, 11.9]],
  // Hormuz
  [[55.7, 26.2], [56.35, 26.45], [56.85, 26.25], [57.3, 25.8]],
  // Malacca & Singapore Strait
  [[98.8, 6.2], [99.8, 4.7], [100.8, 3.2], [101.6, 2.5], [102.6, 1.85], [103.4, 1.22], [104.2, 1.25], [105.0, 1.5]],
  // Sunda Strait
  [[105.2, -6.4], [105.85, -5.9], [106.2, -5.3]],
  // Taiwan Strait
  [[117.5, 22.6], [118.8, 23.8], [119.5, 24.8], [120.2, 25.8]],
  // Korea Strait
  [[128.2, 33.4], [129.3, 34.4], [130.5, 35.3]],
  // Tsugaru Strait
  [[139.9, 41.45], [140.8, 41.45], [141.6, 41.55]],
  // English Channel / Strait of Dover
  [[-1.8, 50.2], [0.0, 50.6], [1.45, 51.05], [2.2, 51.5]],
  // Danish Straits / Kattegat / Skagerrak
  [[10.6, 57.9], [11.6, 56.8], [12.55, 56.0], [12.75, 55.4], [13.2, 54.6]],
  // Bosphorus & Dardanelles (Mediterranean <-> Black Sea)
  [[25.8, 39.8], [26.4, 40.25], [27.3, 40.65], [28.4, 40.85], [29.02, 41.02], [29.2, 41.4]],
  // Strait of Messina
  [[15.4, 37.95], [15.65, 38.2], [15.85, 38.4]],
  // Sicily Strait
  [[10.8, 37.6], [11.9, 37.1], [13.2, 36.8]],
  // Cook Strait (NZ)
  [[173.6, -41.1], [174.4, -41.35], [175.0, -41.7]],
  // Bass Strait (AU)
  [[143.3, -39.5], [146.5, -39.5], [149.4, -39.1]],
  // Windward Passage
  [[-74.6, 19.6], [-73.8, 20.0], [-73.0, 20.5]],
  // Mona Passage
  [[-68.3, 18.0], [-67.9, 18.4], [-67.6, 18.9]],
  // Yucatan Channel
  [[-87.1, 21.3], [-85.7, 21.7], [-84.3, 22.1]],
  // Florida Strait
  [[-83.2, 23.6], [-81.2, 23.8], [-79.6, 24.4], [-79.3, 25.8]],
];

// Shallow impassable reef/strait boxes blocked so cables route around Sri Lanka, not through Adam's Bridge.
const BLOCKED_BOXES = [
  [79.2, 9.0, 80.1, 9.6], // Palk Strait / Adam's Bridge
];

function wrapCol(c) {
  return ((c % COLS) + COLS) % COLS;
}

function cellLat(r) {
  return -90 + (r + 0.5) * STEP;
}

function cellLon(c) {
  return -180 + (c + 0.5) * STEP;
}

function latToRow(lat) {
  return Math.min(ROWS - 1, Math.max(0, Math.floor((lat + 90) / STEP)));
}

function lonToCol(lon) {
  return wrapCol(Math.floor((lon + 180) / STEP));
}

function wrapLon(lon) {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

function haversineKm(lon1, lat1, lon2, lat2) {
  const s =
    Math.sin(((lat2 - lat1) * DEG) / 2) ** 2 +
    Math.cos(lat1 * DEG) * Math.cos(lat2 * DEG) * Math.sin(((lon2 - lon1) * DEG) / 2) ** 2;
  return 2 * EARTH_KM * Math.asin(Math.min(1, Math.sqrt(Math.max(0, s))));
}

function toVec(lon, lat) {
  const cl = Math.cos(lat * DEG);
  return [cl * Math.cos(lon * DEG), cl * Math.sin(lon * DEG), Math.sin(lat * DEG)];
}

function carvePolyline(land, pts) {
  for (let i = 0; i + 1 < pts.length; i++) {
    const [lon1, lat1] = pts[i];
    const [lon2, lat2] = pts[i + 1];
    let dl = lon2 - lon1;
    if (dl > 180) dl -= 360;
    else if (dl < -180) dl += 360;
    const steps = Math.max(2, Math.ceil(Math.max(Math.abs(dl), Math.abs(lat2 - lat1)) / (STEP * 0.5)));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const lon = wrapLon(lon1 + dl * t);
      const lat = lat1 + (lat2 - lat1) * t;
      land[latToRow(lat) * COLS + lonToCol(lon)] = 0;
    }
  }
}

function rasterizeLand() {
  const topo = require('world-atlas/land-50m.json');
  const geo = feature(topo, topo.objects.land);
  const polygons = [];
  for (const f of geo.features ?? [geo]) {
    const g = f.geometry;
    if (g.type === 'Polygon') polygons.push(g.coordinates);
    else if (g.type === 'MultiPolygon') polygons.push(...g.coordinates);
  }
  const land = new Uint8Array(TOTAL);
  // Preserve sub-0.25° islands by rasterizing outline vertices only for tiny polygons (< 0.5° span).
  for (const polygon of polygons) {
    const rings = polygon.map(unwrap);
    let lo = 90;
    let hi = -90;
    let loLon = Infinity;
    let hiLon = -Infinity;
    for (const ring of rings) {
      for (const p of ring) {
        if (p[1] < lo) lo = p[1];
        if (p[1] > hi) hi = p[1];
        if (p[0] < loLon) loLon = p[0];
        if (p[0] > hiLon) hiLon = p[0];
      }
    }
    if (hi - lo < STEP * 2 && hiLon - loLon < STEP * 2) {
      for (const ring of polygon) {
        for (const p of ring) land[latToRow(p[1]) * COLS + lonToCol(p[0])] = 1;
      }
    }
    const r0 = Math.max(0, Math.floor((lo + 90) / STEP));
    const r1 = Math.min(ROWS - 1, Math.ceil((hi + 90) / STEP));
    for (let r = r0; r <= r1; r++) {
      const lat = cellLat(r);
      const xs = [];
      for (const ring of rings) {
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const a = ring[j];
          const b = ring[i];
          if ((a[1] > lat) !== (b[1] > lat)) {
            xs.push(a[0] + ((lat - a[1]) / (b[1] - a[1])) * (b[0] - a[0]));
          }
        }
      }
      xs.sort((p, q) => p - q);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const c0 = Math.ceil((xs[k] + 180) / STEP - 0.5);
        const c1 = Math.floor((xs[k + 1] + 180) / STEP - 0.5);
        for (let c = c0; c <= c1; c++) land[r * COLS + wrapCol(c)] = 1;
      }
    }
  }
  for (const [lon0, lat0, lon1, lat1] of BLOCKED_BOXES) {
    const r0 = latToRow(lat0);
    const r1 = latToRow(lat1);
    const c0 = lonToCol(lon0);
    const c1 = lonToCol(lon1);
    for (let r = r0; r <= r1; r++) {
      if (c0 <= c1) {
        for (let c = c0; c <= c1; c++) land[r * COLS + c] = 1;
      } else {
        for (let c = c0; c < COLS; c++) land[r * COLS + c] = 1;
        for (let c = 0; c <= c1; c++) land[r * COLS + c] = 1;
      }
    }
  }
  for (const line of STRAIT_LINES) carvePolyline(land, line);
  // Block polar ice extremes above 78°N / below 70°S.
  for (let r = 0; r < ROWS; r++) {
    const lat = cellLat(r);
    if (lat > 78 || lat < -70) land.fill(1, r * COLS, (r + 1) * COLS);
  }
  return land;
}

function buildCoastPenalty(land) {
  const penalty = new Float32Array(TOTAL).fill(1);
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const idx = r * COLS + c;
      if (land[idx]) continue;
      let touchesLand = false;
      for (let dr = -1; dr <= 1 && !touchesLand; dr++) {
        const rr = r + dr;
        if (rr < 0 || rr >= ROWS) continue;
        for (let dc = -1; dc <= 1; dc++) {
          if (land[rr * COLS + wrapCol(c + dc)]) {
            touchesLand = true;
            break;
          }
        }
      }
      if (touchesLand) penalty[idx] = COAST_PENALTY;
    }
  }
  return penalty;
}

function buildOpenOcean(land) {
  // Flood-fill from Gulf of Guinea (0, 0) so snapToOcean never picks trapped bays, fjords, or inland lakes.
  const open = new Uint8Array(TOTAL);
  const seed = latToRow(0) * COLS + lonToCol(0);
  const stack = new Int32Array(TOTAL);
  let sp = 0;
  open[seed] = 1;
  stack[sp++] = seed;
  while (sp > 0) {
    const u = stack[--sp];
    const r = Math.floor(u / COLS);
    const c = u - r * COLS;
    const tryPush = (vr, vc) => {
      if (vr < 0 || vr >= ROWS) return;
      const v = vr * COLS + wrapCol(vc);
      if (!open[v] && !land[v]) {
        open[v] = 1;
        stack[sp++] = v;
      }
    };
    tryPush(r - 1, c);
    tryPush(r + 1, c);
    tryPush(r, c - 1);
    tryPush(r, c + 1);
  }
  return open;
}

function snapToOcean(openOcean, lon, lat) {
  const r0 = latToRow(lat);
  const c0 = lonToCol(lon);
  if (openOcean[r0 * COLS + c0]) return r0 * COLS + c0;
  let best = -1;
  let bestD = Infinity;
  let hitRad = -1;
  for (let rad = 1; rad <= 16; rad++) {
    for (let dr = -rad; dr <= rad; dr++) {
      const rr = r0 + dr;
      if (rr < 0 || rr >= ROWS) continue;
      for (let dc = -rad; dc <= rad; dc++) {
        if (Math.abs(dr) !== rad && Math.abs(dc) !== rad) continue;
        const cc = wrapCol(c0 + dc);
        const idx = rr * COLS + cc;
        if (openOcean[idx]) {
          const d = haversineKm(lon, lat, cellLon(cc), cellLat(rr));
          if (d < bestD) {
            bestD = d;
            best = idx;
          }
        }
      }
    }
    if (best >= 0) {
      if (hitRad < 0) hitRad = rad;
      else if (rad >= hitRad + 1) return best;
    }
  }
  if (best >= 0) return best;
  throw new Error(`Could not snap landing point [${lon}, ${lat}] to open ocean within 16 cells`);
}

// Reusable typed buffers & binary min-heap for fast spherical A*.
const gScore = new Float64Array(TOTAL);
const cameFrom = new Int32Array(TOTAL);
const stamp = new Uint32Array(TOTAL);
const closedStamp = new Uint32Array(TOTAL);
let curStamp = 0;

class MinHeap {
  constructor() {
    this.nodes = [];
    this.keys = [];
  }
  clear() {
    this.nodes.length = 0;
    this.keys.length = 0;
  }
  get size() {
    return this.nodes.length;
  }
  push(node, key) {
    let i = this.nodes.length;
    this.nodes.push(node);
    this.keys.push(key);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.keys[p] <= key) break;
      this.nodes[i] = this.nodes[p];
      this.keys[i] = this.keys[p];
      i = p;
    }
    this.nodes[i] = node;
    this.keys[i] = key;
  }
  pop() {
    const out = this.nodes[0];
    const lastN = this.nodes.pop();
    const lastK = this.keys.pop();
    if (this.nodes.length > 0) {
      let i = 0;
      const n = this.nodes.length;
      for (;;) {
        const l = (i << 1) + 1;
        const r = l + 1;
        let smallest = i;
        let smallestK = lastK;
        if (l < n && this.keys[l] < smallestK) {
          smallest = l;
          smallestK = this.keys[l];
        }
        if (r < n && this.keys[r] < smallestK) {
          smallest = r;
          smallestK = this.keys[r];
        }
        if (smallest === i) break;
        this.nodes[i] = this.nodes[smallest];
        this.keys[i] = this.keys[smallest];
        i = smallest;
      }
      this.nodes[i] = lastN;
      this.keys[i] = lastK;
    }
    return out;
  }
}

const heap = new MinHeap();
// 16-connected neighborhood (8 cardinal/diagonal + 8 knight moves) cuts polar/mid-lat rhumb bias sharply.
const DIRS = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
  [-1, -1],
  [-1, 1],
  [1, -1],
  [1, 1],
  [-1, -2],
  [-1, 2],
  [1, -2],
  [1, 2],
  [-2, -1],
  [-2, 1],
  [2, -1],
  [2, 1],
];

function knightBlocked(land, ur, uc, dr, dc) {
  const sr = Math.sign(dr);
  const sc = Math.sign(dc);
  if (Math.abs(dr) === 2) {
    // Check both midpoint steps along the dominant row axis.
    if (land[(ur + sr) * COLS + uc] || land[(ur + sr) * COLS + wrapCol(uc + sc)]) return true;
  } else {
    if (land[ur * COLS + wrapCol(uc + sc)] || land[(ur + sr) * COLS + wrapCol(uc + sc)]) return true;
  }
  return false;
}

function greatCircleClear(land, a, b, skipEndCells = 1) {
  const va = toVec(a[0], a[1]);
  const vb = toVec(b[0], b[1]);
  const dot = Math.max(-1, Math.min(1, va[0] * vb[0] + va[1] * vb[1] + va[2] * vb[2]));
  const ang = Math.acos(dot);
  const deg = ang / DEG;
  const steps = Math.max(2, Math.ceil(deg / (STEP * 0.8)));
  const sin = Math.sin(ang);
  const startA = latToRow(a[1]) * COLS + lonToCol(a[0]);
  const startB = latToRow(b[1]) * COLS + lonToCol(b[0]);
  const ar = Math.floor(startA / COLS);
  const ac = startA - ar * COLS;
  const br = Math.floor(startB / COLS);
  const bc = startB - br * COLS;
  for (let s = 1; s < steps; s++) {
    const t = s / steps;
    let x, y, z;
    if (sin < 1e-7) {
      x = va[0] * (1 - t) + vb[0] * t;
      y = va[1] * (1 - t) + vb[1] * t;
      z = va[2] * (1 - t) + vb[2] * t;
    } else {
      const wa = Math.sin((1 - t) * ang) / sin;
      const wb = Math.sin(t * ang) / sin;
      x = va[0] * wa + vb[0] * wb;
      y = va[1] * wa + vb[1] * wb;
      z = va[2] * wa + vb[2] * wb;
    }
    const len = Math.hypot(x, y, z);
    const lat = Math.asin(Math.max(-1, Math.min(1, z / len))) / DEG;
    const lon = Math.atan2(y, x) / DEG;
    const r = latToRow(lat);
    const c = lonToCol(lon);
    if (!land[r * COLS + c]) continue;
    const dca = Math.min(Math.abs(c - ac), COLS - Math.abs(c - ac));
    const dcb = Math.min(Math.abs(c - bc), COLS - Math.abs(c - bc));
    if ((Math.abs(r - ar) <= skipEndCells && dca <= skipEndCells) || (Math.abs(r - br) <= skipEndCells && dcb <= skipEndCells)) {
      continue;
    }
    return false;
  }
  return true;
}

function routeSegment(land, openOcean, penalty, startPt, endPt) {
  const start = snapToOcean(openOcean, startPt[0], startPt[1]);
  const goal = snapToOcean(openOcean, endPt[0], endPt[1]);
  if (start === goal) return [startPt, endPt];

  const goalR = Math.floor(goal / COLS);
  const goalC = goal - goalR * COLS;
  const goalLon = cellLon(goalC);
  const goalLat = cellLat(goalR);

  curStamp++;
  heap.clear();
  stamp[start] = curStamp;
  gScore[start] = 0;
  cameFrom[start] = -1;
  heap.push(start, haversineKm(cellLon(start % COLS), cellLat(Math.floor(start / COLS)), goalLon, goalLat));

  let found = false;
  while (heap.size > 0) {
    const u = heap.pop();
    if (closedStamp[u] === curStamp) continue;
    closedStamp[u] = curStamp;
    if (u === goal) {
      found = true;
      break;
    }
    const ur = Math.floor(u / COLS);
    const uc = u - ur * COLS;
    const uLon = cellLon(uc);
    const uLat = cellLat(ur);
    const ug = gScore[u];

    for (const [dr, dc] of DIRS) {
      const vr = ur + dr;
      if (vr < 0 || vr >= ROWS) continue;
      const vc = wrapCol(uc + dc);
      const v = vr * COLS + vc;
      if (land[v] || closedStamp[v] === curStamp) continue;
      if (Math.abs(dr) === 1 && Math.abs(dc) === 1) {
        if (land[ur * COLS + vc] && land[vr * COLS + uc]) continue;
      } else if (Math.abs(dr) === 2 || Math.abs(dc) === 2) {
        if (knightBlocked(land, ur, uc, dr, dc)) continue;
      }
      const stepKm = haversineKm(uLon, uLat, cellLon(vc), cellLat(vr));
      const candG = ug + stepKm * (v === goal ? 1 : penalty[v]);
      if (stamp[v] !== curStamp || candG < gScore[v]) {
        stamp[v] = curStamp;
        gScore[v] = candG;
        cameFrom[v] = u;
        const h = haversineKm(cellLon(vc), cellLat(vr), goalLon, goalLat);
        heap.push(v, candG + h);
      }
    }
  }

  if (!found) {
    throw new Error(`No ocean path found between [${startPt}] and [${endPt}]`);
  }

  const cells = [];
  for (let cur = goal; cur !== -1; cur = cameFrom[cur]) {
    const r = Math.floor(cur / COLS);
    const c = cur - r * COLS;
    cells.push([cellLon(c), cellLat(r)]);
  }
  cells.reverse();
  return [startPt, ...cells, endPt];
}

function crossTrackKm(a, b, p) {
  const va = toVec(a[0], a[1]);
  const vb = toVec(b[0], b[1]);
  const vp = toVec(p[0], p[1]);
  const nx = va[1] * vb[2] - va[2] * vb[1];
  const ny = va[2] * vb[0] - va[0] * vb[2];
  const nz = va[0] * vb[1] - va[1] * vb[0];
  const nLen = Math.hypot(nx, ny, nz);
  if (nLen < 1e-9) return haversineKm(a[0], a[1], p[0], p[1]);
  const dist = Math.abs(Math.asin(Math.max(-1, Math.min(1, (nx * vp[0] + ny * vp[1] + nz * vp[2]) / nLen)))) * EARTH_KM;
  return dist;
}

function simplifySphericalSafe(land, points, tolKm, maxSegDeg) {
  const n = points.length;
  if (n <= 2) return points;
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    if (b - a < 2) continue;
    const va = toVec(points[a][0], points[a][1]);
    const vb = toVec(points[b][0], points[b][1]);
    const segDeg = Math.acos(Math.max(-1, Math.min(1, va[0] * vb[0] + va[1] * vb[1] + va[2] * vb[2]))) / DEG;
    let worst = -1;
    let worstD = -1;
    for (let i = a + 1; i < b; i++) {
      const d = crossTrackKm(points[a], points[b], points[i]);
      if (d > worstD) {
        worstD = d;
        worst = i;
      }
    }
    const mustSplit = worstD > tolKm || segDeg > maxSegDeg || !greatCircleClear(land, points[a], points[b], 1);
    if (mustSplit && worst > a && worst < b) {
      keep[worst] = 1;
      stack.push([a, worst], [worst, b]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

function sanitizeOsmCables(raw) {
  const seen = new Map();
  return raw.map((c, idx) => {
    let base = (c.id ?? '').trim();
    if (!base) {
      base = (c.name ?? '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '') || `osm-cable-${idx}`;
    }
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    const id = count === 1 ? base : `${base}-${count}`;
    return id === c.id ? c : { ...c, id };
  });
}

const trunks = JSON.parse(await readFile(TRUNKS_PATH, 'utf8'));
const existingFile = JSON.parse(await readFile(CABLES_PATH, 'utf8'));
const osmCables = sanitizeOsmCables((existingFile.cables ?? []).filter((c) => !c.approximate));

for (const c of osmCables) {
  c.lines = splitJunctions(c.lines);
  if (c.id === 'danice-seg-2') c.extends = 'danice-seg-1';
  if (c.id === 'danice-seg-1') c.name = 'DANICE';
  if (c.id === 'farice') c.name = 'FARICE-1';
  if (['farice', 'danice-seg-1', 'danice-seg-2', 'iris'].includes(c.id)) c.operator = 'Farice';
  // The Iceland spur is not one of Iceland's four public international
  // connections. Keep the old survey separate, without disabling other legs.
  if (c.id === 'cantat-3') {
    const legacy = c.lines.filter(l => l.some((x, i) => i % 2 === 0 && x < -15));
    if (legacy.length) {
      c.lines = c.lines.filter(l => !legacy.includes(l));
      const length = lines => Math.round(lines.reduce((sum, l) => {
        for (let i = 2; i < l.length; i += 2) sum += haversineKm(...l.slice(i - 2, i + 2));
        return sum;
      }, 0));
      c.km = length(c.lines);
      osmCables.push({ id: 'cantat-3-is', name: 'CANTAT-3 · Iceland (historical)', lines: legacy,
        km: length(legacy), displayOnly: true });
    }
  }
}

console.log(`Rasterising Natural Earth land-50m grid (${COLS}x${ROWS}) ...`);
const land = rasterizeLand();
const openOcean = buildOpenOcean(land);
const penalty = buildCoastPenalty(land);

const built = [];
for (const trunk of trunks) {
  if (trunk.extends) {
    const source = osmCables.find(c => c.id === trunk.extends);
    const [x, y] = trunk.legs[0][0];
    if (!source?.lines.some(l => (l[0] === x && l[1] === y) || (l.at(-2) === x && l.at(-1) === y))) {
      throw new Error('Recheck extension against the updated OSM endpoint: ' + trunk.id);
    }
  }
  const lines = [];
  let totalKm = 0;
  for (const leg of trunk.legs) {
    // Emit each landing-to-landing hop as its own line so every landing city becomes a routable hub in network.json.
    for (let i = 0; i + 1 < leg.length; i++) {
      const a = leg[i];
      const b = leg[i + 1];
      const directKm = haversineKm(a[0], a[1], b[0], b[1]);
      // For crossings smaller than a single raster cell, snapping either
      // endpoint to the open ocean would create a fictitious detour.
      const seg = directKm < 20 ? [a, b] : routeSegment(land, openOcean, penalty, a, b);
      const simplified = simplifySphericalSafe(land, seg, SIMPLIFY_TOL_KM, MAX_SEG_DEG);
      const flat = [];
      let legKm = 0;
      for (let j = 0; j < simplified.length; j++) {
        const lon = Math.round(wrapLon(simplified[j][0]) * 100) / 100;
        const lat = Math.round(simplified[j][1] * 100) / 100;
        if (flat.length >= 2 && flat[flat.length - 2] === lon && flat[flat.length - 1] === lat) continue;
        if (flat.length >= 2) legKm += haversineKm(flat[flat.length - 2], flat[flat.length - 1], lon, lat);
        flat.push(lon, lat);
      }
      const ratio = directKm > 0 ? legKm / directKm : 1;
      if (ratio > MAX_DETOUR_RATIO) {
        throw new Error(
          `Trunk ${trunk.id} hop ${JSON.stringify(a)}->${JSON.stringify(b)} detour too high: ${ratio.toFixed(2)}x (${Math.round(legKm)} km vs ${Math.round(directKm)} km direct)`,
        );
      }
      if (flat.length >= 4) {
        lines.push(flat);
        totalKm += legKm;
      }
    }
  }
  built.push({
    id: trunk.id,
    name: trunk.name,
    lines,
    km: Math.round(totalKm),
    operator: trunk.operator,
    approximate: true,
    extends: trunk.extends ?? trunk.group,
    islandStart: trunk.islandStart,
  });
}

const cables = [...osmCables, ...built];
const outJson = JSON.stringify({
  source: 'OpenStreetMap (ODbL 1.0) + factual landing-city ocean corridors over Natural Earth (public domain)',
  licence: 'OSM cables: ODbL 1.0 ((c) OpenStreetMap contributors); approximate corridors: public-domain facts & Natural Earth',
  fetchedAt: existingFile.fetchedAt ?? new Date().toISOString(),
  cables,
});
await mkdir(dirname(CABLES_PATH), { recursive: true });
await writeFile(CABLES_PATH, outJson);

const osmKm = osmCables.reduce((s, c) => s + (c.km ?? 0), 0);
const trunkKm = built.reduce((s, c) => s + c.km, 0);
console.log(
  `OSM: ${osmCables.length} cables (${osmKm.toLocaleString('en-US')} km) + ${built.length} ocean-routed trunks (${trunkKm.toLocaleString('en-US')} km) = ${cables.length} cables (${(osmKm + trunkKm).toLocaleString('en-US')} km)`,
);
console.log(`Wrote ${CABLES_PATH} (${(Buffer.byteLength(outJson) / 1024).toFixed(0)} KB)`);
