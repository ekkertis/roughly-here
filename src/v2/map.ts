import type { LatLon } from '../types';
import { profiles } from './models';

export const colors = ['#60dcf2', '#ffc575', '#bba1ff', '#79e5a6'];
const wrap = (lon: number) => (lon % 360 + 540) % 360 - 180;
const midpoint = (values: number[]) => (Math.min(...values) + Math.max(...values)) / 2;

// The project's equirectangular land mask is local. No map provider sees a pin.
export function comparisonMap(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return () => { canvas.hidden = true; };
  const img = new Image();
  img.crossOrigin = 'anonymous';
  let points: (LatLon | null)[] = [];
  let check: LatLon | null = null;
  let active = -1;
  img.onload = draw;
  img.src = '/data/land.png';
  const observer = new ResizeObserver(draw);
  observer.observe(canvas);
  function draw() {
    if (!ctx || !canvas.clientWidth) return;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    ctx.scale(dpr, dpr);
    const visible = [...points, check].filter((x): x is LatLon => !!x);
    const extent = visible.length ? visible : profiles;
    const ref = extent[0].lon;
    const lons = extent.map((p) => wrap(p.lon - ref));
    const lon = ref + midpoint(lons);
    const lat = midpoint(extent.map((p) => p.lat));
    const cos = Math.max(0.2, Math.cos(lat * Math.PI / 180));
    const scale = Math.min(
      (w - 80) / Math.max(6, ...extent.map((p) => 2 * Math.abs(wrap(p.lon - lon)) * cos)),
      (h - 64) / Math.max(5, ...extent.map((p) => 2 * Math.abs(p.lat - lat))),
    );
    const sx = cos * scale, sy = scale;
    const project = (p: LatLon) => ({ x: w / 2 + wrap(p.lon - lon) * sx, y: h / 2 + (lat - p.lat) * sy });
    if (img.naturalWidth) {
      const left = w / 2 + (-180 - wrap(lon)) * sx, top = h / 2 + (lat - 90) * sy;
      for (let i = -1; i <= 1; i++) ctx.drawImage(img, left + i * 360 * sx, top, 360 * sx, 180 * sy);
      const texture = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const data = texture.data;
      for (let i = 0; i < data.length; i += 4) {
        const land = data[i] / 255, coast = data[i + 1] / 255;
        data[i] = 12 + 19 * land + 26 * coast;
        data[i + 1] = 27 + 29 * land + 40 * coast;
        data[i + 2] = 43 + 30 * land + 40 * coast;
        data[i + 3] = 255;
      }
      ctx.putImageData(texture, 0, 0);
    }
    ctx.strokeStyle = '#84c9e318';
    ctx.beginPath();
    for (const [step, offset, len, vertical] of [[sx, lon, w, 1], [sy, -lat, h, 0]]) {
      const size = [1, 2, 5, 10, 20, 45, 90].find((v) => step * v > 42) ?? 90;
      for (let j = (len / 2 - offset * step) % (step * size); j < len; j += step * size) {
        ctx.moveTo(vertical ? j : 0, vertical ? 0 : j);
        ctx.lineTo(vertical ? j : w, vertical ? h : j);
      }
    }
    ctx.stroke();
    const taken: { x: number; y: number }[] = [];
    const circle = (x: number, y: number, r: number, color: string) => {
      ctx!.beginPath();
      ctx!.arc(x, y, r, 0, Math.PI * 2);
      ctx!.fillStyle = color;
      ctx!.fill();
    };
    if (!points.length) {
      for (const p of profiles) {
        const { x, y } = project(p);
        if (taken.some((t) => Math.hypot(t.x - x, t.y - y) < 7)) continue;
        circle(x, y, 8, '#6be1ef28');
        circle(x, y, 3.5, colors[0]);
        taken.push({ x, y });
        if (['Reykjavík', 'Toronto', 'Stockholm', 'Paris'].includes(p.city)) {
          ctx.font = '500 12px system-ui';
          ctx.fillStyle = '#e4f6ff';
          ctx.fillText(p.city, Math.max(5, Math.min(w - 69, x - 18)), y + (p.city === 'Paris' ? 20 : -13));
        }
      }
      return;
    }
    if (check) {
      const { x, y } = project(check);
      taken.push({ x, y });
      circle(x, y, 8, '#fcfcfc');
      circle(x, y, 4, '#111926');
    }
    points.forEach((p, i) => {
      if (!p) return;
      const pin = project(p);
      let { x, y } = pin;
      for (let k = 0; k < 60 && taken.some((t) => Math.hypot(t.x - x, t.y - y) < 30); k++) {
        const a = k * Math.PI / 6, r = 32 + Math.floor(k / 12) * 12;
        x = Math.max(16, Math.min(w - 16, pin.x + r * Math.cos(a)));
        y = Math.max(16, Math.min(h - 16, pin.y + r * Math.sin(a)));
      }
      taken.push({ x, y });
      const color = colors[i];
      ctx!.globalAlpha = active < 0 || active === i ? 1 : 0.7;
      ctx!.strokeStyle = color;
      ctx!.lineWidth = 1.5;
      ctx!.beginPath();
      ctx!.moveTo(pin.x, pin.y);
      ctx!.lineTo(x, y);
      ctx!.stroke();
      if (active === i) circle(x, y, 19, color + '40');
      circle(x, y, 13, '#091624');
      circle(x, y, 11, color);
      ctx!.fillStyle = '#071525';
      ctx!.font = 'bold 13px system-ui';
      ctx!.textAlign = 'center';
      ctx!.fillText('ABCD'[i], x, y + 4.5);
      ctx!.globalAlpha = 1;
    });
  }
  draw();
  return (next: (LatLon | null)[] = [], truth: LatLon | null = null, selected = -1) => {
    points = next;
    check = truth;
    active = selected;
    draw();
  };
}
