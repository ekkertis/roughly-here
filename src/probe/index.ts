// Live measurement: times real HTTP requests from this browser to each anchor.
import type { Anchor, Estimate, PingResult, SimulationRun } from '../types';
import { estimate, toPingResult } from '../estimator';
import { haversineKm } from '../geo';
import { sampleUrl } from './sampleUrl';
import { NEAR_ROUNDS, pickNear, pickRegional, pickSpread, SAME_PLACE_KM, SCOUTS, SEED_MIN_FOR_NEAR_ONLY } from './plan';
import { measurePairs, type MobileTargets, type PairReading } from './mobile';

const SAMPLES = 4;
/** Baseline adaptive windows above running minRtt so mobile/Starlink/VPN users still sample nearby hosts. */
const NEAR_MS = 80;
const NEAR_EXTRA_SAMPLES = 3;
const FAR_MS = 180;
const CONCURRENCY = 6;
/** Second round: the nearest servers set the answer, so they are timed again, one at a time. */
const REFINE_SERVERS = 8;
const REFINE_SAMPLES = 4;
const REFINE_CONCURRENCY = 1;
const TIMEOUT_MS = 6000;
const ESTIMATE_GAP_MS = 120;
const BURST_MIN_SAMPLES = 4;
const BURST_MAX_SAMPLES = 8;

export interface LiveOptions {
  anchors: Anchor[];
  /** Try a local endpoint alone when the nearby plan selects its same-metro fallback. */
  preferred?: { anchor: Anchor; fallbackId: string };
  /** Optional diagnostic hosts timed after refinement. */
  checks?: Anchor[];
  /** For the longer comparison, isolate the first check and bound the rest. */
  parallelChecks?: boolean;
  mobile?: MobileTargets;
  onPairing?(): void;
  /** Optional prior run results to accumulate onto (keeps fastest RTT per anchor). */
  seed?: PingResult[];
  /** Ask every server, not only the planned ones. For checking accuracy (?all), not for visitors. */
  askAll?: boolean;
  onPing(result: PingResult, all: PingResult[], interim: Estimate, runDone?: number): void;
  /** An anchor did not answer (offline, blocked by an extension, timed out). */
  onFail(anchor: Anchor): void;
  /** Every server has answered once; the nearest ones are about to be timed again. */
  onRefine?(): void;
  /** Emitted when the probe moves into a new measurement phase. */
  onStage?(stage: 'scouts' | 'nearby' | 'refine'): void;
  /** Emitted when quantized wall-clock timing (e.g. Firefox RFP) is detected. */
  onCoarseTimer?(quantumMs: number): void;
  /** A server came out quicker on a re-ping or second round. `all` holds its new figures. */
  onUpdate?(result: PingResult, all: PingResult[], interim: Estimate, runDone?: number): void;
  /** A seeded server answered no faster than before; reports progress for the current run. */
  onProgress?(runDone: number): void;
  onDone(all: PingResult[], estimate: Estimate | null, pairs?: PairReading[]): void;
}

function withTimeout(parent: AbortSignal, ms: number): { signal: AbortSignal; done(): void } {
  const ctl = new AbortController();
  if (parent.aborted) {
    ctl.abort(parent.reason);
    return { signal: ctl.signal, done() {} };
  }
  const onAbort = () => ctl.abort(parent.reason);
  parent.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => ctl.abort(), ms);
  return {
    signal: ctl.signal,
    done() {
      clearTimeout(timer);
      parent.removeEventListener('abort', onAbort);
    },
  };
}

interface TimedSample {
  rttMs: number;
  tao: boolean;
}

interface WorkerTimer {
  timeOnce(url: string, parentSignal: AbortSignal, timeoutMs?: number): Promise<TimedSample>;
  terminate(): void;
}

