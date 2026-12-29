// Loaders for the files in public/data. Each is fetched once and shared.
import type { NetworkFile } from './network';
import { decodePeople } from './estimator';

export interface CableRecord {
  id: string;
  name: string;
  /** Each line is flat [lon, lat, lon, lat, ...] in degrees. */
  lines: number[][];
  /** Announced but not yet in service. */
  planned?: boolean;
  /** True when routed as an approximate ocean corridor between public landing cities. */
  approximate?: boolean;
  /** Additional geometric part of another record, grouped on hover. */
  extends?: string;
  /** Historical geometry excluded from the routing graph. */
  displayOnly?: boolean;
  /** At least one offshore end has no mapped continuation. */
  openEnd?: boolean;
  /** Mapped length, km. */
  km?: number;
  operator?: string;
}

function once<T>(path: string, pick: (json: unknown) => T): () => Promise<T> {
  let promise: Promise<T> | null = null;
  return () =>
    (promise ??= fetch(`${import.meta.env.BASE_URL}data/${path}`)
      .then((res) => {
        if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
        return res.json().then(pick);
      })
      .catch((err) => {
        promise = null;
        throw err;
      }));
}

export interface BorderEntry {
  name: string;
  lat: number;
  lon: number;
  area: number;
}

export interface BordersFile {
  countryLines: number[][];
  stateLines: number[][];
  countries: BorderEntry[];
  states: BorderEntry[];
}

export const loadCables = once('cables.json', (json) => {
  const data = json as { cables?: CableRecord[] } | CableRecord[];
  return Array.isArray(data) ? data : (data.cables ?? []);
});
export const loadNetwork = once('network.json', (json) => json as NetworkFile);
export const loadBorders = once('borders.json', (json) => json as BordersFile);
/** Where people live, from night lights: a hint for the estimator. */
export const loadPeople = once('people.json', (json) => decodePeople(json as { w: number; h: number; data: string }));
