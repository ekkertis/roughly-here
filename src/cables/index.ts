// Undersea cables: one LineSegments draw call, pulses animated in the shader.
import * as THREE from 'three';
import { EARTH_RADIUS_KM, GLOBE_RADIUS, latLonToVec3 } from '../geo';
import { loadCables, type CableRecord } from '../data';
import type { CablesHandle } from '../types';
import { cableParams } from './params';
import { prefersReducedMotion } from '../motion';

/** Longest arc drawn as one straight segment, radians. Keeps lines hugging the sphere. */
const MAX_STEP_RAD = (1.5 * Math.PI) / 180;

const VERT = /* glsl */ `
  attribute float aDash;    // cycle count, zero on mapped segments
  attribute float aDist;   // km along this line
  attribute float aPhase;  // per-cable random 0..1
  uniform float uRadius;
  varying float vDash;
  varying float vDist;
  varying float vPhase;
  void main() {
    vDash = aDash;
    vDist = aDist;
    vPhase = aPhase;
    // position is a unit direction; altitude is applied here so it can be tuned live
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position * uRadius, 1.0);
  }
`;

const FRAG = /* glsl */ `
  uniform vec3 uLineColor;
  uniform vec3 uPulseColor;
  uniform float uLineOpacity;
  uniform float uPulseBrightness;
  uniform float uPulseLength;  // km
  uniform float uSpacing;      // km between pulses, <= 0 disables pulses
  uniform float uShift;        // travelled distance / spacing, wrapped to 0..1
  uniform float uVariation;
  varying float vDash;
  varying float vDist;
  varying float vPhase;

  float hash(float x) { return fract(sin(x * 91.3458) * 47453.5453); }

  void main() {
    if (fract(vDash) > 0.68) discard;
    float vary = 1.0 - uVariation * hash(vPhase + 0.37);
    vec3 col = uLineColor * uLineOpacity * vary;

    if (uSpacing > 0.0) {
      // half the cables carry light the other way
      float dir = hash(vPhase + 0.11) < 0.5 ? -1.0 : 1.0;
      float f = fract(dir * vDist / uSpacing - uShift + vPhase);
      // u: 0 at the tail end, 1 at the head
      float u = f * uSpacing / max(uPulseLength, 1.0);
      float pulse = (u > 0.0 && u < 1.0) ? (u * u * sqrt(u)) * (1.0 - smoothstep(0.93, 1.0, u)) : 0.0;
      float pv = 1.0 - 0.6 * uVariation * hash(vPhase + 0.71);
      col += uPulseColor * pulse * uPulseBrightness * pv;
      // faint white-hot core at the head (avoids pow(0.0, 4.0) NaN on mobile GPUs)
      float p2 = pulse * pulse;
      col += vec3(1.0) * (p2 * p2) * uPulseBrightness * 0.25;
    }
    gl_FragColor = vec4(col, 1.0);
    #include <colorspace_fragment>
  }
`;

