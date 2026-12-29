export const EARTH_RADIUS_KM: number;
export const SAMPLE_KM: number;
export const MAX_WATER_RUN_KM: number;
export const MAX_WATER_SHARE: number;
export const MAX_LAND_KM: number;
export const COS_MAX_LAND: number;

export function isOverLand(
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  isLand: (lat: number, lon: number) => boolean,
  checkEndpoints?: boolean,
): boolean;
export function inOutline(lon: number, lat: number, ring: number[][]): boolean;
