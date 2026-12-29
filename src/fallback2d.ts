// Lazy-loaded 2D Canvas globe fallback when WebGL is unavailable (cloud browsers, VDI, hardened Firefox).
import './hover/hover.css';
import type { CableRecord } from './data';
import type { Route } from './network';
import type { Estimate, LatLon, PingResult, VpnVerdict } from './types';
import {
  cameraAt,
  decodeOgGlobeBin,
  projectPointRect,
  renderGlobeRgba,
  sunLatLon,
  type OgCamera,
  type OgGlobeTexture,
  type ShareDisc,
} from './share/ogGlobe';
import { buildServerTooltipNodes } from './anchors/display';
import { canvasFontStack, onLang, t } from './i18n';
import { onUnits } from './units';

export interface SceneView {
  setResults(results: PingResult[], estimate: Estimate | null): void;
  setVpn(verdict: VpnVerdict | null): void;
  setTruth(truth: LatLon | null, estimateCenter: LatLon | null): void;
  setHoverServer(id: string | null): void;
  setCables(cables: CableRecord[]): void;
  setRoutes(routes: Route[], rtts: number[], cables: CableRecord[]): void;
  setDetours(detours: Map<string, number | null>): void;
  flyTo(target: LatLon, opts?: { durationMs?: number; distance?: number }): void;
  zoomBy(factor: number): void;
  cameraDistance(): number;
  setSpin(on: boolean): void;
  setVerticalOffset(fraction: number): void;
  snapshot(target: LatLon, distance: number, opts?: { includeTruth?: boolean }): HTMLCanvasElement;
  reset(): void;
  isFallback: boolean;
}

const MIN_DISTANCE = 1.35;
const MAX_DISTANCE = 6;
const START_DISTANCE = 3.3;
const HALF_TAN = Math.tan(((38 * Math.PI) / 180) / 2);
const RENDER_THROTTLE_MS = 180;
const RESIZE_DEBOUNCE_MS = 100;
const SETTLE_DELAY_MS = 140;
const HIGH_RES_MAX_SHORT = 1080;
const FAST_DRAG_SHORT = 260;
const FAST_PING_SHORT = 420;
const MAX_DISCS = 32;

function clampLat(lat: number): number {
  return Math.max(-82, Math.min(82, lat));
}

