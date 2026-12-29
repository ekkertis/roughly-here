// Integration. Owns the frame loop and wires the modules together.
import { createGlobe } from './globe';
import { decideRenderCadence } from './globe/pacer';
import { onReducedMotionChange, prefersReducedMotion } from './motion';
import { createCables } from './cables';
import { createHeat } from './heat';
import { createUI } from './ui';
import {
  ANCHORS,
  CITIES,
  estimate,
  runSimulation,
  resolveTrueLocation,
  setNetwork,
  setPeople,
  vpnVerdict,
  warmPrior,
} from './estimator';
import { simParams } from './estimator/params';
import { livePlan } from './anchors';
import { runLive } from './probe';
import { medianOfThree, mergePingResults } from './probe/merge';
import { mobileFit, WIDE_SPREAD_KM, type PairReading } from './probe/mobile';
import { nearPlannedCount, plannedCount, SEED_MIN_FOR_NEAR_ONLY } from './probe/plan';
import { createLabels } from './labels';
import { drawCard, reachKm, shareCaption, shareResult } from './share';
import { createRoutes } from './routes';
import { createHover } from './hover';
import { createTruth } from './truth';
import { createNetwork, offshoreEnds, type Network, type Route } from './network';
import { loadCables, loadNetwork, loadPeople, type CableRecord } from './data';
import { FIBRE_KM_PER_MS, haversineKm, latLonToVec3, vec3ToLatLon } from './geo';
import { attachTruthToLatest, clearHistory, loadHistory, recordRun } from './history';
import { playFinish, playRingLock, resetSoundState } from './sound';
import { onLang, t } from './i18n';
import { onUnits, units } from './units';
import { formatDist, formatKm } from './ui/format';
import type { Report } from './v2/series';
import type { SceneView } from './fallback2d';
import type {
  Estimate,
  LatLon,
  MobileDelta,
  PingResult,
  ShareAction,
  ShareFeedback,
  ShareOptions,
  SimulationRun,
  VpnVerdict,
} from './types';

// Address-bar switches, for demos and testing:
//   ?sim            simulated pings instead of real ones   ?sim=Tokyo   ...as if you were in Tokyo
//   ?vpn=Amsterdam  (with ?sim) pretend the IP address claims Amsterdam
//   ?2d             force the 2D canvas globe fallback (same path used when WebGL is unavailable)
//   ?lang=<code>    display language override (en | ja | zh-Hans | zh-Hant | ko)
//   ?debug          adds "Copy measurements" to the Share menu
//   ?debug&is-test  compare the final fix with a single extra Icelandic timing endpoint
//   ?debug&is-regions  compare the fix including Síminn with and without two regional servers
//   ?debug&world  compare the Iceland run with nine extra international measurements
//   ?debug&world&median  combine common servers across three independent passes
//   ?debug&world&4g  compare the median with interleaved 4G timings
//   ?v2  live 4G globe and a side-by-side comparison of four methods
const query = new URLSearchParams(location.search);
function debugRows(results: PingResult[]) {
  return results.map((r) => ({
    id: r.anchor.id,
    lat: r.anchor.lat,
    lon: r.anchor.lon,
    u: r.anchor.uncertaintyKm ?? 0,
    rtt: +r.rttMs.toFixed(2),
    roundTrips: r.anchor.roundTrips,
    tao: r.tao,
    coarseMs: r.coarseMs,
    pairedRttMs: r.pairedRttMs === undefined ? undefined : +r.pairedRttMs.toFixed(2),
    jitterMs: r.jitterMs === undefined ? undefined : +r.jitterMs.toFixed(2),
  }));
}

const force2d = query.has('2d');
if (query.has('sim')) {
  simParams.mode = 'simulated';
  const where = CITIES.find((c) => c.name.toLowerCase() === (query.get('sim') ?? '').toLowerCase());
  if (where) simParams.trueCity = where.name;
  const claim = CITIES.find((c) => c.name.toLowerCase() === (query.get('vpn') ?? '').toLowerCase());
  simParams.vpnEnabled = Boolean(claim);
  if (claim) simParams.vpnClaimCity = claim.name;
}

/** Replies needed before the rough answer is worth turning towards. */
const FOLLOW_AFTER = 5;
/** Only turn again once the rough answer has moved this far from where the globe last turned to. */
const FOLLOW_MOVE_KM = 1200;
const FOLLOW_GAP_MS = 1300;
/** A live run asks real servers for replies, so button-mashing is not passed on to them. */
const MIN_RUN_GAP_MS = 15000;

