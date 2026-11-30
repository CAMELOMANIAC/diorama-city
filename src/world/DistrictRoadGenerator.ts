import * as THREE from 'three';
import { SharedRoadEdge } from '../tools/ZoneDrawer';
import {
  distToPolygonBoundary,
  distToSegment2D,
  pointInPolygon,
  polygonSignedArea,
  projectPointToSegment2D,
  rayPolygonFirstHit,
  segmentsProperlyIntersect,
} from './GeometryUtils';
import { RoadGraph, RoadSegment } from './RoadGraph';

export type RoadPattern = 'grid' | 'organic' | 'culdesac' | 'radial';
export type RoadDensity = 'sparse' | 'normal' | 'dense';
export type OuterAvenueMode = 'auto' | 'on' | 'off';

export interface DistrictRoadOptions {
  pattern: RoadPattern;
  density: RoadDensity;
  outerAvenue: OuterAvenueMode;
}

export interface AccessSlot {
  parentSegment: RoadSegment;
  parentT: number;
  side: 1 | -1;
  roadCenterPt: THREE.Vector2;
  roadEdgePt: THREE.Vector2;
  tangent: THREE.Vector2;
  inwardNormal: THREE.Vector2;
  maxDepth: number;
}

export interface PlannedRoadSpec {
  points: THREE.Vector2[];
  kind: 'avenue' | 'access' | 'thin';
  capStart: boolean;
  capEnd: boolean;
}

export interface PlannedTJunction {
  slot: AccessSlot;
  branchWidth: number;
  branchSidewalk: number;
}

export interface PlannedRoundabout {
  center: THREE.Vector2;
  outerRadius: number;
  islandRadius: number;
}

export interface PlannedIntersection {
  point: THREE.Vector2;
  width: number;
  yaw: number;
}

export interface PlannedCulDeSac {
  center: THREE.Vector2;
  radius: number;
  kind: 'access' | 'thin';
}

export interface DistrictRoadPlan {
  options: DistrictRoadOptions;
  tJunctions: PlannedTJunction[];
  roads: PlannedRoadSpec[];
  roundabouts: PlannedRoundabout[];
  intersections: PlannedIntersection[];
  culDeSacs: PlannedCulDeSac[];
  treeSpots: THREE.Vector2[];
  outerAvenueCount: number;
  fallbackNote?: string;
}

export interface DistrictRoadBuildResult {
  segments: RoadSegment[];
  treeSpots: THREE.Vector2[];
  junctionCount: number;
  thinRoadCount: number;
  outerAvenueCount: number;
  fallbackNote?: string;
}

// Road hierarchy:
// 1. Starter arterial (2.60m)
// 2. Outer perimeter avenue for large blocks (2.20m + 0.40m sidewalk = 1.50m half-width)
// 3. T-junction access connector (1.85m + 0.38m sidewalk)
// 4. Thin internal neighborhood street (1.15m + 0.24m sidewalk)
const AVENUE_WIDTH = 2.2;
const AVENUE_SIDEWALK = 0.4;
const AVENUE_TOTAL_HALF = AVENUE_WIDTH * 0.5 + AVENUE_SIDEWALK; // 1.50m

const ACCESS_WIDTH = 1.85;
const ACCESS_SIDEWALK = 0.38;
const THIN_WIDTH = 1.15;
const THIN_SIDEWALK = 0.24;
const FILLET_OFFSET = 0.65;

const BOUNDARY_MARGIN = 2.35;
const MIN_TJUNC_SPACING = 9.0;

// Outer avenue auto/manual size thresholds
const AVENUE_AUTO_MIN_AREA = 400; // ~20m x 20m
const AVENUE_AUTO_MIN_RADIUS = 7.0; // min width >= 14m
const AVENUE_FORCED_MIN_AREA = 160;
const AVENUE_FORCED_MIN_RADIUS = 5.0; // min width >= 10m
const AVENUE_MIN_CHAIN_LEN = 5.0;
const AVENUE_NEARBY_ROAD_CLEARANCE = 2.5;

const DENSITY_CONFIG: Record<
  RoadDensity,
  { spacingU: number; spacingV: number }
> = {
  sparse: { spacingU: 12.6, spacingV: 10.6 },
  normal: { spacingU: 9.8, spacingV: 8.2 },
  dense: { spacingU: 7.4, spacingV: 6.2 },
};

interface DistrictMetrics {
  area: number;
  signedArea: number;
  centroid: THREE.Vector2;
  bestCenter: THREE.Vector2;
  maxInscribedRadius: number;
  uAxis: THREE.Vector2;
  vAxis: THREE.Vector2;
  frameOrigin: THREE.Vector2;
  uMin: number;
  uMax: number;
  vMin: number;
  vMax: number;
}

function computePolygonCentroid(poly: THREE.Vector2[]): THREE.Vector2 {
  const c = new THREE.Vector2();
  if (poly.length === 0) return c;
  let areaSum = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const cross = a.x * b.y - b.x * a.y;
    areaSum += cross;
    c.x += (a.x + b.x) * cross;
    c.y += (a.y + b.y) * cross;
  }
  if (Math.abs(areaSum) < 1e-5) {
    for (const p of poly) c.add(p);
    return c.divideScalar(poly.length);
  }
  return c.divideScalar(3 * areaSum);
}

/**
 * Estimates the widest interior point (approximate pole of inaccessibility)
 * and builds a frontage-aligned local (u, v) frame for Option A generation.
 */
function analyzeDistrict(
  boundary: THREE.Vector2[],
  sharedRoadEdges: SharedRoadEdge[],
  roadGraph: RoadGraph,
): DistrictMetrics {
  const signedArea = polygonSignedArea(boundary);
  const area = Math.abs(signedArea);
  const centroid = computePolygonCentroid(boundary);

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of boundary) {
    minX = Math.min(minX, p.x);
    maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y);
    maxY = Math.max(maxY, p.y);
  }

  let bestCenter = centroid.clone();
  let maxInscribedRadius = pointInPolygon(centroid, boundary)
    ? distToPolygonBoundary(centroid, boundary)
    : 0;

  const gridN = 9;
  const probe = new THREE.Vector2();
  for (let ix = 1; ix < gridN; ix++) {
    for (let iy = 1; iy < gridN; iy++) {
      probe.set(
        THREE.MathUtils.lerp(minX, maxX, ix / gridN),
        THREE.MathUtils.lerp(minY, maxY, iy / gridN),
      );
      if (!pointInPolygon(probe, boundary)) continue;
      const d = distToPolygonBoundary(probe, boundary);
      if (d > maxInscribedRadius) {
        maxInscribedRadius = d;
        bestCenter.copy(probe);
      }
    }
  }

  // Primary orientation: align uAxis along the longest shared road frontage (or longest boundary edge)
  let uAxis = new THREE.Vector2(1, 0);
  let vAxis = new THREE.Vector2(0, 1);
  let frameOrigin = bestCenter.clone();

  let bestFrontageLen = 0;
  for (const edge of sharedRoadEdges) {
    const seg = roadGraph.getSegmentById(edge.segmentId);
    if (!seg) continue;
    const len = Math.abs(edge.tEnd - edge.tStart) * seg.curve.getLength();
    if (len > bestFrontageLen) {
      bestFrontageLen = len;
      const midT = (edge.tStart + edge.tEnd) * 0.5;
      const evalPt = roadGraph.evaluateRoadEdgePoint(seg, midT, edge.side);
      uAxis = evalPt.tangent.clone().normalize();
      vAxis = evalPt.outwardNormal.clone().normalize();
      frameOrigin = evalPt.edgePoint.clone();
    }
  }

  if (bestFrontageLen < 1.0) {
    let longestLen = 0;
    const inwardSign = signedArea >= 0 ? 1 : -1;
    for (let i = 0; i < boundary.length; i++) {
      const a = boundary[i];
      const b = boundary[(i + 1) % boundary.length];
      const d = b.clone().sub(a);
      const len = d.length();
      if (len > longestLen) {
        longestLen = len;
        uAxis = d.divideScalar(len);
        vAxis = new THREE.Vector2(-uAxis.y * inwardSign, uAxis.x * inwardSign);
        frameOrigin = a.clone().lerp(b, 0.5);
      }
    }
  }

  let uMin = Infinity;
  let uMax = -Infinity;
  let vMin = Infinity;
  let vMax = -Infinity;
  const rel = new THREE.Vector2();
  for (const p of boundary) {
    rel.subVectors(p, frameOrigin);
    const u = rel.dot(uAxis);
    const v = rel.dot(vAxis);
    uMin = Math.min(uMin, u);
    uMax = Math.max(uMax, u);
    vMin = Math.min(vMin, v);
    vMax = Math.max(vMax, v);
  }

  return {
    area,
    signedArea,
    centroid,
    bestCenter,
    maxInscribedRadius,
    uAxis,
    vAxis,
    frameOrigin,
    uMin,
    uMax,
    vMin,
    vMax,
  };
}

