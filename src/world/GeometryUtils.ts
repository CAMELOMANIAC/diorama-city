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

export function polygonsOverlap(
  polyA: THREE.Vector2[],
  polyB: THREE.Vector2[],
  overlapTol = 0.22,
): boolean {
  if (polyA.length < 3 || polyB.length < 3) return false;

  const mid = new THREE.Vector2();

  // 1. Check whether any edge of polyA penetrates strictly inside polyB (> overlapTol)
  for (let i = 0; i < polyA.length; i++) {
    const a1 = polyA[i];
    const a2 = polyA[(i + 1) % polyA.length];
    if (isPointStrictlyInsidePolygon(a1, polyB, overlapTol)) return true;
    mid.lerpVectors(a1, a2, 0.5);
    if (isPointStrictlyInsidePolygon(mid, polyB, overlapTol)) return true;

    const clipped = clipSegmentToPolygon(a1, a2, polyB);
    for (const [p0, p1] of clipped) {
      mid.lerpVectors(p0, p1, 0.5);
      if (
        isPointStrictlyInsidePolygon(mid, polyB, overlapTol) ||
        isPointStrictlyInsidePolygon(p0, polyB, overlapTol) ||
        isPointStrictlyInsidePolygon(p1, polyB, overlapTol)
      ) {
        return true;
      }
    }
  }

  // 2. Symmetrically check whether any edge of polyB penetrates strictly inside polyA (> overlapTol)
  for (let i = 0; i < polyB.length; i++) {
    const b1 = polyB[i];
    const b2 = polyB[(i + 1) % polyB.length];
    if (isPointStrictlyInsidePolygon(b1, polyA, overlapTol)) return true;
    mid.lerpVectors(b1, b2, 0.5);
    if (isPointStrictlyInsidePolygon(mid, polyA, overlapTol)) return true;

    const clipped = clipSegmentToPolygon(b1, b2, polyA);
    for (const [p0, p1] of clipped) {
      mid.lerpVectors(p0, p1, 0.5);
      if (
        isPointStrictlyInsidePolygon(mid, polyA, overlapTol) ||
        isPointStrictlyInsidePolygon(p0, polyA, overlapTol) ||
        isPointStrictlyInsidePolygon(p1, polyA, overlapTol)
      ) {
        return true;
      }
    }
  }

  // 3. Check centroids for containment cases
  const centerA = new THREE.Vector2();
  for (const p of polyA) centerA.add(p);
  centerA.divideScalar(polyA.length);
  if (isPointStrictlyInsidePolygon(centerA, polyB, overlapTol)) return true;

  const centerB = new THREE.Vector2();
  for (const p of polyB) centerB.add(p);
  centerB.divideScalar(polyB.length);
  if (isPointStrictlyInsidePolygon(centerB, polyA, overlapTol)) return true;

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

/**
 * Exact 2D intersection of closed segments [a, b] and [c, d].
 * Returns null if segments are parallel/collinear or do not intersect within [-eps, 1 + eps].
 */
export function segmentIntersection2D(
  a: THREE.Vector2,
  b: THREE.Vector2,
  c: THREE.Vector2,
  d: THREE.Vector2,
  eps = 1e-6,
): { point: THREE.Vector2; t: number; u: number } | null {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const cdx = d.x - c.x;
  const cdy = d.y - c.y;

  const denom = abx * cdy - aby * cdx;
  if (Math.abs(denom) < 1e-8) return null;

  const acx = c.x - a.x;
  const acy = c.y - a.y;
  const t = (acx * cdy - acy * cdx) / denom;
  const u = (acx * aby - acy * abx) / denom;

  if (t < -eps || t > 1 + eps || u < -eps || u > 1 + eps) return null;

  const clampedT = THREE.MathUtils.clamp(t, 0, 1);
  const clampedU = THREE.MathUtils.clamp(u, 0, 1);
  return {
    point: new THREE.Vector2(a.x + abx * clampedT, a.y + aby * clampedT),
    t: clampedT,
    u: clampedU,
  };
}

/**
 * Intersects two infinite 2D lines: p1 + s * d1 and p2 + t * d2.
 * Returns null if direction vectors are nearly parallel (|cross| < 1e-5).
 */
export function intersectLines2D(
  p1: THREE.Vector2,
  d1: THREE.Vector2,
  p2: THREE.Vector2,
  d2: THREE.Vector2,
): { point: THREE.Vector2; s: number; t: number } | null {
  const denom = d1.x * d2.y - d1.y * d2.x;
  if (Math.abs(denom) < 1e-5) return null;

  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const s = (dx * d2.y - dy * d2.x) / denom;
  const t = (dx * d1.y - dy * d1.x) / denom;

  return {
    point: new THREE.Vector2(p1.x + s * d1.x, p1.y + s * d1.y),
    s,
    t,
  };
}

/**
 * Clips straight segment [a, b] to the interior/boundary of `poly`, returning exact
 * sub-segments [start, end] that lie inside `poly`.
 */
export function clipSegmentToPolygon(
  a: THREE.Vector2,
  b: THREE.Vector2,
  poly: THREE.Vector2[],
): [THREE.Vector2, THREE.Vector2][] {
  if (poly.length < 3) return [];
  const len = a.distanceTo(b);
  if (len < 1e-5) return [];

  const ts: number[] = [0, 1];
  for (let i = 0; i < poly.length; i++) {
    const p1 = poly[i];
    const p2 = poly[(i + 1) % poly.length];
    const hit = segmentIntersection2D(a, b, p1, p2, 1e-5);
    if (hit) ts.push(hit.t);
  }

  ts.sort((x, y) => x - y);
  const uniqueTs: number[] = [];
  for (const t of ts) {
    if (uniqueTs.length === 0 || t - uniqueTs[uniqueTs.length - 1] > 1e-5) {
      uniqueTs.push(t);
    }
  }

  const rawRuns: [number, number][] = [];
  const mid = new THREE.Vector2();
  for (let i = 0; i < uniqueTs.length - 1; i++) {
    const t0 = uniqueTs[i];
    const t1 = uniqueTs[i + 1];
    if (t1 - t0 < 1e-5) continue;
    mid.lerpVectors(a, b, (t0 + t1) * 0.5);
    if (pointInPolygon(mid, poly)) {
      if (rawRuns.length > 0 && Math.abs(rawRuns[rawRuns.length - 1][1] - t0) <= 1e-4) {
        rawRuns[rawRuns.length - 1][1] = t1;
      } else {
        rawRuns.push([t0, t1]);
      }
    }
  }

  return rawRuns.map(([t0, t1]) => [
    new THREE.Vector2().lerpVectors(a, b, t0),
    new THREE.Vector2().lerpVectors(a, b, t1),
  ]);
}

/**
 * Computes an inward-offset polygon where each edge `i` can specify its own inset distance.
 * Useful for keeping road-facing edges flush (inset = 0) while insetting open-land edges.
 */
export function insetPolygonPerEdge(
  poly: THREE.Vector2[],
  edgeInsets: number[],
): THREE.Vector2[] {
  const n = poly.length;
  if (n < 3 || edgeInsets.length !== n) return poly.map((p) => p.clone());

  const inwardSign = polygonSignedArea(poly) >= 0 ? 1 : -1;
  const lines: {
    origin: THREE.Vector2;
    dir: THREE.Vector2;
    inward: THREE.Vector2;
    inset: number;
  }[] = [];

  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    const dir = b.clone().sub(a);
    const len = dir.length();
    if (len < 1e-5) {
      lines.push({
        origin: a.clone(),
        dir: new THREE.Vector2(1, 0),
        inward: new THREE.Vector2(0, inwardSign),
        inset: edgeInsets[i],
      });
      continue;
    }
    dir.divideScalar(len);
    const inward = new THREE.Vector2(-dir.y * inwardSign, dir.x * inwardSign);
    lines.push({
      origin: a.clone().addScaledVector(inward, edgeInsets[i]),
      dir,
      inward,
      inset: edgeInsets[i],
    });
  }

  const out: THREE.Vector2[] = [];
  for (let i = 0; i < n; i++) {
    const prev = lines[(i - 1 + n) % n];
    const curr = lines[i];
    const dot = prev.dir.dot(curr.dir);

    if (dot > 0.92 && Math.abs(prev.inset - curr.inset) < 0.25) {
      const avgInward = prev.inward.clone().add(curr.inward);
      if (avgInward.lengthSq() > 1e-6) avgInward.normalize();
      else avgInward.copy(curr.inward);
      out.push(poly[i].clone().addScaledVector(avgInward, (prev.inset + curr.inset) * 0.5));
      continue;
    }

    const hit = intersectLines2D(prev.origin, prev.dir, curr.origin, curr.dir);
    if (
      hit &&
      hit.point.distanceTo(poly[i]) < Math.max(curr.inset, prev.inset) * 2.5 + 1.5
    ) {
      out.push(hit.point);
    } else {
      const prevEnd = poly[i].clone().addScaledVector(prev.inward, prev.inset);
      out.push(prevEnd.lerp(curr.origin, 0.5));
    }
  }
  return out;
}

