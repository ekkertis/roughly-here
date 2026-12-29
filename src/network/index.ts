// A routable picture of the internet's long-haul paths: undersea cables at sea, straight lines over land.
// Pure maths over public/data/network.json (built by scripts/build-network.mjs); no rendering, no fetching.
//
// It answers "how far does data plausibly travel between two places". That is an illustration, not a
// trace: a browser cannot see the real route. It is still far closer to the truth than a straight line
// across an ocean, which is what makes it useful to the estimator and worth drawing.
import { decodeBase64, EARTH_RADIUS_KM } from '../geo';
import type { LatLon } from '../types';
import { inOutline, isOverLand } from './overland.js';

export interface NetworkFile {
  cableCount: number;
  /** Landing hubs on islands below the normal land raster's resolution. */
  islands?: { hub: number; ring: number[][] }[];
  grid: { step: number; cols: number; rows: number; bits: string };
  /** Unwidened land raster (with narrow straits open as water) used strictly for overland routing. */
  landGrid?: { step: number; cols: number; rows: number; bits: string };
  nodeLat: number[];
  nodeLon: number[];
  /** Land hub of a node that is ashore, -1 for a junction at sea. */
  nodeHub: number[];
  hubNode: number[];
  hubAdj: string;
  /** [nodeA, nodeB, km, cableIndex, lineIndex] per cable line. */
  edges: number[];
}

/** One leg of a route: a straight run over land, or one line of one cable. */
interface Hop {
  kind: 'land' | 'cable';
  from: LatLon;
  to: LatLon;
  km: number;
  /** For cable legs: indexes into cables.json, and whether the line is travelled end to start. */
  cable?: number;
  line?: number;
  reverse?: boolean;
}

export interface Route {
  /** Length of the path found, km. Never shorter than directKm. */
  km: number;
  /** Great-circle distance between the two ends, km. */
  directKm: number;
  /** Legs in order from the origin to the target. */
  hops: Hop[];
}

export interface Network {
  /** True on land or within about 50 km of a coast. */
  isLand(lat: number, lon: number): boolean;
  /** Routes from one origin to many targets. An entry is null when no believable path is known (an origin at sea, a cable missing from the map). */
  routesFrom(origin: LatLon, targets: LatLon[]): (Route | null)[];
}

const DEG = Math.PI / 180;
/** Realistic terrestrial fiber circuity factor applied when choosing between land vs submarine paths. */
const LAND_COST_MULT = 1.22;
/**
 * The cable map is incomplete. A path much longer than the straight line usually means the real
 * cable is simply missing from it, so such a path is reported as unknown instead of drawn.
 */
const MAX_PLAUSIBLE_DETOUR = 1.95;

/** An unmatched offshore endpoint can be an offshore facility or incomplete
 * geometry. It is not evidence for a connection to the nearest cable. */
export function offshoreEnds(file: NetworkFile): { node: number; cable: number }[] {
  const degree = new Uint16Array(file.nodeLat.length);
  const owner = new Uint16Array(file.nodeLat.length);
  for (let i = 0; i < file.edges.length; i += 5) {
    for (const n of [file.edges[i], file.edges[i + 1]]) {
      degree[n]++;
      owner[n] = file.edges[i + 3];
    }
  }
  return file.nodeHub.flatMap((hub, node) =>
    hub < 0 && degree[node] === 1 ? [{ node, cable: owner[node] }] : []);
}

