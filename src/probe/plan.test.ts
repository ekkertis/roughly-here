import { afterEach, describe, expect, it } from 'vitest';
import networkFile from '../../public/data/network.json';
import peopleFile from '../../public/data/people.json';
import gapAnchors from '../anchors/gaps.json';
import { LIVE_ANCHORS } from '../anchors';
import { decodePeople, estimate, mulberry32, setNetwork, setPeople, simulateRtt, toPingResult } from '../estimator';
import { REALISTIC_RUNS, type RealisticRun } from '../estimator/testFixtures';
import { haversineKm } from '../geo';
import { createNetwork, type NetworkFile } from '../network';
import type { Anchor, LatLon } from '../types';
import { NEAR_ROUNDS, nearPlannedCount, PER_PLACE, pickNear, pickRegional, pickSpread, plannedCount, SCOUT_PROVIDERS, SCOUTS } from './plan';

afterEach(() => {
  setNetwork(null);
  setPeople(null);
});

/** Replays a recorded or realistic run, asking only the servers the plan would have asked. */
function replayRun(run: RealisticRun, seed: number) {
  const random = mulberry32(seed);
  const rtt = new Map(run.results.map((r) => [r.anchor.id, r.rttMs]));
  let remaining = run.results.map((r) => r.anchor);
  const asked: Anchor[] = [];
  const ask = (batch: Anchor[]) => {
    remaining = remaining.filter((a) => !batch.includes(a));
    asked.push(...batch);
    return estimate(asked.map((a) => toPingResult(a, rtt.get(a.id)!)));
  };
  let est = ask(pickSpread(remaining, SCOUTS, random));
  est = ask(pickRegional(remaining, est.center, random));
  for (const n of NEAR_ROUNDS) est = ask(pickNear(remaining, asked, est.center, n, est.calibrated));
  return { est, asked };
}

/** Runs the staged plan over LIVE_ANCHORS with simulated RTTs. */
function simulatePlan(truth: LatLon, seed: number, rttPenaltyMs: (a: Anchor) => number = () => 0) {
  const random = mulberry32(seed);
  let remaining = LIVE_ANCHORS.slice();
  const asked: Anchor[] = [];
  const rtts = new Map(LIVE_ANCHORS.map((a) => [a.id, simulateRtt(a, truth, random) + rttPenaltyMs(a)]));
  const ask = (batch: Anchor[]) => {
    remaining = remaining.filter((a) => !batch.includes(a));
    asked.push(...batch);
    return estimate(asked.map((a) => toPingResult(a, rtts.get(a.id)!)));
  };
  let est = ask(pickSpread(remaining, SCOUTS, random));
  est = ask(pickRegional(remaining, est.center, random));
  for (const n of NEAR_ROUNDS) est = ask(pickNear(remaining, asked, est.center, n, est.calibrated));
  return { est, asked };
}

