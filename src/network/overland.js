// Shared land-path predicate and constants used by both scripts/build-network.mjs and src/network/index.ts.
export const EARTH_RADIUS_KM = 6371;
export const SAMPLE_KM = 25;
export const MAX_WATER_RUN_KM = 55;
export const MAX_WATER_SHARE = 0.1;
export const MAX_LAND_KM = 7500;
export const COS_MAX_LAND = Math.cos(MAX_LAND_KM / EARTH_RADIUS_KM);

const DEG = Math.PI / 180;

/**
 * Does the great-circle path between unit vectors (ax,ay,az) and (bx,by,bz) stay (almost entirely) over land?
 * Both endpoints must lie on land so offshore origins never report an overland route.
 * @param {number} ax
 * @param {number} ay
 * @param {number} az
 * @param {number} bx
 * @param {number} by
 * @param {number} bz
 * @param {(lat: number, lon: number) => boolean} isLand
 * @param {boolean} [checkEndpoints=true]
 * @returns {boolean}
 */
export function isOverLand(ax, ay, az, bx, by, bz, isLand, checkEndpoints = true) {
  let dot = ax * bx + ay * by + az * bz;
  if (dot < COS_MAX_LAND) return false;
  if (dot > 1) dot = 1;
  else if (dot < -1) dot = -1;
  if (checkEndpoints) {
    const latA = Math.asin(az > 1 ? 1 : az < -1 ? -1 : az) / DEG;
    const lonA = Math.atan2(ay, ax) / DEG;
    if (!isLand(latA, lonA)) return false;
    const latB = Math.asin(bz > 1 ? 1 : bz < -1 ? -1 : bz) / DEG;
    const lonB = Math.atan2(by, bx) / DEG;
    if (!isLand(latB, lonB)) return false;
  }

  const ang = Math.acos(dot);
  const total = ang * EARTH_RADIUS_KM;
  if (total === 0) return true;
  if (total > MAX_LAND_KM) return false;
  const n = Math.max(2, Math.ceil(total / SAMPLE_KM));
  const sin = Math.sin(ang);
  const maxRun = MAX_WATER_RUN_KM / (total / n);
  const maxWater = MAX_WATER_SHARE * (n - 1);
  let run = 0;
  let water = 0;
  for (let i = 1; i < n; i++) {
    const t = i / n;
    let x = ax;
    let y = ay;
    let z = az;
    if (sin >= 1e-9) {
      const wa = Math.sin((1 - t) * ang) / sin;
      const wb = Math.sin(t * ang) / sin;
      x = ax * wa + bx * wb;
      y = ay * wa + by * wb;
      z = az * wa + bz * wb;
    }
    const lat = Math.asin(z > 1 ? 1 : z < -1 ? -1 : z) / DEG;
    const lon = Math.atan2(y, x) / DEG;
    // the Bering Strait is never a land bridge
    if (lat > 58 && lat < 72 && (lon < -164 || lon > 176)) return false;
    if (isLand(lat, lon)) run = 0;
    else {
      run++;
      water++;
      if (run > maxRun || water > maxWater) return false;
    }
  }
  return true;
}

/** Point in a small local island outline, given as [longitude, latitude] pairs. */
export function inOutline(lon, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [x, y] = ring[i], [x0, y0] = ring[j];
    if ((y > lat) !== (y0 > lat) && lon < (x0 - x) * (lat - y) / (y0 - y) + x) inside = !inside;
  }
  return inside;
}
