import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EARTH_RADIUS_KM, FIBRE_KM_PER_MS, haversineKm } from '../geo';
import type { LatLon, PingResult } from '../types';
import { REALISTIC_RUNS } from './testFixtures';
import {
  ANCHORS,
  CITIES,
  estimate,
  logLikelihood,
  mulberry32,
  resolveTrueLocation,
  runSimulation,
  setNetwork,
  setPeople,
  decodePeople,
  simulateRtt,
  toPingResult,
  tuning,
  vpnVerdict,
} from './index';
import networkFile from '../../public/data/network.json';
import peopleFile from '../../public/data/people.json';
import { createNetwork, type NetworkFile } from '../network';
import { LIVE_ANCHORS } from '../anchors';
import { simParams } from './params';

const defaults = { ...simParams };

function city(name: string) {
  const c = CITIES.find((x) => x.name === name);
  if (!c) throw new Error(`no city ${name}`);
  return c;
}

function measure(trueLoc: LatLon, seed = 1, anchors = ANCHORS): PingResult[] {
  const rng = mulberry32(seed);
  return anchors.map((a) => toPingResult(a, simulateRtt(a, trueLoc, rng)));
}

beforeEach(() => {
  Object.assign(simParams, defaults);
});

const defaultTuning = { ...tuning };

afterEach(() => {
  vi.useRealTimers();
  setNetwork(null);
  setPeople(null);
  Object.assign(tuning, defaultTuning);
});

describe('with the cable and land network', () => {
  const net = createNetwork(networkFile as unknown as NetworkFile);

  it('still locates the realistic multi-region runs', () => {
    setNetwork(net);
    for (const run of REALISTIC_RUNS) {
      expect(haversineKm(estimate(run.results).center, run.truth), run.name).toBeLessThan(350);
    }
  });

  it('only nudges towards land: someone at sea is still found at sea', () => {
    setNetwork(net);
    // a ship (or a satellite terminal) in the middle of the North Atlantic
    const ship = { lat: 45, lon: -35 };
    expect(net.isLand(ship.lat, ship.lon)).toBe(false);
    const est = estimate(measure(ship));
    expect(net.isLand(est.center.lat, est.center.lon)).toBe(false);
    expect(haversineKm(est.center, ship)).toBeLessThan(900);
  });

  it('with the map of where people live, still locates the realistic runs and still finds a ship at sea', () => {
    setNetwork(net);
    setPeople(decodePeople(peopleFile));
    const errors = REALISTIC_RUNS.map((run) => haversineKm(estimate(run.results).center, run.truth));
    console.log('realistic runs with the population hint, km off:', errors.map(Math.round).join(', '));
    for (let i = 0; i < errors.length; i++) expect(errors[i], REALISTIC_RUNS[i].name).toBeLessThan(350);
    const ship = { lat: 45, lon: -35 };
    const est = estimate(measure(ship));
    expect(net.isLand(est.center.lat, est.center.lon)).toBe(false);
    expect(haversineKm(est.center, ship)).toBeLessThan(900);
  });

  it('reduces error on cable-routed pings from anchor-sparse coastal cities and keeps peakLogL exact', () => {
    setNetwork(net);
    setPeople(decodePeople(peopleFile));
    const msPerKm = 2 / FIBRE_KM_PER_MS;
    const sparse = ['Lagos', 'Accra', 'Dakar'];
    const makeCablePings = (name: string) => {
      const c = city(name);
      const rts = net.routesFrom(c, LIVE_ANCHORS);
      const rng = mulberry32(42);
      const pings = LIVE_ANCHORS.map((a, i) => {
        const gc = haversineKm(c, a);
        const r = rts[i];
        const baseKm = r ? r.km : gc * 1.15;
        const effKm = baseKm + 0.12 * Math.min(baseKm, 2500);
        const stretch = 1.08 + rng() * 0.22;
        const jitter = Math.min(rng(), rng(), rng(), rng()) * 3;
        return toPingResult(a, +(12 + effKm * stretch * msPerKm + jitter).toFixed(1));
      });
      return { c, pings };
    };
    let sumOff = 0;
    let sumOn = 0;
    for (const name of sparse) {
      const { c, pings } = makeCablePings(name);
      tuning.cableRouting = 0;
      const eOff = estimate(pings);
      tuning.cableRouting = 1;
      const eOn = estimate(pings);
      sumOff += haversineKm(eOff.center, c);
      sumOn += haversineKm(eOn.center, c);
      expect(eOn.peakLogL).toBeGreaterThanOrEqual(logLikelihood(eOn.center, eOn.calibrated) - 1e-6);
    }
    expect(sumOn).toBeLessThan(sumOff * 0.6);
  });
});

