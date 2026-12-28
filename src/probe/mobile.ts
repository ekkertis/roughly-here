import type { Anchor, PingResult } from '../types';

export interface MobileTargets {
  reference: Anchor;
  peers: Anchor[];
}

export interface PairReading {
  id: string;
  beforeMs: number;
  peerMs: number;
  afterMs: number;
}

type Sample = { rttMs: number; tao: boolean };
type Timer = (url: string, signal: AbortSignal, timeoutMs: number) => Promise<Sample>;

/**
 * One request at a time. Sandwich a peer between two reference requests.
 * Share the middle reference and rotate the peer order to avoid slot bias.
 */
export async function measurePairs(targets: MobileTargets, timer: Timer, signal: AbortSignal): Promise<PairReading[]> {
  const out: PairReading[] = [];
  const { reference, peers } = targets;
  async function read(a: Anchor) {
    if (signal.aborted || !a.url) return;
    try {
      const sample = await timer(a.url, signal, 1200);
      if (!signal.aborted && Number.isFinite(sample.rttMs) && sample.rttMs > 0) return sample;
    } catch {
      // A timeout breaks the bracket. Never substitute an older reference.
    }
  }
  // Discard connection setup. A missing host need not delay the other peers.
  if (!await read(reference)) return out;
  const available: Anchor[] = [];
  for (const peer of peers) if (await read(peer)) available.push(peer);
  if (!available.length || signal.aborted) return out;
  let start = performance.now();
  let before = await read(reference);
  for (let round = 0; round < 3 && !signal.aborted; round++) {
    for (let j = 0; j < available.length && !signal.aborted; j++) {
      const a = available[(round + j) % available.length];
      const peer = await read(a);
      const next = performance.now();
      const after = await read(reference);
      // Discard pairs interrupted by a suspended tab or incompatible clocks.
      if (before && peer && after && performance.now() - start <= 1500 &&
          before.tao === peer.tao && peer.tao === after.tao) {
        out.push({ id: a.id, beforeMs: before.rttMs, peerMs: peer.rttMs, afterMs: after.rttMs });
      }
      before = after;
      start = next;
    }
  }
  return out;
}

function median(values: number[]): number {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Robust scale in milliseconds. One spike cannot dominate a complete series.
function scatter(values: number[]): number {
  const m = median(values);
  return 1.4826 * median(values.map((v) => Math.abs(v - m)));
}

export function mobileFit(
  targets: MobileTargets,
  common: PingResult[],
  passes: { results: PingResult[]; pairs: PairReading[] }[],
) {
  const byId = new Map(common.map((r) => [r.anchor.id, r]));
  const reference = byId.get(targets.reference.id);
  const deltas = targets.peers.map(({ id, city }) => {
    const rounds = passes.map((pass) => pass.pairs.filter((p) => p.id === id)
      .map((p) => p.peerMs - (p.beforeMs + p.afterMs) / 2).filter(Number.isFinite));
    const complete = rounds.filter((samples) => samples.length >= 2);
    const samples = complete.flat();
    // Weight passes equally. A good first burst alone is not repeatability.
    const deltaMs = complete.length >= 2 && byId.has(id) ? median(complete.map(median)) : null;
    return { id, city, count: samples.length, deltaMs, jitterMs: samples.length ? scatter(samples) : null };
  });

  // Shrink noisy pairs towards the ordinary difference. Estimate uncertainty
  // from the same three passes, with the 2.4 ms wall-clock noise floor used
  // in calibration. Keep the measured (signed) deltas for display and export.
  const runs = passes.map(({ results }) => new Map(results.map((r) => [r.anchor.id, r.rttMs])));
  const offsets = new Map<string, number>();
  if (reference) {
    const refId = reference.anchor.id;
    offsets.set(refId, 0);
    for (const d of deltas) {
      if (d.deltaMs === null || d.jitterMs === null) continue;
      const raw = byId.get(d.id)!.rttMs - reference.rttMs;
      const scale = Math.max(2.4, scatter(runs.map((run) => run.get(d.id)! - run.get(refId)!)));
      const gain = 1 / (1 + (d.jitterMs / scale) ** 2);
      offsets.set(d.id, raw + gain * (d.deltaMs - raw));
    }
  }
  // Fit a common offset without assuming which city is closest.
  const base = reference && offsets.size >= 3
    ? median([...offsets].map(([id, delta]) => byId.get(id)!.rttMs - delta))
    : NaN;
  const applied = Number.isFinite(base) && [...offsets.values()].every((delta) => base + delta > 0);
  const results = common.map((r) => {
    const id = r.anchor.id;
    const trips = Math.max(1, r.anchor.roundTrips ?? 1);
    const times = runs.map((run) => run.get(id)! / trips);
    const jitterMs = scatter(times);
    const delta = offsets.get(id);
    if (!applied || delta === undefined) return { ...r, jitterMs };
    const pairedRttMs = base + delta;
    const noise = deltas.find((d) => d.id === id)?.jitterMs ?? 0;
    return { ...r, pairedRttMs, jitterMs: Math.max(jitterMs, noise) };
  });
  return { results, deltas, applied };
}

// Two points more than 200 km apart cannot both be within 100 km of one position.
export const WIDE_SPREAD_KM = 200;