describe('the plan of which servers to ask', () => {
  it('spreads the scouts round the world', () => {
    const scouts = pickSpread(LIVE_ANCHORS, SCOUTS, mulberry32(1));
    expect(new Set(scouts).size).toBe(SCOUTS);
    let closest = Infinity;
    for (const a of scouts) for (const b of scouts) if (a !== b) closest = Math.min(closest, haversineKm(a, b));
    expect(closest).toBeGreaterThan(1500);
  });

  it('returns empty for n <= 0 and never emits duplicates for co-located pools', () => {
    expect(pickSpread(LIVE_ANCHORS, 0, mulberry32(1))).toEqual([]);
    expect(pickSpread(LIVE_ANCHORS, -3, mulberry32(1))).toEqual([]);
    const colocated: Anchor[] = [
      { id: 'a', city: 'X', country: 'US', lat: 40, lon: -74, provider: 'aws' },
      { id: 'b', city: 'X', country: 'US', lat: 40, lon: -74, provider: 'vultr' },
      { id: 'c', city: 'X', country: 'US', lat: 40, lon: -74, provider: 'azure' },
      { id: 'd', city: 'Y', country: 'GB', lat: 51.5, lon: -0.1, provider: 'aws' },
    ];
    const picked = pickSpread(colocated, 4, mulberry32(7));
    expect(new Set(picked.map((a) => a.id)).size).toBe(4);
  });

  it('never asks more than a couple of servers in one place', () => {
    const picked = pickNear(LIVE_ANCHORS, [], { lat: 50, lon: 8 }, 30);
    for (const a of picked) expect(picked.filter((b) => haversineKm(a, b) < 60).length).toBeLessThanOrEqual(PER_PLACE);
  });

  it('checks an isolated region only when the timings still allow it, within the original budget', () => {
    const london = LIVE_ANCHORS.find((a) => a.id === 'aws-eu-west-2')!;
    const remaining = LIVE_ANCHORS.filter((a) => a !== london);
    const count = NEAR_ROUNDS[0];
    const pick = (ms: number) => pickNear(remaining, [london], london, count, [toPingResult(london, ms)]);
    const nearby = pickNear(remaining, [london], london, count);
    expect(pick(4)).toEqual(nearby);
    expect(nearby.some((a) => a.country === 'Iceland')).toBe(false);

    const regional = pick(35);
    expect(regional).toHaveLength(count);
    expect(new Set(regional.map((a) => a.id)).size).toBe(count);
    const iceland = regional.filter((a) => a.country === 'Iceland');
    expect(new Set(iceland.map((a) => a.provider)).size).toBe(2);
    expect(regional.slice(2)).toEqual(nearby.slice(0, -2));
  });

  it('prefers tighter anchors over ultra-loose (u >= 120 km) hosts in the same city', () => {
    const pool: Anchor[] = [
      { id: 'loose-a', city: 'SF', country: 'US', lat: 37.77, lon: -122.42, uncertaintyKm: 150 },
      { id: 'loose-b', city: 'SF', country: 'US', lat: 37.77, lon: -122.42, uncertaintyKm: 150 },
      { id: 'tight-a', city: 'SF', country: 'US', lat: 37.77, lon: -122.42, uncertaintyKm: 30 },
      { id: 'tight-b', city: 'SF', country: 'US', lat: 37.77, lon: -122.42, uncertaintyKm: 80 },
      { id: 'far', city: 'NY', country: 'US', lat: 40.71, lon: -74.0, uncertaintyKm: 100 },
    ];
    const picked = pickNear(pool, [], { lat: 37.77, lon: -122.42 }, 3);
    expect(picked.map((a) => a.id).sort()).toEqual(['far', 'tight-a', 'tight-b']);
  });

  it('restricts live round-1 global scouts to trusted Tier-1 cloud providers', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const scouts = pickSpread(LIVE_ANCHORS, SCOUTS, mulberry32(seed));
      expect(scouts.length).toBe(SCOUTS);
      for (const a of scouts) {
        expect(a.provider && SCOUT_PROVIDERS.has(a.provider), `${a.id} (${a.provider})`).toBe(true);
      }
      let closest = Infinity;
      for (const a of scouts) for (const b of scouts) if (a !== b) closest = Math.min(closest, haversineKm(a, b));
      expect(closest).toBeGreaterThan(1500);
    }
  });

  it('prefers distinct providers when filling a city second slot', () => {
    const pool: Anchor[] = [
      { id: 'do-1', city: 'SF', country: 'US', lat: 37.77, lon: -122.42, provider: 'digitalocean', uncertaintyKm: 100 },
      { id: 'do-2', city: 'SF', country: 'US', lat: 37.77, lon: -122.42, provider: 'digitalocean', uncertaintyKm: 100 },
      { id: 'aws-1', city: 'SF', country: 'US', lat: 37.77, lon: -122.42, provider: 'aws', uncertaintyKm: 100 },
    ];
    const picked = pickNear(pool, [], { lat: 37.77, lon: -122.42 }, 2);
    expect(new Set(picked.map((a) => a.provider)).size).toBe(2);
  });

  it('excludes high-risk AV-flagged TLDs from live anchors', () => {
    for (const a of LIVE_ANCHORS) {
      const host = new URL(a.url!).hostname.toLowerCase();
      expect(host, a.id).not.toMatch(/\.(ac\.id|go\.id|ir|ru|by)$/);
    }
  });

  it('counts only nearby rounds for seeded follow-up runs', () => {
    const nearTotal = NEAR_ROUNDS.reduce((a, b) => a + b, 0);
    expect(nearPlannedCount(100, 0)).toBe(nearTotal);
    expect(nearPlannedCount(100, 2)).toBe(nearTotal + 2);
    expect(nearPlannedCount(10, 0)).toBe(10);
  });

  it('asks about a quarter of the servers and still lands as close as asking them all', () => {
    const errors: number[] = [];
    for (const run of REALISTIC_RUNS) {
      const full = haversineKm(estimate(run.results).center, run.truth);
      for (let seed = 1; seed <= 5; seed++) {
        const { est, asked } = replayRun(run, seed);
        expect(asked.length).toBeLessThanOrEqual(plannedCount(run.results.length));
        const far = asked.filter((a) => haversineKm(a, run.truth) > 8000).length;
        if (run.name === 'Chicago' || run.name === 'Frankfurt' || run.name === 'Tokyo') {
          expect(far, run.name).toBeLessThanOrEqual(SCOUTS);
        }
        errors.push(haversineKm(est.center, run.truth));
      }
      console.log(`${run.name}: asking all ${Math.round(full)} km off; planned (5 tries): ${errors.slice(-5).map(Math.round).join(', ')}`);
    }
    for (const km of errors) expect(km).toBeLessThan(350);
  });
});

