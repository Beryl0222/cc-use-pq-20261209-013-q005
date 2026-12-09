const DEGREES = 180 / Math.PI;

/**
 * Great-circle angle between two line-of-sight directions. Azimuth is treated
 * as longitude, so a segment ending at 359 degrees and the next one starting at
 * 1 degree stay continuous across due north instead of wrapping the long way.
 */
export function directionAngle(aAzimuth: number, aElevation: number, bAzimuth: number, bElevation: number): number {
  const aEl = aElevation / DEGREES;
  const bEl = bElevation / DEGREES;
  const azDiff = (aAzimuth - bAzimuth) / DEGREES;
  const elDiff = aEl - bEl;
  const haversine = Math.sin(elDiff / 2) ** 2
    + Math.cos(aEl) * Math.cos(bEl) * Math.sin(azDiff / 2) ** 2;
  return 2 * Math.asin(Math.sqrt(Math.max(0, Math.min(1, haversine)))) * DEGREES;
}