function createWorkerTimer(): WorkerTimer | null {
  if (typeof Worker === 'undefined') return null;
  try {
    const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    let nextId = 1;
    let dead = false;
    const pending = new Map<
      number,
      {
        url: string;
        timeoutMs: number;
        parentSignal: AbortSignal;
        resolve(s: TimedSample): void;
        reject(err: Error): void;
        cleanup(): void;
      }
    >();
    const killWorker = () => {
      if (dead) return;
      dead = true;
      try {
        worker.terminate();
      } catch {
        // ignore
      }
    };
    const fallbackAll = () => {
      if (dead) return;
      killWorker();
      const stranded = [...pending.values()];
      pending.clear();
      for (const p of stranded) {
        p.cleanup();
        if (p.parentSignal.aborted) {
          p.reject(new Error('Probe aborted'));
          continue;
        }
        // Transparently retry stranded probes on the main thread if module Worker fails asynchronously.
        timeOnce(p.url, p.parentSignal, p.timeoutMs).then(p.resolve, p.reject);
      }
    };
    worker.addEventListener('message', (ev: MessageEvent<{ id: number; rttMs?: number; tao?: boolean; error?: boolean }>) => {
      const msg = ev.data;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      entry.cleanup();
      if (msg.error) entry.reject(new Error('Probe failed'));
      else entry.resolve({ rttMs: msg.rttMs ?? NaN, tao: Boolean(msg.tao) });
    });
    worker.addEventListener('error', fallbackAll);
    worker.addEventListener('messageerror', fallbackAll);
    return {
      timeOnce(url, parentSignal, timeoutMs = TIMEOUT_MS) {
        if (parentSignal.aborted) return Promise.reject(new Error('Probe aborted'));
        if (dead) return timeOnce(url, parentSignal, timeoutMs);
        const id = nextId++;
        return new Promise<TimedSample>((resolve, reject) => {
          const onAbort = () => {
            const entry = pending.get(id);
            if (!entry) return;
            pending.delete(id);
            entry.cleanup();
            if (!dead) worker.postMessage({ type: 'abort', id });
            reject(new Error('Probe aborted'));
          };
          parentSignal.addEventListener('abort', onAbort, { once: true });
          const cleanup = () => parentSignal.removeEventListener('abort', onAbort);
          pending.set(id, { url, timeoutMs, parentSignal, resolve, reject, cleanup });
          worker.postMessage({ type: 'probe', id, url, timeoutMs });
        });
      },
      terminate() {
        if (dead) return;
        try {
          worker.postMessage({ type: 'abortAll' });
        } catch {
          // ignore
        }
        killWorker();
        for (const p of pending.values()) {
          p.cleanup();
          p.reject(new Error('Probe worker terminated'));
        }
        pending.clear();
      },
    };
  } catch {
    return null;
  }
}

/** One timed request. Returns round-trip ms and whether exact Timing-Allow-Origin timing was used. */
async function timeOnce(url: string, parentSignal: AbortSignal, timeoutMs = TIMEOUT_MS): Promise<TimedSample> {
  const full = sampleUrl(url);
  const { signal, done } = withTimeout(parentSignal, timeoutMs);
  try {
    const t0 = performance.now();
    // no-cors: we never read the reply, we only need to know when it arrived.
    // HEAD, not GET: avoids ORB/CORB body teardowns that force reconnects on cross-origin responses.
    await fetch(full, {
      method: 'HEAD',
      mode: 'no-cors',
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal,
    });
    const wall = performance.now() - t0;
    // A reused URL can return a Resource Timing entry for an earlier sample.
    const entry = full === url ? undefined : performance.getEntriesByName(full).pop() as PerformanceResourceTiming | undefined;
    if (entry && entry.requestStart > 0 && entry.responseStart > entry.requestStart) {
      return { rttMs: entry.responseStart - entry.requestStart, tao: true };
    }
    // Coarse browser timers (e.g. Firefox RFP 100 ms quantization) can round fast RTTs to 0;
    // treat non-positive deltas as invalid so they cannot collapse hard speed-of-light bounds.
    return { rttMs: wall > 0 ? wall : NaN, tao: false };
  } finally {
    done();
  }
}