function wrapLon(lon: number): number {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

function clampDist(d: number): number {
  return Math.max(MIN_DISTANCE, Math.min(MAX_DISTANCE, d));
}

function toShareDiscs(results: PingResult[], estimate: Estimate | null): ShareDisc[] {
  const source = estimate?.calibrated ?? results;
  if (source.length === 0) return [];
  return [...source]
    .sort((a, b) => a.maxKm - b.maxKm)
    .slice(0, MAX_DISCS)
    .map((r) => ({
      lat: r.anchor.lat,
      lon: r.anchor.lon,
      maxKm: r.maxKm,
      likelyKm: r.likelyKm,
      sigmaKm: r.sigmaKm,
    }));
}

function drawChip(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  color: string,
  alignRight = false,
): void {
  ctx.font = `600 11px ${canvasFontStack()}`;
  const tw = ctx.measureText(text).width;
  const padX = 7;
  const w = tw + padX * 2;
  const h = 20;
  const lx = alignRight ? x - w : x;
  ctx.fillStyle = 'rgba(17, 20, 24, 0.85)';
  ctx.fillRect(lx, y - h / 2, w, h);
  ctx.strokeStyle = 'rgba(143, 153, 168, 0.45)';
  ctx.lineWidth = 1;
  ctx.strokeRect(lx + 0.5, y - h / 2 + 0.5, w - 1, h - 1);
  ctx.fillStyle = color;
  ctx.textBaseline = 'middle';
  ctx.fillText(text, lx + padX, y + 0.5);
}

function noopView(): SceneView {
  let dist = START_DISTANCE;
  return {
    setResults() {},
    setVpn() {},
    setTruth() {},
    setHoverServer() {},
    setCables() {},
    setRoutes() {},
    setDetours() {},
    flyTo(_t, opts) {
      if (opts?.distance !== undefined) dist = clampDist(opts.distance);
    },
    zoomBy(factor) {
      dist = clampDist(dist * factor);
    },
    cameraDistance: () => dist,
    setSpin() {},
    setVerticalOffset() {},
    snapshot() {
      const c = document.createElement('canvas');
      c.width = 630;
      c.height = 630;
      const cx = c.getContext('2d');
      if (cx) {
        cx.fillStyle = '#111418';
        cx.fillRect(0, 0, 630, 630);
      }
      return c;
    },
    reset() {},
    isFallback: true,
  };
}

export function createFallback2D(
  container: HTMLElement,
  uiRoot: HTMLElement,
  callbacks: { onInteract(): void; onHoverServer(id: string | null): void },
): SceneView {
  container.replaceChildren();
  const canvas = document.createElement('canvas');
  canvas.className = 'sol-canvas';
  canvas.setAttribute('role', 'img');
  const syncCanvasAria = () => canvas.setAttribute('aria-label', t().canvasAria2d);
  syncCanvasAria();
  canvas.style.display = 'block';
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  canvas.style.touchAction = 'none';
  canvas.style.cursor = 'grab';
  container.appendChild(canvas);

  const ctx = canvas.getContext('2d');
  if (!ctx) return noopView();

  const offCanvas = document.createElement('canvas');
  const offCtx = offCanvas.getContext('2d');

  // Lightweight hover tooltip matching src/hover/hover.css.
  const tip = document.createElement('div');
  tip.className = 'sol-tip';
  tip.hidden = true;
  uiRoot.appendChild(tip);

  let tex: OgGlobeTexture | null = null;
  let ogTex: OgGlobeTexture | null = null;
  let hiTex: { w: number; h: number; land: Uint8Array; coast: Uint8Array; lights: Uint8Array } | null = null;
  let bordersMerged = false;
  let camLat = 22;
  let camLon = -30;
  let camDist = START_DISTANCE;
  let verticalOffset = 0;
  let lastCam: OgCamera | null = null;
  let hasGlobeImage = false;
  let results: PingResult[] = [];
  let estimate: Estimate | null = null;
  let discs: ShareDisc[] = [];
  let vpn: VpnVerdict | null = null;
  let truth: LatLon | null = null;
  let truthEstCenter: LatLon | null = null;
  let cables: CableRecord[] = [];
  let detours = new Map<string, number | null>();
  let hoverId: string | null = null;
  let lastProjected: { id: string; x: number; y: number }[] = [];

  const activePointers = new Map<number, { x: number; y: number }>();
  let pinching = false;
  let pinchStartSpan = 0;
  let pinchStartDist = camDist;
  let dragging = false;
  let dragMoved = false;
  let dragPointerId: number | null = null;
  let dragStartX = 0;
  let dragStartY = 0;

  function makeCamera(w: number, h: number): OgCamera {
    return cameraAt(camLat, camLon, camDist, {
      aspect: w / Math.max(1, h),
      offsetY: verticalOffset,
    });
  }

  let lastRenderAt = 0;
  let throttleTimer = 0;
  let settleTimer = 0;
  let resizeTimer = 0;
  let globeRafId = 0;
  let compRafId = 0;
  let pendingHighRes = true;

  let lastTipPos: { x: number; y: number } | null = null;
  let lastTipId: string | null = null;

  function drawOverlays(
    targetCtx: CanvasRenderingContext2D,
    w: number,
    h: number,
    cam: OgCamera,
    forSnapshot: boolean,
    includeTruth = true,
  ): { id: string; x: number; y: number }[] {
    const projected: { id: string; x: number; y: number }[] = [];

    // Subtle undersea cables.
    if (cables.length > 0) {
      targetCtx.save();
      targetCtx.strokeStyle = '#4b6482';
      targetCtx.globalAlpha = 0.28;
      targetCtx.lineWidth = forSnapshot ? 1.0 : 0.9;
      const mapped = new Path2D(), estimated = new Path2D();
      const maxJump = Math.max(w, h) * 0.2;
      for (const cable of cables) {
        const path = cable.approximate ? estimated : mapped;
        for (const line of cable.lines) {
          let penDown = false;
          let prevX = 0;
          let prevY = 0;
          for (let i = 0; i + 1 < line.length; i += 2) {
            const p = projectPointRect(cam, line[i + 1], line[i], 1.001, w, h);
            if (!p.visible) {
              penDown = false;
              continue;
            }
            if (!penDown || Math.hypot(p.x - prevX, p.y - prevY) > maxJump) {
              path.moveTo(p.x, p.y);
              penDown = true;
            } else {
              path.lineTo(p.x, p.y);
            }
            prevX = p.x;
            prevY = p.y;
          }
        }
      }
      targetCtx.stroke(mapped);
      targetCtx.setLineDash([6, 3]);
      targetCtx.stroke(estimated);
      targetCtx.restore();
    }

    // Server dots.
    for (const r of results) {
      const p = projectPointRect(cam, r.anchor.lat, r.anchor.lon, 1.003, w, h);
      if (!p.visible) continue;
      projected.push({ id: r.anchor.id, x: p.x, y: p.y });
      const active = !forSnapshot && r.anchor.id === hoverId;
      targetCtx.beginPath();
      targetCtx.arc(p.x, p.y, active ? 4 : 2.4, 0, Math.PI * 2);
      targetCtx.fillStyle = active ? '#8abbff' : '#d8e1eb';
      targetCtx.fill();
      if (active) {
        targetCtx.beginPath();
        targetCtx.arc(p.x, p.y, 7, 0, Math.PI * 2);
        targetCtx.strokeStyle = '#4c90f0';
        targetCtx.lineWidth = 1.6;
        targetCtx.stroke();
      }
    }

    // GPS accuracy check line & pin.
    const estPtForFlip = estimate ? projectPointRect(cam, estimate.center.lat, estimate.center.lon, 1.005, w, h) : null;
    const truthPtForFlip = truth ? projectPointRect(cam, truth.lat, truth.lon, 1.004, w, h) : null;
    const closeChips =
      Boolean(
        includeTruth &&
          estPtForFlip?.visible &&
          truthPtForFlip?.visible &&
          Math.hypot(truthPtForFlip.x - estPtForFlip.x, truthPtForFlip.y - estPtForFlip.y) < 110,
      );
    const gpsFlipLeft = closeChips && truthPtForFlip!.x < estPtForFlip!.x;
    const estFlipLeft = closeChips && !gpsFlipLeft;

    if (includeTruth && truth && truthEstCenter) {
      const pe = projectPointRect(cam, truthEstCenter.lat, truthEstCenter.lon, 1.004, w, h);
      const pt = truthPtForFlip!;
      if (pe.visible && pt.visible) {
        targetCtx.save();
        targetCtx.strokeStyle = '#4ae38e';
        targetCtx.setLineDash([4, 4]);
        targetCtx.lineWidth = 1.5;
        targetCtx.beginPath();
        targetCtx.moveTo(pe.x, pe.y);
        targetCtx.lineTo(pt.x, pt.y);
        targetCtx.stroke();
        targetCtx.restore();
      }
      if (pt.visible) {
        targetCtx.beginPath();
        targetCtx.arc(pt.x, pt.y, 5, 0, Math.PI * 2);
        targetCtx.fillStyle = '#4ae38e';
        targetCtx.fill();
        targetCtx.strokeStyle = '#111418';
        targetCtx.lineWidth = 1.5;
        targetCtx.stroke();
        if (!forSnapshot) {
          drawChip(targetCtx, t().pinYouGps, gpsFlipLeft ? pt.x - 10 : pt.x + 10, pt.y, '#4ae38e', gpsFlipLeft);
        }
      }
    }

    // VPN marker.
    if (vpn) {
      const pv = projectPointRect(cam, vpn.claim.lat, vpn.claim.lon, 1.004, w, h);
      if (pv.visible) {
        const col = vpn.ruledOut ? '#fa999c' : '#8abbff';
        targetCtx.beginPath();
        targetCtx.arc(pv.x, pv.y, 5, 0, Math.PI * 2);
        targetCtx.fillStyle = col;
        targetCtx.fill();
        targetCtx.strokeStyle = '#111418';
        targetCtx.lineWidth = 1.5;
        targetCtx.stroke();
        if (!forSnapshot) drawChip(targetCtx, vpn.claim.name, pv.x + 10, pv.y, col);
      }
    }

    // Estimate pin & crosshair.
    if (estimate) {
      const pe = projectPointRect(cam, estimate.center.lat, estimate.center.lon, 1.005, w, h);
      if (pe.visible) {
        targetCtx.save();
        targetCtx.strokeStyle = '#fff3cf';
        targetCtx.lineWidth = 1.6;
        targetCtx.beginPath();
        targetCtx.arc(pe.x, pe.y, 6, 0, Math.PI * 2);
        targetCtx.stroke();
        targetCtx.beginPath();
        targetCtx.moveTo(pe.x - 10, pe.y);
        targetCtx.lineTo(pe.x - 4, pe.y);
        targetCtx.moveTo(pe.x + 4, pe.y);
        targetCtx.lineTo(pe.x + 10, pe.y);
        targetCtx.moveTo(pe.x, pe.y - 10);
        targetCtx.lineTo(pe.x, pe.y - 4);
        targetCtx.moveTo(pe.x, pe.y + 4);
        targetCtx.lineTo(pe.x, pe.y + 10);
        targetCtx.stroke();
        targetCtx.beginPath();
        targetCtx.arc(pe.x, pe.y, 2.2, 0, Math.PI * 2);
        targetCtx.fillStyle = '#ffffff';
        targetCtx.fill();
        targetCtx.restore();
        if (!forSnapshot) {
          drawChip(targetCtx, t().pinEstimate, estFlipLeft ? pe.x - 12 : pe.x + 12, pe.y, '#f6f7f9', estFlipLeft);
        }
      }
    }

    return projected;
  }

  function drawComposite(): void {
    compRafId = 0;
    if (!ctx) return;
    const rect = container.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const dw = Math.round(rect.width * dpr);
    const dh = Math.round(rect.height * dpr);
    if (canvas.width !== dw || canvas.height !== dh) {
      canvas.width = dw;
      canvas.height = dh;
    }

    if (hasGlobeImage && offCtx) {
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(offCanvas, 0, 0, dw, dh);
      ctx.restore();
    } else {
      ctx.fillStyle = '#111418';
      ctx.fillRect(0, 0, dw, dh);
    }

    const cam = lastCam ?? makeCamera(rect.width, rect.height);
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    lastProjected = drawOverlays(ctx, rect.width, rect.height, cam, false);
    ctx.restore();
  }

  let offImg: ImageData | null = null;
  function renderGlobe(highRes: boolean): void {
    globeRafId = 0;
    if (!ctx) return;
    const rect = container.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const dw = Math.round(rect.width * dpr);
    const dh = Math.round(rect.height * dpr);
    const minDim = Math.max(1, Math.min(dw, dh));
    const targetShort = highRes
      ? Math.min(minDim, HIGH_RES_MAX_SHORT)
      : Math.min(minDim, dragging || pinching ? FAST_DRAG_SHORT : FAST_PING_SHORT);
    const scale = Math.min(1, targetShort / minDim);
    const ow = Math.max(1, Math.round(dw * scale));
    const oh = Math.max(1, Math.round(dh * scale));

    const cam = makeCamera(rect.width, rect.height);
    const rgba = renderGlobeRgba({
      cam,
      tex,
      width: ow,
      height: oh,
      discs,
      peakCenter: estimate ? estimate.center : null,
      sun: sunLatLon(),
      strokeScale: Math.max(1, oh / Math.max(1, rect.height)),
    });

    if (offCtx) {
      if (offCanvas.width !== ow || offCanvas.height !== oh || !offImg) {
        offCanvas.width = ow;
        offCanvas.height = oh;
        offImg = offCtx.createImageData(ow, oh);
      }
      offImg.data.set(rgba);
      offCtx.putImageData(offImg, 0, 0);
      hasGlobeImage = true;
    }

    lastCam = cam;
    drawComposite();
    lastRenderAt = performance.now();
  }

  function scheduleComposite(): void {
    if (!globeRafId && !compRafId) {
      compRafId = requestAnimationFrame(drawComposite);
    }
  }

  function armSettle(delayMs: number): void {
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = window.setTimeout(() => {
      settleTimer = 0;
      if (dragging || pinching) return;
      pendingHighRes = true;
      if (!globeRafId) globeRafId = requestAnimationFrame(() => renderGlobe(pendingHighRes));
    }, delayMs);
  }

  function scheduleGlobeRender(mode: 'fast' | 'throttled' | 'high'): void {
    if (mode === 'high') {
      if (throttleTimer) {
        clearTimeout(throttleTimer);
        throttleTimer = 0;
      }
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = 0;
      }
      pendingHighRes = true;
      if (!globeRafId) globeRafId = requestAnimationFrame(() => renderGlobe(pendingHighRes));
      return;
    }

    if (mode === 'fast') {
      if (throttleTimer) {
        clearTimeout(throttleTimer);
        throttleTimer = 0;
      }
      pendingHighRes = false;
      if (!globeRafId) globeRafId = requestAnimationFrame(() => renderGlobe(pendingHighRes));
      if (!dragging && !pinching) armSettle(SETTLE_DELAY_MS);
      return;
    }

    // 'throttled': fast preview during live pings, then crisp high-res settle pass.
    const elapsed = performance.now() - lastRenderAt;
    if (elapsed >= RENDER_THROTTLE_MS) {
      pendingHighRes = false;
      if (!globeRafId) globeRafId = requestAnimationFrame(() => renderGlobe(pendingHighRes));
    } else if (!throttleTimer) {
      throttleTimer = window.setTimeout(() => {
        throttleTimer = 0;
        pendingHighRes = false;
        if (!globeRafId) globeRafId = requestAnimationFrame(() => renderGlobe(pendingHighRes));
      }, RENDER_THROTTLE_MS - elapsed);
    }
    armSettle(RENDER_THROTTLE_MS);
  }

  function showTooltip(clientX: number, clientY: number, r: PingResult): void {
    lastTipPos = { x: clientX, y: clientY };
    lastTipId = r.anchor.id;
    tip.replaceChildren(...buildServerTooltipNodes(r, detours.get(r.anchor.id)));
    tip.hidden = false;
    const tipW = tip.offsetWidth;
    const tipH = tip.offsetHeight;
    const left = Math.min(window.innerWidth - tipW - 8, clientX + 16);
    const top = clientY + 18 + tipH > window.innerHeight - 8 ? clientY - tipH - 12 : clientY + 18;
    tip.style.transform = `translate(${Math.max(8, left)}px, ${Math.max(8, top)}px)`;
  }

  function refreshTooltip(): void {
    if (tip.hidden || !lastTipId || !lastTipPos) return;
    const match = results.find((r) => r.anchor.id === lastTipId);
    if (match) showTooltip(lastTipPos.x, lastTipPos.y, match);
  }

  function hideTooltip(): void {
    lastTipId = null;
    lastTipPos = null;
    tip.hidden = true;
  }

  canvas.addEventListener('pointerdown', (e) => {
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      // ignore if capture is unavailable
    }
    hideTooltip();
    callbacks.onInteract();

    if (activePointers.size === 1) {
      pinching = false;
      dragging = true;
      dragMoved = false;
      dragPointerId = e.pointerId;
      dragStartX = e.clientX;
      dragStartY = e.clientY;
      canvas.style.cursor = 'grabbing';
    } else if (activePointers.size === 2) {
      const [p1, p2] = [...activePointers.values()];
      pinching = true;
      dragging = false;
      dragMoved = true;
      dragPointerId = null;
      pinchStartSpan = Math.hypot(p1.x - p2.x, p1.y - p2.y);
      pinchStartDist = camDist;
      canvas.style.cursor = 'grabbing';
    }
  });

  canvas.addEventListener('pointermove', (e) => {
    if (activePointers.has(e.pointerId)) {
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }
    if (pinching && activePointers.size >= 2) {
      const [p1, p2] = [...activePointers.values()];
      const span = Math.hypot(p1.x - p2.x, p1.y - p2.y);
      if (span > 8 && pinchStartSpan > 8) {
        camDist = clampDist(pinchStartDist * (pinchStartSpan / span));
        scheduleGlobeRender('fast');
      }
      return;
    }
    if (dragging) {
      if (e.pointerId !== dragPointerId) return;
      const rect = canvas.getBoundingClientRect();
      const dx = e.clientX - dragStartX;
      const dy = e.clientY - dragStartY;
      dragStartX = e.clientX;
      dragStartY = e.clientY;
      if (Math.hypot(dx, dy) > 1) dragMoved = true;
      const halfTan = lastCam?.halfTan ?? HALF_TAN;
      const degPerPx = ((2 * Math.max(0.15, camDist - 1) * halfTan) / Math.max(200, rect.height)) * (180 / Math.PI);
      camLat = clampLat(camLat + dy * degPerPx);
      camLon = wrapLon(camLon - (dx * degPerPx) / Math.max(0.35, Math.cos((camLat * Math.PI) / 180)));
      scheduleGlobeRender('fast');
      return;
    }

    const rect = canvas.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    let bestId: string | null = null;
    let bestD = 12;
    for (const pt of lastProjected) {
      const d = Math.hypot(pt.x - px, pt.y - py);
      if (d < bestD) {
        bestD = d;
        bestId = pt.id;
      }
    }
    if (bestId !== hoverId) {
      hoverId = bestId;
      callbacks.onHoverServer(bestId);
      scheduleComposite();
    }
    if (bestId) {
      const match = results.find((r) => r.anchor.id === bestId);
      if (match) showTooltip(e.clientX, e.clientY, match);
      else hideTooltip();
    } else {
      hideTooltip();
    }
  });

  const endDrag = (e: PointerEvent) => {
    const hadPointer = activePointers.delete(e.pointerId);
    try {
      canvas.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    if (!hadPointer && !dragging && !pinching) return;

    if (pinching) {
      if (activePointers.size < 2) {
        pinching = false;
        const remaining = [...activePointers.entries()][0];
        if (remaining) {
          const [id, pt] = remaining;
          dragging = true;
          dragMoved = true;
          dragPointerId = id;
          dragStartX = pt.x;
          dragStartY = pt.y;
        } else {
          dragging = false;
          dragPointerId = null;
          canvas.style.cursor = 'grab';
          scheduleGlobeRender('high');
        }
      } else {
        // Re-baseline pinch span when lifting a 3rd finger so zoom never jumps.
        const [p1, p2] = [...activePointers.values()];
        pinchStartSpan = Math.hypot(p1.x - p2.x, p1.y - p2.y);
        pinchStartDist = camDist;
      }
      return;
    }

    if (!dragging || e.pointerId !== dragPointerId) return;
    const wasMoved = dragMoved;
    dragging = false;
    dragPointerId = null;
    canvas.style.cursor = 'grab';
    if (wasMoved) {
      scheduleGlobeRender('high');
    } else if (e.type === 'pointerup' && e.pointerType !== 'mouse') {
      const rect = canvas.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      let bestId: string | null = null;
      let bestD = 24;
      for (const pt of lastProjected) {
        const d = Math.hypot(pt.x - px, pt.y - py);
        if (d < bestD) {
          bestD = d;
          bestId = pt.id;
        }
      }
      if (bestId !== hoverId) {
        hoverId = bestId;
        callbacks.onHoverServer(bestId);
        scheduleComposite();
      }
      if (bestId) {
        const match = results.find((r) => r.anchor.id === bestId);
        if (match) showTooltip(e.clientX, e.clientY, match);
        else hideTooltip();
      } else {
        hideTooltip();
      }
    }
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
  canvas.addEventListener('pointerleave', () => {
    if (dragging || pinching) return;
    hideTooltip();
    if (hoverId !== null) {
      hoverId = null;
      callbacks.onHoverServer(null);
      scheduleComposite();
    }
  });

  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      callbacks.onInteract();
      const step = 1 + Math.min(0.12, 0.04 + 0.05 * Math.max(0, camDist - 1));
      camDist = clampDist(camDist * (e.deltaY > 0 ? step : 1 / step));
      scheduleGlobeRender('fast');
    },
    { passive: false },
  );

  window.addEventListener('resize', () => {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      resizeTimer = 0;
      scheduleGlobeRender('high');
    }, RESIZE_DEBOUNCE_MS);
  });

  function mergeInlandBorders(): void {
    if (!hiTex || !ogTex || !ogTex.lc || bordersMerged) return;
    const { w, h, land, coast } = hiTex;
    const lw = ogTex.w;
    const lh = ogTex.h;
    const lc = ogTex.lc;
    for (let y = 0; y < h; y++) {
      const ly = Math.min(lh - 1, y >> 1);
      const hiRow = y * w;
      const loRow = ly * lw;
      for (let x = 0; x < w; x++) {
        const i = hiRow + x;
        if (coast[i] === 0 && land[i] > 180) {
          const lx = Math.min(lw - 1, x >> 1);
          const b = (lc[loRow + lx] & 15) * 17;
          if (b > 0) coast[i] = Math.min(102, b);
        }
      }
    }
    bordersMerged = true;
    ogTex = null;
  }

  function loadImage(src: string): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
      const im = new Image();
      im.crossOrigin = 'anonymous';
      im.decoding = 'async';
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error(`failed to load ${src}`));
      im.src = src;
    });
  }

  const dataBase = `${import.meta.env.BASE_URL}data/`;
  // Load compact og-globe.bin first for fast initial paint & inland borders.
  fetch(`${dataBase}og-globe.bin`)
    .then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.arrayBuffer();
    })
    .then((buf) => decodeOgGlobeBin(new Uint8Array(buf)))
    .then((loaded) => {
      ogTex = loaded;
      if (hiTex) {
        mergeInlandBorders();
        tex = { ...hiTex, lightsStrength: 0.8 };
      } else {
        tex = loaded;
      }
      scheduleGlobeRender('high');
    })
    .catch((err) => console.warn('[roughly-here] 2D globe texture unavailable, using procedural sphere:', err));

  // Upgrade in parallel to full 4096x2048 land.png + lights.jpg matching the WebGL globe.
  Promise.all([loadImage(`${dataBase}land.png`), loadImage(`${dataBase}lights.jpg`)])
    .then(([landImg, lightsImg]) => {
      const w = landImg.naturalWidth;
      const h = landImg.naturalHeight;
      if (w < 16 || h < 16) throw new Error('invalid land.png dimensions');
      const tmp = document.createElement('canvas');
      tmp.width = w;
      tmp.height = h;
      const tctx = tmp.getContext('2d', { willReadFrequently: true });
      if (!tctx) {
        tmp.width = 0;
        tmp.height = 0;
        throw new Error('no 2d context for texture extraction');
      }

      const n = w * h;
      tctx.drawImage(landImg, 0, 0, w, h);
      const landData = tctx.getImageData(0, 0, w, h).data;
      const land = new Uint8Array(n);
      const coast = new Uint8Array(n);
      let landPx = 0;
      for (let i = 0; i < n; i++) {
        const lv = landData[i * 4];
        land[i] = lv;
        coast[i] = landData[i * 4 + 1];
        if (lv > 127) landPx++;
      }
      const landFrac = landPx / n;
      // Guard against Firefox RFP / Tor / Brave Shields returning poisoned all-white canvas pixels.
      if (landData[0] > 200 || landFrac < 0.12 || landFrac > 0.48) {
        tmp.width = 0;
        tmp.height = 0;
        throw new Error('canvas readback looks RFP-poisoned');
      }

      tctx.clearRect(0, 0, w, h);
      tctx.drawImage(lightsImg, 0, 0, w, h);
      const lightData = tctx.getImageData(0, 0, w, h).data;
      const lights = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        lights[i] = lightData[i * 4];
      }
      tmp.width = 0;
      tmp.height = 0;

      hiTex = { w, h, land, coast, lights };
      bordersMerged = false;
      mergeInlandBorders();
      tex = { ...hiTex, lightsStrength: 0.8 };
      scheduleGlobeRender('high');
    })
    .catch((err) => console.warn('[roughly-here] 4K 2D texture upgrade skipped:', err));

  // Initial paint.
  onLang(() => {
    syncCanvasAria();
    refreshTooltip();
    scheduleComposite();
  });
  onUnits(() => refreshTooltip());
  scheduleGlobeRender('high');

  return {
    isFallback: true,
    setResults(nextResults, nextEstimate) {
      results = nextResults;
      estimate = nextEstimate;
      discs = toShareDiscs(nextResults, nextEstimate);
      scheduleGlobeRender('throttled');
    },
    setVpn(verdict) {
      vpn = verdict;
      scheduleComposite();
    },
    setTruth(nextTruth, estimateCenter) {
      truth = nextTruth;
      truthEstCenter = estimateCenter;
      scheduleComposite();
    },
    setHoverServer(id) {
      if (hoverId !== id) {
        hoverId = id;
        scheduleComposite();
      }
      if (!id) {
        hideTooltip();
        return;
      }
      const match = results.find((r) => r.anchor.id === id);
      const pt = lastProjected.find((p) => p.id === id);
      if (match && pt) {
        const rect = canvas.getBoundingClientRect();
        showTooltip(rect.left + pt.x, rect.top + pt.y, match);
      }
    },
    setCables(nextCables) {
      cables = nextCables;
      scheduleComposite();
    },
    setRoutes() {},
    setDetours(nextDetours) {
      detours = nextDetours;
    },
    flyTo(target, opts) {
      camLat = clampLat(target.lat);
      camLon = wrapLon(target.lon);
      if (opts?.distance !== undefined) camDist = clampDist(opts.distance);
      scheduleGlobeRender('high');
    },
    zoomBy(factor) {
      camDist = clampDist(camDist * factor);
      scheduleGlobeRender('high');
    },
    cameraDistance: () => camDist,
    setSpin() {},
    setVerticalOffset(fraction) {
      const next = Math.max(-0.25, Math.min(0.25, Number.isFinite(fraction) ? fraction : 0));
      if (Math.abs(next - verticalOffset) <= 0.001) return;
      verticalOffset = next;
      scheduleGlobeRender('fast');
    },
    snapshot(target, distance, opts) {
      const size = 630;
      const out = document.createElement('canvas');
      out.width = size;
      out.height = size;
      const sctx = out.getContext('2d');
      if (!sctx) return out;
      const cam = cameraAt(target.lat, target.lon, distance);
      const rgba = renderGlobeRgba({
        cam,
        tex,
        width: size,
        height: size,
        discs,
        peakCenter: estimate ? estimate.center : target,
        sun: sunLatLon(),
      });
      const img = new ImageData(new Uint8ClampedArray(rgba.buffer as ArrayBuffer), size, size);
      sctx.putImageData(img, 0, 0);
      drawOverlays(sctx, size, size, cam, true, opts?.includeTruth !== false);
      return out;
    },
    reset() {
      results = [];
      estimate = null;
      discs = [];
      vpn = null;
      truth = null;
      truthEstCenter = null;
      hoverId = null;
      detours = new Map();
      activePointers.clear();
      dragging = false;
      pinching = false;
      dragPointerId = null;
      hideTooltip();
      scheduleGlobeRender('high');
    },
  };
}
