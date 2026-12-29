// Pointing at (or tapping on touch) things on the globe. A server shows its timing and lights up
// its distance limit; a cable shows its name and mapped length. Servers win when both are under
// the pointer. The server list can also drive the highlight (focus), so list and globe stay in step.
import * as THREE from 'three';
import { inUnits, onUnits, units } from '../units';
import { onLang, t } from '../i18n';
import { buildServerTooltipNodes, WHOLE_GLOBE_KM } from '../anchors/display';
import type { CableRecord } from '../data';
import { circleLoop, EARTH_RADIUS_KM, GLOBE_RADIUS, latLonToVec3 } from '../geo';
import type { GlobeHandle, PingResult } from '../types';
import './hover.css';

const MAX_STEP_RAD = (1 * Math.PI) / 180;
const FOCUS_RADIUS = GLOBE_RADIUS * 1.021; // above the heat markers
const TAP_SLOP_PX = 8;
const TAP_MAX_MS = 450;
const GRID_COLS = 36;
const GRID_ROWS = 18;
const DEG = Math.PI / 180;

export interface HoverHandle {
  object: THREE.Object3D;
  update(): void;
  /** The servers that have replied so far (empty to clear). */
  setServers(results: PingResult[]): void;
  /** Load or replace cable geometry for hover/tap detection without recreating the overlay. */
  setCables(cables: CableRecord[]): void;
  /** Highlight a server by id from outside (the list), or null to release it. */
  focus(id: string | null): void;
  /**
   * For each server id, how many times longer than a straight line its path was (null when the
   * server is too close for the figure to mean anything). Shown in the server's label.
   */
  setDetours(detours: Map<string, number | null>): void;
  /** Removes DOM nodes, event listeners, and GPU resources. */
  dispose(): void;
}

interface CableIndex {
  cables: CableRecord[];
  px: Float32Array;
  py: Float32Array;
  pz: Float32Array;
  owner: Uint16Array;
  offsets: Int32Array;
  items: Int32Array;
}

function buildCableIndex(cables: CableRecord[]): CableIndex {
  const pxArr: number[] = [];
  const pyArr: number[] = [];
  const pzArr: number[] = [];
  const ownerArr: number[] = [];
  const buckets: number[][] = Array.from({ length: GRID_ROWS * GRID_COLS }, () => []);
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();

  cables.forEach((cable, ci) => {
    for (const line of cable.lines) {
      for (let i = 0; i + 3 < line.length; i += 2) {
        latLonToVec3(line[i + 1], line[i], 1, a);
        latLonToVec3(line[i + 3], line[i + 2], 1, b);
        const steps = Math.max(1, Math.ceil(a.angleTo(b) / MAX_STEP_RAD));
        // Skip duplicate interior polyline endpoints.
        for (let s = i === 0 ? 0 : 1; s <= steps; s++) {
          const x = a.x + ((b.x - a.x) * s) / steps;
          const y = a.y + ((b.y - a.y) * s) / steps;
          const z = a.z + ((b.z - a.z) * s) / steps;
          const l = Math.hypot(x, y, z);
          if (l <= 1e-6) continue;
          const nx = x / l;
          const ny = y / l;
          const nz = z / l;
          const idx = pxArr.length;
          pxArr.push(nx);
          pyArr.push(ny);
          pzArr.push(nz);
          ownerArr.push(ci);
          const lat = Math.asin(Math.max(-1, Math.min(1, ny))) / DEG;
          const lon = Math.atan2(nz, -nx) / DEG - 180;
          const wLon = (((lon + 180) % 360) + 360) % 360;
          const r = Math.min(GRID_ROWS - 1, Math.max(0, Math.floor((lat + 90) / 10)));
          const c = Math.min(GRID_COLS - 1, Math.max(0, Math.floor(wLon / 10)));
          buckets[r * GRID_COLS + c].push(idx);
        }
      }
    }
  });

  const offsets = new Int32Array(GRID_ROWS * GRID_COLS + 1);
  let total = 0;
  for (let i = 0; i < buckets.length; i++) {
    offsets[i] = total;
    total += buckets[i].length;
  }
  offsets[buckets.length] = total;
  const items = new Int32Array(total);
  for (let i = 0; i < buckets.length; i++) {
    const list = buckets[i];
    let p = offsets[i];
    for (let j = 0; j < list.length; j++) items[p++] = list[j];
  }

  return {
    cables,
    px: Float32Array.from(pxArr),
    py: Float32Array.from(pyArr),
    pz: Float32Array.from(pzArr),
    owner: Uint16Array.from(ownerArr),
    offsets,
    items,
  };
}