describe('data', () => {
  it('has a sensible set of cities and anchors', () => {
    expect(CITIES.length).toBeGreaterThanOrEqual(550);
    expect(CITIES.length).toBeLessThanOrEqual(1000);
    expect(new Set(CITIES.map((c) => c.name)).size).toBe(CITIES.length);
    expect(ANCHORS.length).toBeGreaterThanOrEqual(38);
    expect(new Set(ANCHORS.map((a) => a.id)).size).toBe(ANCHORS.length);
    for (const p of [...CITIES, ...ANCHORS]) {
      expect(Math.abs(p.lat)).toBeLessThanOrEqual(90);
      expect(Math.abs(p.lon)).toBeLessThanOrEqual(180);
    }
    for (const a of ANCHORS) expect(a.id).toMatch(/^[a-z0-9]+$/);
    expect(CITIES.some((c) => c.name === 'Dallas')).toBe(true);
    expect(CITIES.some((c) => c.name === 'Amsterdam')).toBe(true);
  });

  it('resolves the true location, falling back to Dallas', () => {
    expect(resolveTrueLocation()).toEqual({ lat: city('Dallas').lat, lon: city('Dallas').lon });
    simParams.trueCity = 'Tokyo';
    expect(resolveTrueLocation().lon).toBeCloseTo(city('Tokyo').lon);
    simParams.trueCity = 'Nowhere';
    expect(resolveTrueLocation().lat).toBeCloseTo(city('Dallas').lat);
  });
});

describe('simulator', () => {
  it('never violates the physical bound, even with hostile settings', () => {
    const rng = mulberry32(42);
    const settings = [
      {},
      { lastMileMs: 0, jitterMs: 0, routeInflation: 1.05 },
      { lastMileMs: 0, jitterMs: 0, routeInflation: 0.5 },
      { lastMileMs: 40, jitterMs: 20, routeInflation: 3 },
    ];
    for (const s of settings) {
      Object.assign(simParams, defaults, s);
      for (let i = 0; i < 3000; i++) {
        const c = CITIES[Math.floor(rng() * CITIES.length)];
        const a = ANCHORS[Math.floor(rng() * ANCHORS.length)];
        const rtt = simulateRtt(a, c, rng);
        expect(rtt).toBeGreaterThan(0);
        expect((rtt / 2) * FIBRE_KM_PER_MS).toBeGreaterThanOrEqual(haversineKm(c, a));
      }
    }
  });

  it('keeps the true location feasible for every city', () => {
    for (const c of CITIES) {
      const results = measure(c, 7);
      for (const r of results) {
        expect(r.likelyKm).toBeGreaterThanOrEqual(0);
        expect(r.likelyKm).toBeLessThanOrEqual(r.maxKm);
        expect(r.maxKm).toBeLessThanOrEqual(Math.PI * EARTH_RADIUS_KM + 1e-6);
        expect(r.sigmaKm).toBeGreaterThan(0);
      }
      expect(logLikelihood(c, results)).toBeGreaterThan(-Infinity);
    }
  });
});

