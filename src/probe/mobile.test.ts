import { describe, expect, it } from 'vitest';
import { livePlan } from '../anchors';
import { ANCHORS, CITIES, estimate, mulberry32, simulateRtt, toPingResult } from '../estimator';
import { medianOfThree } from './merge';
import { measurePairs, mobileFit, type PairReading } from './mobile';

const plan = livePlan(new URLSearchParams('debug&world&4g'));
const targets = plan.mobile!;
const { reference, peers } = targets;
const hosts = [reference, ...peers];

describe('mobile timing sequence', () => {
  it('reserves four fixed hosts exactly once, only on explicit opt-in', () => {
    for (const params of ['', '4g', 'debug&4g', 'world&4g', 'debug&world&median',
      'debug&world&4g&all', 'debug&world&4g&sim=Tokyo']) {
      expect(livePlan(new URLSearchParams(params)).mobile).toBeUndefined();
    }
    expect(hosts.map((a) => a.id)).toEqual(['siminn-rek', 'aws-eu-west-1', 'vultr-man-uk', 'vultr-ams-nl']);
    for (const a of hosts) {
      expect([...plan.anchors, ...plan.checks].filter((x) => x.id === a.id)).toHaveLength(1);
      expect(plan.checks).toContain(a);
      expect(a.url).toMatch(/^https:\/\//);
      expect(a.roundTrips ?? 1).toBe(1);
    }
  });

  it('warms up first, rotates the peers and cancels linear delay drift', async () => {
    const times = new Map(hosts.map((h, i) => [h.url, 40 + i * 10]));
    let calls = 0, active = 0, peak = 0;
    const pairs = await measurePairs(targets, async (url) => {
      const lag = ++calls;
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      return { rttMs: times.get(url)! + lag + (lag <= 4 ? 400 : 0), tao: false };
    }, new AbortController().signal);
    expect(calls).toBe(23);
    expect(peak).toBe(1);
    expect(pairs.map((p) => p.id)).toEqual([0, 1, 2, 1, 2, 0, 2, 0, 1].map((i) => peers[i].id));
    expect(pairs.map((p) => p.peerMs - (p.beforeMs + p.afterMs) / 2)).toEqual([10, 20, 30, 20, 30, 10, 30, 10, 20]);
  });

  it('drops both brackets around a failed reference, bad times and mixed clocks', async () => {
    let calls = 0;
    const pairs = await measurePairs(targets, async () => {
      if (++calls === 7) throw Error('timeout');
      return { rttMs: calls === 10 ? NaN : 35, tao: calls === 12 };
    }, new AbortController().signal);
    expect(pairs).toHaveLength(5);
    expect(pairs[0].id).toBe(peers[2].id);
  });

  it('cancels an incomplete bracket and sends no further requests', async () => {
    const abort = new AbortController();
    let calls = 0;
    const pairs = await measurePairs(targets, async () => {
      if (++calls === 6) abort.abort();
      return { rttMs: 30, tao: false };
    }, abort.signal);
    expect(calls).toBe(6);
    expect(pairs).toEqual([]);
  });
});

function pass(deltas: number[][], lag = 0) {
  const results = hosts.map((h, i) => toPingResult(h, [40, 35, 50, 60][i] + lag, false));
  const pairs: PairReading[] = deltas.flatMap((values, i) => values.map((d) => ({
    id: peers[i].id, beforeMs: 39, peerMs: 40 + d, afterMs: 41,
  })));
  return { results, pairs };
}

describe('mobile fit', () => {
  it('keeps signed differences, rejects a spike and preserves the median and hard bounds', () => {
    const a = pass([[-8, -8, 300], [11, 11], [20, 20]], -5);
    const b = pass([[-8, -8], [11, 11], [20, 20]]);
    const c = pass([[-8, -8], [11, 11], [20, 20]], 5);
    const median = medianOfThree(a.results, b.results, c.results);
    const fit = mobileFit(targets, median, [a, b, c]);
    expect(fit.applied).toBe(true);
    expect(fit.deltas[0]).toMatchObject({ deltaMs: -8, count: 7, jitterMs: 0 });
    const [ref, first] = fit.results;
    expect(first.pairedRttMs! - ref.pairedRttMs!).toBeCloseTo(-8);
    expect(first.jitterMs).toBeCloseTo(5 * 1.4826);
    expect(fit.results.map((r) => [r.rttMs, r.maxKm])).toEqual(median.map((r) => [r.rttMs, r.maxKm]));
    expect(median.every((r) => r.pairedRttMs === undefined && r.jitterMs === undefined)).toBe(true);
  });

  it('shrinks a noisy delta toward the ordinary difference', () => {
    const a = pass([[0, 20, 40], [10, 10], [20, 20]]);
    const fit = mobileFit(targets, a.results, [a, a, a]);
    const diff = fit.results[1].pairedRttMs! - fit.results[0].pairedRttMs!;
    expect(fit.deltas[0].deltaMs).toBe(20);
    expect(diff).toBeGreaterThan(-5);
    expect(diff).toBeLessThan(-4);
  });

  it('requires a common reference and two peers with repeatable coverage', () => {
    const a = pass([[2, 2], [3, 3], [4, 4]]);
    const b = pass([[2, 2], [3]]);
    const c = pass([], 5);
    const fit = mobileFit(targets, a.results, [a, b, c]);
    expect(fit.applied).toBe(false);
    expect(fit.deltas.map((d) => d.deltaMs)).toEqual([2, null, null]);
    expect(fit.results.every((r) => r.pairedRttMs === undefined)).toBe(true);
    expect(mobileFit(targets, a.results.slice(1), [a, a, a]).applied).toBe(false);
    const bad = pass([[-38, -38], [150, 150], [200, 200]]);
    expect(mobileFit(targets, bad.results, [bad, bad, bad]).applied).toBe(false);
  });

  it('increases the fitted uncertainty of an unstable server', () => {
    const rng = mulberry32(11);
    const results = ANCHORS.map((a) => toPingResult(a, simulateRtt(a, CITIES[0], rng), false));
    const best = results.slice().sort((a, b) => a.rttMs - b.rttMs)[0];
    const sigma = (jitterMs: number) => estimate(results.map((r) => r === best ? { ...r, jitterMs } : r))
      .calibrated.find((r) => r.anchor.id === best.anchor.id)!.sigmaKm;
    expect(sigma(100)).toBeGreaterThan(sigma(0));
  });
});