function getTJunctionRibbonStart(slot: AccessSlot): THREE.Vector2 {
  const parentTotalHalf = slot.parentSegment.width * 0.5 + slot.parentSegment.sidewalkMargin;
  const dist = parentTotalHalf + FILLET_OFFSET - 0.06;
  return slot.roadCenterPt.clone().addScaledVector(slot.inwardNormal, dist);
}

function distToPolyline(pt: THREE.Vector2, polyline: THREE.Vector2[]): number {
  let best = Infinity;
  for (let i = 0; i < polyline.length - 1; i++) {
    const d = distToSegment2D(pt, polyline[i], polyline[i + 1]);
    if (d < best) best = d;
  }
  return best;
}

function closestPointOnPolylines(
  pt: THREE.Vector2,
  polylines: THREE.Vector2[][],
): { point: THREE.Vector2; dist: number; tangent: THREE.Vector2 } | null {
  let bestDist = Infinity;
  let bestPt: THREE.Vector2 | null = null;
  let bestTan: THREE.Vector2 | null = null;

  for (const poly of polylines) {
    for (let i = 0; i < poly.length - 1; i++) {
      const a = poly[i];
      const b = poly[i + 1];
      const proj = projectPointToSegment2D(pt, a, b);
      if (proj.dist < bestDist) {
        bestDist = proj.dist;
        bestPt = proj.point;
        bestTan = b.clone().sub(a).normalize();
      }
    }
  }
  if (!bestPt || !bestTan) return null;
  return { point: bestPt, dist: bestDist, tangent: bestTan };
}

function isNearRoundabout(pt: THREE.Vector2, roadGraph: RoadGraph, extraPad = 2.3): boolean {
  return roadGraph.roundabouts.some(
    (rb) => pt.distanceTo(rb.center) < rb.totalRadius + extraPad,
  );
}

/**
 * Checks whether a candidate T-junction on a parent road is clear of roundabouts
 * and respects the minimum spacing between existing T-junctions.
 */
function canPlaceTJunction(
  roadCenterPt: THREE.Vector2,
  roadEdgePt: THREE.Vector2,
  existingTJunctions: PlannedTJunction[],
  roadGraph: RoadGraph,
  minSpacing = MIN_TJUNC_SPACING,
): boolean {
  if (isNearRoundabout(roadCenterPt, roadGraph, 2.3)) return false;
  for (const tj of existingTJunctions) {
    if (tj.slot.roadEdgePt.distanceTo(roadEdgePt) < minSpacing) return false;
  }
  return true;
}

/**
 * Evaluates a point near one of the district's sharedRoadEdges and returns an AccessSlot
 * if it cleanly lands on a parent road edge without hitting a roundabout.
 */
function snapToSharedRoadEdge(
  pt: THREE.Vector2,
  sharedRoadEdges: SharedRoadEdge[],
  boundary: THREE.Vector2[],
  roadGraph: RoadGraph,
  maxDist: number,
): AccessSlot | null {
  let bestSlot: AccessSlot | null = null;
  let bestDist = maxDist;

  for (const shared of sharedRoadEdges) {
    const parentSeg = roadGraph.getSegmentById(shared.segmentId);
    if (!parentSeg) continue;

    // Quick reject via polyline distance
    if (distToPolyline(pt, shared.points) > maxDist + 2.0) continue;

    const tMin = Math.min(shared.tStart, shared.tEnd);
    const tMax = Math.max(shared.tStart, shared.tEnd);
    const totalLen = parentSeg.curve.getLength();
    const steps = Math.max(8, Math.ceil(((tMax - tMin) * totalLen) / 1.2));

    let localBestT = tMin;
    let localBestD = Infinity;
    for (let i = 0; i <= steps; i++) {
      const t = THREE.MathUtils.lerp(tMin, tMax, i / steps);
      const evalPt = roadGraph.evaluateRoadEdgePoint(parentSeg, t, shared.side);
      const d = evalPt.edgePoint.distanceTo(pt);
      if (d < localBestD) {
        localBestD = d;
        localBestT = t;
      }
    }

    // Keep slight setback from exact frontage corners unless it's very close
    if (localBestD < bestDist) {
      const evalPt = roadGraph.evaluateRoadEdgePoint(parentSeg, localBestT, shared.side);
      const probeIn = evalPt.edgePoint.clone().addScaledVector(evalPt.outwardNormal, 0.55);
      if (!pointInPolygon(probeIn, boundary)) continue;
      const hitDist = rayPolygonFirstHit(evalPt.edgePoint, evalPt.outwardNormal, boundary, 0.45);
      if (hitDist === null || hitDist < 3.5) continue;

      bestDist = localBestD;
      bestSlot = {
        parentSegment: parentSeg,
        parentT: localBestT,
        side: shared.side,
        roadCenterPt: evalPt.centerPoint,
        roadEdgePt: evalPt.edgePoint,
        tangent: evalPt.tangent,
        inwardNormal: evalPt.outwardNormal,
        maxDepth: hitDist,
      };
    }
  }

  return bestSlot;
}

/**
 * Adds corner-anchoring points along a polyline so CatmullRomCurve3 produces crisp
 * straight edges with smooth rounded corners instead of bowing outward past the boundary.
 */
function anchorPolylineCorners(pts: THREE.Vector2[], cornerInset = 1.6): THREE.Vector2[] {
  if (pts.length <= 2) return pts;
  const out: THREE.Vector2[] = [pts[0].clone()];

  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1];
    const curr = pts[i];
    const next = pts[i + 1];

    const dPrev = curr.distanceTo(prev);
    const dNext = curr.distanceTo(next);

    // Mid-segment anchor on long incoming straight edge to prevent spline bowing
    if (dPrev > cornerInset * 3.5) {
      out.push(prev.clone().lerp(curr, 0.5));
    }

    if (dPrev > cornerInset * 1.4) {
      out.push(curr.clone().lerp(prev, cornerInset / dPrev));
    }
    out.push(curr.clone());
    if (dNext > cornerInset * 1.4) {
      out.push(curr.clone().lerp(next, cornerInset / dNext));
    }
  }

  const lastPrev = pts[pts.length - 2];
  const last = pts[pts.length - 1];
  if (last.distanceTo(lastPrev) > cornerInset * 3.5) {
    out.push(lastPrev.clone().lerp(last, 0.5));
  }
  out.push(last.clone());

  // Deduplicate very close points
  const clean: THREE.Vector2[] = [];
  for (const p of out) {
    if (clean.length === 0 || clean[clean.length - 1].distanceTo(p) >= 0.35) {
      clean.push(p);
    }
  }
  return clean;
}

/**
 * Advances an outer avenue endpoint inward along its edge direction until it is
 * safely clear of existing roads/roundabouts (used when a T-junction cannot be placed).
 */
