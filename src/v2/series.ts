import type { mobileFit } from '../probe/mobile';
import type { Estimate } from '../types';
import { compare } from './models';

// The globe owns the three passes. Every result, including the comparison,
// uses the exact same set of pings and the same primary estimate.
export function buildReport(
  fit: ReturnType<typeof mobileFit>,
  primary: Estimate,
  land: (lat: number, lon: number) => boolean,
  spreadKm: number,
  unavailable: string[],
) {
  return { ...fit, ...compare(fit.results, land, primary), spreadKm, unavailable };
}

export type Report = ReturnType<typeof buildReport>;

// Deliberately whitelist fields. A comparison town selected after estimation
// is not an input to the models, copied payload or persistent storage.
export function exportReport(report: Report, rows: unknown[]) {
  const { applied, spreadKm, deltas, unavailable, match, points, weights } = report;
  return JSON.stringify({
    mode: 'world-v2', paired: applied, spreadKm: Math.round(spreadKm),
    deltas: deltas.map(({ id, count, deltaMs, jitterMs }) => ({ id, count, deltaMs, jitterMs })),
    methods: Object.fromEntries(['multilateration', 'fingerprint', 'bayes', 'ensemble'].map((name, i) => {
      const p = points[i];
      return [name, p && { lat: +p.lat.toFixed(3), lon: +p.lon.toFixed(3) }];
    })),
    weights: weights.map((w) => +w.toFixed(4)), overlap: match?.count ?? 0,
    run: rows, unavailable,
  });
}
