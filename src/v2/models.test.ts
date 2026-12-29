import { afterEach, expect, it } from 'vitest';
import net from '../../public/data/network.json';
import people from '../../public/data/people.json';
import { createNetwork } from '../network';
import { decodePeople, estimate, setNetwork, setPeople, toPingResult } from '../estimator';
import { haversineKm } from '../geo';
import { mobileFit } from '../probe/mobile';
import { buildReport, exportReport } from './series';
import { bayesian, combine, compare, comparisonPlan, fingerprint, ids, meanKm, predict, profiles } from './models';

const plan = comparisonPlan();
const network = createNetwork(net);
const ms = (i: number, lag = 0) => ids.map((id, j) =>
  toPingResult(plan.checks.find((a) => a.id === id)!, profiles[i].rtt[j] + lag, false));
afterEach(() => { setNetwork(null); setPeople(null); });

it('reserves the complete overlap with the public dataset exactly once', () => {
  const pool = [...plan.anchors, ...plan.checks];
  expect(new Set(pool.map((a) => a.id)).size).toBe(pool.length);
  expect(plan.checks[0]).toEqual(plan.mobile.reference);
  expect(ids).toHaveLength(10);
  expect(ids.every((id) => plan.checks.some((a) => a.id === id && a.url?.startsWith('https://')))).toBe(true);
  expect(profiles.every((p) => p.rtt.length === ids.length && p.rtt.every((x) => x > 0))).toBe(true);
});

it('cancels common access delay without using column order or GPS', () => {
  for (const [i, p] of profiles.entries()) {
    const match = fingerprint(ms(i, 42).reverse());
    expect(match?.city).toBe(p.city);
    expect(match?.cc).toBe(p.cc);
    expect(match?.score).toBeCloseTo(0);
    expect(match?.center).toEqual({ lat: p.lat, lon: p.lon });
  }
});

it('reuses the globe pin and keeps the comparison town out of both exports', () => {
  const rows = ms(0, 15);
  const fit = mobileFit(plan.mobile, rows, Array.from({ length: 3 }, () => ({ results: rows, pairs: [] })));
  const primary = { ...estimate(fit.results), center: { lat: 51.23456, lon: -0.12345 } };
  const report = buildReport(fit, primary, network.isLand, 226.8, []);
  expect(report.results).toBe(fit.results);
  expect(report.points[0]).toEqual(primary.center);
  const data = JSON.parse(exportReport(Object.assign(report, { town: 'Test town' }), []));
  expect(data).toMatchObject({ mode: 'world-v2', paired: false, spreadKm: 227, overlap: 10 });
  expect(data.methods.multilateration).toEqual({ lat: 51.235, lon: -0.123 });
  expect(Object.keys(data.methods)).toEqual(['multilateration', 'fingerprint', 'bayes', 'ensemble']);
  expect(data).not.toHaveProperty('town');
});

it('abstains on a missing fingerprint and renormalizes the other models', () => {
  const rows = ms(0, 15).slice(0, 4);
  const r = compare(rows, network.isLand);
  expect(r.points[1]).toBeNull();
  expect(r.weights[1]).toBe(0);
  expect(r.weights[0] + r.weights[2]).toBeCloseTo(1);
  expect(r.points[3]).not.toBeNull();
  expect(() => compare(rows.slice(1), network.isLand)).toThrow();
});

it('keeps physical bounds in the grid search and handles incompatible data', () => {
  const rows = ms(3, 9);
  const p = bayesian(rows, network.isLand)!;
  expect(rows.every((r) => haversineKm(p, r.anchor) <= r.maxKm)).toBe(true);
  expect(bayesian(rows.map((r) => ({ ...r, maxKm: 1 })), network.isLand)).toBeNull();
});

it('handles the date line and does not invent a consensus with only one estimate', () => {
  const q = { lat: 0, lon: 179 };
  expect(Math.abs(combine([q, { ...q, lon: -179 }], [1, 1])!.lon)).toBeCloseTo(180);
  expect(combine([q, null], [1, 0])).toBeNull();
});

it('reproduces the ensemble calibration with each entire network held out', () => {
  setNetwork(network);
  setPeople(decodePeople(people));
  const errors: number[][] = [];
  profiles.forEach((p, i) => {
    const library = profiles.filter((x) => x.group !== p.group);
    const { points } = predict(ms(i), network.isLand, library);
    if (points.every((pt) => pt !== null)) {
      errors.push(points.map((pt) => Math.round(haversineKm(p, pt!))));
    }
  });
  expect(errors).toHaveLength(22);
  expect(meanKm.map((_, i) => Math.round(errors.reduce((s, e) => s + e[i], 0) / errors.length))).toEqual(meanKm);
});
