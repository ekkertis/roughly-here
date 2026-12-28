import type { PingResult } from '../types';

/** One vote per anchor per independent run. Keep all metadata from the
 * middle observation, including the distance bounds and timer precision. */
export function medianOfThree(first: PingResult[], second: PingResult[], third: PingResult[]): PingResult[] {
  const byId = (run: PingResult[]) => new Map(mergePingResults([], run).map((r) => [r.anchor.id, r]));
  const b = byId(second);
  const c = byId(third);
  const results: PingResult[] = [];
  for (const [id, x] of byId(first)) {
    const y = b.get(id);
    const z = c.get(id);
    if (y && z) results.push([x, y, z].sort((l, r) => l.rttMs - r.rttMs)[1]);
  }
  return results;
}

/**
 * Merges two sets of ping results by anchor ID, keeping the fastest valid positive RTT seen
 * for each server. Preserves `prev` ordering and appends new anchors from `next`.
 * Does not mutate either input array.
 */
export function mergePingResults(prev: PingResult[], next: PingResult[]): PingResult[] {
  const merged = prev.slice();
  const byId = new Map<string, number>();
  for (let i = 0; i < merged.length; i++) {
    byId.set(merged[i].anchor.id, i);
  }
  for (const result of next) {
    if (!Number.isFinite(result.rttMs) || result.rttMs <= 0) continue;
    const idx = byId.get(result.anchor.id);
    if (idx === undefined) {
      byId.set(result.anchor.id, merged.length);
      merged.push(result);
    } else {
      const prevRtt = merged[idx].rttMs;
      if (!Number.isFinite(prevRtt) || prevRtt <= 0 || result.rttMs < prevRtt) {
        merged[idx] = result;
      }
    }
  }
  return merged;
}