/** Back-to-back burst averaging reduces coarse-timer quantization error when single deltas read 0 ms. */
async function burstAverage(
  url: string,
  parentSignal: AbortSignal,
  cancelled: () => boolean,
  timer: (url: string, signal: AbortSignal, timeoutMs?: number) => Promise<TimedSample>,
): Promise<{ avgMs: number; dt: number }> {
  const t0 = performance.now();
  let ok = 0;
  for (let i = 0; i < BURST_MAX_SAMPLES && !cancelled(); i++) {
    try {
      await timer(url, parentSignal, TIMEOUT_MS);
      ok++;
    } catch {
      break;
    }
    if (ok >= BURST_MIN_SAMPLES && performance.now() - t0 > 0) break;
  }
  const dt = performance.now() - t0;
  return { avgMs: ok > 0 && dt > 0 ? dt / ok : NaN, dt: dt > 0 ? dt : 0 };
}

function isMultipleOf(v: number, step: number): boolean {
  const rem = Math.abs(v - Math.round(v / step) * step);
  return rem <= 0.05;
}

function inferQuantum(deltas: number[], burstDt: number, sawZero: boolean): number {
  if (sawZero) {
    let ref = burstDt;
    for (const d of deltas) {
      if (d > 0 && (ref <= 0 || d < ref)) ref = d;
    }
    if (ref <= 0) return 20;
    if (ref >= 80) return 100;
    if (ref >= 15) return 20;
    return 10;
  }
  if (deltas.length < 6) return 0;
  if (deltas.every((d) => isMultipleOf(d, 100))) return 100;
  if (deltas.every((d) => isMultipleOf(d, 20))) return 20;
  if (deltas.every((d) => isMultipleOf(d, 10))) return 10;
  return 0;
}

interface ProbeOutcome extends TimedSample {
  sawZeroWall: boolean;
  rawWallDeltas: number[];
  burstDt: number;
}

async function probe(
  anchor: Anchor,
  parentSignal: AbortSignal,
  cancelled: () => boolean,
  timer: (url: string, signal: AbortSignal, timeoutMs?: number) => Promise<TimedSample>,
  getThresholds: () => { nearMs: number; farMs: number },
): Promise<ProbeOutcome> {
  const url = anchor.url!;
  await timer(url, parentSignal); // warm-up: DNS, TCP and TLS setup, not counted
  let best = Infinity;
  let bestTao = false;
  let sawZeroWall = false;
  let burstDt = 0;
  const rawWallDeltas: number[] = [];
  const { nearMs, farMs } = getThresholds();
  for (let i = 0; i < SAMPLES && !cancelled(); i++) {
    let sample: TimedSample;
    try {
      sample = await timer(url, parentSignal);
    } catch {
      if (cancelled()) break;
      continue;
    }
    if (Number.isFinite(sample.rttMs) && sample.rttMs > 0) {
      if (!sample.tao) rawWallDeltas.push(sample.rttMs);
      if (sample.rttMs < best) {
        best = sample.rttMs;
        bestTao = sample.tao;
      }
    } else if (!sample.tao) {
      sawZeroWall = true;
    }
    // a server this slow is far away and only rules out the far side of the world: two samples will do
    if (i === 1 && Number.isFinite(best) && best > farMs) break;
  }
  if (sawZeroWall && !bestTao && !cancelled()) {
    const burst = await burstAverage(url, parentSignal, cancelled, timer);
    burstDt = burst.dt;
    if (Number.isFinite(burst.avgMs) && burst.avgMs > 0 && (!Number.isFinite(best) || burst.avgMs < best)) {
      best = burst.avgMs;
      bestTao = false;
    }
  }
  if (best < nearMs) {
    // the fastest of many samples is the one least disturbed by queueing along the way
    for (let i = 0; i < NEAR_EXTRA_SAMPLES && !cancelled(); i++) {
      try {
        const sample = await timer(url, parentSignal);
        if (Number.isFinite(sample.rttMs) && sample.rttMs > 0) {
          if (!sample.tao) rawWallDeltas.push(sample.rttMs);
          if (sample.rttMs < best) {
            best = sample.rttMs;
            bestTao = sample.tao;
          }
        } else if (!sample.tao) {
          sawZeroWall = true;
        }
      } catch {
        if (cancelled()) break;
        continue;
      }
    }
  }
  if (!Number.isFinite(best)) throw new Error('Zero/invalid RTT');
  return { rttMs: best, tao: bestTao, sawZeroWall, rawWallDeltas, burstDt };
}