describe('estimate', () => {
  it('lands near the true city on every continent', () => {
    const names = ['Dallas', 'Amsterdam', 'Sao Paulo', 'Nairobi', 'Mumbai', 'Tokyo', 'Sydney', 'Lagos', 'Moscow', 'Lima', 'Honolulu', 'Perth'];
    const rows: string[] = [];
    for (const name of names) {
      const c = city(name);
      const results = measure(c, 1);
      const est = estimate(results);
      const err = haversineKm(est.center, c);
      rows.push(
        `${name.padEnd(10)} err ${err.toFixed(0).padStart(5)} km  radius ${est.radiusKm.toFixed(0).padStart(5)} km  nearest ${est.nearestCity.name} (${est.nearestCityKm.toFixed(0)} km)  feasible ${(est.feasibleAreaKm2 / 1e6).toFixed(2)} M km2`,
      );
      expect(logLikelihood(est.center, est.calibrated)).toBeCloseTo(est.peakLogL, 3);
      expect(est.radiusKm).toBeGreaterThan(0);
      expect(est.feasibleAreaKm2).toBeGreaterThan(0);
      expect(err, name).toBeLessThan(ERROR_LIMIT_KM);
    }
    console.log('\n' + rows.join('\n'));
  });

  it('reports the error distribution over all cities and several seeds', () => {
    const errs: number[] = [];
    const radii: number[] = [];
    let worst = { name: '', err: 0 };
    for (let i = 0; i < CITIES.length; i++) {
      const c = CITIES[i];
      const seeds = CITIES.length > 300 ? [(i % 3) + 1] : [1, 2, 3];
      for (const seed of seeds) {
        const est = estimate(measure(c, seed));
        const err = haversineKm(est.center, c);
        errs.push(err);
        radii.push(est.radiusKm);
        if (err > worst.err) worst = { name: c.name, err };
      }
    }
    errs.sort((a, b) => a - b);
    radii.sort((a, b) => a - b);
    const q = (xs: number[], p: number) => xs[Math.min(xs.length - 1, Math.floor(p * xs.length))];
    console.log(
      `\nall cities x3 seeds: err median ${q(errs, 0.5).toFixed(0)} km, p90 ${q(errs, 0.9).toFixed(0)} km, max ${worst.err.toFixed(0)} km (${worst.name}); ` +
        `radius median ${q(radii, 0.5).toFixed(0)} km, p10 ${q(radii, 0.1).toFixed(0)} km, p90 ${q(radii, 0.9).toFixed(0)} km`,
    );
    expect(q(errs, 0.5)).toBeLessThan(MEDIAN_LIMIT_KM);
  }, 30000);

  it('locates realistic measurements despite a large fixed connection delay', () => {
    // These runs carry 12 ms of last-mile delay plus random routing stretch and ~8% detour outliers.
    const errs: number[] = [];
    for (const run of REALISTIC_RUNS) {
      const est = estimate(run.results);
      errs.push(haversineKm(est.center, run.truth));
      expect(est.overheadMs, run.name).toBeGreaterThan(8);
      expect(logLikelihood(run.truth, run.results), run.name).toBeGreaterThan(-Infinity); // truth stays feasible
    }
    console.log('realistic runs, error km: ' + errs.map((e) => e.toFixed(0)).join(', '));
    for (let i = 0; i < errs.length; i++) expect(errs[i], REALISTIC_RUNS[i].name).toBeLessThan(350);
  });

  it('handles a single result', () => {
    const dallas = city('Dallas');
    const results = measure(dallas, 1, [ANCHORS.find((a) => a.id === 'fra')!]);
    const est = estimate(results);
    const r = results[0];
    // The peak is anywhere on the ring at likelyKm around the anchor.
    expect(Math.abs(haversineKm(est.center, r.anchor) - r.likelyKm)).toBeLessThan(25);
    expect(est.peakLogL).toBeGreaterThan(-0.01);
    expect(est.radiusKm).toBeGreaterThan(500);
    // Feasible region is the whole hard disc (spherical cap).
    const cap = 2 * Math.PI * EARTH_RADIUS_KM ** 2 * (1 - Math.cos(r.maxKm / EARTH_RADIUS_KM));
    expect(est.feasibleAreaKm2 / cap).toBeGreaterThan(0.95);
    expect(est.feasibleAreaKm2 / cap).toBeLessThan(1.05);
  });

  it('handles no results and contradictory results', () => {
    const none = estimate([]);
    expect(Number.isFinite(none.center.lat)).toBe(true);
    expect(none.nearestCity).toBeDefined();

    // Two tight discs on opposite sides of the planet: nothing is feasible.
    const a = ANCHORS.find((x) => x.id === 'dfw')!;
    const b = ANCHORS.find((x) => x.id === 'syd')!;
    const results = [toPingResult(a, 8), toPingResult(b, 8)];
    const est = estimate(results);
    expect(Number.isFinite(est.center.lat)).toBe(true);
    expect(Number.isFinite(est.center.lon)).toBe(true);
    expect(Number.isFinite(est.peakLogL)).toBe(true);
    expect(Number.isFinite(est.radiusKm)).toBe(true);
    expect(est.feasibleAreaKm2).toBe(0);
    expect(logLikelihood(est.center, results)).toBe(-Infinity);
    // Minimum total violation lies on the great circle between the two anchors.
    const detour = haversineKm(est.center, a) + haversineKm(est.center, b) - haversineKm(a, b);
    expect(detour).toBeLessThan(50);
  });

  it('finds a feasible pocket smaller than a coarse grid cell', () => {
    simParams.lastMileMs = 0;
    simParams.jitterMs = 0;
    const tokyo = city('Tokyo');
    const results = measure(tokyo, 3);
    const est = estimate(results);
    expect(logLikelihood(est.center, results)).toBeGreaterThan(-Infinity);
    expect(haversineKm(est.center, tokyo)).toBeLessThan(120);
    expect(est.feasibleAreaKm2).toBeGreaterThan(0);
    expect(est.feasibleAreaKm2).toBeLessThan(Math.PI * 120 ** 2);
  });

  it('runs within the time budget for 40 results', () => {
    const results = measure(city('Dallas'), 1);
    expect(results.length).toBe(ANCHORS.length);
    for (let i = 0; i < 5; i++) estimate(results); // warm up
    const times: number[] = [];
    for (const name of ['Dallas', 'Tokyo', 'Nairobi', 'Sydney', 'Amsterdam']) {
      const rs = measure(city(name), 2);
      const t0 = performance.now();
      estimate(rs);
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    console.log(`\nestimate() with ${results.length} results: median ${times[2].toFixed(1)} ms, max ${times[4].toFixed(1)} ms`);
    const isCi = Boolean((globalThis as { process?: { env?: { CI?: string } } }).process?.env?.CI);
    expect(times[2]).toBeLessThan(isCi ? 150 : 60);
  });

  it('does not mutate caller-owned PingResult inputs', () => {
    const results = measure(city('Dallas'), 1);
    const snapshot = results.map((r) => ({ likelyKm: r.likelyKm, sigmaKm: r.sigmaKm }));
    const est = estimate(results);
    expect(est.calibrated.length).toBe(results.length);
    for (let i = 0; i < results.length; i++) {
      expect(results[i].likelyKm).toBe(snapshot[i].likelyKm);
      expect(results[i].sigmaKm).toBe(snapshot[i].sigmaKm);
    }
  });

  it('keeps peakLogL >= logLikelihood(center, calibrated) when network and people priors are active', () => {
    setNetwork(createNetwork(networkFile as unknown as NetworkFile));
    setPeople(decodePeople(peopleFile));
    for (const run of REALISTIC_RUNS) {
      const est = estimate(run.results);
      expect(est.peakLogL, run.name).toBeGreaterThanOrEqual(logLikelihood(est.center, est.calibrated) - 1e-6);
    }
  });

  it('guards non-finite and negative RTTs in toPingResult and reports MAX_SURFACE_KM for empty estimate', () => {
    const a = ANCHORS[0];
    for (const bad of [NaN, Infinity, -Infinity, -10]) {
      const r = toPingResult(a, bad);
      expect(Number.isFinite(r.maxKm)).toBe(true);
      expect(Number.isFinite(r.likelyKm)).toBe(true);
      expect(Number.isFinite(r.sigmaKm)).toBe(true);
      expect(r.rttMs).toBe(0);
    }
    const empty = estimate([]);
    expect(empty.radiusKm).toBeCloseTo(Math.PI * EARTH_RADIUS_KM, 3);
  });

  it('still calibrates overheadMs on a feasible pocket smaller than a coarse cell', () => {
    simParams.lastMileMs = 0;
    simParams.jitterMs = 0;
    const est = estimate(measure(city('Tokyo'), 3));
    expect(est.overheadMs).toBeDefined();
    expect(Number.isFinite(est.overheadMs)).toBe(true);
  });

  it('prunes a single mislocated speed-of-light outlier when remaining consensus is feasible', () => {
    simParams.lastMileMs = 0;
    simParams.jitterMs = 0;
    const blr = { lat: 12.97, lon: 77.59 };
    const ring: PingResult[] = Array.from({ length: 20 }, (_, i) => {
      const angle = (i / 20) * Math.PI * 2;
      const anchor = {
        id: `in-${i}`,
        city: `Near ${i}`,
        country: 'India',
        lat: blr.lat + Math.sin(angle) * 2.5,
        lon: blr.lon + Math.cos(angle) * 2.5,
        uncertaintyKm: 30,
      };
      return toPingResult(anchor, simulateRtt(anchor, blr, mulberry32(i + 1)));
    });
    // Fake a mislocated mirror claiming Lucknow (1,582 km away) replying in 4 ms.
    const bad = toPingResult(
      { id: 'bad-lucknow', city: 'Lucknow', country: 'India', lat: 26.85, lon: 80.94, uncertaintyKm: 30 },
      4,
    );
    const est = estimate([...ring, bad]);
    expect(haversineKm(est.center, blr)).toBeLessThan(200);
  });
});

describe('vpnVerdict', () => {
  it('rules out Amsterdam for a visitor in Dallas, but not Dallas itself', () => {
    const results = measure(city('Dallas'), 1);
    const lie = vpnVerdict(results);
    expect(lie.claim.name).toBe('Amsterdam');
    expect(lie.ruledOut).toBe(true);
    expect(lie.excessKm).toBeGreaterThan(1000);

    simParams.vpnClaimCity = 'Dallas';
    const truth = vpnVerdict(results);
    expect(truth.claim.name).toBe('Dallas');
    expect(truth.ruledOut).toBe(false);
    expect(truth.excessKm).toBe(0);
  });

  it('never rules out the true city', () => {
    for (const c of CITIES) {
      simParams.vpnClaimCity = c.name;
      expect(vpnVerdict(measure(c, 5)).ruledOut, c.name).toBe(false);
    }
  });
});

describe('accuracy upgrades', () => {
  it('labels an estimate in the Faroes with the local city', () => {
    const faroes = { id: 'test-fo', city: 'Test', country: 'Test', lat: 62, lon: -6.8 };
    const result = estimate([toPingResult(faroes, 0.2)]);
    expect(result.nearestCity.name).toBe('Tórshavn');
    expect(result.nearestCityKm).toBeLessThan(25);
  });

  // Below and above the eight-anchor threshold for anycast pruning.
  it.each([6, ANCHORS.length])('keeps a guessed trip count soft alongside %i other probes', (count) => {
    simParams.lastMileMs = 30;
    const origin = city('Chicago');
    const remote = { id: 'test-remote', city: 'Tokyo', country: 'Japan', lat: 35.68, lon: 139.69, roundTrips: 3 };
    // A reused connection can take fewer trips than assumed. Dividing by three
    // would imply a faster-than-fibre path even before the local delay.
    const probe = toPingResult(remote, 240, false);
    const est = estimate([...measure(origin, 3, ANCHORS.slice(0, count)), probe]);
    expect(est.overheadMs).toBeGreaterThan(20);
    expect(haversineKm(est.center, origin)).toBeLessThan(350);
    expect(est.calibrated.some((r) => r.anchor.id === remote.id)).toBe(true);
  });

  it('resists a group of reused connections with overstated trip counts', () => {
    simParams.lastMileMs = 30;
    const origin = city('Chicago');
    const reused = new Set(['dub', 'lhr', 'cdg', 'fra', 'zrh', 'mxp', 'mad']);
    const results = measure(origin, 3).map((r) =>
      reused.has(r.anchor.id) ? toPingResult({ ...r.anchor, roundTrips: 3 }, r.rttMs, false) : r,
    );
    const est = estimate(results);
    expect(est.overheadMs).toBeGreaterThan(20);
    expect(haversineKm(est.center, origin)).toBeLessThan(350);
  });

  it('prunes an overlapping fast/anycast outlier that pulls the fit away from consensus', () => {
    const chicago = REALISTIC_RUNS[0];
    const poisoned = chicago.results.map((r) =>
      r.anchor.id === 'aws-eu-west-2' ? toPingResult(r.anchor, 65) : r,
    );
    const est = estimate(poisoned);
    expect(haversineKm(est.center, chicago.truth)).toBeLessThan(100);
    expect(est.calibrated.some((r) => r.anchor.id === 'aws-eu-west-2')).toBe(false);
  });

  it('preserves optional tao flag on toPingResult without adding it when omitted', () => {
    const a = ANCHORS[0];
    expect(toPingResult(a, 15, true).tao).toBe(true);
    expect(toPingResult(a, 15, false).tao).toBe(false);
    expect('tao' in toPingResult(a, 15)).toBe(false);
  });

  it('does not falsely prune a legitimate direct long-haul fiber link (NYC -> London)', () => {
    const nyc = city('New York');
    const rng = mulberry32(7);
    const pings = ANCHORS.map((a) => {
      if (a.id === 'lhr') return toPingResult(a, 66.8);
      const d = haversineKm(nyc, a);
      const inf = 1.45 + rng() * 0.25;
      return toPingResult(a, 10 + (2 * d * inf) / FIBRE_KM_PER_MS + rng() * 2);
    });
    const est = estimate(pings);
    expect(est.calibrated.some((r) => r.anchor.id === 'lhr')).toBe(true);
    expect(haversineKm(est.center, nyc)).toBeLessThan(350);
  });

  it('breaks Pruner 1 ties by soft residual cost instead of letting a tight outlier hijack consensus', () => {
    const dal = city('Dallas');
    const slc = { lat: 40.76, lon: -111.89 };
    const ring: PingResult[] = Array.from({ length: 12 }, (_, i) => {
      const ang = (i / 12) * Math.PI * 2;
      const a = { id: `far-${i}`, city: `F${i}`, country: 'US', lat: dal.lat + Math.sin(ang) * 18, lon: dal.lon + Math.cos(ang) * 20, uncertaintyKm: 80 };
      return toPingResult(a, simulateRtt(a, dal, mulberry32(i + 10)));
    });
    const validLocal = toPingResult({ id: 'dal-ok', city: 'Dallas', country: 'US', lat: dal.lat, lon: dal.lon, uncertaintyKm: 50 }, 10);
    const badSlc = toPingResult({ id: 'slc-bad', city: 'SLC', country: 'US', lat: slc.lat, lon: slc.lon, uncertaintyKm: 20 }, 2);
    const est = estimate([...ring, validLocal, badSlc]);
    expect(haversineKm(est.center, dal)).toBeLessThan(350);
  });

  it('locates a high-overhead (50 ms) connection accurately', () => {
    simParams.lastMileMs = 50;
    const chicago = city('Chicago');
    const est = estimate(measure(chicago, 3));
    expect(haversineKm(est.center, chicago)).toBeLessThan(400);
    expect(est.overheadMs).toBeGreaterThan(35);
  });
});

describe('runSimulation', () => {
  it('delivers pings one interval apart, then finishes', () => {
    vi.useFakeTimers();
    simParams.anchorCount = 6;
    const pings: PingResult[] = [];
    const lengths: number[] = [];
    let done: PingResult[] | null = null;
    const arrays = new Set<PingResult[]>();
    runSimulation({
      trueLoc: resolveTrueLocation(),
      anchors: ANCHORS,
      onPing(result, all, interim) {
        pings.push(result);
        lengths.push(all.length);
        arrays.add(all);
        expect(all[all.length - 1]).toBe(result);
        expect(Number.isFinite(interim.center.lat)).toBe(true);
      },
      onDone(all) {
        done = all;
      },
    });
    expect(pings.length).toBe(0);
    vi.advanceTimersByTime(220 * 3 + 10);
    expect(pings.length).toBe(3);
    expect(done).toBeNull();
    vi.advanceTimersByTime(220 * 10);
    expect(lengths).toEqual([1, 2, 3, 4, 5, 6]);
    expect(arrays.size).toBe(6);
    expect(done).not.toBeNull();
    expect(done!.length).toBe(6);
    expect(new Set(pings.map((p) => p.anchor.id)).size).toBe(6);
  });

  it('is repeatable for a seed and stops on cancel', () => {
    vi.useFakeTimers();
    const collect = (cancelAfter?: number) => {
      const ids: string[] = [];
      let finished = false;
      const run = runSimulation({
        trueLoc: resolveTrueLocation(),
        anchors: ANCHORS,
        onPing(result) {
          ids.push(`${result.anchor.id}:${result.rttMs.toFixed(3)}`);
          if (cancelAfter !== undefined && ids.length === cancelAfter) run.cancel();
        },
        onDone() {
          finished = true;
        },
      });
      vi.advanceTimersByTime(220 * 100);
      return { ids, finished };
    };
    const a = collect();
    const b = collect();
    expect(a.ids.length).toBe(ANCHORS.length);
    expect(a.finished).toBe(true);
    expect(b.ids).toEqual(a.ids);
    // Shuffled, not in declaration order.
    expect(a.ids.map((s) => s.split(':')[0])).not.toEqual(ANCHORS.map((x) => x.id));

    const c = collect(4);
    expect(c.ids.length).toBe(4);
    expect(c.finished).toBe(false);

    simParams.seed = 99;
    expect(collect().ids).not.toEqual(a.ids);
  });

  it('widens calibrated sigmaKm and radiusKm when coarseMs timer quantization is present', () => {
    const dallas = city('Dallas');
    const base = measure(dallas, 1);
    const coarse = base.map((r) => toPingResult(r.anchor, r.rttMs, false, 25));
    const estBase = estimate(base);
    const estCoarse = estimate(coarse);
    expect(estCoarse.calibrated.length).toBe(estBase.calibrated.length);
    const meanSigma = (rs: typeof estBase.calibrated) => rs.reduce((s, r) => s + r.sigmaKm, 0) / rs.length;
    expect(meanSigma(estCoarse.calibrated)).toBeGreaterThan(meanSigma(estBase.calibrated));
    expect(estCoarse.radiusKm).toBeGreaterThan(estBase.radiusKm);
    expect(logLikelihood(dallas, estCoarse.calibrated)).toBeGreaterThan(-Infinity);
  });
});

// Set from what the model honestly achieves (see the logged table), with headroom.
const ERROR_LIMIT_KM = 2000; // observed 307 to 1591 km over the 12 cities
const MEDIAN_LIMIT_KM = 800; // observed median 542 km over all cities x 3 seeds