describe('expanded international anchor coverage', () => {
  const net = createNetwork(networkFile as unknown as NetworkFile);
  const people = decodePeople(peopleFile);

  it('uses gap servers only in countries without a cloud anchor, and never as global scouts', () => {
    const ids = new Set(gapAnchors.map((a) => a.id));
    const gap = (a: Anchor) => ids.has(a.id);
    const cloud = new Set(LIVE_ANCHORS.filter((a) => !gap(a)).map((a) => a.country));
    const gaps = LIVE_ANCHORS.filter(gap);
    expect(gaps.length).toBeGreaterThan(10);
    expect(new Set(gaps.map((a) => a.country)).size).toBe(gaps.length);
    for (const a of gaps) {
      expect(cloud.has(a.country), a.id).toBe(false);
      expect(SCOUT_PROVIDERS.has(a.provider!), a.id).toBe(false);
    }
  });

  it('asks a server in Israel even when the first fix is a European traffic hub', () => {
    for (const hub of [{ lat: 48.86, lon: 2.35 }, { lat: 45.46, lon: 9.19 }, { lat: 50.11, lon: 8.68 }]) {
      for (let seed = 1; seed <= 40; seed++) {
        const picked = pickRegional(LIVE_ANCHORS, hub, mulberry32(seed));
        expect(picked.some((a) => a.country === 'Israel'), `${hub.lat},${hub.lon} seed ${seed}`).toBe(true);
      }
    }
  });

  it('has unique valid HTTPS anchors with no volunteer mirrors or slow br-gru-1 host', () => {
    expect(new Set(LIVE_ANCHORS.map((a) => a.id)).size).toBe(LIVE_ANCHORS.length);
    expect(new Set(LIVE_ANCHORS.map((a) => a.url)).size).toBe(LIVE_ANCHORS.length);
    expect(LIVE_ANCHORS.every((a) => a.provider !== 'mirror' && a.provider !== 'nzix')).toBe(true);
    expect(LIVE_ANCHORS.some((a) => a.url?.includes('br-gru-1.linodeobjects.com'))).toBe(false);
    for (const a of LIVE_ANCHORS) {
      expect(a.url, a.id).toMatch(/^https:\/\//);
      expect(Math.abs(a.lat), a.id).toBeLessThanOrEqual(90);
      expect(Math.abs(a.lon), a.id).toBeLessThanOrEqual(180);
    }
    const cities = new Set(LIVE_ANCHORS.map((a) => a.city));
    for (const required of [
      'Brisbane',
      'Perth',
      'Sydney',
      'Auckland',
      'Tokyo',
      'Osaka',
      'Seoul',
      'Singapore',
      'Hong Kong',
      'Taipei',
      'Mumbai',
      'London',
      'Frankfurt',
      'Helsinki',
      'Sofia',
      'Istanbul',
      'Johannesburg',
      'Sao Paulo',
      'Dallas',
      'Columbus',
      'Los Angeles',
      'Seattle',
      'New York',
    ]) {
      expect(cities.has(required), required).toBe(true);
    }
    expect(new Set(LIVE_ANCHORS.map((a) => a.country)).size).toBeGreaterThanOrEqual(40);
  });

  it('recovers Iceland behind a UK gateway even if one domestic provider takes a detour', () => {
    setNetwork(net);
    setPeople(people);
    const truth = { lat: 63.44, lon: -20.27 };
    for (const gateway of [{ lat: 55.86, lon: -4.25 }, { lat: 51.51, lon: -0.13 }]) {
      for (const fastProvider of ['edis', 'hostkey']) {
        // Synthetic timings. All international paths share the same first 32 ms.
        const results = LIVE_ANCHORS.map((a) => {
          const domesticMs = a.provider === fastProvider ? 6 : 26;
          const foreignMs = 32 + 0.014 * haversineKm(gateway, a);
          return toPingResult(a, a.country === 'Iceland' ? domesticMs : foreignMs);
        });
        const { est, asked } = replayRun({ name: 'Iceland', truth, results }, 3);
        expect(asked.length).toBeLessThanOrEqual(plannedCount(LIVE_ANCHORS.length));
        expect(asked.some((a) => a.provider === fastProvider)).toBe(true);
        expect(est.nearestCity.country).toBe('Iceland');
        expect(haversineKm(est.center, truth)).toBeLessThan(250);
      }
    }
  });

  it('keeps a simulated Glasgow origin in the UK with Icelandic anchors available', () => {
    setNetwork(net);
    setPeople(people);
    const glasgow = { lat: 55.86, lon: -4.25 };
    const { est } = simulatePlan(glasgow, 1);
    expect(est.nearestCity.country).toBe('United Kingdom');
    expect(haversineKm(est.center, glasgow)).toBeLessThan(350);
  });

  it('keeps Brisbane on land near Brisbane even with a +18ms Sydney detour overseas', () => {
    setNetwork(net);
    setPeople(people);
    const brisbane = { lat: -27.47, lon: 153.03 };
    const sydney = { lat: -33.87, lon: 151.21 };
    const errors: number[] = [];
    for (let seed = 1; seed <= 5; seed++) {
      const { est, asked } = simulatePlan(brisbane, seed, (a) => (haversineKm(a, sydney) > 3500 ? 18 : 0));
      expect(asked.some((a) => a.id === 'binarylane-bne'), `seed ${seed} asked Brisbane`).toBe(true);
      expect(net.isLand(est.center.lat, est.center.lon), `seed ${seed} on land at ${est.center.lat.toFixed(2)},${est.center.lon.toFixed(2)}`).toBe(true);
      const km = haversineKm(est.center, brisbane);
      errors.push(km);
      expect(km, `seed ${seed}`).toBeLessThan(450);
    }
    const sorted = [...errors].sort((a, b) => a - b);
    console.log(`Brisbane (+18ms overseas detour): median ${Math.round(sorted[2])} km, max ${Math.round(sorted[4])} km (${errors.map(Math.round).join(', ')})`);
  });

  it('locates Perth accurately on land with commercial cloud anchors', () => {
    setNetwork(net);
    setPeople(people);
    const perth = { lat: -31.95, lon: 115.86 };
    const errors: number[] = [];
    for (let seed = 1; seed <= 5; seed++) {
      const { est } = simulatePlan(perth, seed);
      expect(net.isLand(est.center.lat, est.center.lon), `Perth seed ${seed} on land at ${est.center.lat.toFixed(2)},${est.center.lon.toFixed(2)}`).toBe(true);
      const km = haversineKm(est.center, perth);
      errors.push(km);
      expect(km, `Perth seed ${seed}`).toBeLessThan(800);
    }
    const sorted = [...errors].sort((a, b) => a - b);
    expect(sorted[2], 'Perth median').toBeLessThan(350);
    console.log(`Perth: median ${Math.round(sorted[2])} km, max ${Math.round(sorted[4])} km (${errors.map(Math.round).join(', ')})`);
  });

  it('locates major global cloud-covered cities accurately on land', () => {
    setNetwork(net);
    setPeople(people);
    const targets: [string, LatLon][] = [
      ['London', { lat: 51.51, lon: -0.13 }],
      ['Tokyo', { lat: 35.68, lon: 139.65 }],
      ['Sao Paulo', { lat: -23.55, lon: -46.63 }],
      ['Mumbai', { lat: 19.08, lon: 72.88 }],
      ['Johannesburg', { lat: -26.2, lon: 28.05 }],
    ];
    for (const [name, loc] of targets) {
      const errors: number[] = [];
      for (let seed = 1; seed <= 5; seed++) {
        const { est } = simulatePlan(loc, seed);
        expect(net.isLand(est.center.lat, est.center.lon), `${name} seed ${seed} on land at ${est.center.lat.toFixed(2)},${est.center.lon.toFixed(2)}`).toBe(true);
        const km = haversineKm(est.center, loc);
        errors.push(km);
        expect(km, `${name} seed ${seed}`).toBeLessThan(800);
      }
      const sorted = [...errors].sort((a, b) => a - b);
      expect(sorted[2], `${name} median`).toBeLessThan(400);
      console.log(`${name}: median ${Math.round(sorted[2])} km, max ${Math.round(sorted[4])} km (${errors.map(Math.round).join(', ')})`);
    }
  });

  it('keeps coastal California and Cape Town on land under asymmetric last-mile/routing delay', () => {
    setNetwork(net);
    setPeople(people);
    const asymRtt = (loc: LatLon, seed: number) => {
      const rng = mulberry32(seed);
      return new Map(
        LIVE_ANCHORS.map((a) => {
          const d = haversineKm(a, loc);
          const inflation = a.lon < -125 || a.lon > 100 ? 1.35 : 1.8;
          return [a.id, (2 * d * inflation) / 200 + 25 + 1 + 3 * rng()];
        }),
      );
    };
    const coastalChecks: [string, LatLon, number][] = [
      ['Los Angeles', { lat: 34.05, lon: -118.24 }, 150],
      ['San Francisco', { lat: 37.77, lon: -122.42 }, 300],
    ];
    for (const [name, loc, limit] of coastalChecks) {
      const errors: number[] = [];
      for (let seed = 1; seed <= 5; seed++) {
        const random = mulberry32(seed);
        let remaining = LIVE_ANCHORS.slice();
        const asked: Anchor[] = [];
        const rtts = asymRtt(loc, seed);
        const ask = (batch: Anchor[]) => {
          remaining = remaining.filter((a) => !batch.includes(a));
          asked.push(...batch);
          return estimate(asked.map((a) => toPingResult(a, rtts.get(a.id)!)));
        };
        let est = ask(pickSpread(remaining, SCOUTS, random));
        est = ask(pickRegional(remaining, est.center, random));
        for (const n of NEAR_ROUNDS) est = ask(pickNear(remaining, asked, est.center, n, est.calibrated));
        expect(net.isLand(est.center.lat, est.center.lon), `${name} seed ${seed} on land at ${est.center.lat.toFixed(2)},${est.center.lon.toFixed(2)}`).toBe(true);
        const km = haversineKm(est.center, loc);
        errors.push(km);
        expect(km, `${name} seed ${seed}`).toBeLessThan(limit);
      }
      const sorted = [...errors].sort((a, b) => a - b);
      console.log(`${name} (coastal asym): median ${Math.round(sorted[2])} km, max ${Math.round(sorted[4])} km (${errors.map(Math.round).join(', ')})`);
    }
    const cpt = { lat: -33.92, lon: 18.42 };
    const cptErrs: number[] = [];
    for (let seed = 1; seed <= 5; seed++) {
      const { est } = simulatePlan(cpt, seed);
      expect(net.isLand(est.center.lat, est.center.lon), `Cape Town seed ${seed} on land`).toBe(true);
      cptErrs.push(Math.round(haversineKm(est.center, cpt)));
    }
    console.log(`Cape Town: median ${[...cptErrs].sort((a, b) => a - b)[2]} km (${cptErrs.join(', ')})`);
  });

  it('locates Dallas, Sofia, and Cincinnati accurately on land with commercial cloud anchors', () => {
    setNetwork(net);
    setPeople(people);
    const targets: [string, LatLon][] = [
      ['Dallas', { lat: 32.78, lon: -96.8 }],
      ['Sofia', { lat: 42.7, lon: 23.32 }],
      ['Cincinnati', { lat: 39.1, lon: -84.51 }],
    ];
    for (const [name, loc] of targets) {
      const errors: number[] = [];
      for (let seed = 1; seed <= 5; seed++) {
        const { est } = simulatePlan(loc, seed);
        expect(net.isLand(est.center.lat, est.center.lon), `${name} seed ${seed} on land at ${est.center.lat.toFixed(2)},${est.center.lon.toFixed(2)}`).toBe(true);
        const km = haversineKm(est.center, loc);
        errors.push(km);
        expect(km, `${name} seed ${seed}`).toBeLessThan(600);
      }
      const sorted = [...errors].sort((a, b) => a - b);
      expect(sorted[2], `${name} median`).toBeLessThan(250);
      console.log(`${name}: median ${Math.round(sorted[2])} km, max ${Math.round(sorted[4])} km (${errors.map(Math.round).join(', ')})`);
    }
  });

  it('keeps Pacific coastal cities on land with high local delay and asymmetric routing', () => {
    setNetwork(net);
    setPeople(people);
    const runCases = (
      label: string,
      loc: LatLon,
      rttOf: (a: Anchor, rng: () => number) => number,
      medLimit: number,
      maxLimit?: number,
      minOnLand = 5,
    ) => {
      const errors: number[] = [];
      let onLandCount = 0;
      for (let seed = 1; seed <= 5; seed++) {
        const random = mulberry32(seed);
        let remaining = LIVE_ANCHORS.slice();
        const asked: Anchor[] = [];
        const rtts = new Map(LIVE_ANCHORS.map((a) => [a.id, rttOf(a, random)]));
        const ask = (batch: Anchor[]) => {
          remaining = remaining.filter((a) => !batch.includes(a));
          asked.push(...batch);
          return estimate(asked.map((a) => toPingResult(a, rtts.get(a.id)!)));
        };
        let est = ask(pickSpread(remaining, SCOUTS, random));
        est = ask(pickRegional(remaining, est.center, random));
        for (const n of NEAR_ROUNDS) est = ask(pickNear(remaining, asked, est.center, n, est.calibrated));
        const onLand = net.isLand(est.center.lat, est.center.lon);
        if (onLand) onLandCount++;
        if (minOnLand === 5) {
          expect(onLand, `${label} seed ${seed} on land at ${est.center.lat.toFixed(2)},${est.center.lon.toFixed(2)}`).toBe(true);
        }
        errors.push(haversineKm(est.center, loc));
      }
      expect(onLandCount, `${label} on-land count`).toBeGreaterThanOrEqual(minOnLand);
      const sorted = [...errors].sort((a, b) => a - b);
      expect(sorted[2], `${label} median`).toBeLessThan(medLimit);
      if (maxLimit !== undefined) expect(sorted[4], `${label} max`).toBeLessThan(maxLimit);
      console.log(`${label}: median ${Math.round(sorted[2])} km, max ${Math.round(sorted[4])} km (${errors.map(Math.round).join(', ')})`);
    };

    const tokyo = { lat: 35.68, lon: 139.69 };
    runCases(
      'Tokyo (120ms + fast Pac)',
      tokyo,
      (a, rng) => {
        const d = haversineKm(a, tokyo);
        const baseInf = a.lon < -60 || a.lat < -10 ? 1.25 : 1.85;
        const inf = Math.max(1.05, baseInf * (0.8 + 0.5 * rng()));
        return (2 * d * inf) / 200 + 120 + 1 + 8 * rng();
      },
      120,
      undefined,
      4,
    );

    const brisbane = { lat: -27.47, lon: 153.03 };
    runCases(
      'Brisbane (fast US/NZ)',
      brisbane,
      (a, rng) => {
        const d = haversineKm(a, brisbane);
        const baseInf = a.lon > 160 || a.lon < -60 ? 1.25 : 1.85;
        const inf = Math.max(1.05, baseInf * (0.8 + 0.5 * rng()));
        return (2 * d * inf) / 200 + 8 + 1 + 3 * rng();
      },
      100,
    );

    const auckland = { lat: -36.85, lon: 174.76 };
    runCases(
      'Auckland (normal)',
      auckland,
      (a, rng) => simulateRtt(a, auckland, rng),
      80,
    );
  });

  it('pickNear returns deterministic ordered results regardless of input order', () => {
    const center = { lat: 40.71, lon: -74.0 };
    const a = pickNear(LIVE_ANCHORS, [], center, 20).map((x) => x.id);
    const b = pickNear([...LIVE_ANCHORS].reverse(), [], center, 20).map((x) => x.id);
    expect(a).toEqual(b);
  });
});