export function runLive(opts: LiveOptions): SimulationRun {
  let cancelled = false;
  const runCtl = new AbortController();
  const isCancelled = () => cancelled;
  // servers not yet asked; most of them never will be (see plan.ts)
  let remaining = opts.anchors.filter((a) => a.url);
  // Track succeeded anchors separately so blocked/failed endpoints never consume PER_PLACE city quota.
  const succeeded: Anchor[] = [];
  let queue: Anchor[] = [];

  // Deduplicate opts.seed by anchor.id keeping the lowest positive finite RTT.
  const all: PingResult[] = [];
  const byId = new Map<string, number>();
  if (opts.seed) {
    for (const s of opts.seed) {
      const idx = byId.get(s.anchor.id);
      if (idx === undefined) {
        byId.set(s.anchor.id, all.length);
        all.push({ ...s });
      } else if (Number.isFinite(s.rttMs) && s.rttMs > 0 && (!(all[idx].rttMs > 0) || s.rttMs < all[idx].rttMs)) {
        all[idx] = { ...s };
      }
    }
  }

  let minRtt = Infinity;
  for (const r of all) if (Number.isFinite(r.rttMs) && r.rttMs > 0 && r.rttMs < minRtt) minRtt = r.rttMs;
  const getThresholds = () => {
    if (!Number.isFinite(minRtt)) return { nearMs: NEAR_MS, farMs: FAR_MS };
    return { nearMs: Math.max(NEAR_MS, minRtt + 50), farMs: Math.max(FAR_MS, minRtt + 150) };
  };

  let last: Estimate | null = all.length > 0 ? estimate(all) : null;
  const nearOnly = Boolean(opts.seed && all.length >= SEED_MIN_FOR_NEAR_ONLY && last && !opts.askAll);
  let runDone = 0;
  let lastEstAt = 0;
  let estDirty = false;
  const rawWallSamples: number[] = [];
  let detectedCoarseMs = 0;
  const coarseNoiseFloor = () => (detectedCoarseMs > 0 ? Math.max(12, detectedCoarseMs * 0.25) : undefined);

  const noteWallTiming = (deltas: number[], burstDt: number, sawZero: boolean) => {
    for (const d of deltas) rawWallSamples.push(d);
    const quantum = inferQuantum(rawWallSamples, burstDt, sawZero);
    if (quantum > detectedCoarseMs) {
      detectedCoarseMs = quantum;
      const floor = coarseNoiseFloor();
      for (let i = 0; i < all.length; i++) {
        if (all[i].tao === false) {
          all[i] = toPingResult(all[i].anchor, all[i].rttMs, false, floor);
        }
      }
      estDirty = true;
      opts.onCoarseTimer?.(quantum);
    }
  };

  const workerTimer = createWorkerTimer();
  if (!workerTimer) {
    performance.clearResourceTimings?.();
    performance.setResourceTimingBufferSize?.(
      Math.max(500, remaining.length * (SAMPLES + NEAR_EXTRA_SAMPLES + 1) * 2 + REFINE_SERVERS * REFINE_SAMPLES * 2),
    );
  }
  const sampleTimer = workerTimer
    ? (url: string, signal: AbortSignal, timeoutMs?: number) => workerTimer.timeOnce(url, signal, timeoutMs)
    : timeOnce;

  const recompute = () => {
    last = estimate(all);
    lastEstAt = performance.now();
    estDirty = false;
    return last;
  };

  const worker = async () => {
    while (queue.length && !cancelled) {
      const anchor = queue.shift()!;
      let sample: ProbeOutcome;
      const budget = opts.parallelChecks && opts.checks?.includes(anchor)
        ? withTimeout(runCtl.signal, 5000)
        : undefined;
      try {
        const signal = budget?.signal ?? runCtl.signal;
        sample = await probe(anchor, signal, budget ? () => signal.aborted : isCancelled, sampleTimer, getThresholds);
      } catch {
        // A preferred host still has its fallback to try in the same slot.
        if (!cancelled && anchor !== opts.preferred?.anchor) opts.onFail(anchor);
        continue;
      } finally {
        budget?.done();
      }
      if (cancelled || !Number.isFinite(sample.rttMs) || sample.rttMs <= 0) continue;
      if (sample.rawWallDeltas.length > 0 || sample.sawZeroWall) {
        noteWallTiming(sample.rawWallDeltas, sample.burstDt, sample.sawZeroWall);
      }
      runDone++;
      if (sample.rttMs < minRtt) minRtt = sample.rttMs;
      succeeded.push(anchor);
      const result = toPingResult(anchor, sample.rttMs, sample.tao, sample.tao ? undefined : coarseNoiseFloor());
      const existingIdx = byId.get(anchor.id);
      if (existingIdx === undefined) {
        byId.set(anchor.id, all.length);
        all.push(result);
        const now = performance.now();
        if (!last || all.length <= 6 || now - lastEstAt >= ESTIMATE_GAP_MS) {
          recompute();
        } else {
          estDirty = true;
        }
        opts.onPing(result, all.slice(), last!, runDone);
      } else if (sample.rttMs < all[existingIdx].rttMs) {
        all[existingIdx] = result;
        const now = performance.now();
        if (!last || all.length <= 6 || now - lastEstAt >= ESTIMATE_GAP_MS) {
          recompute();
        } else {
          estDirty = true;
        }
        opts.onUpdate?.(result, all.slice(), last!, runDone);
      } else {
        opts.onProgress?.(runDone);
      }
    }
  };

  /** Times the nearest servers again. The first round ran six at once, which itself adds delay. */
  const refine = async () => {
    // Prefer estimator-calibrated results so pruned anycast/403 outliers cannot steal refine slots.
    const pool = (last?.calibrated.length ? last.calibrated : all).filter((r) => Boolean(r.anchor.url));
    const byRtt = [...pool].sort((a, b) => a.rttMs - b.rttMs);
    const nearest: PingResult[] = [];
    const seen = new Set<string>();
    const addCandidate = (r: PingResult, checkPlace: boolean) => {
      if (nearest.length >= REFINE_SERVERS || seen.has(r.anchor.id)) return;
      if (checkPlace && nearest.some((p) => haversineKm(p.anchor, r.anchor) < SAME_PLACE_KM)) return;
      seen.add(r.anchor.id);
      nearest.push(r);
    };
    for (const r of byRtt) {
      if (nearest.length >= Math.min(4, REFINE_SERVERS)) break;
      addCandidate(r, true);
    }
    if (last && nearest.length < REFINE_SERVERS) {
      const byDist = [...pool].sort((a, b) => haversineKm(a.anchor, last!.center) - haversineKm(b.anchor, last!.center));
      for (const r of byDist) addCandidate(r, true);
    }
    for (const r of byRtt) addCandidate(r, false);
    if (nearest.length === 0 || cancelled) return;
    opts.onStage?.('refine');
    opts.onRefine?.();
    const again = async () => {
      while (nearest.length && !cancelled) {
        const was = nearest.shift()!;
        const url = was.anchor.url;
        if (!url) continue;
        let best = was.rttMs;
        let bestTao = was.tao;
        const refineTimeout = Math.min(TIMEOUT_MS, Math.max(1500, Math.round(was.rttMs * 6)));
        try {
          for (let i = 0; i < REFINE_SAMPLES && !cancelled; i++) {
            const sample = await sampleTimer(url, runCtl.signal, refineTimeout);
            if (Number.isFinite(sample.rttMs) && sample.rttMs > 0 && sample.rttMs < best) {
              best = sample.rttMs;
              bestTao = sample.tao;
            }
          }
        } catch {
          // keep whatever was learnt before it failed
        }
        if (cancelled || !(best < was.rttMs)) continue;
        const result = toPingResult(was.anchor, best, bestTao, bestTao ? undefined : coarseNoiseFloor());
        const idx = byId.get(was.anchor.id) ?? all.indexOf(was);
        if (idx >= 0) all[idx] = result;
        recompute();
        opts.onUpdate?.(result, all.slice(), last!);
      }
    };
    await Promise.all(Array.from({ length: REFINE_CONCURRENCY }, again));
  };

  /** Asks one batch of servers, a few at a time (and never one server twice at once). */
  const ask = async (batch: Anchor[], concurrency = CONCURRENCY) => {
    remaining = remaining.filter((a) => !batch.includes(a));
    queue = batch;
    await Promise.all(Array.from({ length: Math.min(batch.length, concurrency) }, worker));
    if (!cancelled && estDirty && all.length > 0) recompute();
  };
  const askNearby = async (n: number) => {
    if (!last) return;
    const batch = pickNear(remaining, succeeded, last.center, n, last.calibrated);
    const pref = opts.preferred;
    const fallback = pref && batch.find((a) => a.id === pref.fallbackId);
    if (!pref || !fallback) return ask(batch);

    // Time the preferred host without parallel traffic and keep the same
    // number of successful measurements in this metro, even on a retry.
    await ask(batch.filter((a) => a !== fallback));
    if (cancelled) return;
    remaining = remaining.filter((a) => a !== fallback);
    await ask([pref.anchor]);
    if (!cancelled && !succeeded.includes(pref.anchor)) await ask([fallback]);
  };

  const rounds = async () => {
    const own = remaining.filter((a) => a.kind === 'own');
    if (nearOnly) {
      if (own.length > 0 || (NEAR_ROUNDS.length > 0 && remaining.length > 0)) {
        opts.onStage?.('nearby');
      }
      if (own.length > 0) await ask(own);
      for (const n of NEAR_ROUNDS) {
        if (cancelled || !last || remaining.length === 0) break;
        await askNearby(n);
      }
      return;
    }
    opts.onStage?.('scouts');
    await ask([...own, ...pickSpread(remaining.filter((a) => a.kind !== 'own'), SCOUTS)]);
    if (opts.askAll) return void (await ask(remaining.slice()));
    if (!cancelled && last) await ask(pickRegional(remaining, last.center));
    if (NEAR_ROUNDS.length > 0 && !cancelled && last && remaining.length > 0) {
      opts.onStage?.('nearby');
    }
    for (const n of NEAR_ROUNDS) {
      if (cancelled || !last || remaining.length === 0) break;
      await askNearby(n);
    }
  };

  rounds()
    .then(refine)
    .then(async () => {
      const checks = opts.checks ?? [];
      for (const check of opts.parallelChecks ? checks.slice(0, 1) : checks) {
        if (cancelled || !last) break;
        if (check.url && !byId.has(check.id)) await ask([check]);
      }
      if (opts.parallelChecks && !cancelled && last) {
        await ask(checks.slice(1).filter((a) => a.url && !byId.has(a.id)), 3);
      }
    })
    .then(async () => {
      if (cancelled) return;
      if (estDirty && all.length > 0) recompute();
      let pairs: PairReading[] | undefined;
      if (opts.mobile && byId.has(opts.mobile.reference.id) && !detectedCoarseMs) {
        opts.onPairing?.();
        const budget = withTimeout(runCtl.signal, 6500);
        try {
          pairs = await measurePairs(opts.mobile, sampleTimer, budget.signal);
        } finally {
          budget.done();
        }
      }
      if (cancelled) return;
      console.info(
        `[roughly-here] ${all.length} of ${opts.anchors.length + (opts.checks?.length ?? 0)} servers asked; fastest:`,
        [...all].sort((a, b) => a.rttMs - b.rttMs).slice(0, 5).map((r) => `${r.anchor.city} ${r.rttMs.toFixed(1)}ms`).join(', '),
      );
      opts.onDone(all.slice(), last, pairs);
    })
    .catch((err) => {
      if (cancelled) return;
      cancelled = true;
      runCtl.abort();
      console.error('[roughly-here] live run failed', err);
      opts.onDone(all.slice(), last);
    })
    .finally(() => {
      workerTimer?.terminate();
    });
  return {
    cancel() {
      cancelled = true;
      runCtl.abort();
      workerTimer?.terminate();
    },
  };
}