export function createNetwork(file: NetworkFile): Network {
  const { step, cols, rows } = file.grid;
  const grid = decodeBase64(file.grid.bits);
  const rGrid = file.landGrid ? file.landGrid : file.grid;
  const routeBits = file.landGrid ? decodeBase64(file.landGrid.bits) : grid;
  const N = file.nodeLat.length;
  const H = file.hubNode.length;
  const adjBits = decodeBase64(file.hubAdj);

  const islands = (file.islands ?? []).map(i => {
    const x = i.ring.map(p => p[0]), y = i.ring.map(p => p[1]);
    return { ...i, west: Math.min(...x), east: Math.max(...x), south: Math.min(...y), north: Math.max(...y) };
  });
  const islandAt = (p: LatLon) => islands.find(i => p.lat >= i.south && p.lat <= i.north &&
    p.lon >= i.west && p.lon <= i.east && inOutline(p.lon, p.lat, i.ring));
  const islandHubs = new Set(islands.map(i => i.hub));
  const isLand = (lat: number, lon: number): boolean => {
    const r = Math.min(rows - 1, Math.max(0, Math.floor((lat + 90) / step)));
    const c = ((Math.floor((lon + 180) / step) % cols) + cols) % cols;
    const i = r * cols + c;
    return ((grid[i >> 3] >> (i & 7)) & 1) === 1;
  };
  const isRouteLand = (lat: number, lon: number): boolean => {
    const r = Math.min(rGrid.rows - 1, Math.max(0, Math.floor((lat + 90) / rGrid.step)));
    const c = ((Math.floor((lon + 180) / rGrid.step) % rGrid.cols) + rGrid.cols) % rGrid.cols;
    const i = r * rGrid.cols + c;
    return ((routeBits[i >> 3] >> (i & 7)) & 1) === 1;
  };

  const hubsLinked = (a: number, b: number): boolean => {
    if (a === b) return true;
    if (a > b) [a, b] = [b, a];
    // index into the upper triangle, row by row
    const k = a * H - (a * (a + 1)) / 2 + (b - a - 1);
    return ((adjBits[k >> 3] >> (k & 7)) & 1) === 1;
  };

  // unit vectors of every node, for fast distances
  const nx = new Float64Array(N);
  const ny = new Float64Array(N);
  const nz = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    const cl = Math.cos(file.nodeLat[i] * DEG);
    nx[i] = cl * Math.cos(file.nodeLon[i] * DEG);
    ny[i] = cl * Math.sin(file.nodeLon[i] * DEG);
    nz[i] = Math.sin(file.nodeLat[i] * DEG);
  }
  const ashore: number[] = [];
  for (let i = 0; i < N; i++) if (file.nodeHub[i] >= 0) ashore.push(i);

  // Deduplicate parallel cable edges (keeping shortest km per pair) for fast Dijkstra relaxation.
  const bestPairEdge = new Map<string, [number, number, number]>();
  const E = file.edges.length / 5;
  for (let e = 0; e < E; e++) {
    const a = file.edges[e * 5];
    const b = file.edges[e * 5 + 1];
    const km = file.edges[e * 5 + 2];
    const lo = a < b ? a : b;
    const hi = a < b ? b : a;
    const key = `${lo},${hi}`;
    const prev = bestPairEdge.get(key);
    if (!prev || km < prev[0]) bestPairEdge.set(key, [km, e, lo]);
  }
  const out: number[][] = Array.from({ length: N }, () => []);
  for (const [key, [km, e]] of bestPairEdge) {
    const comma = key.indexOf(',');
    const a = Number(key.slice(0, comma));
    const b = Number(key.slice(comma + 1));
    out[a].push(b, km, e);
    out[b].push(a, km, e);
  }

  const unit = (p: LatLon): [number, number, number] => {
    const cl = Math.cos(p.lat * DEG);
    return [cl * Math.cos(p.lon * DEG), cl * Math.sin(p.lon * DEG), Math.sin(p.lat * DEG)];
  };
  const arcKm = (ax: number, ay: number, az: number, bx: number, by: number, bz: number): number => {
    const d = ax * bx + ay * by + az * bz;
    return EARTH_RADIUS_KM * Math.acos(d > 1 ? 1 : d < -1 ? -1 : d);
  };

  /** Which land hubs a point can reach in a straight line over land. Cached: anchors are asked about every run. */
  const reachCache = new Map<string, Uint8Array>();
  const hubsReachable = (p: LatLon, ux: number, uy: number, uz: number,
    island: ReturnType<typeof islandAt>): Uint8Array => {
    const key = island ? 'island-' + island.hub : `${p.lat.toFixed(3)},${p.lon.toFixed(3)}`;
    let hit = reachCache.get(key);
    if (hit) return hit;
    hit = new Uint8Array(H);
    // Reject offshore origins/targets immediately; allow coastal cable hubs sitting 1 pixel offshore on 0.5° grid.
    if (island) {
      hit[island.hub] = 1;
    } else if (isRouteLand(p.lat, p.lon)) {
      for (let h = 0; h < H; h++) {
        if (islandHubs.has(h)) continue;
        const n = file.hubNode[h];
        if (isOverLand(ux, uy, uz, nx[n], ny[n], nz[n], isRouteLand, false)) hit[h] = 1;
      }
    }
    if (reachCache.size >= 4000) {
      const oldest = reachCache.keys().next().value;
      if (oldest !== undefined) reachCache.delete(oldest);
    }
    reachCache.set(key, hit);
    return hit;
  };

  const nodeAt = (i: number): LatLon => ({ lat: file.nodeLat[i], lon: file.nodeLon[i] });

  function routesFrom(origin: LatLon, targets: LatLon[]): (Route | null)[] {
    const o = unit(origin);
    const originIsland = islandAt(origin);
    const cost = new Float64Array(N).fill(Infinity);
    const dist = new Float64Array(N).fill(Infinity);
    /** Previous node on the best path; -1 means the origin itself. */
    const prev = new Int32Array(N).fill(-2);
    /** Cable edge used to arrive, or -1 for a run over land. */
    const via = new Int32Array(N).fill(-1);
    const done = new Uint8Array(N);

    const reachO = hubsReachable(origin, o[0], o[1], o[2], originIsland);
    for (const i of ashore) {
      if (!reachO[file.nodeHub[i]]) continue;
      const d = arcKm(o[0], o[1], o[2], nx[i], ny[i], nz[i]);
      dist[i] = d;
      cost[i] = d * LAND_COST_MULT;
      prev[i] = -1;
    }

    // Dijkstra minimizing fiber-realistic cost (land legs carry terrestrial circuity).
    for (;;) {
      let u = -1;
      let bestCost = Infinity;
      for (let i = 0; i < N; i++) {
        if (!done[i] && cost[i] < bestCost) {
          bestCost = cost[i];
          u = i;
        }
      }
      if (u < 0) break;
      done[u] = 1;
      const uDist = dist[u];
      const edges = out[u];
      for (let k = 0; k < edges.length; k += 3) {
        const v = edges[k];
        const edgeKm = edges[k + 1];
        const c = bestCost + edgeKm;
        if (c < cost[v]) {
          cost[v] = c;
          dist[v] = uDist + edgeKm;
          prev[v] = u;
          via[v] = edges[k + 2];
        }
      }
      const hu = file.nodeHub[u];
      if (hu < 0) continue;
      for (const v of ashore) {
        if (done[v] || !hubsLinked(hu, file.nodeHub[v])) continue;
        const hopKm = arcKm(nx[u], ny[u], nz[u], nx[v], ny[v], nz[v]);
        const c = bestCost + hopKm * LAND_COST_MULT;
        if (c < cost[v]) {
          cost[v] = c;
          dist[v] = uDist + hopKm;
          prev[v] = u;
          via[v] = -1;
        }
      }
    }

    return targets.map((target) => {
      const t = unit(target);
      const directKm = arcKm(o[0], o[1], o[2], t[0], t[1], t[2]);
      const targetIsland = islandAt(target);
      const directLand = originIsland || targetIsland ? originIsland === targetIsland : isOverLand(o[0], o[1], o[2], t[0], t[1], t[2], isRouteLand);
      let bestCost = directLand ? directKm * LAND_COST_MULT : Infinity;
      let bestKm = directLand ? directKm : Infinity;
      let last = -1;
      const reachT = hubsReachable(target, t[0], t[1], t[2], targetIsland);
      for (const i of ashore) {
        if (!reachT[file.nodeHub[i]] || cost[i] === Infinity) continue;
        const tailKm = arcKm(nx[i], ny[i], nz[i], t[0], t[1], t[2]);
        const c = cost[i] + tailKm * LAND_COST_MULT;
        if (c < bestCost) {
          bestCost = c;
          bestKm = dist[i] + tailKm;
          last = i;
        }
      }
      if (bestKm === Infinity || bestKm > directKm * MAX_PLAUSIBLE_DETOUR) return null;
      if (last < 0) return { km: directKm, directKm, hops: [{ kind: 'land', from: origin, to: target, km: directKm }] };

      const hops: Hop[] = [{ kind: 'land', from: nodeAt(last), to: target, km: bestKm - dist[last] }];
      for (let v = last; ; ) {
        const u = prev[v];
        if (u === -1) {
          hops.push({ kind: 'land', from: origin, to: nodeAt(v), km: dist[v] });
          break;
        }
        const e = via[v];
        if (e < 0) hops.push({ kind: 'land', from: nodeAt(u), to: nodeAt(v), km: dist[v] - dist[u] });
        else {
          hops.push({
            kind: 'cable',
            from: nodeAt(u),
            to: nodeAt(v),
            km: file.edges[e * 5 + 2],
            cable: file.edges[e * 5 + 3],
            line: file.edges[e * 5 + 4],
            // a cable line runs from the edge's first node to its second
            reverse: file.edges[e * 5] !== u,
          });
        }
        v = u;
      }
      hops.reverse();
      return { km: Math.max(bestKm, directKm), directKm, hops: hops.filter((h) => h.km > 1e-3 || h.kind === 'cable') };
    });
  }

  return { isLand, routesFrom };
}
