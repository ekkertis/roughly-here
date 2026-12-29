import { livePlan } from '../anchors';
import { estimate } from '../estimator';
import { haversineKm as km } from '../geo';
import type { Estimate, LatLon, PingResult } from '../types';
import reference from './references.json';

export const { ids, profiles } = reference;
type Profile = typeof profiles[number];
type Land = (lat: number, lon: number) => boolean;
const rad = Math.PI / 180;
const position = ({ lat, lon }: LatLon) => ({ lat, lon });
const time = (r: PingResult) => r.pairedRttMs ?? r.rttMs / (r.anchor.roundTrips ?? 1);
const byId = (rows: PingResult[]) => new Map(rows.map((r) => [r.anchor.id, r]));

function median(a: number[]) {
  a.sort((x, y) => x - y);
  return (a[Math.floor((a.length - 1) / 2)] + a[Math.floor(a.length / 2)]) / 2;
}

// Ensure all ten training destinations are measured even on different scout routes.
// Preserve the solo reference first and keep every host in exactly one queue.
export function comparisonPlan() {
  const plan = livePlan(new URLSearchParams('debug&world&4g'));
  const reserved = plan.anchors.filter((a) => ids.includes(a.id));
  return {
    ...plan,
    mobile: plan.mobile!,
    anchors: plan.anchors.filter((a) => !reserved.includes(a)),
    checks: [...plan.checks, ...reserved],
  };
}

// Robust nearest-neighbour matching in delay space. Center the difference
// vector to cancel a common access delay. Do not infer unrepresented towns.
export function fingerprint(rows: PingResult[], library: Profile[] = profiles) {
  const index = byId(rows);
  const matches = library.flatMap((profile) => {
    const pairs = ids.flatMap((id, i) => {
      const r = index.get(id);
      const ms = profile.rtt[i];
      if (!r || !ms) return [];
      return [{ diff: time(r) - ms, weight: 1 / Math.hypot(6, r.jitterMs ?? 0) }];
    });
    if (pairs.length < 5 || rows.some((r) => km(profile, r.anchor) > r.maxKm + 60)) return [];
    const bias = median(pairs.map((p) => p.diff));
    const score = pairs.reduce((s, p) => s + p.weight * Math.abs(p.diff - bias), 0)
      / pairs.reduce((s, p) => s + p.weight, 0);
    return [{ center: position(profile), city: profile.city, cc: profile.cc, score, count: pairs.length }];
  });
  return matches.sort((a, b) => a.score - b.score)[0] ?? null;
}

// Estimate travel time slope and robust residual scale from real city-to-server
// observations. The slope is bounded to avoid extrapolating short local detours.
function fitTravel(r: PingResult, library: Profile[]) {
  const i = ids.indexOf(r.anchor.id);
  const obs = i < 0 ? [] : library.flatMap((p) => {
    const d = km(p, r.anchor);
    return d > 300 && p.rtt[i] ? [{ d, ms: p.rtt[i] }] : [];
  });
  if (obs.length < 5) return { slope: 0.015, scale: 6 };
  const slope = Math.max(0.01, Math.min(0.025, median(obs.map((x) => x.ms / x.d))));
  const scale = Math.max(4, 1.4826 * median(obs.map((x) => Math.abs(x.ms - slope * x.d))));
  return { slope, scale };
}