async function boot(v2?: typeof import('./v2')) {
  const { comparison, ...plan } = v2 ? v2.comparisonPlan() : livePlan(query);
  const world = !!v2 || (query.has('world') && comparison.length > 0);
  const medianMode = Boolean(plan.mobile) || (world && query.has('median') && !query.has('all'));
  type MobileReport = { deltas: MobileDelta[]; applied: boolean; baseline: Estimate };
  const checkIds = new Set(plan.checks.map((a) => a.id));
  const comparisonIds = new Set(comparison.map((a) => a.id));
  const globeContainer = document.getElementById('globe')!;
  const uiRoot = document.getElementById('ui')!;

  /** The visitor took hold of the globe during this run, so it is theirs to steer. */
  let handsOn = false;
  let wake = () => {};
  const comparisonView = v2?.createComparison(debugRows, () => wake());
  let setActiveRun = (_on: boolean) => {};

  let view: SceneView;
  let uiRef: ReturnType<typeof createUI> | null = null;
  let webglErr: unknown = null;
  let beforeSnap: ((pr: number) => void) | null = null;
  let afterSnap: ((pr: number) => void) | null = null;
  let webglReady: {
    globe: ReturnType<typeof createGlobe>;
    heat: ReturnType<typeof createHeat>;
    labels: ReturnType<typeof createLabels>;
    routes: ReturnType<typeof createRoutes>;
    hover: ReturnType<typeof createHover>;
    truthMark: ReturnType<typeof createTruth>;
  } | null = null;
  if (!force2d) {
    let partialGlobe: ReturnType<typeof createGlobe> | null = null;
    let partialHover: ReturnType<typeof createHover> | null = null;
    try {
      partialGlobe = createGlobe(globeContainer, {
        onDirty: () => wake(),
        onBeforeSnapshot: (pr) => beforeSnap?.(pr),
        onAfterSnapshot: (pr) => afterSnap?.(pr),
      });
      const heat = createHeat();
      partialGlobe.globeGroup.add(heat.object);
      const labels = createLabels(partialGlobe, globeContainer, { onDirty: () => wake() });
      partialGlobe.globeGroup.add(labels.object);
      const routes = createRoutes();
      partialGlobe.globeGroup.add(routes.object);
      // pointing at servers works straight away; cables join in once their data has loaded
      partialHover = createHover(partialGlobe, uiRoot, [], (id) => uiRef?.highlightServer(id), { onDirty: () => wake() });
      partialGlobe.globeGroup.add(partialHover.object);
      const truthMark = createTruth(partialGlobe, globeContainer);
      partialGlobe.globeGroup.add(truthMark.object);
      // Smoke-test one frame so flaky WebGL drivers fall back to 2D instead of showing a blank page.
      partialGlobe.render();
      webglReady = { globe: partialGlobe, heat, labels, routes, hover: partialHover, truthMark };
    } catch (err) {
      webglErr = err;
      try {
        partialHover?.dispose();
      } catch {
        // ignore
      }
      try {
        partialGlobe?.renderer.dispose();
      } catch {
        // ignore
      }
      globeContainer.replaceChildren();
      for (const stale of uiRoot.querySelectorAll('.sol-tip')) stale.remove();
      webglReady = null;
    }
  }

  if (webglReady) {
    const { globe, heat, labels, routes, hover, truthMark } = webglReady;
    let cablesUpdate: ((t: number, dt: number) => void) | null = null;
    let rafId = 0;
    let last = performance.now();
    let lastRenderAt = 0;
    let lastWakeAt = last;
    let dirtyFrame = true;
    let emaRenderMs = 0;
    let activeRun = false;
    let activeDprCap = 2;
    const t0 = last;
    beforeSnap = (pr) => {
      heat.update((performance.now() - t0) / 1000, 0, pr);
      truthMark.update(pr);
      labels.forceUpdate?.();
    };
    afterSnap = (pr) => {
      heat.update((performance.now() - t0) / 1000, 0, pr);
      truthMark.update(pr);
      labels.forceUpdate?.();
    };

    wake = () => {
      lastWakeAt = performance.now();
      dirtyFrame = true;
      if (document.hidden || rafId) return;
      last = lastWakeAt;
      rafId = requestAnimationFrame(frame);
    };
    const touchActivity = () => {
      // A paused globe still needs a frame to update the cable under the cursor.
      if (prefersReducedMotion()) dirtyFrame = true;
      lastWakeAt = performance.now();
      if (document.hidden || rafId) return;
      last = lastWakeAt;
      rafId = requestAnimationFrame(frame);
    };
    setActiveRun = (on: boolean) => {
      activeRun = on;
      wake();
    };

    function frame(now: number) {
      rafId = 0;
      // The full-screen comparison covers the globe. Closing it wakes the renderer.
      if (document.hidden || comparisonView?.isOpen()) return;
      const busy = globe.isBusy() || !heat.isSettled() || !routes.isSettled() || activeRun;
      const decision = decideRenderCadence({
        hidden: document.hidden,
        busy,
        reducedMotion: prefersReducedMotion(),
        idleMs: Math.max(0, now - lastWakeAt),
        emaRenderMs,
        currentPixelRatio: activeDprCap,
      });
      if (decision.maxPixelRatio !== activeDprCap) {
        activeDprCap = decision.maxPixelRatio;
        globe.setMaxPixelRatio(decision.maxPixelRatio);
      }
      if (!dirtyFrame && decision.pause) return;
      if (!dirtyFrame && lastRenderAt > 0 && now - lastRenderAt < decision.minIntervalMs) {
        rafId = requestAnimationFrame(frame);
        return;
      }

      dirtyFrame = false;
      const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
      last = now;
      lastRenderAt = now;
      const t = (now - t0) / 1000;
      globe.update(t, dt);
      cablesUpdate?.(t, dt);
      heat.update(t, dt, globe.renderer.getPixelRatio());
      routes.update(t, dt);
      hover.update();
      truthMark.update();
      labels.update();
      const r0 = performance.now();
      globe.render();
      if (!globe.isContextLost()) {
        const renderMs = Math.min(100, performance.now() - r0);
        emaRenderMs = emaRenderMs === 0 ? renderMs : emaRenderMs * 0.85 + renderMs * 0.15;
      }

      const busyAfter = globe.isBusy() || !heat.isSettled() || !routes.isSettled() || activeRun;
      const nextDecision = decideRenderCadence({
        hidden: document.hidden,
        busy: busyAfter,
        reducedMotion: prefersReducedMotion(),
        idleMs: Math.max(0, now - lastWakeAt),
        emaRenderMs,
        currentPixelRatio: activeDprCap,
      });
      if (!nextDecision.pause || dirtyFrame) {
        rafId = requestAnimationFrame(frame);
      }
    }

    createCables()
      .then((cables) => {
        globe.globeGroup.add(cables.object);
        cablesUpdate = cables.update;
        wake();
      })
      .catch((err) => console.error('cables failed to load', err));

    for (const type of ['pointerdown', 'wheel'] as const) {
      globe.renderer.domElement.addEventListener(
        type,
        () => {
          handsOn = true;
          uiRef?.dismissFooter();
          wake();
        },
        { passive: true },
      );
    }
    globe.renderer.domElement.addEventListener('pointermove', touchActivity, { passive: true });
    for (const type of ['touchstart', 'keydown', 'resize'] as const) {
      window.addEventListener(type, wake, { passive: true });
    }
    onReducedMotionChange(() => wake());
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
      } else {
        wake();
      }
    });

    wake();

    view = {
      isFallback: false,
      setResults(results, est) {
        hover.setServers(results);
        heat.setResults(est ? est.calibrated : results, est);
        wake();
      },
      setVpn(verdict) {
        heat.setVpn(verdict);
        wake();
      },
      setTruth(nextTruth, estimateCenter) {
        if (nextTruth && estimateCenter) truthMark.show(nextTruth, estimateCenter);
        else truthMark.clear();
        wake();
      },
      setHoverServer(id) {
        hover.focus(id);
        wake();
      },
      setCables(cables) {
        hover.setCables(cables);
        wake();
      },
      setRoutes(drawn, rtts, cables) {
        routes.show(drawn, rtts, cables);
        wake();
      },
      setDetours(detours) {
        hover.setDetours(detours);
        wake();
      },
      flyTo(target, opts) {
        globe.flyTo(target, opts);
        wake();
      },
      zoomBy(factor) {
        globe.zoomBy(factor);
        wake();
      },
      cameraDistance: () => globe.camera.position.length(),
      setSpin(on) {
        globe.setSpin(on);
        wake();
      },
      setVerticalOffset(fraction) {
        globe.setVerticalOffset(fraction);
        wake();
      },
      snapshot(target, distance, opts) {
        const prevTruthVis = truthMark.object.visible;
        const prevHoverVis = hover.object.visible;
        if (opts?.includeTruth === false) truthMark.object.visible = false;
        hover.object.visible = false;
        try {
          return globe.snapshot(target, distance, opts);
        } finally {
          truthMark.object.visible = prevTruthVis;
          hover.object.visible = prevHoverVis;
        }
      },
      reset() {
        hover.setServers([]);
        truthMark.clear();
        routes.clear();
        heat.reset();
        wake();
      },
    };
  } else {
    if (webglErr) console.warn('[roughly-here] WebGL unavailable, using 2D canvas fallback', webglErr);
    const { createFallback2D } = await import('./fallback2d');
    view = createFallback2D(globeContainer, uiRoot, {
      onInteract: () => {
        handsOn = true;
        uiRef?.dismissFooter();
      },
      onHoverServer: (id) => uiRef?.highlightServer(id),
    });
  }

  const idleNote = () => (view.isFallback ? (force2d ? t().note2d : t().note2dFallback) : '');
  const simNote = () => (view.isFallback ? t().noteSim2d : t().noteSim);

  // The cable network: lets the estimator prefer land, draws each server's path, and names cables on hover.
  let network: Network | null = null;
  let cableData: CableRecord[] = [];
  /** Where the device says it is, once the visitor has chosen to check. */
  let truth: (LatLon & { accuracyKm: number }) | null = null;
  let geoGen = 0;

  let run: SimulationRun | null = null;
  let finalResult: {
    estimate: Estimate; servers: number; results: PingResult[]; spreadKm?: number; mobile?: MobileReport; report?: Report;
  } | null = null;
  let lastVpn: VpnVerdict | null = null;
  let statusKey: 'ready' | 'measuring' | 'refining' | 'done' | 'none' = 'ready';
  let stageKey: '' | 'scanning' | 'narrowing' | 'refining' | 'measuring' = '';
  let failedNoServers = false;
  let isSimNote = false;
  let coarseTimerMs = 0;
  let runHistory = v2 ? [] : loadHistory();
  let accumulate = false;
  let accumulatedPings: PingResult[] = [];
  let accumulatedRuns = 0;
  /** The replies so far in the current run. */
  let latest: PingResult[] = [];
  let followTarget: LatLon | null = null;
  let followAt = 0;
  let lastLiveStart = -Infinity;
  let cooldownTimer = 0;
  let lastCooldownSec = -1;

  // optional, like the network: without it the estimate is only a little less sure of itself
  const peopleReady = loadPeople()
    .then(setPeople)
    .catch((err) => console.warn('[roughly-here] no population hint:', err));

  // Load cables independently so a failed network.json never breaks cable hover or 2D cables.
  const cablesReady = loadCables()
    .then((cables) => {
      cableData = cables;
      if (cables.length) view.setCables(cables);
      return cables;
    })
    .catch((err) => {
      console.warn('[roughly-here] cables data unavailable:', err);
      return [] as CableRecord[];
    });

  const networkReady = Promise.all([loadNetwork(), cablesReady])
    .then(([file, cables]) => {
      if (cables.length > 0 && file.cableCount !== cables.length) {
        throw new Error('network.json is out of date: run npm run data');
      }
      for (const { cable } of offshoreEnds(file)) {
        if (cables[cable]) cables[cable].openEnd = true;
      }
      network = createNetwork(file);
      setNetwork(network);
      if (finalResult) showRoutes(finalResult.results, finalResult.estimate);
    })
    .catch((err) => console.error('cable network failed to load', err));

  Promise.allSettled([peopleReady, networkReady]).then(() => setTimeout(warmPrior, 0));

  const setStatusKey = (k: typeof statusKey) => {
    statusKey = k;
    const s = t();
    ui.setStatus(
      k === 'ready'
        ? s.statusReady
        : k === 'measuring'
          ? s.statusMeasuring
          : k === 'refining'
            ? s.statusRefining
            : k === 'done'
              ? s.statusDone
              : s.statusNoReplies,
    );
  };
  const setStageKey = (k: typeof stageKey) => {
    stageKey = k;
    const s = t();
    ui.setStage(
      k === 'scanning'
        ? s.stageScanning
        : k === 'narrowing'
          ? s.stageNarrowing
          : k === 'refining'
            ? s.stageRefining
            : k === 'measuring'
              ? s.stageMeasuring
              : '',
    );
  };
  let comparisonNote: (() => string) | undefined;
  const describeFix = (e: Estimate) => `${e.nearestCity.name} (${formatKm(reachKm(e))} ${units()})`;
  const setNoteMode = (sim: boolean) => {
    isSimNote = sim;
    const base = sim ? simNote() : idleNote();
    const coarse = coarseTimerMs > 0 ? t().noteCoarseTimer(coarseTimerMs) : '';
    uiRoot.classList.toggle('has-comparison', Boolean(comparisonNote));
    ui.setNote([base, coarse, comparisonNote?.()].filter(Boolean).join(' · '),
      (finalResult?.spreadKm ?? 0) > WIDE_SPREAD_KM || finalResult?.mobile?.applied === false);
  };

  function idealDistance(est: Estimate): number {
    return est.radiusKm < 600 ? 2.45 : est.radiusKm < 1500 ? 2.75 : 3.05;
  }

  function midpoint(a: LatLon, b: LatLon): LatLon {
    const va = latLonToVec3(a.lat, a.lon, 1);
    const vb = latLonToVec3(b.lat, b.lon, 1);
    const sum = va.add(vb);
    if (sum.lengthSq() < 1e-6) return b;
    return vec3ToLatLon(sum);
  }

  /** Shows how far the estimate landed from the device's own location, if that has been shared. */
  function showTruth(focusCamera = false) {
    if (!truth || !finalResult || v2) return;
    const km = haversineKm(finalResult.estimate.center, truth);
    view.setTruth(truth, finalResult.estimate.center);
    ui.setTruth({ km, accuracyKm: truth.accuracyKm });
    if (simParams.mode !== 'simulated') {
      runHistory = attachTruthToLatest(km);
      ui.setHistory(runHistory);
    }
    if (focusCamera) {
      const mid = midpoint(finalResult.estimate.center, truth);
      const dist = km < 120 ? 1.8 : km < 400 ? 2.0 : km < 1200 ? 2.25 : 2.55;
      view.flyTo(mid, { durationMs: 1100, distance: dist });
    }
  }

  function checkLocation() {
    if (v2) return;
    if (!('geolocation' in navigator)) return ui.setTruth('unavailable');
    const gen = ++geoGen;
    ui.setTruth('asking');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (gen !== geoGen) return;
        truth = { lat: pos.coords.latitude, lon: pos.coords.longitude, accuracyKm: pos.coords.accuracy / 1000 };
        showTruth(true);
      },
      (err) => {
        if (gen !== geoGen) return;
        if (err.code === 2) ui.setTruth('unavailable');
        else if (err.code === 3) ui.setTruth('timeout');
        else ui.setTruth('denied');
      },
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 600000 },
    );
  }

  /** Draws the path to every server and fills in how indirect each one was. */
  function showRoutes(results: PingResult[], est: Estimate) {
    if (!network) return;
    const found = network.routesFrom(est.center, results.map((r) => r.anchor));
    // where no path over land and cables is known, draw the straight line: honest about not knowing the real route
    const drawn = found.map((route, i): Route => {
      if (route) return route;
      const km = haversineKm(est.center, results[i].anchor);
      return { km, directKm: km, hops: [{ kind: 'land', from: est.center, to: results[i].anchor, km }] };
    });
    view.setRoutes(drawn, results.map((r) => r.rttMs), cableData);
    const overhead = est.overheadMs ?? 0;
    const detours = new Map<string, number | null>();
    results.forEach((r, i) => {
      const directKm = drawn[i].directKm;
      // measured travel time against light in a straight fibre; meaningless for a server next door
      detours.set(
        r.anchor.id,
        directKm < 300 ? null : Math.max(1, (((r.rttMs - overhead) / 2) * FIBRE_KM_PER_MS) / directKm),
      );
    });
    view.setDetours(detours);
  }

  function follow(count: number, rough: Estimate) {
    if (handsOn || count < FOLLOW_AFTER) return;
    const now = performance.now();
    if (now - followAt < FOLLOW_GAP_MS) return;
    if (followTarget && haversineKm(followTarget, rough.center) < FOLLOW_MOVE_KM) return;
    followTarget = { ...rough.center };
    followAt = now;
    // turn only: keep the visitor's current zoom until the final close-in
    view.flyTo(rough.center, { durationMs: 1200, distance: view.cameraDistance() });
  }

  function tickCooldown() {
    const remaining = Math.max(0, Math.ceil((MIN_RUN_GAP_MS - (performance.now() - lastLiveStart)) / 1000));
    if (remaining !== lastCooldownSec) {
      lastCooldownSec = remaining;
      ui.setCooldown(remaining);
    }
    if (remaining <= 0 && cooldownTimer) {
      clearInterval(cooldownTimer);
      cooldownTimer = 0;
    }
  }

  function startCooldownTicker() {
    if (cooldownTimer) clearInterval(cooldownTimer);
    lastCooldownSec = -1;
    tickCooldown();
    cooldownTimer = window.setInterval(tickCooldown, 250);
  }

  function start(previous: { results: PingResult[]; center: LatLon; pairs: PairReading[] }[] = []) {
    const live = simParams.mode !== 'simulated';
    if (live) {
      const wait = MIN_RUN_GAP_MS - (performance.now() - lastLiveStart);
      if (wait > 0) {
        tickCooldown();
        if (previous.length) {
          // Leave the cancel button active during the usual cooldown.
          comparisonNote = () => `Mæling ${previous.length}/3 búin · Bíð eftir næstu mælingu`;
          setNoteMode(false);
          const next = window.setTimeout(() => start(previous), Math.ceil(wait));
          run = { cancel: () => window.clearTimeout(next) };
        }
        return;
      }
      lastLiveStart = performance.now();
      startCooldownTicker();
    }
    run?.cancel();
    geoGen++;
    setActiveRun(true);
    resetSoundState();
    // Never carry a previous comparison timing into the next baseline.
    const prior = accumulate ? accumulatedPings.filter((r) => !checkIds.has(r.anchor.id)) : [];
    const seed = prior.length ? prior : null;
    const nearOnly = Boolean(live && seed && seed.length >= SEED_MIN_FOR_NEAR_ONLY && !query.has('all'));
    let lastRunDone = 0;
    let tightestKm = seed ? Math.min(...seed.map((r) => r.maxKm)) : Infinity;
    followTarget = null;
    followAt = 0;
    handsOn = false;
    finalResult = null;
    lastVpn = null;
    truth = null;
    view.reset();
    ui.reset();
    if (seed) {
      view.setSpin(false);
      latest = seed;
      const seedEst = estimate(seed);
      view.setResults(seed, seedEst);
      ui.seedPings(seed);
      ui.setEstimate(seedEst);
    } else {
      view.setSpin(true);
      latest = [];
    }
    failedNoServers = false;
    coarseTimerMs = 0;
    comparisonNote = medianMode ? () => `Mæling ${previous.length + 1} af 3` : undefined;
    if (medianMode) delete (window as unknown as { roughlyHereDebug?: unknown }).roughlyHereDebug;
    ui.setFailed(null);
    ui.setFinal(false);
    ui.setIdle(false);
    ui.setTruth(null);
    ui.setRecenterVisible(false);
    setStatusKey('measuring');
    setStageKey(live ? (nearOnly ? 'narrowing' : 'scanning') : 'measuring');

    const ownCount = plan.anchors.filter((a) => a.kind === 'own').length;
    let total = live
      ? query.has('all')
        ? plan.anchors.length
        : nearOnly
          ? nearPlannedCount(plan.anchors.length - ownCount, ownCount)
          : plannedCount(plan.anchors.length - ownCount, ownCount)
      : Math.min(ANCHORS.length, Math.max(1, Math.round(Number(simParams.anchorCount))));
    total += plan.checks.length;
    ui.setTotal(total);

    const onPing = (result: PingResult, all: PingResult[], interim: Estimate, runDone?: number) => {
      const done = runDone ?? all.length;
      lastRunDone = Math.max(lastRunDone, done);
      latest = all;
      view.setResults(all, interim);
      ui.addPing(result, done - 1, total);
      if (v2) {
        comparisonNote = () => `Umferð ${previous.length + 1}/3 · ${result.anchor.city} · ${result.rttMs.toFixed(1)} ms`;
        setNoteMode(false);
      }
      ui.setEstimate(interim);
      const tightest = result.maxKm < tightestKm;
      if (tightest) tightestKm = result.maxKm;
      playRingLock(result.maxKm, { tightest });
      follow(all.length, interim);
    };
    const finish = (all: PingResult[], est: Estimate | null, showVpn: boolean, spreadKm?: number, mobile?: MobileReport, report?: Report) => {
      setActiveRun(false);
      if (!est || (seed && lastRunDone === 0)) {
        if (medianMode) {
          comparisonNote = () => 'Of fáir sameiginlegir mælistaðir. Prófaðu aftur á sömu tengingu.';
          setNoteMode(false);
        }
        setStatusKey('none');
        setStageKey('');
        failedNoServers = true;
        ui.setEstimate(null);
        ui.setFailed(t().failedTitle, t().failedDetail);
        ui.setRecenterVisible(false);
        return;
      }
      playFinish();
      ui.setTotal(seed ? (lastRunDone > 0 ? lastRunDone : total) : all.length);
      view.setResults(all, est);
      ui.setEstimate(est);
      const verdict = showVpn ? vpnVerdict(est.calibrated) : null;
      lastVpn = verdict;
      view.setVpn(verdict);
      ui.setVpn(verdict);
      setStatusKey('done');
      setStageKey('');
      finalResult = { estimate: est, servers: all.length, results: all, spreadKm, mobile, report };
      if (report) {
        comparisonNote = () => {
          const warning = report.spreadKm > WIDE_SPREAD_KM ? 'Óstöðug mæling · ' : '';
          const pairing = report.applied ? '' : ' · Of fá mælipör';
          return `A · Multilateration${pairing}\n${warning}Mest ${formatDist(report.spreadKm)} ${units()} milli umferða`;
        };
        setNoteMode(false);
      } else if (comparison.length) {
        const timings = plan.checks.filter((a) => !world || !comparisonIds.has(a.id)).map((a) => {
          const reply = all.find((r) => r.anchor.id === a.id);
          const label = a.provider === 'siminn' ? 'Síminn' : a.city;
          return label + '\u00a0' + (reply ? reply.rttMs.toFixed(1) + '\u00a0ms' : '—');
        }).join(' · ');
        const original = all.filter((r) => !comparisonIds.has(r.anchor.id));
        const baseline = !mobile && original.length && original.length < all.length ? estimate(original) : null;
        if (world) ui.setCheckResults(plan.checks, all, mobile?.deltas);
        comparisonNote = () => {
          const spread = spreadKm === undefined ? '' : (spreadKm > WIDE_SPREAD_KM ? 'Óstöðug mæling · ' : '')
            + `Mest ${formatKm(spreadKm)} ${units()} milli punkta`;
          if (mobile) {
            const title = mobile.applied ? '4G' : 'Of fá pör · vægi leiðrétt';
            return `${spread}\nMiðgildi · ${describeFix(mobile.baseline)}\n${title} · ${describeFix(est)}`;
          }
          const title = spreadKm === undefined ? timings
            : `Miðgildi · ${all.length} sameiginlegir mælistaðir\n${spread}`;
          return baseline ? `${title}\n${describeFix(baseline)} → ${describeFix(est)}` : title;
        };
        setNoteMode(false);
      }
      if (accumulate) {
        accumulatedPings = all.slice();
        accumulatedRuns = seed ? accumulatedRuns + 1 : 1;
        ui.setAccumulate(true, accumulatedRuns);
      } else {
        accumulatedPings = [];
        accumulatedRuns = 0;
        ui.setAccumulate(false, 0);
      }
      if (!v2 && simParams.mode !== 'simulated') {
        runHistory = recordRun({
          at: Date.now(),
          city: est.nearestCity.name,
          country: est.nearestCity.country,
          lat: est.center.lat,
          lon: est.center.lon,
          radiusKm: est.radiusKm,
          reachKm: reachKm(est),
          overheadMs: est.overheadMs,
        });
        ui.setHistory(runHistory);
      }
      ui.setFinal(true);
      // ?debug leaves the raw timings where a test script can read them
      if (query.has('debug')) {
        (window as unknown as { roughlyHereDebug?: unknown }).roughlyHereDebug = debugRows(all);
      }
      ui.setShareable(true);
      ui.setRecenterVisible(true);
      requestAnimationFrame(() => {
        if (finalResult?.estimate === est) showRoutes(all, est);
      });
      showTruth();
      if (!handsOn) view.flyTo(est.center, { durationMs: 1800, distance: idealDistance(est) });
      // keep the result where it is: the idle spin would carry it out of view
      view.setSpin(false);
    };

    if (live) {
      setNoteMode(false);
      run = runLive({
        ...plan,
        seed: seed ?? undefined,
        askAll: query.has('all'),
        onPing,
        onFail() {
          total = Math.max(0, total - 1);
          ui.setTotal(total);
        },
        onStage(stage) {
          if (stage === 'scouts') setStageKey('scanning');
          else if (stage === 'nearby') setStageKey('narrowing');
          else {
            setStageKey('refining');
            setStatusKey('refining');
          }
        },
        onCoarseTimer(quantumMs) {
          coarseTimerMs = quantumMs;
          setNoteMode(isSimNote);
        },
        onUpdate(result, all, interim, runDone) {
          if (typeof runDone === 'number') lastRunDone = Math.max(lastRunDone, runDone);
          latest = all;
          view.setResults(all, interim);
          ui.updatePing(
            result,
            typeof runDone === 'number' ? runDone - 1 : undefined,
            typeof runDone === 'number' ? total : undefined,
          );
          ui.setEstimate(interim);
          const tightest = result.maxKm < tightestKm;
          if (tightest) tightestKm = result.maxKm;
          playRingLock(result.maxKm, { tightest, subtle: true });
        },
        onProgress(runDone) {
          lastRunDone = Math.max(lastRunDone, runDone);
          ui.setProgress(runDone, total);
        },
        // the IP location check needs a small backend to read the visitor's IP; not built yet
        onPairing() {
          comparisonNote = () => `4G · Mæling ${previous.length + 1} af 3 · Ber saman svartíma`;
          setNoteMode(false);
        },
        onDone(all, est, pairs = []) {
          if (!medianMode || !est) return finish(all, est, false);
          if (previous.length < 2) {
            if (v2) showRoutes(all, est);
            start([...previous, { results: all, center: est.center, pairs }]);
            return;
          }
          // Only the aggregate belongs in the log, map, history and clipboard.
          const [a, b] = previous;
          const common = medianOfThree(a.results, b.results, all);
          const spread = Math.max(haversineKm(a.center, b.center),
            haversineKm(a.center, est.center), haversineKm(b.center, est.center));
          const fit = plan.mobile && common.length >= 4
            ? mobileFit(plan.mobile, common, [a, b, { results: all, pairs }])
            : null;
          const mobile = fit ? { baseline: estimate(common), applied: fit.applied, deltas: fit.deltas } : undefined;
          latest = fit?.results ?? common;
          ui.reset();
          ui.seedPings(latest);
          ui.setProgress(common.length, common.length);
          const combined = latest.length >= 4 ? estimate(latest) : null;
          if (!combined) view.reset();
          const report = v2 && fit && combined ? v2.buildReport(fit, combined,
            network?.isLand ?? (() => false), spread,
            [...checkIds].filter((id) => !latest.some((r) => r.anchor.id === id))) : undefined;
          finish(latest, combined, false, spread, mobile, report);
        },
      });
    } else {
      setNoteMode(true);
      if (seed) simParams.seed = Number(simParams.seed) + 1;
      run = runSimulation({
        trueLoc: resolveTrueLocation(),
        anchors: ANCHORS,
        onPing(result, simAll, interim) {
          if (!seed) {
            onPing(result, simAll, interim, simAll.length);
            return;
          }
          const prev = seed.find((s) => s.anchor.id === result.anchor.id);
          const merged = mergePingResults(seed, simAll);
          const est = estimate(merged);
          if (!prev) {
            onPing(result, merged, est, simAll.length);
          } else if (result.rttMs < prev.rttMs) {
            lastRunDone = Math.max(lastRunDone, simAll.length);
            latest = merged;
            view.setResults(merged, est);
            ui.updatePing(result, simAll.length - 1, total);
            ui.setEstimate(est);
            const tightest = result.maxKm < tightestKm;
            if (tightest) tightestKm = result.maxKm;
            playRingLock(result.maxKm, { tightest, subtle: true });
          } else {
            lastRunDone = Math.max(lastRunDone, simAll.length);
            latest = merged;
            ui.setProgress(simAll.length, total);
          }
        },
        onDone(simAll, simEst) {
          if (seed) {
            const merged = mergePingResults(seed, simAll);
            finish(merged, estimate(merged), simParams.vpnEnabled === true);
          } else {
            finish(simAll, simEst, simParams.vpnEnabled === true);
          }
        },
      });
    }
  }

  function reset() {
    run?.cancel();
    run = null;
    geoGen++;
    setActiveRun(false);
    finalResult = null;
    lastVpn = null;
    truth = null;
    accumulatedPings = [];
    accumulatedRuns = 0;
    ui.setAccumulate(accumulate, 0);
    view.setSpin(true);
    latest = [];
    view.reset();
    ui.setTruth(null);
    ui.reset();
    failedNoServers = false;
    coarseTimerMs = 0;
    comparisonNote = undefined;
    ui.setFailed(null);
    ui.setFinal(false);
    setStageKey('');
    ui.setRecenterVisible(false);
    setStatusKey('ready');
    setNoteMode(simParams.mode === 'simulated');
    ui.setIdle(true);
  }

  function share(
    action: ShareAction,
    opts?: ShareOptions,
    previewCard?: HTMLCanvasElement | null,
  ): Promise<ShareFeedback> {
    if (!finalResult) return Promise.resolve({ text: '' });
    if (action === 'data') {
      const rows = debugRows(finalResult.results);
      // Comparison exports are timings only, even after a local GPS check.
      const where =
        !comparison.length && opts?.includeTruth !== false && truth
          ? { lat: +truth.lat.toFixed(1), lon: +truth.lon.toFixed(1) }
          : null;
      if (!navigator.clipboard?.writeText) return Promise.resolve({ text: t().shareMsgMeasErr, error: true });
      if (v2 && finalResult.report) {
        return navigator.clipboard.writeText(v2.exportReport(finalResult.report, rows)).then(
          () => ({ text: t().shareMsgMeasCopied }),
          () => ({ text: t().shareMsgMeasErr, error: true }),
        );
      }
      const payload = world
        ? {
            mode: plan.mobile ? 'world-4g' : medianMode ? 'world-median' : 'world',
            paired: finalResult.mobile?.applied,
            deltas: finalResult.mobile?.deltas.map(({ id, count, deltaMs, jitterMs }) => ({
              id, count, deltaMs: deltaMs === null ? null : +deltaMs.toFixed(2),
              jitterMs: jitterMs === null ? null : +jitterMs.toFixed(2),
            })),
            spreadKm: finalResult.spreadKm === undefined ? undefined : Math.round(finalResult.spreadKm),
            run: rows,
            unavailable: [...checkIds].filter((id) => !rows.some((r) => r.id === id)),
          }
        : where ? { truth: where, run: rows } : rows;
      return navigator.clipboard.writeText(JSON.stringify(payload)).then(
        () => ({ text: t().shareMsgMeasCopied }),
        () => ({ text: t().shareMsgMeasErr, error: true }),
      );
    }
    const offKm = truth ? haversineKm(finalResult.estimate.center, truth) : undefined;
    return shareResult(view, finalResult.estimate, finalResult.servers, action, offKm, lastVpn, opts, previewCard);
  }

  const ui = createUI(uiRoot, {
    onRun: () => start(),
    onCompare: comparisonView ? () => {
      if (finalResult?.report) comparisonView.open(finalResult.report);
    } : undefined,
    onReset: reset,
    onShare: share,
    sharePreview: (opts) =>
      finalResult
        ? drawCard(
            view,
            finalResult.estimate,
            finalResult.servers,
            truth ? haversineKm(finalResult.estimate.center, truth) : undefined,
            lastVpn,
            opts,
          )
        : null,
    shareCaption: (opts) =>
      finalResult
        ? shareCaption(
            finalResult.estimate,
            truth ? haversineKm(finalResult.estimate.center, truth) : undefined,
            opts,
          )
        : '',
    onHoverServer: (id) => view.setHoverServer(id),
    onSelectServer: (id) => {
      const r = latest.find((s) => s.anchor.id === id);
      if (!r) return;
      handsOn = true;
      view.flyTo(r.anchor, { durationMs: 900, distance: Math.min(view.cameraDistance(), 2.8) });
      view.setHoverServer(id);
      ui.highlightServer(id);
    },
    onCheckLocation: checkLocation,
    onZoom: (dir) => {
      handsOn = true;
      view.zoomBy(dir === 'in' ? 0.8 : 1.25);
    },
    onRecenter: () => {
      if (!finalResult) return;
      view.flyTo(finalResult.estimate.center, { durationMs: 1100, distance: idealDistance(finalResult.estimate) });
    },
    onClearHistory: () => {
      clearHistory();
      runHistory = [];
      ui.setHistory(runHistory);
    },
    onToggleAccumulate: (on) => {
      accumulate = on;
      if (on) {
        if (accumulatedPings.length === 0 && finalResult) {
          accumulatedPings = finalResult.results.slice();
          accumulatedRuns = 1;
        }
      } else {
        accumulatedPings = [];
        accumulatedRuns = 0;
      }
      ui.setAccumulate(accumulate, accumulatedRuns);
    },
    onViewportOffset: (fraction) => view.setVerticalOffset(fraction),
  }, medianMode, Boolean(plan.mobile));
  uiRef = ui;
  ui.setHistory(runHistory);
  onLang(() => {
    setStatusKey(statusKey);
    setStageKey(stageKey);
    setNoteMode(isSimNote);
    if (failedNoServers) ui.setFailed(t().failedTitle, t().failedDetail);
    wake();
  });
  onUnits(() => {
    if (comparisonNote) setNoteMode(isSimNote);
    wake();
  });

  // A real run asks other people's servers for replies, so it waits for the visitor to press the
  // button: a crawler or a link preview loading the page then costs those servers nothing.
  // Simulated runs (?sim) ask nobody and start at once.
  if (simParams.mode === 'simulated') start();
  else {
    setStatusKey('ready');
    setNoteMode(false);
    ui.setIdle(true);
  }
}

