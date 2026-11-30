import * as THREE from 'three';

export function polygonSignedArea(poly: THREE.Vector2[]): number {
  let area = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    area += a.x * b.y - b.x * a.y;
  }
  return area * 0.5;
}

export function pointInPolygon(pt: THREE.Vector2, poly: THREE.Vector2[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x;
    const yi = poly[i].y;
    const xj = poly[j].x;
    const yj = poly[j].y;
    const intersect =
      yi > pt.y !== yj > pt.y && pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Returns true if open segments (a, b) and (c, d) properly cross each other.
 * Shared endpoints are allowed (not considered a crossing).
 */
export function segmentsProperlyIntersect(
  a: THREE.Vector2,
  b: THREE.Vector2,
  c: THREE.Vector2,
  d: THREE.Vector2,
  eps = 1e-4,
): boolean {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const cdx = d.x - c.x;
  const cdy = d.y - c.y;

  const denom = abx * cdy - aby * cdx;
  if (Math.abs(denom) < 1e-8) return false;

  const acx = c.x - a.x;
  const acy = c.y - a.y;
  const t = (acx * cdy - acy * cdx) / denom;
  const u = (acx * aby - acy * abx) / denom;

  return t > eps && t < 1 - eps && u > eps && u < 1 - eps;
}

export function projectPointToSegment2D(
  p: THREE.Vector2,
  a: THREE.Vector2,
  b: THREE.Vector2,
): { point: THREE.Vector2; t: number; dist: number } {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const lenSq = abx * abx + aby * aby;
  if (lenSq < 1e-8) {
    return { point: a.clone(), t: 0, dist: p.distanceTo(a) };
  }
  const t = THREE.MathUtils.clamp(((p.x - a.x) * abx + (p.y - a.y) * aby) / lenSq, 0, 1);
  const projX = a.x + abx * t;
  const projY = a.y + aby * t;
  return {
    point: new THREE.Vector2(projX, projY),
    t,
    dist: Math.hypot(p.x - projX, p.y - projY),
  };
}

export function distToSegment2D(
  p: THREE.Vector2,
  a: THREE.Vector2,
  b: THREE.Vector2,
): number {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const lenSq = abx * abx + aby * aby;
  if (lenSq < 1e-8) return p.distanceTo(a);
  const t = THREE.MathUtils.clamp(((p.x - a.x) * abx + (p.y - a.y) * aby) / lenSq, 0, 1);
  const projX = a.x + abx * t;
  const projY = a.y + aby * t;
  return Math.hypot(p.x - projX, p.y - projY);
}

export function isPointStrictlyInsidePolygon(
  pt: THREE.Vector2,
  poly: THREE.Vector2[],
  boundaryEps = 0.08,
): boolean {
  if (distToPolygonBoundary(pt, poly) <= boundaryEps) return false;
  return pointInPolygon(pt, poly);
}

export function polylineSelfIntersects(points: THREE.Vector2[], closed: boolean): boolean {
  const segCount = closed ? points.length : points.length - 1;
  if (segCount < 3) return false;

  for (let i = 0; i < segCount; i++) {
    const a1 = points[i];
    const a2 = points[(i + 1) % points.length];
    for (let j = i + 2; j < segCount; j++) {
      // Skip adjacent closing edge
      if (closed && i === 0 && j === segCount - 1) continue;
      const b1 = points[j];
      const b2 = points[(j + 1) % points.length];
      if (segmentsProperlyIntersect(a1, a2, b1, b2)) {
        return true;
      }
    }
  }
  return false;
}

export function polygonsOverlap(polyA: THREE.Vector2[], polyB: THREE.Vector2[]): boolean {
  if (polyA.length < 3 || polyB.length < 3) return false;

  // 1. Check edge crossings
  for (let i = 0; i < polyA.length; i++) {
    const a1 = polyA[i];
    const a2 = polyA[(i + 1) % polyA.length];
    for (let j = 0; j < polyB.length; j++) {
      const b1 = polyB[j];
      const b2 = polyB[(j + 1) % polyB.length];
      if (segmentsProperlyIntersect(a1, a2, b1, b2, 1e-3)) {
        return true;
      }
    }
  }

  // 2. Check if any edge midpoint of one polygon cuts strictly inside the other
  const mid = new THREE.Vector2();
  for (let i = 0; i < polyA.length; i++) {
    mid.lerpVectors(polyA[i], polyA[(i + 1) % polyA.length], 0.5);
    if (isPointStrictlyInsidePolygon(mid, polyB, 0.12)) return true;
  }
  for (let i = 0; i < polyB.length; i++) {
    mid.lerpVectors(polyB[i], polyB[(i + 1) % polyB.length], 0.5);
    if (isPointStrictlyInsidePolygon(mid, polyA, 0.12)) return true;
  }

  // 3. Check interior containment using centroids (strictly inside, ignoring shared edges)
  const centerA = new THREE.Vector2();
  for (const p of polyA) centerA.add(p);
  centerA.divideScalar(polyA.length);
  if (isPointStrictlyInsidePolygon(centerA, polyB, 0.12)) return true;

  const centerB = new THREE.Vector2();
  for (const p of polyB) centerB.add(p);
  centerB.divideScalar(polyB.length);
  if (isPointStrictlyInsidePolygon(centerB, polyA, 0.12)) return true;

  return false;
}

/**
 * Casts a 2D ray from `origin` along unit vector `dir` and returns the closest
 * forward hit distance (> minDist) against the edges of `poly`, or null if none.
 */
export function rayPolygonFirstHit(
  origin: THREE.Vector2,
  dir: THREE.Vector2,
  poly: THREE.Vector2[],
  minDist = 0.35,
): number | null {
  let bestT = Infinity;

  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const ex = b.x - a.x;
    const ey = b.y - a.y;

    const denom = dir.x * ey - dir.y * ex;
    if (Math.abs(denom) < 1e-7) continue;

    const qpx = a.x - origin.x;
    const qpy = a.y - origin.y;
    const t = (qpx * ey - qpy * ex) / denom;
    const u = (qpx * dir.y - qpy * dir.x) / denom;

    if (t > minDist && u >= -1e-4 && u <= 1 + 1e-4 && t < bestT) {
      bestT = t;
    }
  }

  return bestT < Infinity ? bestT : null;
}

/**
 * Computes minimum distance from a point to any edge of a polygon.
 */
export function distToPolygonBoundary(pt: THREE.Vector2, poly: THREE.Vector2[]): number {
  let best = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const d = distToSegment2D(pt, poly[i], poly[(i + 1) % poly.length]);
    if (d < best) best = d;
  }
  return best;
}