export function createHover(
  globe: GlobeHandle,
  host: HTMLElement,
  initialCables: CableRecord[],
  /** Called when the pointer moves onto or off a server on the globe. */
  onServer: (id: string | null) => void,
  opts?: { onDirty?: () => void },
): HoverHandle {
  let index = buildCableIndex(initialCables);
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();

  const object = new THREE.Group();
  object.name = 'hover';
  const line = (color: string, opacity: number) => {
    const m = new THREE.LineBasicMaterial({ color, transparent: true, opacity, depthWrite: false });
    m.toneMapped = false;
    return m;
  };
  const cableMat = line('#ffffff', 0.9);
  const corridorMat = new THREE.LineDashedMaterial({
    color: '#8de4ff', transparent: true, opacity: 0.95, depthWrite: false,
    toneMapped: false, dashSize: 0.68, gapSize: 0.32,
  });
  const ringMat = line('#8abbff', 0.95);
  const dotMat = line('#ffffff', 1);
  let cableLine: THREE.Group | null = null;
  let serverMark: THREE.Group | null = null;

  const tip = document.createElement('div');
  tip.className = 'sol-tip';
  tip.hidden = true;
  host.appendChild(tip);

  let servers: PingResult[] = [];
  let serverVecs: THREE.Vector3[] = [];
  /** What is highlighted now: a server id, a cable index, or nothing. */
  let shownServer: string | null = null;
  let shownCable = -1;
  /** Server id asked for by the list, which holds until released. */
  let focused: string | null = null;
  /** Server id under the hovering mouse pointer on the globe. */
  let pointed: string | null = null;
  /** Touch tap selection. */
  let tappedServer: string | null = null;
  let tappedCable = -1;
  let tapPos: { x: number; y: number } | null = null;
  let tapDown: { x: number; y: number; t: number } | null = null;
  let pointer: { x: number; y: number } | null = null;
  let dirty = false;
  let tipSizeDirty = true;
  let tipW = 0;
  let tipH = 0;
  let lastCursor = '';
  let disposed = false;

  const ray = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  const hit = new THREE.Vector3();
  const sphere = new THREE.Sphere(new THREE.Vector3(), GLOBE_RADIUS);
  const inverse = new THREE.Matrix4();
  const screen = new THREE.Vector3();

  const canvas = globe.renderer.domElement;
  let canvasRect = canvas.getBoundingClientRect();
  const updateRect = () => {
    canvasRect = canvas.getBoundingClientRect();
  };
  const resizeObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateRect) : null;
  resizeObserver?.observe(canvas);
  window.addEventListener('resize', updateRect);

  function pickAt(clientX: number, clientY: number): { server: string | null; cable: number } {
    let server: string | null = null;
    let cable = -1;
    if (canvasRect.width <= 0 || canvasRect.height <= 0) return { server, cable };
    ndc.set(((clientX - canvasRect.left) / canvasRect.width) * 2 - 1, -((clientY - canvasRect.top) / canvasRect.height) * 2 + 1);
    ray.setFromCamera(ndc, globe.camera);
    if (ray.ray.intersectSphere(sphere, hit)) {
      hit.applyMatrix4(inverse.copy(globe.globeGroup.matrixWorld).invert()).normalize();
      // a few pixels of slack, which is a wider angle the further out the camera is
      const slack = 0.004 + 0.011 * (globe.camera.position.length() - 1);
      let best = Math.cos(slack * 1.8);
      for (let i = 0; i < serverVecs.length; i++) {
        const dot = serverVecs[i].dot(hit);
        if (dot > best) {
          best = dot;
          server = servers[i].anchor.id;
        }
      }
      if (server === null && index.owner.length > 0) {
        best = Math.cos(slack);
        const lat = Math.asin(Math.max(-1, Math.min(1, hit.y))) / DEG;
        const lon = Math.atan2(hit.z, -hit.x) / DEG - 180;
        const wLon = (((lon + 180) % 360) + 360) % 360;
        const r0 = Math.min(GRID_ROWS - 1, Math.max(0, Math.floor((lat + 90) / 10)));
        const c0 = Math.min(GRID_COLS - 1, Math.max(0, Math.floor(wLon / 10)));
        for (let dr = -1; dr <= 1; dr++) {
          const r = r0 + dr;
          if (r < 0 || r >= GRID_ROWS) continue;
          for (let dc = -1; dc <= 1; dc++) {
            const c = (c0 + dc + GRID_COLS) % GRID_COLS;
            const bIdx = r * GRID_COLS + c;
            const end = index.offsets[bIdx + 1];
            for (let p = index.offsets[bIdx]; p < end; p++) {
              const i = index.items[p];
              const dot = index.px[i] * hit.x + index.py[i] * hit.y + index.pz[i] * hit.z;
              if (dot > best) {
                best = dot;
                cable = index.owner[i];
              }
            }
          }
        }
      }
    }
    return { server, cable };
  }

  function clearTap(): void {
    tappedServer = null;
    tappedCable = -1;
    tapPos = null;
  }

  const onPointerMove = (e: PointerEvent) => {
    if (e.pointerType === 'mouse') {
      // only a hovering mouse: not touch, not a drag
      pointer = e.buttons === 0 ? { x: e.clientX, y: e.clientY } : null;
      if (pointer) clearTap();
      dirty = true;
    } else if (tapDown && Math.hypot(e.clientX - tapDown.x, e.clientY - tapDown.y) > TAP_SLOP_PX) {
      tapDown = null;
      if (tappedCable >= 0) {
        clearTap();
        dirty = true;
        opts?.onDirty?.();
      }
    }
  };
  const onPointerLeave = () => {
    pointer = null;
    dirty = true;
    opts?.onDirty?.();
  };
  const onPointerDown = (e: PointerEvent) => {
    pointer = null;
    if (e.pointerType !== 'mouse') {
      tapDown = { x: e.clientX, y: e.clientY, t: performance.now() };
    } else {
      clearTap();
    }
    dirty = true;
  };
  const onPointerUp = (e: PointerEvent) => {
    if (e.pointerType === 'mouse' || !tapDown) return;
    const elapsed = performance.now() - tapDown.t;
    const dist = Math.hypot(e.clientX - tapDown.x, e.clientY - tapDown.y);
    tapDown = null;
    if (elapsed > TAP_MAX_MS || dist > TAP_SLOP_PX) return;
    const picked = pickAt(e.clientX, e.clientY);
    if (picked.server) {
      tappedServer = picked.server;
      tappedCable = -1;
      tapPos = { x: e.clientX, y: e.clientY };
      if (pointed !== picked.server) {
        pointed = picked.server;
        onServer(picked.server);
      }
    } else if (picked.cable >= 0) {
      tappedServer = null;
      tappedCable = picked.cable;
      tapPos = { x: e.clientX, y: e.clientY };
      if (pointed !== null) {
        pointed = null;
        onServer(null);
      }
    } else {
      clearTap();
      if (pointed !== null) {
        pointed = null;
        onServer(null);
      }
    }
    dirty = true;
  };
  const onPointerCancel = () => {
    tapDown = null;
  };
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerleave', onPointerLeave);
  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerCancel);

  function drop(obj: THREE.Object3D | null): void {
    if (!obj) return;
    object.remove(obj);
    obj.traverse((o) => (o as THREE.Line).geometry?.dispose());
  }

  function circle(center: THREE.Vector3, angle: number, material: THREE.Material): THREE.LineLoop {
    const n = Math.max(48, Math.min(360, Math.round(angle * 220)));
    const loop = circleLoop(center, angle, FOCUS_RADIUS, n, material);
    loop.renderOrder = 6;
    loop.frustumCulled = false;
    return loop;
  }

  function markServer(id: string | null): void {
    drop(serverMark);
    serverMark = null;
    const i = id === null ? -1 : servers.findIndex((r) => r.anchor.id === id);
    if (i < 0) return;
    serverMark = new THREE.Group();
    const at = serverVecs[i];
    serverMark.add(circle(at, 0.006, dotMat), circle(at, 0.013, dotMat));
    // the edge of "you cannot be further than this from here"
    if (servers[i].maxKm < WHOLE_GLOBE_KM) serverMark.add(circle(at, servers[i].maxKm / EARTH_RADIUS_KM, ringMat));
    object.add(serverMark);
  }

  function sections(ci: number) {
    const cable = index.cables[ci];
    const id = cable.extends ?? cable.id;
    return index.cables.filter(c => c.id === id || c.extends === id);
  }

  function markCable(ci: number): void {
    drop(cableLine);
    cableLine = null;
    if (ci < 0 || ci >= index.cables.length) return;
    cableLine = new THREE.Group();
    for (const part of sections(ci)) cableLine.add(highlight(part));
    object.add(cableLine);
  }

  function highlight(part: CableRecord) {
    const pos: number[] = [];
    const r = GLOBE_RADIUS * 1.005;
    for (const pts of part.lines) {
      for (let i = 0; i + 3 < pts.length; i += 2) {
        latLonToVec3(pts[i + 1], pts[i], 1, a);
        latLonToVec3(pts[i + 3], pts[i + 2], 1, b);
        const steps = Math.max(1, Math.ceil(a.angleTo(b) / MAX_STEP_RAD));
        let prev = a.clone();
        for (let s = 1; s <= steps; s++) {
          const q = a.clone().lerp(b, s / steps);
          if (q.lengthSq() <= 1e-12) continue;
          q.normalize();
          pos.push(prev.x * r, prev.y * r, prev.z * r, q.x * r, q.y * r, q.z * r);
          prev = q;
        }
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    const segment = new THREE.LineSegments(geo, part.approximate ? corridorMat : cableMat);
    if (part.approximate) {
      segment.computeLineDistances();
      const distances = geo.getAttribute('lineDistance');
      const factor = EARTH_RADIUS_KM / (r * Math.min(95, (part.km || 380) / 4));
      for (let i = 0; i < distances.count; i++) distances.setX(i, distances.getX(i) * factor);
    }
    segment.renderOrder = 4;
    segment.frustumCulled = false;
    return segment;
  }

  function row(label: string, value: string): HTMLElement {
    const div = document.createElement('div');
    div.className = 'sol-tip-row';
    const k = document.createElement('span');
    k.className = 'sol-tip-key';
    k.textContent = label;
    const v = document.createElement('span');
    v.textContent = value;
    div.append(k, v);
    return div;
  }

  function title(text: string): void {
    const t = document.createElement('div');
    t.className = 'sol-tip-title';
    t.textContent = text;
    tip.replaceChildren(t);
  }

  let detours = new Map<string, number | null>();

  function describeServer(id: string): void {
    const r = servers.find((s) => s.anchor.id === id);
    if (!r) return;
    tip.replaceChildren(...buildServerTooltipNodes(r, detours.get(id)));
    tipSizeDirty = true;
  }

  function describeCable(ci: number): void {
    if (!index.cables[ci]) return;
    const parts = sections(ci);
    const s = t();
    const source = parts.find(p => !p.extends) ?? parts[0];
    const label = parts.find(p => p.approximate && p.extends)?.name;
    title((label || source.name || s.tipUnnamedCable) + (parts.some(p => p.openEnd) ? ' · ' + s.tipOpenEnd : ''));
    for (const approx of [false, true]) {
      const km = parts.reduce((sum, p) => Boolean(p.approximate) === approx ? sum + (p.km || 0) : sum, 0);
      if (!km) continue;
      const dist = Math.round(inUnits(km)).toLocaleString('en-US') + ' ' + units();
      tip.append(row(approx ? s.tipApproxLength : s.tipMapped, approx ? '~' + dist : dist));
    }
    if (source.operator) tip.append(row(s.tipOperator, source.operator));
    tipSizeDirty = true;
  }

  function refreshShown(): void {
    if (disposed) return;
    if (shownServer) {
      describeServer(shownServer);
      dirty = true;
      opts?.onDirty?.();
    } else if (shownCable >= 0) {
      describeCable(shownCable);
      dirty = true;
      opts?.onDirty?.();
    }
  }

  const offUnits = onUnits(refreshShown);
  const offLang = onLang(refreshShown);

  function place(x: number, y: number): void {
    if (tipSizeDirty) {
      tipW = tip.offsetWidth;
      tipH = tip.offsetHeight;
      tipSizeDirty = false;
    }
    const left = Math.min(window.innerWidth - tipW - 8, x + 16);
    const top = y + 18 + tipH > window.innerHeight - 8 ? y - tipH - 12 : y + 18;
    tip.style.transform = `translate(${Math.max(8, left)}px, ${Math.max(8, top)}px)`;
  }

  function update(): void {
    if (disposed) return;
    // a server focused from the list or tapped on touch keeps its label pinned while the globe turns
    if (!dirty && !(pointer && globe.isBusy()) && !((focused || tappedServer) && !pointer)) return;
    dirty = false;

    let server: string | null = null;
    let cable = -1;
    if (pointer) {
      const picked = pickAt(pointer.x, pointer.y);
      server = picked.server;
      cable = picked.cable;
      if (server !== pointed) {
        pointed = server;
        onServer(server);
      }
    }

    const wantServer = server ?? focused ?? tappedServer;
    if (wantServer !== shownServer) {
      shownServer = wantServer;
      markServer(wantServer);
      if (wantServer) describeServer(wantServer);
    }
    const wantCable = wantServer ? -1 : (pointer ? cable : tappedCable);
    if (wantCable !== shownCable) {
      shownCable = wantCable;
      markCable(wantCable);
      if (wantCable >= 0) describeCable(wantCable);
    }
    const nextCursor = server || cable >= 0 ? 'pointer' : '';
    if (nextCursor !== lastCursor) {
      lastCursor = nextCursor;
      canvas.style.cursor = nextCursor;
    }

    if (shownServer && !server) {
      // driven by the list or touch tap: pin the label to the server, if it is on the near side
      const i = servers.findIndex((r) => r.anchor.id === shownServer);
      const at = i >= 0 ? serverVecs[i] : null;
      const world = at ? screen.copy(at).applyMatrix4(globe.globeGroup.matrixWorld) : null;
      if (world && world.dot(globe.camera.position) > 1.02) {
        world.project(globe.camera);
        tip.hidden = false;
        place(canvasRect.left + (world.x * 0.5 + 0.5) * canvasRect.width, canvasRect.top + (-world.y * 0.5 + 0.5) * canvasRect.height);
      } else tip.hidden = true;
    } else if (shownCable >= 0 && !pointer && tapPos) {
      tip.hidden = false;
      place(tapPos.x, tapPos.y);
    } else if ((shownServer || shownCable >= 0) && pointer) {
      tip.hidden = false;
      place(pointer.x, pointer.y);
    } else tip.hidden = true;
  }

  return {
    object,
    update,
    setServers(results) {
      servers = results;
      serverVecs = results.map((r) => latLonToVec3(r.anchor.lat, r.anchor.lon, 1));
      if (results.length === 0) {
        clearTap();
        focused = null;
        pointed = null;
        tip.hidden = true;
      }
      if (shownServer && !results.some((r) => r.anchor.id === shownServer)) {
        focused = null;
        tappedServer = null;
        shownServer = null;
        markServer(null);
      } else if (shownServer) {
        markServer(shownServer);
        describeServer(shownServer);
      }
      dirty = true;
    },
    setCables(nextCables) {
      index = buildCableIndex(nextCables);
      if (shownCable >= nextCables.length) {
        shownCable = -1;
        tappedCable = -1;
        markCable(-1);
      } else if (shownCable >= 0) {
        markCable(shownCable);
        describeCable(shownCable);
      }
      dirty = true;
    },
    setDetours(d) {
      detours = d;
      if (shownServer) {
        describeServer(shownServer);
        dirty = true;
      }
    },
    focus(id) {
      focused = id;
      if (id) clearTap();
      dirty = true;
    },
    dispose() {
      disposed = true;
      offUnits();
      offLang();
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerleave', onPointerLeave);
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('resize', updateRect);
      resizeObserver?.disconnect();
      drop(cableLine);
      drop(serverMark);
      cableMat.dispose();
      corridorMat.dispose();
      ringMat.dispose();
      dotMat.dispose();
      tip.remove();
    },
  };
}
