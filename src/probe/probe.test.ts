import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Anchor, Estimate, PingResult } from '../types';
import { runLive } from './index';
import { livePlan, LIVE_ANCHORS } from '../anchors';
import { toPingResult } from '../estimator';

function makeAnchor(id: string, lat: number, lon: number, url: string): Anchor {
  return { id, city: id, country: 'Test', lat, lon, url, kind: 'public' };
}

function stubPerf() {
  const perf = performance as Performance & {
    clearResourceTimings?: () => void;
    setResourceTimingBufferSize?: (n: number) => void;
  };
  if (!perf.clearResourceTimings) perf.clearResourceTimings = () => {};
  if (!perf.setResourceTimingBufferSize) perf.setResourceTimingBufferSize = () => {};
  vi.spyOn(performance, 'getEntriesByName').mockReturnValue([]);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('runLive', () => {
  it('only enables the comparison on an explicit debug run with a fixed destination', () => {
    for (const query of ['', 'debug', 'is-test', 'is-regions', 'world', 'debug&world&sim', 'debug&is-test&sim=Tokyo', 'debug&is-regions&sim']) {
      const plan = livePlan(new URLSearchParams(query));
      expect(plan.checks).toEqual([]);
      expect(plan.comparison).toEqual([]);
    }
    const plan = livePlan(new URLSearchParams('debug&is-test=example.org'));
    expect(plan.preferred).toBeUndefined();
    const [check] = plan.comparison;
    expect(plan.checks).toEqual([check]);
    expect(check.url).toBe('https://speedtest.siminn.is/');
    expect(LIVE_ANCHORS.some((a) => a.id === check.id || a.url === check.url)).toBe(false);
    for (const query of ['debug&all', 'debug&is-test&all', 'debug&all&is-test&is-regions']) {
      const all = livePlan(new URLSearchParams(query));
      expect(all.preferred).toBeUndefined();
      expect([...all.anchors, ...all.checks].filter((a) => a.id === check.id)).toHaveLength(1);
    }
  });

  it('keeps the nine international checks distinct from the baseline and uses fixed destinations', () => {
    for (const query of ['debug&world=example.org', 'debug&all&world&is-regions']) {
      const plan = livePlan(new URLSearchParams(query));
      expect(plan.comparison.map((a) => a.city).sort()).toEqual([
        'Bergen', 'Buenos Aires', 'Halifax', 'Nuuk', 'Oslo', 'Rome', 'Santiago', 'Toronto', 'Tórshavn',
      ].sort());
      expect(plan.checks.filter((a) => !plan.comparison.includes(a)).map((a) => a.provider))
        .toEqual(['siminn', 'snerpa', 'austurljos']);
      const all = [...plan.anchors, ...plan.checks];
      expect(new Set(all.map((a) => a.id)).size).toBe(all.length);
      for (const a of plan.checks) {
        expect(a.url).toMatch(/^https:\/\//);
        expect(a.url).not.toContain('example.org');
        expect(plan.anchors.some((b) => b.url === a.url)).toBe(false);
      }
    }
  });

  it('keeps all four international 443 results when port 8080 is unavailable', async () => {
    stubPerf();
    const plan = livePlan(new URLSearchParams('debug&world'));
    const failures: string[] = [];
    const order: string[] = [];
    let pending = 0;
    let peak = 0;
    vi.spyOn(performance, 'getEntriesByName').mockImplementation(() =>
      [{ requestStart: 1, responseStart: 43 }] as unknown as PerformanceEntryList,
    );
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(input);
      order.push(url.hostname);
      peak = Math.max(peak, ++pending);
      await Promise.resolve();
      pending--;
      if (url.port === '8080') throw new TypeError('Offline');
      return new Response(null);
    }));
    const results = await new Promise<PingResult[]>((resolve) => {
      runLive({
        ...plan,
        anchors: [makeAnchor('base', 53, -6, 'https://base.example/')],
        onPing() {}, onFail(a) { failures.push(a.id); },
        onDone(all) { resolve(all); },
      });
    });
    expect(peak).toBe(3);
    expect(order.indexOf('speedtest.siminn.is')).toBeGreaterThan(order.lastIndexOf('base.example'));
    expect(order.lastIndexOf('speedtest.siminn.is')).toBeLessThan(order.findIndex((h) => h.endsWith('ooklaserver.net')));
    expect(failures).toHaveLength(7);
    expect(results.filter((r) => plan.comparison.includes(r.anchor)).map((r) => r.anchor.city).sort())
      .toEqual(['Oslo', 'Rome', 'Santiago', 'Toronto']);
  });

  it.each(['available', 'blocked', 'both blocked', 'not selected'])('shares one nearby slot with the ISP probe when %s', async (state) => {
    stubPerf();
    const plan = livePlan(new URLSearchParams());
    const pref = plan.preferred!;
    const fallback = plan.anchors.find((a) => a.id === pref.fallbackId)!;
    const other = plan.anchors.find((a) => a.id === 'hostkey-rek')!;
    const seed = ['aws-eu-west-1', 'vultr-lon-gb', 'vultr-man-uk', 'vultr-ams-nl']
      .map((id) => toPingResult(plan.anchors.find((a) => a.id === id)!, 60, false));
    const requests: string[] = [];
    const failed: string[] = [];
    vi.spyOn(performance, 'getEntriesByName').mockImplementation((url) =>
      [{ requestStart: 1, responseStart: url.startsWith(pref.anchor.url!) ? 26 : 52 }] as unknown as PerformanceEntryList,
    );
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const a = [pref.anchor, fallback, other].find((a) => String(input).startsWith(a.url!))!;
      requests.push(a.id);
      if (a === pref.anchor && state !== 'available') throw new TypeError('Offline');
      if (a === fallback && state === 'both blocked') throw new TypeError('Offline');
      return new Response(null);
    }));
    const results = await new Promise<PingResult[]>((resolve) => {
      runLive({
        ...plan,
        anchors: state === 'not selected' ? [other] : [fallback, other],
        seed,
        onPing() {},
        onFail(a) { failed.push(a.id); },
        onRefine() { requests.push('refine'); },
        onDone(all) { resolve(all); },
      });
    });
    const extra = state === 'available' ? [pref.anchor.id] : state === 'blocked' ? [fallback.id] : [];
    expect(results.slice(seed.length).map((r) => r.anchor.id)).toEqual([other.id, ...extra]);
    expect(failed).toEqual(state === 'both blocked' ? [fallback.id] : []);
    if (state === 'not selected') expect(requests).not.toContain(pref.anchor.id);
    else {
      const initial = requests.slice(0, requests.indexOf('refine'));
      expect(initial.indexOf(pref.anchor.id)).toBeGreaterThan(initial.lastIndexOf(other.id));
      if (state === 'available') expect(requests).not.toContain(fallback.id);
      else expect(initial.indexOf(fallback.id)).toBeGreaterThan(initial.lastIndexOf(pref.anchor.id));
    }
  });

  it.each([true, false])('times the comparison alone after refinement and handles availability=%s', async (available) => {
    stubPerf();
    const order: string[] = [];
    const failed: string[] = [];
    const base = makeAnchor('base', 53, -6, 'https://base.example/');
    const check = makeAnchor('check', 64, -22, 'https://check.example/');
    vi.spyOn(performance, 'getEntriesByName').mockImplementation((url) =>
      [{ requestStart: 10, responseStart: url.includes('check.example') ? 34 : 70 }] as unknown as PerformanceEntryList,
    );
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const isCheck = String(input).startsWith(check.url!);
      order.push(isCheck ? 'check' : 'base');
      if (isCheck && !available) throw new TypeError('Offline');
      return new Response(null);
    }));
    const results = await new Promise<PingResult[]>((resolve) => {
      runLive({
        anchors: [base],
        checks: [check],
        onPing() {},
        onFail(a) { failed.push(a.id); },
        onRefine() { order.push('refine'); },
        onDone(all) { resolve(all); },
      });
    });

    expect(order.indexOf('refine')).toBeGreaterThan(-1);
    expect(order.lastIndexOf('base')).toBeGreaterThan(order.indexOf('refine'));
    expect(order.indexOf('check')).toBeGreaterThan(order.lastIndexOf('base'));
    expect(failed).toEqual(available ? [] : ['check']);
    expect(results.map((r) => r.rttMs)).toEqual(available ? [60, 24] : [60]);
  });

  it.each([[], [0], [1], [0, 1]].map((blocked) => ({ blocked })))('isolates the regional probes with blocked indexes $blocked', async ({ blocked }) => {
    stubPerf();
    const plan = livePlan(new URLSearchParams('debug&is-regions=example.org'));
    const [siminn, west, east] = plan.checks;
    expect(plan.comparison).toEqual([west, east]);
    expect(plan.preferred).toBeUndefined();
    expect(plan.comparison.map((a) => a.url)).toEqual([
      'https://speed.snerpa.is.prod.hosts.ooklaserver.net:8080/hello',
      'https://speedtest.austurljos.is.prod.hosts.ooklaserver.net:8080/hello',
    ]);
    const base = makeAnchor('base', 53, -6, 'https://base.example/');
    const order: string[] = [];
    const failed: string[] = [];
    const samples: [string, RequestInit | undefined][] = [];
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(performance, 'getEntriesByName').mockImplementation(() =>
      [{ requestStart: 1, responseStart: 22 }] as unknown as PerformanceEntryList,
    );
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const a = [base, ...plan.checks].find((a) => url.startsWith(a.url!))!;
      order.push(a.id);
      if (a === west || a === east) {
        samples.push([url, init]);
        if (blocked.includes(plan.comparison.indexOf(a))) throw new TypeError('Offline');
        now += a === west ? 90 : 120;
      }
      return new Response(null);
    }));
    const results = await new Promise<PingResult[]>((resolve) => {
      runLive({
        anchors: [base], checks: plan.checks,
        onPing() {}, onFail(a) { failed.push(a.id); },
        onDone(all) { resolve(all); },
      });
    });
    expect(order.indexOf(west.id)).toBeGreaterThan(order.lastIndexOf(siminn.id));
    expect(order.indexOf(east.id)).toBeGreaterThan(order.lastIndexOf(west.id));
    for (const [url, init] of samples) {
      expect(new URL(url).search).toBe('');
      expect(init).toMatchObject({ method: 'HEAD', cache: 'no-store', credentials: 'omit' });
    }
    expect(failed).toEqual(blocked.map((i) => plan.comparison[i].id));
    expect(results.map((r) => r.rttMs)).toEqual([21, 21, ...[90, 120].filter((_, i) => !blocked.includes(i))]);
  });

  it('uses no-cors with browser-valid redirect mode, reports failures, runs stages, updates on faster refine, and finishes', async () => {
    stubPerf();
    const seenModes = new Set<RequestMode | undefined>();
    const seenRedirects = new Set<RequestRedirect | undefined>();
    const counts = new Map<string, number>();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        seenModes.add(init?.mode);
        seenRedirects.add(init?.redirect);
        const url = String(input);
        if (url.includes('fail.example')) throw new TypeError('network error');
        const key = url.split('?')[0];
        const n = (counts.get(key) ?? 0) + 1;
        counts.set(key, n);
        // Return 15 ms initially, then 2 ms during refine via Resource Timing.
        const rtt = key.includes('fast.example') && n > 8 ? 2 : 15;
        vi.mocked(performance.getEntriesByName).mockImplementation((name) =>
          name === url
            ? ([{ requestStart: 10, responseStart: 10 + rtt }] as unknown as PerformanceEntryList)
            : [],
        );
        return new Response(null, { status: 200 });
      }),
    );

    const stages: string[] = [];
    const failed: string[] = [];
    const updates: PingResult[] = [];
    let doneResult: { all: PingResult[]; est: Estimate | null } | null = null;

    await new Promise<void>((resolve) => {
      runLive({
        anchors: [
          makeAnchor('fast', 41.88, -87.63, 'https://fast.example/ping'),
          makeAnchor('fail', 51.5, -0.1, 'https://fail.example/ping'),
        ],
        onPing() {},
        onFail(a) {
          failed.push(a.id);
        },
        onStage(s) {
          stages.push(s);
        },
        onUpdate(r) {
          updates.push(r);
        },
        onDone(all, est) {
          doneResult = { all, est };
          resolve();
        },
      });
    });

    expect([...seenModes]).toEqual(['no-cors']);
    for (const r of seenRedirects) {
      expect(r === undefined || r === 'follow').toBe(true);
    }
    expect(failed).toEqual(['fail']);
    expect(stages).toContain('scouts');
    expect(stages).toContain('refine');
    expect(doneResult).not.toBeNull();
    expect(doneResult!.all.map((r) => r.anchor.id)).toEqual(['fast']);
    expect(doneResult!.est).not.toBeNull();
    expect(updates.length).toBe(1);
    expect(updates[0].rttMs).toBe(2);
  });

  it('aborts in-flight fetch signals when cancelled', async () => {
    stubPerf();
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((_input: string | URL, init?: RequestInit) => {
        const sig = init?.signal as AbortSignal;
        signals.push(sig);
        return new Promise<Response>((_resolve, reject) => {
          sig.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      }),
    );

    const onDone = vi.fn();
    const run = runLive({
      anchors: [makeAnchor('slow', 35.68, 139.69, 'https://slow.example/ping')],
      onPing() {},
      onFail() {},
      onDone,
    });

    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((s) => !s.aborted)).toBe(true);
    run.cancel();
    expect(signals.every((s) => s.aborted)).toBe(true);
    await Promise.resolve();
    expect(onDone).not.toHaveBeenCalled();
  });

  it('calls onDone instead of hanging when onPing throws', async () => {
    stubPerf();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onFail = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 200 })));

    const done = await new Promise<{ all: PingResult[]; est: Estimate | null }>((resolve) => {
      runLive({
        anchors: [makeAnchor('ok', 40.7, -74.0, 'https://ok.example/ping')],
        onPing() {
          throw new Error('boom');
        },
        onFail,
        onDone(all, est) {
          resolve({ all, est });
        },
      });
    });

    expect(onFail).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(done.all.length).toBe(1);
    expect(done.est).not.toBeNull();
  });

  it('keeps faster seeded RTTs, updates improved ones, adds new servers, and emits merged results', async () => {
    stubPerf();
    const timingByUrl = new Map<string, number>();
    vi.mocked(performance.getEntriesByName).mockImplementation((name) => {
      const rtt = timingByUrl.get(name);
      return rtt === undefined
        ? []
        : ([{ requestStart: 10, responseStart: 10 + rtt }] as unknown as PerformanceEntryList);
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        const rtt = url.includes('keep.example') ? 25 : url.includes('better.example') ? 8 : 18;
        timingByUrl.set(url, rtt);
        return new Response(null, { status: 200 });
      }),
    );

    const keepAnchor = makeAnchor('keep', 40.7, -74.0, 'https://keep.example/ping');
    const betterAnchor = makeAnchor('better', 41.8, -87.6, 'https://better.example/ping');
    const addedAnchor = makeAnchor('added', 34.0, -118.2, 'https://added.example/ping');
    const seed: PingResult[] = [
      { anchor: keepAnchor, rttMs: 10, maxKm: 1000, likelyKm: 500, sigmaKm: 200 },
      { anchor: betterAnchor, rttMs: 30, maxKm: 3000, likelyKm: 1500, sigmaKm: 300 },
    ];

    const pingIds: Array<[string, number | undefined]> = [];
    const updateIds: Array<[string, number, number | undefined]> = [];
    const progress: number[] = [];

    const done = await new Promise<{ all: PingResult[]; est: Estimate | null }>((resolve) => {
      runLive({
        anchors: [keepAnchor, betterAnchor, addedAnchor],
        seed,
        onPing(r, _all, _est, runDone) {
          pingIds.push([r.anchor.id, runDone]);
        },
        onUpdate(r, _all, _est, runDone) {
          updateIds.push([r.anchor.id, r.rttMs, runDone]);
        },
        onProgress(runDone) {
          progress.push(runDone);
        },
        onFail() {},
        onDone(all, est) {
          resolve({ all, est });
        },
      });
    });

    expect(pingIds.map(([id]) => id)).toEqual(['added']);
    expect(updateIds.map(([id, rtt]) => [id, rtt])).toEqual([['better', 8]]);
    expect(progress.length).toBe(1);
    const doneSteps = [...pingIds.map(([, d]) => d), ...updateIds.map(([, , d]) => d), ...progress].sort(
      (a, b) => (a ?? 0) - (b ?? 0),
    );
    expect(doneSteps).toEqual([1, 2, 3]);
    expect(done.all.map((r) => [r.anchor.id, r.rttMs])).toEqual([
      ['keep', 10],
      ['better', 8],
      ['added', 18],
    ]);
    expect(done.est).not.toBeNull();
  });

  it('skips global scouts on seeded runs with >= 4 pings and only probes nearby servers', async () => {
    stubPerf();
    const timingByUrl = new Map<string, number>();
    const fetchedIds = new Set<string>();
    vi.mocked(performance.getEntriesByName).mockImplementation((name) => {
      const rtt = timingByUrl.get(name);
      return rtt === undefined
        ? []
        : ([{ requestStart: 10, responseStart: 10 + rtt }] as unknown as PerformanceEntryList);
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        const id = new URL(url).hostname.replace('.example', '');
        fetchedIds.add(id);
        timingByUrl.set(url, id.startsWith('far-') ? 150 : 20);
        return new Response(null, { status: 200 });
      }),
    );

    const seedAnchors: Anchor[] = [
      { ...makeAnchor('seed-dfw', 32.78, -96.8, 'https://seed-dfw.example/ping'), provider: 'aws' },
      { ...makeAnchor('seed-ord', 41.88, -87.63, 'https://seed-ord.example/ping'), provider: 'aws' },
      { ...makeAnchor('seed-iad', 39.04, -77.49, 'https://seed-iad.example/ping'), provider: 'aws' },
      { ...makeAnchor('seed-atl', 33.75, -84.39, 'https://seed-atl.example/ping'), provider: 'aws' },
    ];
    const gridAnchors: Anchor[] = [];
    for (let r = 0; r < 6; r++) {
      for (let c = 0; c < 6; c++) {
        const id = `near-${r}-${c}`;
        gridAnchors.push({
          ...makeAnchor(id, 35 + r * 1.6, -91 + c * 2.2, `https://${id}.example/ping`),
          provider: 'vultr',
        });
      }
    }
    const farCoords: [string, number, number][] = [
      ['far-tyo', 35.68, 139.69],
      ['far-syd', -33.87, 151.21],
      ['far-cpt', -33.92, 18.42],
      ['far-eze', -34.6, -58.38],
      ['far-sin', 1.35, 103.82],
      ['far-bom', 19.08, 72.88],
      ['far-dxb', 25.2, 55.27],
      ['far-akl', -36.85, 174.76],
      ['far-per', -31.95, 115.86],
      ['far-icn', 37.57, 126.98],
    ];
    const farAnchors: Anchor[] = farCoords.map(([id, lat, lon]) => ({
      ...makeAnchor(id, lat, lon, `https://${id}.example/ping`),
      provider: 'aws',
    }));

    const seed: PingResult[] = [
      { anchor: seedAnchors[0], rttMs: 14, maxKm: 1400, likelyKm: 50, sigmaKm: 180 },
      { anchor: seedAnchors[1], rttMs: 17, maxKm: 1700, likelyKm: 350, sigmaKm: 240 },
      { anchor: seedAnchors[2], rttMs: 17, maxKm: 1700, likelyKm: 450, sigmaKm: 260 },
      { anchor: seedAnchors[3], rttMs: 21, maxKm: 2100, likelyKm: 650, sigmaKm: 310 },
    ];

    const stages: string[] = [];
    const done = await new Promise<{ all: PingResult[]; est: Estimate | null }>((resolve) => {
      runLive({
        anchors: [...seedAnchors, ...gridAnchors, ...farAnchors],
        seed,
        onPing() {},
        onFail() {},
        onStage(s) {
          stages.push(s);
        },
        onDone(all, est) {
          resolve({ all, est });
        },
      });
    });

    expect(stages).not.toContain('scouts');
    expect(stages).toContain('nearby');
    expect(stages).toContain('refine');
    for (const far of farAnchors) {
      expect(fetchedIds.has(far.id), `should not scout ${far.id}`).toBe(false);
    }
    expect(done.all.length).toBeGreaterThanOrEqual(38);
    expect(done.all.length).toBeLessThanOrEqual(40);
    expect(done.est).not.toBeNull();
  });

  it('refines the geographically closest server even if its initial RTT spiked outside the top 8 fastest', async () => {
    stubPerf();
    const timingByUrl = new Map<string, number>();
    const counts = new Map<string, number>();
    vi.mocked(performance.getEntriesByName).mockImplementation((name) => {
      const rtt = timingByUrl.get(name);
      return rtt === undefined
        ? []
        : ([{ requestStart: 10, responseStart: 10 + rtt }] as unknown as PerformanceEntryList);
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        const host = new URL(url).hostname;
        const id = host.replace('.example', '');
        const n = (counts.get(id) ?? 0) + 1;
        counts.set(id, n);
        let rtt: number;
        if (id === 'riga') {
          // 1 warmup + 4 samples + 3 extra near samples = 8 calls in round 1 (ranked #9 at 45 ms), then 10 ms in refine.
          rtt = n <= 8 ? 45 : 10;
        } else {
          const idx = Number(id.replace('ring-', ''));
          rtt = 20 + idx;
        }
        timingByUrl.set(url, rtt);
        return new Response(null, { status: 200 });
      }),
    );

    const riga = makeAnchor('riga', 56.95, 24.11, 'https://riga.example/ping');
    const ring: Anchor[] = Array.from({ length: 8 }, (_, i) => {
      const angle = (i / 8) * Math.PI * 2;
      const lat = 56.95 + Math.sin(angle) * 4.0;
      const lon = 24.11 + (Math.cos(angle) * 4.0) / Math.cos((56.95 * Math.PI) / 180);
      return makeAnchor(`ring-${i}`, lat, lon, `https://ring-${i}.example/ping`);
    });

    const updates: PingResult[] = [];
    const done = await new Promise<{ all: PingResult[]; est: Estimate | null }>((resolve) => {
      runLive({
        anchors: [riga, ...ring],
        onPing() {},
        onFail() {},
        onUpdate(r) {
          updates.push(r);
        },
        onDone(all, est) {
          resolve({ all, est });
        },
      });
    });

    expect(updates.some((r) => r.anchor.id === 'riga' && r.rttMs === 10)).toBe(true);
    expect(done.all.find((r) => r.anchor.id === 'riga')?.rttMs).toBe(10);
    expect(counts.get('riga')).toBe(12);
  });

  it('ignores 0 ms coarse-timer samples and fails anchors whose samples are all 0 ms', async () => {
    stubPerf();
    let seq = 0;
    const timingByUrl = new Map<string, number>();
    vi.spyOn(performance, 'now').mockReturnValue(100);
    vi.mocked(performance.getEntriesByName).mockImplementation((name) => {
      const rt = timingByUrl.get(name);
      return rt !== undefined
        ? ([{ requestStart: 10, responseStart: 10 + rt }] as unknown as PerformanceEntryList)
        : [];
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('coarse.example')) {
          seq++;
          // Simulate alternating 0 ms and 100 ms quantized samples via Resource Timing fallback.
          if (seq % 2 === 0) timingByUrl.set(url, 100);
        }
        return new Response(null, { status: 200 });
      }),
    );

    const failed: string[] = [];
    const done = await new Promise<{ all: PingResult[]; est: Estimate | null }>((resolve) => {
      runLive({
        anchors: [
          makeAnchor('coarse', 48.86, 2.35, 'https://coarse.example/ping'),
          makeAnchor('allzero', 52.37, 4.9, 'https://allzero.example/ping'),
        ],
        onPing() {},
        onFail(a) {
          failed.push(a.id);
        },
        onDone(all, est) {
          resolve({ all, est });
        },
      });
    });

    expect(failed).toEqual(['allzero']);
    expect(done.all.map((r) => r.anchor.id)).toEqual(['coarse']);
    expect(done.all[0].rttMs).toBe(100);
  });

  it('keeps valid samples in probe() when a single sample throws transiently', async () => {
    stubPerf();
    let calls = 0;
    const timingByUrl = new Map<string, number>();
    vi.mocked(performance.getEntriesByName).mockImplementation((name) => {
      const rt = timingByUrl.get(name);
      return rt !== undefined
        ? ([{ requestStart: 10, responseStart: 10 + rt }] as unknown as PerformanceEntryList)
        : [];
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        calls++;
        if (calls === 3) throw new TypeError('transient reset');
        timingByUrl.set(String(input), 14);
        return new Response(null, { status: 200 });
      }),
    );

    const failed: string[] = [];
    const done = await new Promise<{ all: PingResult[] }>((resolve) => {
      runLive({
        anchors: [makeAnchor('flaky', 48.86, 2.35, 'https://flaky.example/ping')],
        onPing() {},
        onFail(a) {
          failed.push(a.id);
        },
        onDone(all) {
          resolve({ all });
        },
      });
    });

    expect(failed).toEqual([]);
    expect(done.all.map((r) => [r.anchor.id, r.rttMs])).toEqual([['flaky', 14]]);
  });

  it('runs burst averaging on mixed [0, 0, 100, 0] RFP wall-clock samples and flags coarseMs', async () => {
    stubPerf();
    let nowVal = 0;
    let calls = 0;
    let burstCalls = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => nowVal);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls++;
        // Call 1 = warmup; calls 2-5 = 4 samples yielding [0, 0, 100, 0]; calls 6-10 = burst ticking 100 ms on the 5th shot.
        if (calls === 4) nowVal += 100;
        else if (calls >= 6) {
          burstCalls++;
          if (burstCalls === 5) nowVal += 100;
        }
        return new Response(null, { status: 200 });
      }),
    );

    const quanta: number[] = [];
    const done = await new Promise<{ all: PingResult[] }>((resolve) => {
      runLive({
        anchors: [makeAnchor('rfp', 48.86, 2.35, 'https://rfp.example/ping')],
        onPing() {},
        onFail() {},
        onCoarseTimer(q) {
          quanta.push(q);
        },
        onDone(all) {
          resolve({ all });
        },
      });
    });

    expect(quanta).toEqual([100]);
    expect(done.all.length).toBe(1);
    expect(done.all[0].rttMs).toBe(20);
    expect(done.all[0].tao).toBe(false);
    expect(done.all[0].coarseMs).toBe(25);
  });
});