function buildGeometry(cables: CableRecord[]): THREE.BufferGeometry {
  const pos: number[] = [];
  const dist: number[] = [];
  const phase: number[] = [];
  const dash: number[] = [];
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const p = new THREE.Vector3();
  const q = new THREE.Vector3();
  const perp = new THREE.Vector3();

  for (const cable of cables) {
    const cablePhase = Math.random();
    const cycle = Math.min(95, (cable.km || 380) / 4);
    for (const line of cable.lines) {
      let km = 0;
      for (let i = 0; i + 3 < line.length; i += 2) {
        // Unit vectors: working in 3D means a +-180 longitude jump is automatically the
        // short way round, and slerp keeps every segment on the great circle.
        latLonToVec3(line[i + 1], line[i], 1, a);
        latLonToVec3(line[i + 3], line[i + 2], 1, b);
        const angle = a.angleTo(b);
        if (!(angle > 1e-7)) continue;
        const steps = Math.max(1, Math.ceil(angle / MAX_STEP_RAD));
        const sinA = Math.sin(angle);
        const antipodal = angle > Math.PI - 1e-3;
        if (antipodal) {
          perp.set(0, 1, 0).cross(a);
          if (perp.lengthSq() < 1e-8) perp.set(1, 0, 0).cross(a);
          perp.normalize();
        }
        p.copy(a);
        for (let s = 1; s <= steps; s++) {
          const t = s / steps;
          if (s === steps) q.copy(b);
          else if (angle < 1e-3) q.copy(a).lerp(b, t).normalize();
          else if (antipodal) {
            q.copy(a).multiplyScalar(Math.cos(t * angle)).addScaledVector(perp, Math.sin(t * angle)).normalize();
          } else {
            const wa = Math.sin((1 - t) * angle) / sinA;
            const wb = Math.sin(t * angle) / sinA;
            q.set(a.x * wa + b.x * wb, a.y * wa + b.y * wb, a.z * wa + b.z * wb).normalize();
          }
          const segKm = (angle / steps) * EARTH_RADIUS_KM;
          pos.push(p.x, p.y, p.z, q.x, q.y, q.z);
          dist.push(km, km + segKm);
          if (cable.approximate) dash.push(km / cycle, (km + segKm) / cycle);
          else dash.push(0, 0);
          phase.push(cablePhase, cablePhase);
          km += segKm;
          p.copy(q);
        }
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('aDist', new THREE.Float32BufferAttribute(dist, 1));
  geo.setAttribute('aDash', new THREE.Float32BufferAttribute(dash, 1));
  geo.setAttribute('aPhase', new THREE.Float32BufferAttribute(phase, 1));
  geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), GLOBE_RADIUS * 1.1);
  return geo;
}

export async function createCables(): Promise<CablesHandle> {
  const object = new THREE.Group();
  object.name = 'cables';

  let cables: CableRecord[] = [];
  try {
    cables = await loadCables();
  } catch (err) {
    console.warn('cables: could not load data/cables.json (run `node scripts/fetch-cables.mjs`)', err);
  }

  let lastSpacing = prefersReducedMotion() || cableParams.pulseDensity <= 0 ? 0 : 10000 / cableParams.pulseDensity;
  const uniforms = {
    uRadius: { value: GLOBE_RADIUS * (1 + Math.max(0, cableParams.altitude)) },
    uLineColor: { value: new THREE.Color(cableParams.lineColor) },
    uPulseColor: { value: new THREE.Color(cableParams.pulseColor) },
    uLineOpacity: { value: cableParams.lineOpacity },
    uPulseBrightness: { value: cableParams.pulseBrightness },
    uPulseLength: { value: Math.max(1, cableParams.pulseLength) },
    uSpacing: { value: lastSpacing },
    uShift: { value: 0 },
    uVariation: { value: THREE.MathUtils.clamp(cableParams.variation, 0, 1) },
  };

  const material = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: VERT,
    fragmentShader: FRAG,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    depthTest: true,
    toneMapped: false,
  });

  const lines = new THREE.LineSegments(buildGeometry(cables), material);
  lines.name = 'cable-lines';
  lines.frustumCulled = false;
  lines.renderOrder = 2;
  object.add(lines);
  object.visible = cableParams.visible;

  /** Pulse travel measured in spacings, accumulated so speed changes never make pulses jump. */
  let shift = Math.random();
  uniforms.uShift.value = shift;

  function update(_t: number, dt: number): void {
    if (!object.visible) return;
    const spacing = prefersReducedMotion() || cableParams.pulseDensity <= 0 ? 0 : 10000 / cableParams.pulseDensity;
    if (spacing !== lastSpacing) {
      lastSpacing = spacing;
      uniforms.uSpacing.value = spacing;
    }
    if (spacing > 0) {
      shift = (shift + (cableParams.pulseSpeed * dt) / spacing) % 1;
      if (shift < 0) shift += 1;
      uniforms.uShift.value = shift;
    }
  }

  return { object, update };
}