function pullEndpointClearOfRoads(
  endPt: THREE.Vector2,
  towardPt: THREE.Vector2,
  boundary: THREE.Vector2[],
  roadGraph: RoadGraph,
): THREE.Vector2 | null {
  const segLen = endPt.distanceTo(towardPt);
  if (segLen < 1.0) return null;
  const steps = Math.max(4, Math.ceil(segLen / 0.7));
  const probe = new THREE.Vector2();
  for (let i = 0; i <= steps; i++) {
    probe.lerpVectors(endPt, towardPt, i / steps);
    if (
      pointInPolygon(probe, boundary) &&
      roadGraph.getMinDistanceToAnyRoad(probe) >= 1.5 &&
      !isNearRoundabout(probe, roadGraph, 1.8)
    ) {
      return probe.clone();
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Outer Perimeter Avenue Generator (for Large Districts)
// ---------------------------------------------------------------------------
function planOuterAvenue(
  boundary: THREE.Vector2[],
  sharedRoadEdges: SharedRoadEdge[],
  metrics: DistrictMetrics,
  mode: OuterAvenueMode,
  roadGraph: RoadGraph,
  plan: DistrictRoadPlan,
): THREE.Vector2[][] {
  if (mode === 'off') return [];

  if (mode === 'auto') {
    if (metrics.area < AVENUE_AUTO_MIN_AREA || metrics.maxInscribedRadius < AVENUE_AUTO_MIN_RADIUS) {
      return [];
    }
  } else {
    // mode === 'on'
    if (
      metrics.area < AVENUE_FORCED_MIN_AREA ||
      metrics.maxInscribedRadius < AVENUE_FORCED_MIN_RADIUS
    ) {
      plan.fallbackNote = '구역 폭이 너무 좁아 외곽 대로를 생략했습니다 (최소 폭 10m 필요)';
      return [];
    }
  }

  const n = boundary.length;
  if (n < 3) return [];

  const inwardSign = metrics.signedArea >= 0 ? 1 : -1;

  // 1. Classify each boundary edge as eligible for an outer avenue
  const edgeEligible: boolean[] = new Array(n).fill(false);
  const edgeNormals: THREE.Vector2[] = new Array(n);

  for (let i = 0; i < n; i++) {
    const a = boundary[i];
    const b = boundary[(i + 1) % n];
    const vec = b.clone().sub(a);
    const len = vec.length();
    if (len < 0.2) {
      edgeNormals[i] = new THREE.Vector2(0, 1);
      continue;
    }
    const dir = vec.clone().divideScalar(len);
    const normal = new THREE.Vector2(-dir.y * inwardSign, dir.x * inwardSign);
    edgeNormals[i] = normal;

    const mid = a.clone().lerp(b, 0.5);

    // Exclude edges along existing sharedRoadEdges
    const onSharedRoad = sharedRoadEdges.some((se) => distToPolyline(mid, se.points) < 1.35);
    if (onSharedRoad) continue;

    // Exclude edges where another road already runs parallel nearby (prevents double roads)
    if (roadGraph.getMinDistanceToAnyRoad(mid) < AVENUE_NEARBY_ROAD_CLEARANCE) continue;

    // Exclude edges whose midpoint encroaches on a roundabout
    if (isNearRoundabout(mid, roadGraph, 2.5)) continue;

    // Exclude if offset midpoint isn't cleanly inside polygon
    const offsetMid = mid.clone().addScaledVector(normal, AVENUE_TOTAL_HALF);
    if (!pointInPolygon(offsetMid, boundary)) continue;
    if (roadGraph.getMinDistanceToAnyRoad(offsetMid) < 1.6) continue;

    edgeEligible[i] = true;
  }

  // 2. Group consecutive eligible edges into contiguous chains
  const chains: number[][] = [];
  const allEligible = edgeEligible.every(Boolean);

  if (allEligible) {
    chains.push(Array.from({ length: n }, (_, i) => i));
  } else {
    const firstFalse = edgeEligible.indexOf(false);
    let current: number[] = [];
    for (let step = 0; step < n; step++) {
      const idx = (firstFalse + step) % n;
      if (edgeEligible[idx]) {
        current.push(idx);
      } else if (current.length > 0) {
        chains.push(current);
        current = [];
      }
    }
    if (current.length > 0) chains.push(current);
  }

  const avenuePolylines: THREE.Vector2[][] = [];

  for (const chain of chains) {
    let chainLen = 0;
    for (const eIdx of chain) {
      chainLen += boundary[eIdx].distanceTo(boundary[(eIdx + 1) % n]);
    }
    if (chainLen < AVENUE_MIN_CHAIN_LEN) continue;

    // Build raw inward-offset vertices (do NOT drop start/end endpoints near the parent road!)
    const rawOffsetPts: THREE.Vector2[] = [];
    const pushRawPt = (p: THREE.Vector2): void => {
      if (rawOffsetPts.length === 0 || rawOffsetPts[rawOffsetPts.length - 1].distanceTo(p) >= 0.45) {
        rawOffsetPts.push(p);
      }
    };

    for (let k = 0; k < chain.length; k++) {
      const eIdx = chain[k];
      const a = boundary[eIdx];
      const b = boundary[(eIdx + 1) % n];
      const nCur = edgeNormals[eIdx];

      if (k === 0) {
        pushRawPt(a.clone().addScaledVector(nCur, AVENUE_TOTAL_HALF));
      }

      if (k < chain.length - 1) {
        const nextIdx = chain[k + 1];
        const nNext = edgeNormals[nextIdx];
        const bisector = nCur.clone().add(nNext);
        const dotN = nCur.dot(nNext);

        if (bisector.lengthSq() < 1e-4 || dotN < -0.5) {
          // Acute corner (< 60 deg): bevel cleanly
          pushRawPt(b.clone().addScaledVector(nCur, AVENUE_TOTAL_HALF));
          pushRawPt(b.clone().addScaledVector(nNext, AVENUE_TOTAL_HALF));
        } else {
          bisector.normalize();
          const denom = Math.max(0.5, bisector.dot(nCur));
          const miterDist = Math.min(AVENUE_TOTAL_HALF / denom, AVENUE_TOTAL_HALF * 1.45);
          const miterPt = b.clone().addScaledVector(bisector, miterDist);
          if (pointInPolygon(miterPt, boundary)) {
            pushRawPt(miterPt);
          } else {
            pushRawPt(b.clone().addScaledVector(nCur, AVENUE_TOTAL_HALF));
            pushRawPt(b.clone().addScaledVector(nNext, AVENUE_TOTAL_HALF));
          }
        }
      } else {
        pushRawPt(b.clone().addScaledVector(nCur, AVENUE_TOTAL_HALF));
      }
    }

    if (rawOffsetPts.length < 2) continue;

    // Resolve start & end endpoints: connect to parent road via T-junction if adjacent, else pull clear
    let capStart = true;
    let capEnd = true;

    if (!allEligible) {
      const startPt = rawOffsetPts[0];
      const startNext = rawOffsetPts[1];
      const startSlot =
        sharedRoadEdges.length > 0
          ? snapToSharedRoadEdge(startPt, sharedRoadEdges, boundary, roadGraph, AVENUE_TOTAL_HALF + 2.6)
          : null;

      if (
        startSlot &&
        canPlaceTJunction(startSlot.roadCenterPt, startSlot.roadEdgePt, plan.tJunctions, roadGraph, 6.5)
      ) {
        const ribbonStart = getTJunctionRibbonStart(startSlot);
        plan.tJunctions.push({
          slot: startSlot,
          branchWidth: AVENUE_WIDTH,
          branchSidewalk: AVENUE_SIDEWALK,
        });
        rawOffsetPts[0] = ribbonStart;
        capStart = false;
      } else {
        const cleared = pullEndpointClearOfRoads(startPt, startNext, boundary, roadGraph);
        if (cleared) rawOffsetPts[0] = cleared;
      }

      const lastIdx = rawOffsetPts.length - 1;
      const endPt = rawOffsetPts[lastIdx];
      const endPrev = rawOffsetPts[lastIdx - 1];
      const endSlot =
        sharedRoadEdges.length > 0
          ? snapToSharedRoadEdge(endPt, sharedRoadEdges, boundary, roadGraph, AVENUE_TOTAL_HALF + 2.6)
          : null;

      if (
        endSlot &&
        canPlaceTJunction(endSlot.roadCenterPt, endSlot.roadEdgePt, plan.tJunctions, roadGraph, 6.5)
      ) {
        const ribbonEnd = getTJunctionRibbonStart(endSlot);
        plan.tJunctions.push({
          slot: endSlot,
          branchWidth: AVENUE_WIDTH,
          branchSidewalk: AVENUE_SIDEWALK,
        });
        rawOffsetPts[lastIdx] = ribbonEnd;
        capEnd = false;
      } else {
        const cleared = pullEndpointClearOfRoads(endPt, endPrev, boundary, roadGraph);
        if (cleared) rawOffsetPts[lastIdx] = cleared;
      }
    } else if (rawOffsetPts.length >= 3) {
      rawOffsetPts.push(rawOffsetPts[0].clone());
      capStart = false;
      capEnd = false;
    }

    // Verify usable length
    let finalLen = 0;
    for (let i = 0; i < rawOffsetPts.length - 1; i++) {
      finalLen += rawOffsetPts[i].distanceTo(rawOffsetPts[i + 1]);
    }
    if (finalLen < AVENUE_MIN_CHAIN_LEN) continue;

    // Add corner anchor points so CatmullRomCurve3 hugs straight edges & corners crisply
    const finalPts = anchorPolylineCorners(rawOffsetPts, 1.6);

    plan.roads.push({
      points: finalPts,
      kind: 'avenue',
      capStart,
      capEnd,
    });
    avenuePolylines.push(finalPts);
  }

  return avenuePolylines;
}

// ---------------------------------------------------------------------------
// Option A Core Helpers: Interior Clipping + Auto-Extension to Existing Roads
// ---------------------------------------------------------------------------

/**
 * Clips a polyline to the buildable interior of `boundary`, respecting outer margin,
 * existing roads, roundabouts, and any planned outer avenues.
 */
function clipPolylineToInterior(
  pts: THREE.Vector2[],
  boundary: THREE.Vector2[],
  margin: number,
  roadGraph: RoadGraph,
  outerAvenues: THREE.Vector2[][],
  minRunLen = 3.0,
): THREE.Vector2[][] {
  // Resample input polyline densely (~0.55m steps)
  const dense: THREE.Vector2[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const len = a.distanceTo(b);
    const steps = Math.max(1, Math.ceil(len / 0.55));
    for (let s = 0; s < steps; s++) {
      dense.push(a.clone().lerp(b, s / steps));
    }
  }
  if (pts.length > 0) dense.push(pts[pts.length - 1].clone());

  const isInsideCore = (p: THREE.Vector2): boolean => {
    if (!pointInPolygon(p, boundary)) return false;
    if (distToPolygonBoundary(p, boundary) < margin) return false;
    if (roadGraph.getMinDistanceToAnyRoad(p) < 1.35) return false;
    for (const av of outerAvenues) {
      if (distToPolyline(p, av) < AVENUE_TOTAL_HALF + 0.35) return false;
    }
    return true;
  };

  const runs: THREE.Vector2[][] = [];
  let current: THREE.Vector2[] = [];

  for (const p of dense) {
    if (isInsideCore(p)) {
      current.push(p);
    } else if (current.length > 0) {
      runs.push(current);
      current = [];
    }
  }
  if (current.length > 0) runs.push(current);

  // Simplify each valid run (keep endpoints + gentle curve samples) and filter short fragments
  const result: THREE.Vector2[][] = [];
  for (const run of runs) {
    if (run.length < 2) continue;
    let len = 0;
    for (let i = 0; i < run.length - 1; i++) len += run[i].distanceTo(run[i + 1]);
    if (len < minRunLen) continue;

    if (pts.length === 2) {
      // Straight line: keep crisp [start, end]
      result.push([run[0], run[run.length - 1]]);
    } else {
      // Curved polyline: downsample to ~1.8m control spacing
      const simplified: THREE.Vector2[] = [run[0]];
      for (let i = 1; i < run.length - 1; i++) {
        if (simplified[simplified.length - 1].distanceTo(run[i]) >= 1.8) {
          simplified.push(run[i]);
        }
      }
      const last = run[run.length - 1];
      if (simplified[simplified.length - 1].distanceTo(last) < 0.6 && simplified.length > 1) {
        simplified[simplified.length - 1] = last;
      } else {
        simplified.push(last);
      }
      result.push(simplified);
    }
  }

  return result;
}

/**
 * If an internal street endpoint sits close to an outer avenue, cleanly connects it
 * into the outer avenue centerline with an intersection patch.
 */
function snapEndpointToOuterAvenue(
  endpoint: THREE.Vector2,
  dirOut: THREE.Vector2,
  outerAvenues: THREE.Vector2[][],
  plan: DistrictRoadPlan,
): THREE.Vector2 | null {
  if (outerAvenues.length === 0) return null;
  const hit = closestPointOnPolylines(endpoint, outerAvenues);
  if (!hit || hit.dist > AVENUE_TOTAL_HALF + 2.4) return null;

  const toHit = hit.point.clone().sub(endpoint);
  if (toHit.length() > 0.2 && toHit.normalize().dot(dirOut) < 0.25) return null;

  const yaw = -Math.atan2(hit.tangent.y, hit.tangent.x);
  // Keep patch width slightly smaller than AVENUE_WIDTH so it stays flush inside the avenue curb
  plan.intersections.push({ point: hit.point.clone(), width: AVENUE_WIDTH - 0.55, yaw });
  return hit.point;
}

/**
 * Option A Step 2 & 3:
 * Attempts to extend an internal road endpoint outward along `dirOut` to a parent road
 * in `sharedRoadEdges`, creating a T-junction + access connector when spacing & roundabout rules allow.
 */
function tryExtendEndpointToParentRoad(
  endpoint: THREE.Vector2,
  dirOut: THREE.Vector2,
  sharedRoadEdges: SharedRoadEdge[],
  boundary: THREE.Vector2[],
  roadGraph: RoadGraph,
  plan: DistrictRoadPlan,
  maxReach = BOUNDARY_MARGIN + 4.2,
): boolean {
  if (sharedRoadEdges.length === 0) return false;

  // Probe slightly forward along dirOut to find the nearest point on a shared road edge
  const probe = endpoint.clone().addScaledVector(dirOut, Math.min(2.6, maxReach * 0.55));
  const slot = snapToSharedRoadEdge(probe, sharedRoadEdges, boundary, roadGraph, maxReach);
  if (!slot) return false;

  // Ensure the endpoint is actually facing toward this parent road (not parallel or pointing away)
  const towardRoad = slot.roadEdgePt.clone().sub(endpoint);
  const distToRoadEdge = towardRoad.length();
  if (distToRoadEdge > maxReach || distToRoadEdge < 0.2) return false;
  if (towardRoad.clone().normalize().dot(dirOut) < 0.45) return false;

  // Reject grazing angles nearly parallel to the parent road
  if (Math.abs(dirOut.dot(slot.inwardNormal)) < 0.45) return false;

  // Respect minimum T-junction spacing and roundabout clearance
  if (!canPlaceTJunction(slot.roadCenterPt, slot.roadEdgePt, plan.tJunctions, roadGraph)) {
    return false;
  }

  const ribbonStart = getTJunctionRibbonStart(slot);
  plan.tJunctions.push({
    slot,
    branchWidth: ACCESS_WIDTH,
    branchSidewalk: ACCESS_SIDEWALK,
  });
  plan.roads.push({
    points: [ribbonStart, endpoint.clone()],
    kind: 'access',
    capStart: false,
    capEnd: false,
  });
  const yaw = -Math.atan2(slot.inwardNormal.y, slot.inwardNormal.x);
  plan.intersections.push({ point: endpoint.clone(), width: ACCESS_WIDTH, yaw });
  return true;
}

/**
 * Guarantees at least 1 entrance T-junction if the district has a valid road frontage
 * and no internal line happened to land on it.
 */
function ensureAtLeastOneEntrance(
  boundary: THREE.Vector2[],
  sharedRoadEdges: SharedRoadEdge[],
  roadGraph: RoadGraph,
  plan: DistrictRoadPlan,
): void {
  if (plan.tJunctions.length > 0 || sharedRoadEdges.length === 0) return;

  // Find the deepest clear point along any sharedRoadEdge
  let bestSlot: AccessSlot | null = null;
  let bestScore = -Infinity;

  for (const shared of sharedRoadEdges) {
    const parentSeg = roadGraph.getSegmentById(shared.segmentId);
    if (!parentSeg) continue;
    const tMin = Math.min(shared.tStart, shared.tEnd);
    const tMax = Math.max(shared.tStart, shared.tEnd);
    const len = (tMax - tMin) * parentSeg.curve.getLength();
    if (len < 3.6) continue;

    const steps = Math.max(5, Math.ceil(len / 2.2));
    for (let i = 1; i < steps; i++) {
      const t = THREE.MathUtils.lerp(tMin, tMax, i / steps);
      const evalPt = roadGraph.evaluateRoadEdgePoint(parentSeg, t, shared.side);
      if (isNearRoundabout(evalPt.centerPoint, roadGraph, 2.3)) continue;

      const probeIn = evalPt.edgePoint.clone().addScaledVector(evalPt.outwardNormal, 0.55);
      if (!pointInPolygon(probeIn, boundary)) continue;
      const hitDist = rayPolygonFirstHit(evalPt.edgePoint, evalPt.outwardNormal, boundary, 0.45);
      if (hitDist === null || hitDist < 4.5) continue;

      // Prefer central & deep frontage spots
      const centerBias = 1 - Math.abs(i / steps - 0.5) * 1.4;
      const score = hitDist + centerBias * 3.0;
      if (score > bestScore) {
        bestScore = score;
        bestSlot = {
          parentSegment: parentSeg,
          parentT: t,
          side: shared.side,
          roadCenterPt: evalPt.centerPoint,
          roadEdgePt: evalPt.edgePoint,
          tangent: evalPt.tangent,
          inwardNormal: evalPt.outwardNormal,
          maxDepth: hitDist,
        };
      }
    }
  }

  if (!bestSlot) return;

  const ribbonStart = getTJunctionRibbonStart(bestSlot);
  const internalPolys = plan.roads.map((r) => r.points);
  const nearest = closestPointOnPolylines(bestSlot.roadEdgePt, internalPolys);

  if (nearest && nearest.dist <= bestSlot.maxDepth - 0.8) {
    plan.tJunctions.push({
      slot: bestSlot,
      branchWidth: ACCESS_WIDTH,
      branchSidewalk: ACCESS_SIDEWALK,
    });
    plan.roads.push({
      points: [ribbonStart, nearest.point.clone()],
      kind: 'access',
      capStart: false,
      capEnd: false,
    });
    const yaw = -Math.atan2(bestSlot.inwardNormal.y, bestSlot.inwardNormal.x);
    plan.intersections.push({ point: nearest.point.clone(), width: ACCESS_WIDTH, yaw });
  } else if (bestSlot.maxDepth >= 5.2) {
    const endPt = bestSlot.roadEdgePt
      .clone()
      .addScaledVector(bestSlot.inwardNormal, bestSlot.maxDepth - BOUNDARY_MARGIN);
    plan.tJunctions.push({
      slot: bestSlot,
      branchWidth: ACCESS_WIDTH,
      branchSidewalk: ACCESS_SIDEWALK,
    });
    plan.roads.push({
      points: [ribbonStart, endPt],
      kind: 'access',
      capStart: false,
      capEnd: true,
    });
  }
}

function sampleMarginTrees(
  boundary: THREE.Vector2[],
  roadGraph: RoadGraph,
  plannedRoads: PlannedRoadSpec[],
  spacing = 4.6,
): THREE.Vector2[] {
  const spots: THREE.Vector2[] = [];
  const center = computePolygonCentroid(boundary);

  for (let i = 0; i < boundary.length; i++) {
    const a = boundary[i];
    const b = boundary[(i + 1) % boundary.length];
    const dist = a.distanceTo(b);
    const steps = Math.max(1, Math.floor(dist / spacing));
    for (let s = 0; s < steps; s++) {
      if ((i + s) % 2 !== 0) continue;
      const p = a.clone().lerp(b, (s + 0.5) / steps);
      const toCenter = center.clone().sub(p);
      if (toCenter.length() > 1.2) {
        p.addScaledVector(toCenter.normalize(), 0.95);
      }
      if (!pointInPolygon(p, boundary)) continue;
      if (roadGraph.getMinDistanceToAnyRoad(p) < 1.35) continue;

      let nearPlanned = false;
      for (const r of plannedRoads) {
        const clearance = r.kind === 'avenue' ? AVENUE_TOTAL_HALF + 0.7 : 1.6;
        if (distToPolyline(p, r.points) < clearance) {
          nearPlanned = true;
          break;
        }
      }
      if (!nearPlanned) spots.push(p);
    }
  }
  return spots;
}

// ---------------------------------------------------------------------------
// Public Planner, Previewer, and Committer
// ---------------------------------------------------------------------------

/**
 * Option A Pure Planner:
 * 1. (Optional) Plans outer perimeter avenue for large blocks.
 * 2. Fills the entire district interior with the chosen thin street network first.
 * 3. Automatically extends frontage-facing internal lines to parent roads as T-junctions.
 */
export function planDistrictRoads(
  boundary: THREE.Vector2[],
  sharedRoadEdges: SharedRoadEdge[],
  options: DistrictRoadOptions,
  roadGraph: RoadGraph,
): DistrictRoadPlan {
  const cfg = DENSITY_CONFIG[options.density];
  const metrics = analyzeDistrict(boundary, sharedRoadEdges, roadGraph);

  const plan: DistrictRoadPlan = {
    options: { ...options },
    tJunctions: [],
    roads: [],
    roundabouts: [],
    intersections: [],
    culDeSacs: [],
    treeSpots: [],
    outerAvenueCount: 0,
  };

  // Step 0: Outer perimeter avenue (large blocks or manual override)
  const outerAvenues = planOuterAvenue(
    boundary,
    sharedRoadEdges,
    metrics,
    options.outerAvenue,
    roadGraph,
    plan,
  );
  plan.outerAvenueCount = outerAvenues.length;

  // Step 1 & 2: Generate internal network first -> extend to parent roads / outer avenue
  if (options.pattern === 'grid') {
    planGridPatternA(boundary, sharedRoadEdges, metrics, cfg, roadGraph, outerAvenues, plan);
  } else if (options.pattern === 'organic') {
    planOrganicPatternA(boundary, sharedRoadEdges, metrics, cfg, roadGraph, outerAvenues, plan);
  } else if (options.pattern === 'culdesac') {
    planCulDeSacPatternA(boundary, sharedRoadEdges, metrics, cfg, roadGraph, outerAvenues, plan);
  } else if (options.pattern === 'radial') {
    const ok = planRadialPatternA(boundary, sharedRoadEdges, metrics, roadGraph, outerAvenues, plan);
    if (!ok) {
      // Keep any outer avenue, reset internal features, fall back to cul-de-sac
      plan.roads = plan.roads.filter((r) => r.kind === 'avenue');
      plan.roundabouts = [];
      plan.intersections = [];
      plan.culDeSacs = [];
      plan.treeSpots = [];
      planCulDeSacPatternA(boundary, sharedRoadEdges, metrics, cfg, roadGraph, outerAvenues, plan);
      plan.fallbackNote = '구역 폭이 로터리에 비해 좁아 골목(Cul-de-sac)형으로 자동 전환되었습니다';
    }
  }

  // Step 3: Guarantee at least 1 entrance if district touches a parent road
  ensureAtLeastOneEntrance(boundary, sharedRoadEdges, roadGraph, plan);

  if (plan.roads.length === 0 && !plan.fallbackNote) {
    plan.fallbackNote = '구역이 좁아 내부 도로가 생략되었습니다 (간격을 촘촘하게 바꿔보세요)';
  }

  plan.treeSpots.push(...sampleMarginTrees(boundary, roadGraph, plan.roads));
  return plan;
}

/**
 * Renders a lightweight live 3D preview:
 * - Amber: Outer perimeter avenue (2.20m)
 * - Blue: T-junction access connectors (1.85m)
 * - Teal-Green: Thin internal streets (1.15m)
 */
export function buildDistrictPlanPreview(
  boundary: THREE.Vector2[],
  plan: DistrictRoadPlan,
  roadGraph: RoadGraph,
): THREE.Group {
  const group = new THREE.Group();

  const shape = new THREE.Shape();
  shape.moveTo(boundary[0].x, -boundary[0].y);
  for (let i = 1; i < boundary.length; i++) {
    shape.lineTo(boundary[i].x, -boundary[i].y);
  }
  shape.closePath();
  const padGeo = new THREE.ShapeGeometry(shape);
  padGeo.rotateX(-Math.PI / 2);
  const padMesh = new THREE.Mesh(
    padGeo,
    new THREE.MeshBasicMaterial({
      color: 0x3b82d6,
      transparent: true,
      opacity: 0.14,
      side: THREE.DoubleSide,
      depthWrite: false,
    }),
  );
  padMesh.position.y = 0.08;
  group.add(padMesh);

  const borderPts = boundary.map((p) => new THREE.Vector3(p.x, 0.15, p.y));
  borderPts.push(borderPts[0].clone());
  group.add(
    new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(borderPts),
      new THREE.LineBasicMaterial({ color: 0x2574d9 }),
    ),
  );

  const avenuePreviewMat = new THREE.MeshBasicMaterial({
    color: 0xe08a1e,
    transparent: true,
    opacity: 0.75,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const accessPreviewMat = new THREE.MeshBasicMaterial({
    color: 0x2574d9,
    transparent: true,
    opacity: 0.68,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const thinPreviewMat = new THREE.MeshBasicMaterial({
    color: 0x24a168,
    transparent: true,
    opacity: 0.74,
    side: THREE.DoubleSide,
    depthWrite: false,
  });

  // Preview T-junction stubs
  for (const tj of plan.tJunctions) {
    const start3 = new THREE.Vector3(tj.slot.roadCenterPt.x, 0, tj.slot.roadCenterPt.y);
    const ribbonStart = getTJunctionRibbonStart(tj.slot);
    const end3 = new THREE.Vector3(ribbonStart.x, 0, ribbonStart.y);
    const isAvenue = tj.branchWidth >= AVENUE_WIDTH - 0.05;
    const stub = roadGraph.createPreviewRibbon(
      [start3, end3],
      tj.branchWidth,
      0.17,
      isAvenue ? avenuePreviewMat : accessPreviewMat,
    );
    if (stub) group.add(stub);
  }

  // Preview roads
  for (const r of plan.roads) {
    const pts3 = r.points.map((p) => new THREE.Vector3(p.x, 0, p.y));
    const w = r.kind === 'avenue' ? AVENUE_WIDTH : r.kind === 'access' ? ACCESS_WIDTH : THIN_WIDTH;
    const mat =
      r.kind === 'avenue'
        ? avenuePreviewMat
        : r.kind === 'access'
          ? accessPreviewMat
          : thinPreviewMat;
    const y = r.kind === 'avenue' ? 0.178 : r.kind === 'access' ? 0.172 : 0.175;
    const mesh = roadGraph.createPreviewRibbon(pts3, w, y, mat);
    if (mesh) group.add(mesh);
  }

  // Preview cul-de-sac bulbs
  for (const c of plan.culDeSacs) {
    const geo = new THREE.CircleGeometry(c.radius, 18);
    geo.rotateX(-Math.PI / 2);
    const mesh = new THREE.Mesh(geo, c.kind === 'access' ? accessPreviewMat : thinPreviewMat);
    mesh.position.set(c.center.x, 0.172, c.center.y);
    group.add(mesh);
  }

  // Preview roundabouts
  for (const rb of plan.roundabouts) {
    const ringGeo = new THREE.RingGeometry(rb.islandRadius, rb.outerRadius, 28);
    ringGeo.rotateX(-Math.PI / 2);
    const ring = new THREE.Mesh(ringGeo, accessPreviewMat);
    ring.position.set(rb.center.x, 0.18, rb.center.y);
    group.add(ring);
  }

  return group;
}

/**
 * Commits a finalized DistrictRoadPlan into the real 3D RoadGraph.
 */
export function commitDistrictRoadPlan(
  districtId: string,
  plan: DistrictRoadPlan,
  roadGraph: RoadGraph,
): DistrictRoadBuildResult {
  const segments: RoadSegment[] = [];
  let thinRoadCount = 0;

  for (const tj of plan.tJunctions) {
    roadGraph.addTJunctionApron({
      districtId,
      roadCenterPt: tj.slot.roadCenterPt,
      tangent: tj.slot.tangent,
      inwardNormal: tj.slot.inwardNormal,
      parentWidth: tj.slot.parentSegment.width,
      parentSidewalk: tj.slot.parentSegment.sidewalkMargin,
      branchWidth: tj.branchWidth,
      branchSidewalk: tj.branchSidewalk,
    });
  }

  for (const rb of plan.roundabouts) {
    roadGraph.addRoundabout(rb.center, rb.outerRadius, rb.islandRadius, districtId);
  }

  for (const r of plan.roads) {
    const isThin = r.kind === 'thin';
    const isAvenue = r.kind === 'avenue';
    const seg = roadGraph.addRoad(
      r.points.map((p) => new THREE.Vector3(p.x, 0, p.y)),
      {
        districtId,
        width: isAvenue ? AVENUE_WIDTH : isThin ? THIN_WIDTH : ACCESS_WIDTH,
        sidewalkMargin: isAvenue ? AVENUE_SIDEWALK : isThin ? THIN_SIDEWALK : ACCESS_SIDEWALK,
        capStart: r.capStart,
        capEnd: r.capEnd,
        noDash: isThin,
      },
    );
    if (seg) {
      segments.push(seg);
      if (isThin) thinRoadCount += 1;
    }
  }

  for (const inter of plan.intersections) {
    roadGraph.addIntersectionPatch(inter.point, inter.width, inter.yaw, districtId);
  }

  for (const bulb of plan.culDeSacs) {
    roadGraph.addCulDeSacBulb(
      bulb.center,
      bulb.radius,
      bulb.kind === 'thin' ? THIN_SIDEWALK : ACCESS_SIDEWALK,
      districtId,
    );
  }

  return {
    segments,
    treeSpots: plan.treeSpots,
    junctionCount: plan.tJunctions.length,
    thinRoadCount,
    outerAvenueCount: plan.outerAvenueCount,
    fallbackNote: plan.fallbackNote,
  };
}

// ---------------------------------------------------------------------------
// Pattern 1 (Option A): Grid — Clipped full-interior thin grid -> Auto-extend
// ---------------------------------------------------------------------------
function planGridPatternA(
  boundary: THREE.Vector2[],
  sharedRoadEdges: SharedRoadEdge[],
  metrics: DistrictMetrics,
  cfg: { spacingU: number; spacingV: number },
  roadGraph: RoadGraph,
  outerAvenues: THREE.Vector2[][],
  plan: DistrictRoadPlan,
): void {
  const { uAxis, vAxis, frameOrigin, uMin, uMax, vMin, vMax } = metrics;
  const margin = outerAvenues.length > 0 ? 1.8 : BOUNDARY_MARGIN;
  const gridYaw = -Math.atan2(vAxis.y, vAxis.x);

  const toWorld = (u: number, v: number): THREE.Vector2 =>
    frameOrigin.clone().addScaledVector(uAxis, u).addScaledVector(vAxis, v);

  // Center grid lines nicely within the district's local span
  const uCenter = (uMin + uMax) * 0.5;
  const vCenter = (vMin + vMax) * 0.5;

  const uCoords: number[] = [];
  const uStepsHalf = Math.ceil((uMax - uMin) / (2 * cfg.spacingU)) + 1;
  for (let k = -uStepsHalf; k <= uStepsHalf; k++) {
    const u = uCenter + k * cfg.spacingU;
    if (u > uMin + 1.5 && u < uMax - 1.5) uCoords.push(u);
  }

  const vCoords: number[] = [];
  const vStepsHalf = Math.ceil((vMax - vMin) / (2 * cfg.spacingV)) + 1;
  for (let m = -vStepsHalf; m <= vStepsHalf; m++) {
    const v = vCenter + m * cfg.spacingV;
    if (v > vMin + 1.5 && v < vMax - 1.5) vCoords.push(v);
  }

  const verticalRuns: [THREE.Vector2, THREE.Vector2][] = [];
  const horizontalRuns: [THREE.Vector2, THREE.Vector2][] = [];

  // 1. Generate & clip vertical lines (along vAxis, perpendicular to frontage)
  for (const u of uCoords) {
    const a = toWorld(u, vMin - 1.0);
    const b = toWorld(u, vMax + 1.0);
    const clipped = clipPolylineToInterior([a, b], boundary, margin, roadGraph, outerAvenues, 2.8);
    for (const run of clipped) {
      let start = run[0].clone();
      let end = run[run.length - 1].clone();
      let capStart = true;
      let capEnd = true;

      // Try extending start (toward -vAxis / frontage) to parent road or outer avenue
      const extStartRoad = tryExtendEndpointToParentRoad(
        start,
        vAxis.clone().negate(),
        sharedRoadEdges,
        boundary,
        roadGraph,
        plan,
      );
      if (extStartRoad) {
        capStart = false;
      } else {
        const avHit = snapEndpointToOuterAvenue(start, vAxis.clone().negate(), outerAvenues, plan);
        if (avHit) {
          start = avHit;
          capStart = false;
        }
      }

      // Try extending end (toward +vAxis / back) to outer avenue or opposite parent road
      const extEndRoad = tryExtendEndpointToParentRoad(
        end,
        vAxis,
        sharedRoadEdges,
        boundary,
        roadGraph,
        plan,
      );
      if (extEndRoad) {
        capEnd = false;
      } else {
        const avHit = snapEndpointToOuterAvenue(end, vAxis, outerAvenues, plan);
        if (avHit) {
          end = avHit;
          capEnd = false;
        }
      }

      verticalRuns.push([start, end]);
      plan.roads.push({ points: [start, end], kind: 'thin', capStart, capEnd });
    }
  }

  // 2. Generate & clip horizontal lines (along uAxis, parallel to frontage)
  for (const v of vCoords) {
    const a = toWorld(uMin - 1.0, v);
    const b = toWorld(uMax + 1.0, v);
    const clipped = clipPolylineToInterior([a, b], boundary, margin, roadGraph, outerAvenues, 2.8);
    for (const run of clipped) {
      let start = run[0].clone();
      let end = run[run.length - 1].clone();
      let capStart = true;
      let capEnd = true;

      const extStartRoad = tryExtendEndpointToParentRoad(
        start,
        uAxis.clone().negate(),
        sharedRoadEdges,
        boundary,
        roadGraph,
        plan,
      );
      if (extStartRoad) {
        capStart = false;
      } else {
        const avHit = snapEndpointToOuterAvenue(start, uAxis.clone().negate(), outerAvenues, plan);
        if (avHit) {
          start = avHit;
          capStart = false;
        }
      }

      const extEndRoad = tryExtendEndpointToParentRoad(
        end,
        uAxis,
        sharedRoadEdges,
        boundary,
        roadGraph,
        plan,
      );
      if (extEndRoad) {
        capEnd = false;
      } else {
        const avHit = snapEndpointToOuterAvenue(end, uAxis, outerAvenues, plan);
        if (avHit) {
          end = avHit;
          capEnd = false;
        }
      }

      horizontalRuns.push([start, end]);
      plan.roads.push({ points: [start, end], kind: 'thin', capStart, capEnd });
    }
  }

  // 3. Place crisp intersection patches where vertical & horizontal grid lines cross
  for (const [vA, vB] of verticalRuns) {
    for (const [hA, hB] of horizontalRuns) {
      if (segmentsProperlyIntersect(vA, vB, hA, hB, 1e-3)) {
        const abx = vB.x - vA.x;
        const aby = vB.y - vA.y;
        const cdx = hB.x - hA.x;
        const cdy = hB.y - hA.y;
        const denom = abx * cdy - aby * cdx;
        if (Math.abs(denom) > 1e-6) {
          const t = ((hA.x - vA.x) * cdy - (hA.y - vA.y) * cdx) / denom;
          const pt = new THREE.Vector2(vA.x + abx * t, vA.y + aby * t);
          plan.intersections.push({ point: pt, width: THIN_WIDTH, yaw: gridYaw });
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Pattern 2 (Option A): Organic — Flowing curved internal network -> Auto-extend
// ---------------------------------------------------------------------------
function planOrganicPatternA(
  boundary: THREE.Vector2[],
  sharedRoadEdges: SharedRoadEdge[],
  metrics: DistrictMetrics,
  cfg: { spacingU: number; spacingV: number },
  roadGraph: RoadGraph,
  outerAvenues: THREE.Vector2[][],
  plan: DistrictRoadPlan,
): void {
  const { uAxis, vAxis, frameOrigin, uMin, uMax, vMin, vMax } = metrics;
  const margin = outerAvenues.length > 0 ? 1.8 : BOUNDARY_MARGIN;
  const waveAmp = Math.min(2.2, cfg.spacingU * 0.22);
  const waveFreq = (Math.PI * 2) / Math.max(18, cfg.spacingV * 2.6);

  const toWorld = (u: number, v: number): THREE.Vector2 =>
    frameOrigin.clone().addScaledVector(uAxis, u).addScaledVector(vAxis, v);

  const uCenter = (uMin + uMax) * 0.5;
  const vCenter = (vMin + vMax) * 0.5;

  // 1. Gently waving vertical collector curves
  const uStepsHalf = Math.ceil((uMax - uMin) / (2 * cfg.spacingU)) + 1;
  for (let k = -uStepsHalf; k <= uStepsHalf; k++) {
    const baseU = uCenter + k * cfg.spacingU;
    if (baseU <= uMin + 1.5 || baseU >= uMax - 1.5) continue;

    const rawPts: THREE.Vector2[] = [];
    const sampleN = Math.max(8, Math.ceil((vMax - vMin) / 2.2));
    for (let s = 0; s <= sampleN; s++) {
      const v = THREE.MathUtils.lerp(vMin - 1.0, vMax + 1.0, s / sampleN);
      const u = baseU + Math.sin((v - vCenter) * waveFreq + k * 0.9) * waveAmp;
      rawPts.push(toWorld(u, v));
    }

    const clipped = clipPolylineToInterior(rawPts, boundary, margin, roadGraph, outerAvenues, 3.2);
    for (const run of clipped) {
      const start = run[0];
      const end = run[run.length - 1];
      const startDir = run[0].clone().sub(run[1]).normalize();
      const endDir = run[run.length - 1].clone().sub(run[run.length - 2]).normalize();

      let capStart = true;
      let capEnd = true;

      if (tryExtendEndpointToParentRoad(start, startDir, sharedRoadEdges, boundary, roadGraph, plan)) {
        capStart = false;
      } else {
        const avHit = snapEndpointToOuterAvenue(start, startDir, outerAvenues, plan);
        if (avHit) {
          run.unshift(avHit);
          capStart = false;
        }
      }

      if (tryExtendEndpointToParentRoad(end, endDir, sharedRoadEdges, boundary, roadGraph, plan)) {
        capEnd = false;
      } else {
        const avHit = snapEndpointToOuterAvenue(end, endDir, outerAvenues, plan);
        if (avHit) {
          run.push(avHit);
          capEnd = false;
        } else if (distToPolygonBoundary(end, boundary) >= 1.7) {
          plan.culDeSacs.push({ center: end.clone(), radius: 0.92, kind: 'thin' });
        }
      }

      plan.roads.push({ points: run, kind: 'thin', capStart, capEnd });
    }
  }

  // 2. Gently waving horizontal cross-curves
  const vStepsHalf = Math.ceil((vMax - vMin) / (2 * cfg.spacingV)) + 1;
  for (let m = -vStepsHalf; m <= vStepsHalf; m++) {
    const baseV = vCenter + m * cfg.spacingV;
    if (baseV <= vMin + 1.8 || baseV >= vMax - 1.8) continue;

    const rawPts: THREE.Vector2[] = [];
    const sampleN = Math.max(8, Math.ceil((uMax - uMin) / 2.2));
    for (let s = 0; s <= sampleN; s++) {
      const u = THREE.MathUtils.lerp(uMin - 1.0, uMax + 1.0, s / sampleN);
      const v = baseV + Math.sin((u - uCenter) * waveFreq + m * 1.1) * (waveAmp * 0.8);
      rawPts.push(toWorld(u, v));
    }

    const clipped = clipPolylineToInterior(rawPts, boundary, margin, roadGraph, outerAvenues, 3.4);
    for (const run of clipped) {
      const start = run[0];
      const end = run[run.length - 1];
      const startDir = run[0].clone().sub(run[1]).normalize();
      const endDir = run[run.length - 1].clone().sub(run[run.length - 2]).normalize();

      let capStart = true;
      let capEnd = true;

      const avStart = snapEndpointToOuterAvenue(start, startDir, outerAvenues, plan);
      if (avStart) {
        run.unshift(avStart);
        capStart = false;
      }
      const avEnd = snapEndpointToOuterAvenue(end, endDir, outerAvenues, plan);
      if (avEnd) {
        run.push(avEnd);
        capEnd = false;
      }

      plan.roads.push({ points: run, kind: 'thin', capStart, capEnd });
    }
  }
}

// ---------------------------------------------------------------------------
// Pattern 3 (Option A): Cul-de-sac — Parallel interior spines + alternating alleys
// ---------------------------------------------------------------------------
function planCulDeSacPatternA(
  boundary: THREE.Vector2[],
  sharedRoadEdges: SharedRoadEdge[],
  metrics: DistrictMetrics,
  cfg: { spacingU: number; spacingV: number },
  roadGraph: RoadGraph,
  outerAvenues: THREE.Vector2[][],
  plan: DistrictRoadPlan,
): void {
  const { uAxis, vAxis, frameOrigin, uMin, uMax, vMin, vMax } = metrics;
  const margin = outerAvenues.length > 0 ? 1.8 : BOUNDARY_MARGIN;
  const spineYaw = -Math.atan2(vAxis.y, vAxis.x);

  const toWorld = (u: number, v: number): THREE.Vector2 =>
    frameOrigin.clone().addScaledVector(uAxis, u).addScaledVector(vAxis, v);

  const uCenter = (uMin + uMax) * 0.5;
  const uSpacing = cfg.spacingU * 1.15;
  const uStepsHalf = Math.ceil((uMax - uMin) / (2 * uSpacing)) + 1;
  const spines: [THREE.Vector2, THREE.Vector2][] = [];

  for (let k = -uStepsHalf; k <= uStepsHalf; k++) {
    const u = uCenter + k * uSpacing;
    if (u <= uMin + 1.8 || u >= uMax - 1.8) continue;

    const a = toWorld(u, vMin - 1.0);
    const b = toWorld(u, vMax + 1.0);
    const clipped = clipPolylineToInterior([a, b], boundary, margin, roadGraph, outerAvenues, 3.2);

    for (const run of clipped) {
      const start = run[0].clone();
      const end = run[run.length - 1].clone();
      let capStart = true;

      if (
        tryExtendEndpointToParentRoad(
          start,
          vAxis.clone().negate(),
          sharedRoadEdges,
          boundary,
          roadGraph,
          plan,
        )
      ) {
        capStart = false;
      } else {
        const avHit = snapEndpointToOuterAvenue(start, vAxis.clone().negate(), outerAvenues, plan);
        if (avHit) {
          start.copy(avHit);
          capStart = false;
        }
      }

      plan.roads.push({ points: [start, end], kind: 'thin', capStart, capEnd: true });
      spines.push([start, end]);

      if (distToPolygonBoundary(end, boundary) >= 1.65) {
        plan.culDeSacs.push({ center: end.clone(), radius: 1.05, kind: 'thin' });
      }

      // Alternating short residential cul-de-sac side alleys along the spine
      const spineLen = start.distanceTo(end);
      const steps = Math.floor((spineLen - 2.4) / cfg.spacingV);
      for (let s = 1; s <= steps; s++) {
        const origin = start.clone().lerp(end, (s * cfg.spacingV) / spineLen);
        for (const sideSign of [1, -1] as const) {
          const twigDir = uAxis.clone().multiplyScalar(sideSign);
          const maxTwig = Math.min(uSpacing * 0.44, 5.4);
          const twigEnd = origin.clone().addScaledVector(twigDir, maxTwig);
          const clippedTwig = clipPolylineToInterior(
            [origin, twigEnd],
            boundary,
            margin,
            roadGraph,
            outerAvenues,
            2.6,
          );
          if (clippedTwig.length === 0) continue;

          const segEnd = clippedTwig[0][clippedTwig[0].length - 1];
          const tooCloseOther = spines.some(
            ([sa, sb]) => sa !== start && distToSegment2D(segEnd, sa, sb) < 3.2,
          );
          if (tooCloseOther) continue;

          plan.roads.push({ points: [origin, segEnd], kind: 'thin', capStart: false, capEnd: true });
          plan.intersections.push({ point: origin.clone(), width: THIN_WIDTH, yaw: spineYaw });
          if (distToPolygonBoundary(segEnd, boundary) >= 1.5) {
            plan.culDeSacs.push({ center: segEnd.clone(), radius: 0.88, kind: 'thin' });
          }
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Pattern 4 (Option A): Radial — Pole-of-inaccessibility roundabout + spokes -> Auto-extend
// ---------------------------------------------------------------------------
function planRadialPatternA(
  boundary: THREE.Vector2[],
  sharedRoadEdges: SharedRoadEdge[],
  metrics: DistrictMetrics,
  roadGraph: RoadGraph,
  outerAvenues: THREE.Vector2[][],
  plan: DistrictRoadPlan,
): boolean {
  const center = metrics.bestCenter;
  const clearance = metrics.maxInscribedRadius;

  if (!pointInPolygon(center, boundary) || clearance < 5.6) return false;
  if (roadGraph.getMinDistanceToAnyRoad(center) < 4.5) return false;

  const outerR = Math.min(2.5, Math.max(2.0, clearance * 0.25));
  const islandR = outerR * 0.46;

  plan.roundabouts.push({ center: center.clone(), outerRadius: outerR, islandRadius: islandR });
  plan.treeSpots.push(center.clone());

  const margin = outerAvenues.length > 0 ? 1.8 : BOUNDARY_MARGIN;
  const spokeCount = clearance >= 9.0 ? 6 : 4;
  const baseAngle = Math.atan2(-metrics.vAxis.y, -metrics.vAxis.x);

  for (let i = 0; i < spokeCount; i++) {
    const ang = baseAngle + (i / spokeCount) * Math.PI * 2;
    const dir = new THREE.Vector2(Math.cos(ang), Math.sin(ang));
    const hit = rayPolygonFirstHit(center, dir, boundary, outerR);
    if (hit === null || hit < outerR + margin + 2.0) continue;

    const spokeStart = center.clone().addScaledVector(dir, outerR - 0.12);
    const farEnd = center.clone().addScaledVector(dir, hit - margin);

    const clipped = clipPolylineToInterior(
      [spokeStart, farEnd],
      boundary,
      margin * 0.75,
      roadGraph,
      outerAvenues,
      2.0,
    );
    if (clipped.length === 0) continue;

    let spokeEnd = clipped[0][clipped[0].length - 1];
    let capEnd = true;

    // Auto-extend spoke to parent road or outer avenue
    if (
      tryExtendEndpointToParentRoad(
        spokeEnd,
        dir,
        sharedRoadEdges,
        boundary,
        roadGraph,
        plan,
      )
    ) {
      capEnd = false;
    } else {
      const avHit = snapEndpointToOuterAvenue(spokeEnd, dir, outerAvenues, plan);
      if (avHit) {
        spokeEnd = avHit;
        capEnd = false;
      } else if (distToPolygonBoundary(spokeEnd, boundary) >= 1.55) {
        plan.culDeSacs.push({ center: spokeEnd.clone(), radius: 0.92, kind: 'thin' });
      }
    }

    plan.roads.push({
      points: [spokeStart, spokeEnd],
      kind: 'thin',
      capStart: false,
      capEnd,
    });
  }

  return true;
}
