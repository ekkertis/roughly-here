import { loadNetwork, loadPeople } from '../data';
import { setNetwork, setPeople } from '../estimator';
import { haversineKm } from '../geo';
import { createNetwork } from '../network';
import { runLive } from '../probe';
import { medianOfThree } from '../probe/merge';
import { mobileFit, type PairReading } from '../probe/mobile';
import type { LatLon, PingResult } from '../types';
import { compare, comparisonPlan } from './models';

type Pass = { results: PingResult[]; pairs: PairReading[]; center: LatLon };
export type Report = ReturnType<typeof compare> & ReturnType<typeof mobileFit> & {
  spreadKm: number; unavailable: string[];
};

function pass(plan: ReturnType<typeof comparisonPlan>, signal: AbortSignal, status: (msg: string) => void) {
  return new Promise<Pass>((resolve, reject) => {
    signal.throwIfAborted();
    const run = runLive({
      ...plan,
      onPing: (_, all) => status(all.length + ' þjónar hafa svarað'),
      onFail: () => {},
      onPairing: () => status('Ber saman svartíma við Reykjavík'),
      onRefine: () => status('Endurmæli hraðvirkustu þjónana'),
      onDone(results, est, pairs = []) {
        signal.removeEventListener('abort', stop);
        if (!est || results.length < 4) reject(new Error('Too few replies'));
        else resolve({ results, pairs, center: est.center });
      },
    });
    function stop() {
      run.cancel();
      reject(signal.reason);
    }
    signal.addEventListener('abort', stop, { once: true });
  });
}

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const id = window.setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    function cancel() {
      clearTimeout(id);
      reject(signal.reason);
    }
    signal.addEventListener('abort', cancel, { once: true });
  });
}

let nextAllowed = 0;
export async function measure(signal: AbortSignal, gapMs: number, status: (index: number, text: string) => void): Promise<Report> {
  const plan = comparisonPlan();
  const [file, people] = await Promise.all([loadNetwork(), loadPeople()]);
  const network = createNetwork(file);
  setNetwork(network);
  setPeople(people);
  const passes: Pass[] = [];
  for (let i = 0; i < 3; i++) {
    while (nextAllowed > performance.now()) {
      const wait = nextAllowed - performance.now();
      status(i, 'Næsta mæling eftir ' + Math.ceil(wait / 1000) + ' sek.');
      await pause(Math.max(1, Math.min(wait, 1000)), signal);
    }
    signal.throwIfAborted();
    status(i, 'Mæli svartíma');
    nextAllowed = performance.now() + gapMs;
    passes.push(await pass(plan, signal, (msg) => status(i, msg)));
  }
  signal.throwIfAborted();
  const [a, b, c] = passes;
  const common = medianOfThree(a.results, b.results, c.results);
  if (common.length < 4) throw new Error('Too few common replies');
  const fit = mobileFit(plan.mobile, common, passes);
  const spreadKm = Math.max(...passes.flatMap((p) => passes.map((q) => haversineKm(p.center, q.center))));
  const unavailable = plan.checks.filter((a) => !common.some((x) => x.anchor.id === a.id)).map((a) => a.id);
  return { ...fit, ...compare(fit.results, network.isLand), spreadKm, unavailable };
}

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
