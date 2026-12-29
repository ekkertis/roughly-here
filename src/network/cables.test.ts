import { expect, it } from 'vitest';
import file from '../../public/data/network.json';
import data from '../../public/data/cables.json';
import { createNetwork, offshoreEnds } from './index';
import type { CableRecord } from '../data';

const cables: CableRecord[] = data.cables;
const net = createNetwork(file);
const edges = Array.from({ length: file.edges.length / 5 }, (_, i) => {
  const [a, b, km, index, line] = file.edges.slice(i * 5, i * 5 + 5);
  return { a, b, km, index, line, id: cables[index].id };
});
const find = (id: string) => edges.filter(e => e.id === id);
const path = (lat: number, lon: number, toLat: number, toLon: number) =>
  net.routesFrom({ lat, lon }, [{ lat: toLat, lon: toLon }])[0]?.hops
    .filter(h => h.kind === 'cable').map(h => cables[h.cable!].id);

it('keeps map and graph line indices aligned and excludes historical segments', () => {
  expect(file.cableCount).toBe(cables.length);
  expect(new Set(cables.map(c => c.id)).size).toBe(cables.length);
  for (const e of edges) {
    const c = cables[e.index];
    expect(c.lines[e.line]?.length, c.id).toBeGreaterThanOrEqual(4);
    expect(c.displayOnly || c.planned).toBeFalsy();
    expect(e.km).toBeGreaterThan(0);
  }
  expect(find('cantat-3-is')).toHaveLength(0);
});

it('joins the four Atlantic extensions and NO-UK to shore at both ends', () => {
  for (const id of ['hibernia-a-west', 'hibernia-d-west', 'ac1-a-west', 'flag-atlantic-south-west', 'no-uk-west']) {
    const [leg] = find(id);
    const c = cables[leg.index];
    const [mapped] = find(c.extends!);
    expect(c.approximate).toBe(true);
    expect(leg.a).toBe(mapped.b);
    expect(c.lines[0].slice(0, 2)).toEqual(cables[mapped.index].lines[0].slice(-2));
    expect(file.nodeHub[leg.a]).toBe(-1);
    expect(file.nodeHub[mapped.a]).toBeGreaterThanOrEqual(0);
    expect(file.nodeHub[leg.b]).toBeGreaterThanOrEqual(0);
  }
  const open = offshoreEnds(file).map(e => cables[e.cable].id);
  for (const id of ['farice', 'iris', 'danice-seg-1', 'danice-seg-2', 'greenland-connect',
    'hibernia-a', 'hibernia-d', 'atlantic-crossing-1-ac1-seg-a', 'flag-atlantic-south']) {
    expect(open).not.toContain(id);
  }
});

it('routes across the shared FARICE-1 branch and the Landeyjar landing', () => {
  expect(path(65.28, -13.98, 62.24, -6.93)).toEqual(['farice', 'farice']);
  expect(path(62.24, -6.93, 65.28, -13.98)).toEqual(['farice', 'farice']);
  expect(path(65.28, -13.98, 58.59, -3.37)).toEqual(['farice', 'farice']);
  expect(find('danice-seg-1')[0].b).toBe(find('danice-seg-2')[0].a);
  expect(find('danice-seg-1')[0].a).toBe(find('greenland-connect')[0].a);
  expect(path(63.87, -21.35, 53.27, -9.02)).toEqual(['iris']);
});

it('reaches the mainland from a small island only by cable, without snapping the nearby sea to land', () => {
  expect(path(63.44, -20.27, 53.35, -6.26)).toEqual(['heimaey-landeyjar', 'iris']);
  expect(path(64.175, -51.739, 63.44, -20.27)).toEqual(['greenland-connect', 'greenland-connect', 'heimaey-landeyjar']);
  expect(path(63.44, -20.27, 63.43, -20.28)).toEqual([]);
  expect(path(63.47, -20.27, 53.35, -6.26)).toBeUndefined();
});
