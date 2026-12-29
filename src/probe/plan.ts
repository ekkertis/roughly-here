// Decides which servers to time, so that a visit asks as little of other people's servers as it can.
// A few scouts spread round the world give a rough fix. Later rounds mostly probe nearby,
// leaving room to check a poorly covered region when timings still allow it.
import { haversineKm } from '../geo';
import type { Anchor, LatLon, PingResult } from '../types';

/** Scouts in the first round, spread as evenly round the world as the list allows. */
export const SCOUTS = 18;
/**
 * Second round: scouts spread within REGION_KM of the rough fix. A country whose traffic all leaves
 * through a distant hub (Israel via Europe) looks like the hub until one of its own servers is asked.
 */
export const REGIONAL_SCOUTS = 14;
const REGION_KM = 4500;
/** Servers added in each later round, nearest the current fix first. */
export const NEAR_ROUNDS = [24, 14];
/** At most this many servers are asked in any one place, so one city's hosts share the load. */
export const PER_PLACE = 2;
export const SAME_PLACE_KM = 60;

// Leave room for one isolated metro in a nearby batch.
// A whole island can otherwise lose every slot to a dense cluster around a cable exit.
const REGIONAL_RADIUS_KM = 3000;
const COVERAGE_GAP_KM = 1000;

/** Minimum seeded pings required to trust the existing fix and skip global scouts. */
export const SEED_MIN_FOR_NEAR_ONLY = 4;

/** How many servers a run will ask, at most. Own anchors are always asked in addition to the public plan. */
export function plannedCount(publicAvailable: number, ownCount = 0): number {
  return ownCount + Math.min(publicAvailable, SCOUTS + REGIONAL_SCOUTS + NEAR_ROUNDS.reduce((a, b) => a + b, 0));
}

/** How many servers a seeded follow-up run will ask (skips global scouts, probes nearby only). */
export function nearPlannedCount(publicAvailable: number, ownCount = 0): number {
  return ownCount + Math.min(publicAvailable, NEAR_ROUNDS.reduce((a, b) => a + b, 0));
}

/** High-capacity Tier-1 cloud providers eligible for round-1 global scouting. */
export const SCOUT_PROVIDERS = new Set([
  'aws',
  'azure',
  'oracle',
  'vultr',
  'linode',
  'digitalocean',
  'ovh',
  'scaleway',
  'hetzner',
  'exoscale',
]);

/**
 * Picks `n` servers far apart from each other: start anywhere, then keep adding whichever
 * remaining server is furthest from everything picked so far. When enough Tier-1 cloud
 * providers are available, scouting stays strictly within `SCOUT_PROVIDERS` and favors
 * tighter-uncertainty endpoints (`uncertaintyKm <= 100`) on co-located ties.
 */
export function pickSpread(anchors: Anchor[], n: number, random: () => number = Math.random): Anchor[] {
  if (n <= 0) return [];
  const preferred = anchors.filter((a) => a.provider && SCOUT_PROVIDERS.has(a.provider));
  const pool = (preferred.length >= n ? preferred : anchors).slice();
  if (pool.length === 0) return [];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const tightFirst = (a: Anchor) => ((a.uncertaintyKm ?? 80) <= 100 ? 0 : 1);
  // Start with a tight-uncertainty anchor when available while keeping randomness across tight hosts.
  pool.sort((a, b) => tightFirst(a) - tightFirst(b));
  if (pool.length <= n) return pool;
  const used = new Uint8Array(pool.length);
  used[0] = 1;
  const picked = [pool[0]];
  const gap = pool.map((a) => haversineKm(a, picked[0]));
  while (picked.length < n) {
    let best = -1;
    let bestTight = 2;
    for (let i = 0; i < pool.length; i++) {
      if (used[i]) continue;
      const t = tightFirst(pool[i]);
      if (best < 0 || gap[i] > gap[best] + 150 || (Math.abs(gap[i] - gap[best]) <= 150 && t < bestTight)) {
        best = i;
        bestTight = t;
      }
    }
    if (best < 0) break;
    used[best] = 1;
    picked.push(pool[best]);
    for (let i = 0; i < pool.length; i++) {
      if (!used[i]) gap[i] = Math.min(gap[i], haversineKm(pool[i], pool[best]));
    }
  }
  return picked;
}

/** Picks the second round: scouts spread evenly over the region around the rough fix. */
export function pickRegional(remaining: Anchor[], center: LatLon, random?: () => number): Anchor[] {
  return pickSpread(remaining.filter((a) => haversineKm(a, center) < REGION_KM), REGIONAL_SCOUTS, random);
}

/**
 * Picks up to `n` of the `remaining` servers nearest to `center`, skipping places that already
 * have PER_PLACE succeeded servers among `asked` or the picks. Deterministic so repeat runs
 * converge on the same nearby anchors, preferring tighter anchors and distinct providers.
 * With calibrated bounds, prioritize one isolated metro still allowed by the timings.
 */
export function pickNear(
  remaining: Anchor[],
  asked: Anchor[],
  center: LatLon,
  n: number,
  bounds: PingResult[] = [],
): Anchor[] {
  const loose = (a: Anchor) => ((a.uncertaintyKm ?? 80) >= 120 ? 35 : 0);
  const meta = remaining.map((a) => {
    const dist = haversineKm(a, center);
    return {
      a,
      dist,
      bucket: Math.round(dist / 15) * 15 + loose(a),
      u: a.uncertaintyKm ?? 80,
    };
  });
  meta.sort((x, y) => x.bucket - y.bucket || x.dist - y.dist || x.u - y.u || x.a.id.localeCompare(y.a.id));
  const pool = meta.map((m) => m.a);

  // International routes can all point to the same mainland gateway. Check
  // the nearest isolated metro before its slots go to dense mainland clusters.
  if (bounds.length && n > PER_PLACE) {
    const isolated = meta.find(({ a, dist }) => {
      if (dist > REGIONAL_RADIUS_KM || asked.some((b) => haversineKm(a, b) <= COVERAGE_GAP_KM)) return false;
      if (bounds.some((r) => haversineKm(a, r.anchor) > r.maxKm)) return false;
      return !pool.some((b) => {
        const km = haversineKm(a, b);
        return km >= SAME_PLACE_KM && km <= COVERAGE_GAP_KM;
      });
    });
    if (isolated) {
      // Keep the existing order within each group and apply the usual provider
      // and metro limits below. Local peering varies by provider.
      const priority = (a: Anchor) => (haversineKm(a, isolated.a) < SAME_PLACE_KM ? 0 : 1);
      pool.sort((a, b) => priority(a) - priority(b));
    }
  }

  const taken = asked.slice();
  const picked: Anchor[] = [];
  const deferred: Anchor[] = [];
  const tryTake = (a: Anchor, requireNewProvider: boolean): boolean => {
    let here = 0;
    let sameProvider = false;
    for (const t of taken) {
      if (haversineKm(a, t) < SAME_PLACE_KM) {
        here++;
        if (a.provider && t.provider && a.provider === t.provider) sameProvider = true;
      }
    }
    if (here >= PER_PLACE) return false;
    if (requireNewProvider && here > 0 && sameProvider) return false;
    picked.push(a);
    taken.push(a);
    return true;
  };
  for (const a of pool) {
    if (picked.length >= n) break;
    if (!tryTake(a, true)) deferred.push(a);
  }
  for (const a of deferred) {
    if (picked.length >= n) break;
    tryTake(a, false);
  }
  return picked;
}
