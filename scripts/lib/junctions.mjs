// A spur can terminate on an interior vertex of another way. Only match
// endpoints on *the same system*, never intersections of unrelated cables.
// The original OSM import simplified ways independently and rounded them to
// 0.01 degrees. Allow at most 500 m of error for a lost intermediate vertex.
export function splitJunctions(lines) {
  if (lines.length < 2) return lines;
  const tips = lines.flatMap(l => [l.slice(0, 2), l.slice(-2)]);
  const count = new Map();
  for (const tip of tips) count.set(String(tip), (count.get(String(tip)) || 0) + 1);
  const cuts = lines.map(() => []);
  for (const [k, tip] of tips.entries()) {
    if (count.get(String(tip)) !== 1) continue;
    const [x, y] = tip;
    const factor = Math.cos(y * Math.PI / 180);
    let best;
    lines.forEach((line, index) => {
      if (index === Math.floor(k / 2)) return;
      for (let j = 0; j + 3 < line.length; j += 2) {
        const ax = (line[j] - x) * factor, ay = line[j + 1] - y;
        const dx = (line[j + 2] - line[j]) * factor, dy = line[j + 3] - line[j + 1];
        if (Math.abs(line[j + 2] - line[j]) > 180 || !(dx || dy)) continue;
        const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy)));
        const at = j + 2 * t;
        if (at <= 0 || at >= line.length - 2) continue;
        const km = Math.hypot(ax + t * dx, ay + t * dy) * 111.2;
        if (km <= 0.5 && (!best || km < best.km)) best = { index, km, at, tip };
      }
    });
    if (best) cuts[best.index].push(best);
  }
  return lines.flatMap((line, index) => {
    let start = 0, prefix = [];
    const parts = [];
    for (const { at, tip } of cuts[index].sort((a, b) => a.at - b.at)) {
      parts.push([...prefix, ...line.slice(start, 2 * Math.ceil(at / 2)), ...tip]);
      prefix = tip;
      start = 2 * (Math.floor(at / 2) + 1);
    }
    return [...parts, [...prefix, ...line.slice(start)]];
  });
}