// Bayesian grid search with a weak land prior, Student-t residuals (3 df)
// and a shared unknown access delay marginalized by midpoint quadrature.
// Equal area cells, with extra resolution for short physical bounds.
export function bayesian(rows: PingResult[], land: Land, library: Profile[] = profiles): LatLon | null {
  if (rows.length < 4) return null;
  const fastest = rows.slice().sort((a, b) => time(a) - time(b));
  const limit = Math.min(200, time(fastest[0]) + 8);
  const tight = rows.reduce((a, b) => a.maxKm < b.maxKm ? a : b);
  const travel = fastest.slice(0, 24).map((r) => {
    const { slope, scale } = fitTravel(r, library);
    const noise = Math.hypot(scale, r.jitterMs ?? 0, r.coarseMs ?? 0, (r.anchor.uncertaintyKm ?? 0) * slope);
    const cluster = fastest.slice(0, 24).filter((s) => km(s.anchor, r.anchor) < 80).length;
    return { r, ms: time(r), slope, noise, weight: 1 / (cluster * Math.sqrt(r.anchor.roundTrips ?? 1)) };
  });
  let best = -Infinity;
  let point: LatLon | null = null;
  const logs = new Float64Array(12);
  function consider(p: LatLon) {
    if (km(p, tight.anchor) > tight.maxKm || rows.some((r) => km(p, r.anchor) > r.maxKm)) return;
    logs.fill(0);
    for (const { r, ms, slope, noise, weight } of travel) {
      const expected = km(p, r.anchor) * slope;
      const sigma = Math.hypot(noise, expected * 0.16);
      const norm = Math.log(sigma);
      for (let j = 0; j < logs.length; j++) {
        const residual = (ms - expected - limit * (j + 0.5) / logs.length) / sigma;
        logs[j] -= weight * (norm + 2 * Math.log1p(residual * residual / 3));
      }
    }
    const peak = Math.max(...logs);
    const logP = peak + Math.log(logs.reduce((s, l) => s + Math.exp(l - peak), 0))
      + (land(p.lat, p.lon) ? Math.log(2) : 0);
    if (logP > best) { best = logP; point = position(p); }
  }
  const step = Math.max(0.05, Math.min(2, tight.maxKm / 2400));
  const latExtent = tight.maxKm / 111;
  for (let lat = Math.max(-89.99, tight.anchor.lat - latExtent); lat < 90 && lat <= tight.anchor.lat + latExtent; lat += step) {
    const cos = Math.cos(lat * rad);
    const half = Math.min(180, latExtent * 2 / cos);
    for (let dx = -half; dx <= half; dx += step / cos) {
      consider({ lat, lon: (tight.anchor.lon + dx + 540) % 360 - 180 });
    }
  }
  for (const r of rows) consider(r.anchor);
  for (let level = 1; level <= 3 && point; level++) {
    const p: LatLon = point;
    const size = step / 5 ** level;
    for (let i = -5; i <= 5; i++) for (let j = -5; j <= 5; j++) {
      const lat = p.lat + i * size;
      const lon = p.lon + j * size / Math.max(0.02, Math.cos(p.lat * rad));
      if (Math.abs(lat) <= 90) consider({ lat, lon: (lon + 540) % 360 - 180 });
    }
  }
  return point;
}

// Spherical averaging avoids the longitude discontinuity at the dateline.
export function combine(points: (LatLon | null)[], weights: number[]) {
  let x = 0, y = 0, z = 0, n = 0;
  points.forEach((p, i) => {
    if (!p || !(weights[i] > 0)) return;
    const w = weights[i], r = w * Math.cos(p.lat * rad);
    x += r * Math.cos(p.lon * rad);
    y += r * Math.sin(p.lon * rad);
    z += w * Math.sin(p.lat * rad);
    n++;
  });
  return n < 2 || Math.hypot(x, y, z) < 1e-8 ? null
    : { lat: Math.atan2(z, Math.hypot(x, y)) / rad, lon: Math.atan2(y, x) / rad };
}

export function predict(rows: PingResult[], land: Land, library: Profile[] = profiles, primary = estimate(rows)) {
  const match = fingerprint(rows, library);
  const bayes = bayesian(rows, land, library);
  return { primary, match, points: [position(primary.center), match?.center ?? null, bayes] };
}

// Mean errors (km) on the same held-out networks. The regression test
// recomputes these from the public reference matrix, never visitor data.
export const meanKm = [388, 214, 309];
export function compare(rows: PingResult[], land: Land, globeEstimate?: Estimate) {
  if (rows.length < 4) throw new Error('Insufficient shared timings');
  const { primary, match, points } = predict(rows, land, profiles, globeEstimate);
  const scores = meanKm.map((error, i) => points[i] ? 1 / error : 0);
  const sum = scores.reduce((a, b) => a + b);
  const weights = scores.map((s) => s / sum);
  const combined = combine(points, weights);
  return { points: [...points, combined], weights, match, primaryRadius: primary.radiusKm };
}