function renderBootError(err: unknown) {
  console.error('[roughly-here] boot failed', err);
  const uiRoot = document.getElementById('ui');
  if (!uiRoot || uiRoot.querySelector('.sol-hud')) return;
  const wrap = document.createElement('main');
  wrap.style.cssText =
    'position:fixed;inset:0;display:grid;place-items:center;padding:24px;pointer-events:auto;background:#111418;color:#f6f7f9;font-family:Inter,system-ui,sans-serif;';
  const card = document.createElement('div');
  card.style.cssText =
    'max-width:460px;width:100%;padding:22px 24px;background:#1c2127;border:1px solid #383e47;border-radius:2px;line-height:1.5;';
  const h1 = document.createElement('h1');
  h1.style.cssText = 'margin:0 0 8px;font-size:18px;font-weight:600;';
  h1.textContent = 'Roughly Here could not start';
  const p = document.createElement('p');
  p.style.cssText = 'margin:0 0 14px;color:#abb3bf;font-size:13px;';
  p.textContent = 'Your browser hit a rendering or startup error. Try reloading, or open the lightweight 2D mode.';
  const actions = document.createElement('div');
  actions.style.cssText = 'display:flex;gap:10px;align-items:center;flex-wrap:wrap;';
  const reload = document.createElement('button');
  reload.type = 'button';
  reload.textContent = 'Reload';
  reload.style.cssText =
    'padding:7px 14px;border:1px solid #2d72d2;border-radius:2px;background:#2d72d2;color:#fff;font:inherit;font-size:13px;cursor:pointer;';
  reload.addEventListener('click', () => location.reload());
  const link2d = document.createElement('a');
  link2d.href = '?2d';
  link2d.textContent = 'Open 2D mode';
  link2d.style.cssText = 'color:#8abbff;font-size:13px;text-decoration:underline;text-underline-offset:2px;';
  actions.append(reload, link2d);
  card.append(h1, p, actions);
  wrap.append(card);
  uiRoot.replaceChildren(wrap);
}

if (query.has('v2') && !query.has('sim') && !query.has('all')) {
  import('./v2').then(boot).catch(renderBootError);
} else {
  boot().catch(renderBootError);
}
