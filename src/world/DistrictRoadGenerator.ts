import * as THREE from 'three';
import { SharedRoadEdge } from '../tools/ZoneDrawer';
import {
  clipSegmentToPolygon,
  distToPolygonBoundary,
  distToSegment2D,
  insetPolygonPerEdge,
  pointInPolygon,
  polygonSignedArea,
  polylineSelfIntersects,
  projectPointToSegment2D,
  rayPolygonFirstHit,
  segmentIntersection2D,
} from './GeometryUtils';
import { RoadGraph, RoadSegment } from './RoadGraph';
import {
  buildPlanarNetworkPreview,
  ExternalRoadAttach,
  PlanarEdge,
  PlanarNode,
  PlanarRoadNetwork,
  PlannedRoundabout,
  RoadTier,
} from './RoadMeshBuilder';

export type RoadPattern = 'grid' | 'organic' | 'radial';
export type RoadDensity = 'sparse' | 'normal' | 'dense';
export type OuterAvenueMode = 'auto' | 'on' | 'off';

export interface DistrictRoadOptions {
  pattern: RoadPattern;
  density: RoadDensity;
  outerAvenue: OuterAvenueMode;
}

export interface DistrictRoadPlan {
  options: DistrictRoadOptions;
  network: PlanarRoadNetwork;
  padBoundary: THREE.Vector2[];
  treeSpots: THREE.Vector2[];
  entranceCount: number;
  localRoadCount: number;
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

// Road hierarchy (unified base asphalt tone #53565f, differentiated by width + center dashes)
const AVENUE_WIDTH = 2.15;
const AVENUE_SIDEWALK = 0.38;
const AVENUE_TOTAL_HALF = AVENUE_WIDTH * 0.5 + AVENUE_SIDEWALK; // 1.455m

const LOCAL_WIDTH = 1.2;
const LOCAL_SIDEWALK = 0.24;

const OPEN_BOUNDARY_MARGIN = 1.9;
const MIN_ENTRANCE_SPACING_LOCAL = 8.5;
const MIN_ENTRANCE_SPACING_AVENUE = 6.5;

const AVENUE_AUTO_MIN_AREA = 400;
const AVENUE_AUTO_MIN_RADIUS = 7.0;
const AVENUE_FORCED_MIN_AREA = 160;
const AVENUE_FORCED_MIN_RADIUS = 5.0;
const AVENUE_MIN_CHAIN_LEN = 5.0;
const AVENUE_NEARBY_ROAD_CLEARANCE = 2.5;

const DENSITY_CONFIG: Record<RoadDensity, { spacingU: number; spacingV: number }> = {
  sparse: { spacingU: 12.2, spacingV: 10.4 },
  normal: { spacingU: 9.4, spacingV: 8.0 },
  dense: { spacingU: 7.0, spacingV: 6.0 },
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
  roadFacingEdges: boolean[];
  roadFacingHalfWidths: number[];
}

interface CandidatePolyline {
  points: THREE.Vector2[];
  tier: RoadTier;
  protectStart?: boolean;
  protectEnd?: boolean;
  startRoundaboutIdx?: number;
}

interface AtomicSegment {
  a: THREE.Vector2;
  b: THREE.Vector2;
  tier: RoadTier;
  protectA: boolean;
  protectB: boolean;
  roundaboutIdxA?: number;
  roundaboutIdxB?: number;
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

function distToPolyline(pt: THREE.Vector2, polyline: THREE.Vector2[]): number {
  let best = Infinity;
  for (let i = 0; i < polyline.length - 1; i++) {
    const d = distToSegment2D(pt, polyline[i], polyline[i + 1]);
    if (d < best) best = d;
  }
  return best;
}

function isNearExistingRoundabout(
  pt: THREE.Vector2,
  roadGraph: RoadGraph,
  extraPad = 2.2,
): boolean {
  return roadGraph.roundabouts.some(
    (rb) => pt.distanceTo(rb.center) < rb.totalRadius + extraPad,
  );
}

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

  const gridN = 11;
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
      frameOrigin = evalPt.centerPoint.clone();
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

  const roadFacingEdges: boolean[] = new Array(boundary.length).fill(false);
  const roadFacingHalfWidths: number[] = new Array(boundary.length).fill(0);
  for (let i = 0; i < boundary.length; i++) {
    const a = boundary[i];
    const b = boundary[(i + 1) % boundary.length];
    const mid = a.clone().lerp(b, 0.5);
    const onShared = sharedRoadEdges.find((se) => distToPolyline(mid, se.points) < 0.9);

    let closestSegHalfW = 0;
    let minCenterDist = Infinity;
    for (const seg of roadGraph.segments) {
      for (let k = 0; k < seg.samples.length - 1; k++) {
        const d = distToSegment2D(mid, seg.samples[k].point, seg.samples[k + 1].point);
        if (d < minCenterDist) {
          minCenterDist = d;
          closestSegHalfW = seg.totalHalfWidth;
        }
      }
    }

    const nearExisting =
      !isNearExistingRoundabout(mid, roadGraph, 1.8) && minCenterDist < 1.25;
    roadFacingEdges[i] = Boolean(onShared) || nearExisting;
    if (roadFacingEdges[i]) {
      const sharedSeg = onShared ? roadGraph.getSegmentById(onShared.segmentId) : undefined;
      roadFacingHalfWidths[i] = sharedSeg?.totalHalfWidth ?? (closestSegHalfW || 1.75);
    }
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
    roadFacingEdges,
    roadFacingHalfWidths,
  };
}

// ---------------------------------------------------------------------------
// Stage 2: Outer Perimeter Avenue Candidates
// ---------------------------------------------------------------------------
function buildOuterAvenuePolylines(
  boundary: THREE.Vector2[],
  metrics: DistrictMetrics,
  mode: OuterAvenueMode,
  roadGraph: RoadGraph,
): { polylines: THREE.Vector2[][]; edgeHasAvenue: boolean[]; fallbackNote?: string } {
  const n = boundary.length;
  const edgeHasAvenue = new Array<boolean>(n).fill(false);
  if (mode === 'off' || n < 3) return { polylines: [], edgeHasAvenue };

  if (mode === 'auto') {
    if (metrics.area < AVENUE_AUTO_MIN_AREA || metrics.maxInscribedRadius < AVENUE_AUTO_MIN_RADIUS) {
      return { polylines: [], edgeHasAvenue };
    }
  } else {
    if (
      metrics.area < AVENUE_FORCED_MIN_AREA ||
      metrics.maxInscribedRadius < AVENUE_FORCED_MIN_RADIUS
    ) {
      return {
        polylines: [],
        edgeHasAvenue,
        fallbackNote: '구역 폭이 너무 좁아 외곽 대로를 생략했습니다 (최소 폭 10m 필요)',
      };
    }
  }

  const edgeEligible = new Array<boolean>(n).fill(false);

  for (let i = 0; i < n; i++) {
    const a = boundary[i];
    const b = boundary[(i + 1) % n];
    const len = a.distanceTo(b);
    if (len < 0.2) continue;

    if (metrics.roadFacingEdges[i]) continue;

    const mid = a.clone().lerp(b, 0.5);
    if (roadGraph.getMinDistanceToAnyRoad(mid) < AVENUE_NEARBY_ROAD_CLEARANCE) continue;
    if (isNearExistingRoundabout(mid, roadGraph, 0.8)) continue;

    edgeEligible[i] = true;
  }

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

  // Place outer perimeter avenues directly on the open boundary centerlines
  const polylines: THREE.Vector2[][] = [];
  for (const chain of chains) {
    let chainLen = 0;
    for (const eIdx of chain) {
      chainLen += boundary[eIdx].distanceTo(boundary[(eIdx + 1) % n]);
    }
    if (chainLen < AVENUE_MIN_CHAIN_LEN) continue;

    const rawPts: THREE.Vector2[] = [];
    const pushPt = (p: THREE.Vector2): void => {
      if (rawPts.length === 0 || rawPts[rawPts.length - 1].distanceTo(p) >= 0.35) {
        rawPts.push(p.clone());
      }
    };

    for (let k = 0; k < chain.length; k++) {
      const eIdx = chain[k];
      if (k === 0) pushPt(boundary[eIdx]);
      pushPt(boundary[(eIdx + 1) % n]);
    }

    if (rawPts.length < 2) continue;
    if (allEligible && rawPts.length >= 3) {
      rawPts.push(rawPts[0].clone());
    }

    for (const eIdx of chain) edgeHasAvenue[eIdx] = true;
    polylines.push(rawPts);
  }

  return { polylines, edgeHasAvenue };
}

// ---------------------------------------------------------------------------
// Stage 3: Pattern Candidate Generation (Overshoot)
// ---------------------------------------------------------------------------
function buildOpenLoopInsetPolyline(
  boundary: THREE.Vector2[],
  metrics: DistrictMetrics,
  insetDist: number,
): THREE.Vector2[] | null {
  const n = boundary.length;
  if (n < 3) return null;
  const inwardSign = metrics.signedArea >= 0 ? 1 : -1;
  const pts: THREE.Vector2[] = [];

  for (let i = 0; i < n; i++) {
    const a = boundary[i];
    const b = boundary[(i + 1) % n];
    const dir = b.clone().sub(a);
    const len = dir.length();
    if (len < 0.5) continue;
    dir.divideScalar(len);
    const normal = new THREE.Vector2(-dir.y * inwardSign, dir.x * inwardSign);
    const pA = a.clone().addScaledVector(normal, insetDist);
    const pB = b.clone().addScaledVector(normal, insetDist);
    const mid = pA.clone().lerp(pB, 0.5);
    if (pointInPolygon(mid, boundary)) {
      if (pts.length === 0 || pts[pts.length - 1].distanceTo(pA) > 0.3) pts.push(pA);
      pts.push(pB);
    }
  }

  if (pts.length < 3) return null;
  if (pts[0].distanceTo(pts[pts.length - 1]) > 0.4) {
    pts.push(pts[0].clone());
  }
  return pts;
}

function generatePatternCandidates(
  pattern: RoadPattern,
  boundary: THREE.Vector2[],
  metrics: DistrictMetrics,
  cfg: { spacingU: number; spacingV: number },
  roadGraph: RoadGraph,
  outerAvenues: THREE.Vector2[][],
): {
  candidates: CandidatePolyline[];
  roundabouts: PlannedRoundabout[];
  fallbackNote?: string;
} {
  const candidates: CandidatePolyline[] = [];
  const roundabouts: PlannedRoundabout[] = [];
  let fallbackNote: string | undefined;

  for (const av of outerAvenues) {
    candidates.push({ points: av, tier: 'avenue' });
  }

  let effectivePattern = pattern;
  if (effectivePattern === 'radial') {
    if (
      !pointInPolygon(metrics.bestCenter, boundary) ||
      metrics.maxInscribedRadius < 5.6 ||
      roadGraph.getMinDistanceToAnyRoad(metrics.bestCenter) < 4.5
    ) {
      effectivePattern = 'organic';
      fallbackNote = '구역 폭이 로터리에 비해 좁아 곡선형으로 자동 전환되었습니다';
    }
  }

  const { uAxis, vAxis, frameOrigin, uMin, uMax, vMin, vMax } = metrics;
  const toWorld = (u: number, v: number): THREE.Vector2 =>
    frameOrigin.clone().addScaledVector(uAxis, u).addScaledVector(vAxis, v);

  const uCenter = (uMin + uMax) * 0.5;
  const vCenter = (vMin + vMax) * 0.5;

  if (effectivePattern === 'grid') {
    const uHalf = Math.ceil((uMax - uMin) / (2 * cfg.spacingU)) + 1;
    for (let k = -uHalf; k <= uHalf; k++) {
      const u = uCenter + k * cfg.spacingU;
      if (u <= uMin + 1.4 || u >= uMax - 1.4) continue;
      candidates.push({
        points: [toWorld(u, vMin - 2.0), toWorld(u, vMax + 2.0)],
        tier: 'local',
      });
    }

    const vHalf = Math.ceil((vMax - vMin) / (2 * cfg.spacingV)) + 1;
    for (let m = -vHalf; m <= vHalf; m++) {
      const v = vCenter + m * cfg.spacingV;
      if (v <= vMin + 1.4 || v >= vMax - 1.4) continue;
      candidates.push({
        points: [toWorld(uMin - 2.0, v), toWorld(uMax + 2.0, v)],
        tier: 'local',
      });
    }
  } else if (effectivePattern === 'organic') {
    const waveAmp = Math.min(2.1, cfg.spacingU * 0.22);
    const waveFreq = (Math.PI * 2) / Math.max(18, cfg.spacingV * 2.6);

    const uHalf = Math.ceil((uMax - uMin) / (2 * cfg.spacingU)) + 1;
    for (let k = -uHalf; k <= uHalf; k++) {
      const baseU = uCenter + k * cfg.spacingU;
      if (baseU <= uMin + 1.4 || baseU >= uMax - 1.4) continue;
      const pts: THREE.Vector2[] = [];
      const sampleN = Math.max(8, Math.ceil((vMax - vMin + 4) / 2.1));
      for (let s = 0; s <= sampleN; s++) {
        const v = THREE.MathUtils.lerp(vMin - 2.0, vMax + 2.0, s / sampleN);
        const u = baseU + Math.sin((v - vCenter) * waveFreq + k * 0.9) * waveAmp;
        pts.push(toWorld(u, v));
      }
      candidates.push({ points: pts, tier: 'local' });
    }

    const vHalf = Math.ceil((vMax - vMin) / (2 * cfg.spacingV)) + 1;
    for (let m = -vHalf; m <= vHalf; m++) {
      const baseV = vCenter + m * cfg.spacingV;
      if (baseV <= vMin + 1.5 || baseV >= vMax - 1.5) continue;
      const pts: THREE.Vector2[] = [];
      const sampleN = Math.max(8, Math.ceil((uMax - uMin + 4) / 2.1));
      for (let s = 0; s <= sampleN; s++) {
        const u = THREE.MathUtils.lerp(uMin - 2.0, uMax + 2.0, s / sampleN);
        const v = baseV + Math.sin((u - uCenter) * waveFreq + m * 1.1) * (waveAmp * 0.8);
        pts.push(toWorld(u, v));
      }
      candidates.push({ points: pts, tier: 'local' });
    }

    // Integrated perimeter circulation loop on compact/non-avenue organic districts
    if (outerAvenues.length === 0 && metrics.maxInscribedRadius >= 4.4) {
      const loop = buildOpenLoopInsetPolyline(boundary, metrics, 2.35);
      if (loop) {
        candidates.push({ points: loop, tier: 'local' });
      }
    }
  } else if (effectivePattern === 'radial') {
    const center = metrics.bestCenter;
    const clearance = metrics.maxInscribedRadius;
    const outerR = THREE.MathUtils.clamp(clearance * 0.24, 2.0, 2.55);
    const islandR = outerR * 0.46;

    roundabouts.push({
      center: center.clone(),
      outerRadius: outerR,
      islandRadius: islandR,
    });

    const spokeCount = clearance >= 8.8 ? 6 : 4;
    const baseAngle = Math.atan2(-vAxis.y, -vAxis.x);
    const maxRayReach = Math.max(uMax - uMin, vMax - vMin) + 4.0;

    for (let i = 0; i < spokeCount; i++) {
      const ang = baseAngle + (i / spokeCount) * Math.PI * 2;
      const dir = new THREE.Vector2(Math.cos(ang), Math.sin(ang));
      const hit = rayPolygonFirstHit(center, dir, boundary, outerR);
      if (hit === null || hit < outerR + 2.4) continue;

      const spokeStart = center.clone().addScaledVector(dir, outerR - 0.12);
      const spokeFar = center.clone().addScaledVector(dir, Math.min(maxRayReach, hit + 1.5));
      candidates.push({
        points: [spokeStart, spokeFar],
        tier: 'local',
        protectStart: true,
        startRoundaboutIdx: 0,
      });
    }

    // Add concentric ring road so radial spokes form closed blocks
    if (clearance >= 6.2) {
      const ringR = Math.min(clearance - 2.1, Math.max(outerR + 3.2, clearance * 0.58));
      if (ringR >= outerR + 2.8) {
        const ringSteps = 20;
        const ringPts: THREE.Vector2[] = [];
        for (let s = 0; s <= ringSteps; s++) {
          const ang = baseAngle + (s / ringSteps) * Math.PI * 2;
          ringPts.push(
            new THREE.Vector2(center.x + Math.cos(ang) * ringR, center.y + Math.sin(ang) * ringR),
          );
        }
        candidates.push({ points: ringPts, tier: 'local' });
      }
    }
  }

  return { candidates, roundabouts, fallbackNote };
}

// ---------------------------------------------------------------------------
// Stage 4: Clipping, Planarization & Vertex Welding
// ---------------------------------------------------------------------------
function clipAtomicSegmentToBuildable(
  a: THREE.Vector2,
  b: THREE.Vector2,
  tier: RoadTier,
  protectA: boolean,
  protectB: boolean,
  roundaboutIdxA: number | undefined,
  roundaboutIdxB: number | undefined,
  boundary: THREE.Vector2[],
  metrics: DistrictMetrics,
  edgeHasAvenue: boolean[],
  roadGraph: RoadGraph,
  ownRoundabouts: PlannedRoundabout[],
): AtomicSegment[] {
  // Outer avenues already sit directly on open boundary centerlines
  const polyRuns: [THREE.Vector2, THREE.Vector2][] =
    tier === 'avenue' ? [[a.clone(), b.clone()]] : clipSegmentToPolygon(a, b, boundary);
  const out: AtomicSegment[] = [];

  const edgeDirs: THREE.Vector2[] = [];
  for (let i = 0; i < boundary.length; i++) {
    const d = boundary[(i + 1) % boundary.length].clone().sub(boundary[i]);
    if (d.lengthSq() > 1e-6) d.normalize();
    else d.set(1, 0);
    edgeDirs.push(d);
  }

  const segDir = b.clone().sub(a);
  if (segDir.lengthSq() > 1e-6) segDir.normalize();
  else segDir.set(1, 0);

  // Allow radial approaches into existing roundabouts (so avenues/streets can connect into the ring)
  const radialExistingRb = new Set<number>();
  for (let ri = 0; ri < roadGraph.roundabouts.length; ri++) {
    const rb = roadGraph.roundabouts[ri];
    const rel = rb.center.clone().sub(a);
    const perpDist = Math.abs(rel.x * segDir.y - rel.y * segDir.x);
    const segDist = distToSegment2D(rb.center, a, b);
    if (perpDist <= rb.islandRadius + 1.15 && segDist <= rb.totalRadius + 2.5) {
      radialExistingRb.add(ri);
    }
  }

  const isPointBuildable = (p: THREE.Vector2): boolean => {
    for (let ri = 0; ri < roadGraph.roundabouts.length; ri++) {
      const rb = roadGraph.roundabouts[ri];
      const limit = radialExistingRb.has(ri) ? rb.outerRadius - 0.18 : rb.totalRadius + 1.35;
      if (p.distanceTo(rb.center) < limit) return false;
    }
    for (const rb of ownRoundabouts) {
      if (p.distanceTo(rb.center) < rb.outerRadius - 0.18) return false;
    }

    if (tier === 'avenue') {
      return true;
    }

    let minRoadFacingDist = Infinity;
    for (let i = 0; i < boundary.length; i++) {
      const d = distToSegment2D(p, boundary[i], boundary[(i + 1) % boundary.length]);
      const isParallel = Math.abs(segDir.dot(edgeDirs[i])) > 0.78;

      if (metrics.roadFacingEdges[i]) {
        minRoadFacingDist = Math.min(minRoadFacingDist, d);
        const shoulder = (metrics.roadFacingHalfWidths[i] || 1.75) + 0.55;
        if (isParallel && d < shoulder) return false;
      } else if (edgeHasAvenue[i]) {
        const shoulder = AVENUE_TOTAL_HALF + 0.45;
        if (isParallel && d < shoulder) return false;
      } else {
        if (d < OPEN_BOUNDARY_MARGIN) return false;
      }
    }

    // Allow transverse internal roads to reach road-facing centerlines; stay clear of other corridors
    if (minRoadFacingDist > 2.4) {
      if (roadGraph.isPointInsideRoadCorridor(p, 0.25)) return false;
    }
    return true;
  };

  for (const [ra, rb] of polyRuns) {
    const len = ra.distanceTo(rb);
    if (len < 0.8) continue;

    // Preserve exact endpoint flags if they remained close to original endpoints
    const keepProtA = protectA && ra.distanceTo(a) < 0.25;
    const keepProtB = protectB && rb.distanceTo(b) < 0.25;

    const steps = Math.max(4, Math.ceil(len / 0.42));
    const runs: [number, number][] = [];
    let activeStart = -1;
    const probe = new THREE.Vector2();

    for (let s = 0; s <= steps; s++) {
      const u = s / steps;
      probe.lerpVectors(ra, rb, u);
      const ok =
        (s === 0 && keepProtA) || (s === steps && keepProtB) || isPointBuildable(probe);
      if (ok) {
        if (activeStart < 0) activeStart = u;
      } else if (activeStart >= 0) {
        const prevU = Math.max(0, (s - 1) / steps);
        if (prevU - activeStart > 1e-4) runs.push([activeStart, prevU]);
        activeStart = -1;
      }
    }
    if (activeStart >= 0) {
      if (1 - activeStart > 1e-4) runs.push([activeStart, 1]);
    }

    for (const [u0, u1] of runs) {
      const p0 = new THREE.Vector2().lerpVectors(ra, rb, u0);
      const p1 = new THREE.Vector2().lerpVectors(ra, rb, u1);
      if (p0.distanceTo(p1) < 0.7) continue;
      out.push({
        a: p0,
        b: p1,
        tier,
        protectA: keepProtA && u0 < 0.01,
        protectB: keepProtB && u1 > 0.99,
        roundaboutIdxA: keepProtA && u0 < 0.01 ? roundaboutIdxA : undefined,
        roundaboutIdxB: keepProtB && u1 > 0.99 ? roundaboutIdxB : undefined,
      });
    }
  }

  return out;
}

function planarizeCandidates(
  candidates: CandidatePolyline[],
  boundary: THREE.Vector2[],
  metrics: DistrictMetrics,
  edgeHasAvenue: boolean[],
  roadGraph: RoadGraph,
  ownRoundabouts: PlannedRoundabout[],
): { nodes: Map<string, PlanarNode>; edges: Map<string, PlanarEdge> } {
  const atomics: AtomicSegment[] = [];
  for (const cand of candidates) {
    const pts = cand.points;
    for (let i = 0; i < pts.length - 1; i++) {
      const pA = pts[i];
      const pB = pts[i + 1];
      if (pA.distanceTo(pB) < 0.25) continue;
      const protA = Boolean(cand.protectStart && i === 0);
      const protB = Boolean(cand.protectEnd && i === pts.length - 2);
      const rbA = i === 0 ? cand.startRoundaboutIdx : undefined;
      const clipped = clipAtomicSegmentToBuildable(
        pA,
        pB,
        cand.tier,
        protA,
        protB,
        rbA,
        undefined,
        boundary,
        metrics,
        edgeHasAvenue,
        roadGraph,
        ownRoundabouts,
      );
      atomics.push(...clipped);
    }
  }

  // Snap near-miss open endpoints onto existing segment interiors (prevents tiny T-gaps)
  const T_SNAP_DIST = 0.85;
  for (let i = 0; i < atomics.length; i++) {
    const seg = atomics[i];
    for (const endKey of ['a', 'b'] as const) {
      if ((endKey === 'a' && seg.protectA) || (endKey === 'b' && seg.protectB)) continue;
      const pt = seg[endKey];
      let bestDist = T_SNAP_DIST;
      let bestProj: THREE.Vector2 | null = null;
      for (let j = 0; j < atomics.length; j++) {
        if (i === j) continue;
        const other = atomics[j];
        const proj = projectPointToSegment2D(pt, other.a, other.b);
        if (proj.t > 0.04 && proj.t < 0.96 && proj.dist < bestDist) {
          bestDist = proj.dist;
          bestProj = proj.point;
        }
      }
      if (bestProj) {
        seg[endKey] = bestProj.clone();
      }
    }
  }

  // Pairwise intersection split parameters
  const splitTs: number[][] = atomics.map(() => [0, 1]);
  for (let i = 0; i < atomics.length; i++) {
    for (let j = i + 1; j < atomics.length; j++) {
      const hit = segmentIntersection2D(atomics[i].a, atomics[i].b, atomics[j].a, atomics[j].b, 1e-4);
      if (hit) {
        splitTs[i].push(hit.t);
        splitTs[j].push(hit.u);
      }
    }
  }

  interface RawPiece {
    a: THREE.Vector2;
    b: THREE.Vector2;
    tier: RoadTier;
    protectA: boolean;
    protectB: boolean;
    roundaboutIdxA?: number;
    roundaboutIdxB?: number;
  }

  const pieces: RawPiece[] = [];
  for (let i = 0; i < atomics.length; i++) {
    const seg = atomics[i];
    const ts = splitTs[i].sort((x, y) => x - y);
    const uniq: number[] = [];
    for (const t of ts) {
      if (uniq.length === 0 || t - uniq[uniq.length - 1] > 1e-3) uniq.push(t);
    }
    for (let k = 0; k < uniq.length - 1; k++) {
      const t0 = uniq[k];
      const t1 = uniq[k + 1];
      const p0 = new THREE.Vector2().lerpVectors(seg.a, seg.b, t0);
      const p1 = new THREE.Vector2().lerpVectors(seg.a, seg.b, t1);
      if (p0.distanceTo(p1) < 0.25) continue;
      pieces.push({
        a: p0,
        b: p1,
        tier: seg.tier,
        protectA: seg.protectA && t0 < 0.01,
        protectB: seg.protectB && t1 > 0.99,
        roundaboutIdxA: seg.protectA && t0 < 0.01 ? seg.roundaboutIdxA : undefined,
        roundaboutIdxB: seg.protectB && t1 > 0.99 ? seg.roundaboutIdxB : undefined,
      });
    }
  }

  // Vertex welding
  const WELD_TOL = 0.95;
  const nodes = new Map<string, PlanarNode>();
  const nodeList: PlanarNode[] = [];
  let nextNodeId = 1;

  const findOrCreateNode = (
    pt: THREE.Vector2,
    protectedPt: boolean,
    rbIdx?: number,
  ): PlanarNode => {
    if (rbIdx !== undefined) {
      for (const n of nodeList) {
        if (n.kind === 'roundabout_port' && n.pos.distanceTo(pt) < 0.5) return n;
      }
      const n: PlanarNode = {
        id: `n-${nextNodeId++}`,
        pos: pt.clone(),
        kind: 'roundabout_port',
        protectedEndpoint: true,
        roundaboutIndex: rbIdx,
      };
      nodeList.push(n);
      nodes.set(n.id, n);
      return n;
    }

    let best: PlanarNode | null = null;
    let bestD = WELD_TOL;
    for (const n of nodeList) {
      if (n.kind === 'roundabout_port') continue;
      const d = n.pos.distanceTo(pt);
      if (d < bestD) {
        bestD = d;
        best = n;
      }
    }
    if (best) {
      if (protectedPt) best.protectedEndpoint = true;
      return best;
    }

    const n: PlanarNode = {
      id: `n-${nextNodeId++}`,
      pos: pt.clone(),
      kind: 'internal',
      protectedEndpoint: protectedPt || undefined,
    };
    nodeList.push(n);
    nodes.set(n.id, n);
    return n;
  };

  const edges = new Map<string, PlanarEdge>();
  const pairToEdgeId = new Map<string, string>();
  let nextEdgeId = 1;

  for (const pc of pieces) {
    const nA = findOrCreateNode(pc.a, pc.protectA, pc.roundaboutIdxA);
    const nB = findOrCreateNode(pc.b, pc.protectB, pc.roundaboutIdxB);
    if (nA.id === nB.id) continue;
    if (nA.pos.distanceTo(nB.pos) < 0.35) continue;

    const pairKey = nA.id < nB.id ? `${nA.id}|${nB.id}` : `${nB.id}|${nA.id}`;
    const existingId = pairToEdgeId.get(pairKey);
    if (existingId) {
      const ex = edges.get(existingId)!;
      if (pc.tier === 'avenue' && ex.tier !== 'avenue') {
        ex.tier = 'avenue';
        ex.width = AVENUE_WIDTH;
        ex.sidewalk = AVENUE_SIDEWALK;
        ex.hasDash = true;
      }
      continue;
    }

    const isAv = pc.tier === 'avenue';
    const edge: PlanarEdge = {
      id: `e-${nextEdgeId++}`,
      fromId: nA.id,
      toId: nB.id,
      points: [nA.pos.clone(), nB.pos.clone()],
      tier: pc.tier,
      width: isAv ? AVENUE_WIDTH : LOCAL_WIDTH,
      sidewalk: isAv ? AVENUE_SIDEWALK : LOCAL_SIDEWALK,
      hasDash: isAv,
    };
    edges.set(edge.id, edge);
    pairToEdgeId.set(pairKey, edge.id);
  }

  return { nodes, edges };
}

// ---------------------------------------------------------------------------
// Stage 5: External Attach Selection, Dangling-Stub Prune & Chain Merge
// ---------------------------------------------------------------------------
function getIncidentEdgeIds(
  nodes: Map<string, PlanarNode>,
  edges: Map<string, PlanarEdge>,
): Map<string, string[]> {
  const inc = new Map<string, string[]>();
  for (const id of nodes.keys()) inc.set(id, []);
  for (const e of edges.values()) {
    inc.get(e.fromId)?.push(e.id);
    inc.get(e.toId)?.push(e.id);
  }
  return inc;
}

interface AttachCandidate {
  nodeId: string;
  edgeId: string;
  isFromEnd: boolean;
  attach: ExternalRoadAttach;
  score: number;
}

function findExternalRoadRayHit(
  tipPos: THREE.Vector2,
  dirOut: THREE.Vector2,
  roadGraph: RoadGraph,
): { attach: ExternalRoadAttach; reachDist: number; perpScore: number } | null {
  // 0. Check direct snap onto an existing road snapNode (L-corner, junction, or endpoint)
  for (const sn of roadGraph.snapNodes) {
    if (tipPos.distanceTo(sn.pos) > 0.65) continue;
    if (isNearExistingRoundabout(sn.pos, roadGraph, 2.2)) continue;

    let bestRefSeg: RoadSegment | null = null;
    let bestRefT = 0;
    let bestEval: ReturnType<RoadGraph['evaluateRoadEdgePoint']> | null = null;
    let bestSide: 1 | -1 = 1;
    let bestPerp = -1;

    for (const ref of sn.onSegments) {
      const seg = roadGraph.getSegmentById(ref.segmentId);
      if (!seg) continue;
      const evalPlus = roadGraph.evaluateRoadEdgePoint(seg, ref.t, 1);
      const side: 1 | -1 = evalPlus.outwardNormal.dot(dirOut) <= 0 ? 1 : -1;
      const evalPt = roadGraph.evaluateRoadEdgePoint(seg, ref.t, side);
      const perp = -dirOut.dot(evalPt.outwardNormal);
      if (perp > bestPerp) {
        bestPerp = perp;
        bestRefSeg = seg;
        bestRefT = ref.t;
        bestEval = evalPt;
        bestSide = side;
      }
    }

    if (bestRefSeg && bestEval && (bestPerp >= 0.42 || sn.kind === 'endpoint')) {
      return {
        attach: {
          segmentId: bestRefSeg.id,
          t: bestRefT,
          side: bestSide,
          centerPoint: sn.pos.clone(),
          edgePoint: bestEval.edgePoint.clone(),
          tangent: bestEval.tangent.clone(),
          outwardNormal: bestEval.outwardNormal.clone(),
          parentWidth: bestRefSeg.width,
          parentSidewalk: bestRefSeg.sidewalkMargin,
        },
        reachDist: sn.pos.distanceTo(tipPos),
        perpScore: Math.max(bestPerp, 0.8),
      };
    }
  }

  const rayStart = tipPos.clone().addScaledVector(dirOut, -0.8);
  const rayEnd = tipPos.clone().addScaledVector(dirOut, 4.6);

  let bestSeg: RoadSegment | null = null;
  let bestT = 0;
  let bestDist = Infinity;

  for (const seg of roadGraph.segments) {
    for (let i = 0; i < seg.samples.length - 1; i++) {
      const sA = seg.samples[i];
      const sB = seg.samples[i + 1];
      const hit = segmentIntersection2D(rayStart, rayEnd, sA.point, sB.point, 1e-4);
      if (!hit) continue;
      const dFromTip = hit.point.clone().sub(tipPos).dot(dirOut);
      if (dFromTip < -0.8 || dFromTip > 4.5) continue;
      if (Math.abs(dFromTip) < bestDist) {
        bestDist = Math.abs(dFromTip);
        bestSeg = seg;
        bestT = THREE.MathUtils.lerp(sA.t, sB.t, hit.u);
      }
    }
  }

  if (!bestSeg) return null;

  // Evaluate parent road at bestT and orient outwardNormal toward the district (opposite dirOut)
  const evalPlus = roadGraph.evaluateRoadEdgePoint(bestSeg, bestT, 1);
  const side: 1 | -1 = evalPlus.outwardNormal.dot(dirOut) <= 0 ? 1 : -1;
  const evalPt = roadGraph.evaluateRoadEdgePoint(bestSeg, bestT, side);

  if (isNearExistingRoundabout(evalPt.centerPoint, roadGraph, 2.2)) return null;

  const perpScore = -dirOut.dot(evalPt.outwardNormal);
  if (perpScore < 0.42) return null;

  return {
    attach: {
      segmentId: bestSeg.id,
      t: bestT,
      side,
      centerPoint: evalPt.centerPoint.clone(),
      edgePoint: evalPt.edgePoint.clone(),
      tangent: evalPt.tangent.clone(),
      outwardNormal: evalPt.outwardNormal.clone(),
      parentWidth: bestSeg.width,
      parentSidewalk: bestSeg.sidewalkMargin,
    },
    reachDist: evalPt.centerPoint.distanceTo(tipPos),
    perpScore,
  };
}

function collectExistingRoundaboutEntryAngles(roadGraph: RoadGraph): number[][] {
  return roadGraph.roundabouts.map((rb) => {
    const angles: number[] = [];
    for (const seg of roadGraph.segments) {
      for (let i = 0; i < seg.samples.length - 1; i++) {
        const pA = seg.samples[i].point;
        const pB = seg.samples[i + 1].point;
        const dA = pA.distanceTo(rb.center);
        const dB = pB.distanceTo(rb.center);
        if (
          (dA <= rb.outerRadius && dB >= rb.outerRadius) ||
          (dB <= rb.outerRadius && dA >= rb.outerRadius)
        ) {
          const mid = pA.clone().lerp(pB, 0.5);
          const ang = Math.atan2(mid.y - rb.center.y, mid.x - rb.center.x);
          if (!angles.some((a) => Math.abs(Math.atan2(Math.sin(a - ang), Math.cos(a - ang))) < 0.25)) {
            angles.push(ang);
          }
        }
      }
    }
    return angles;
  });
}

function selectExternalAttachments(
  nodes: Map<string, PlanarNode>,
  edges: Map<string, PlanarEdge>,
  roadGraph: RoadGraph,
): Set<string> {
  const inc = getIncidentEdgeIds(nodes, edges);
  const candidates: AttachCandidate[] = [];
  const existingRoundaboutPortIds = new Set<string>();
  const rbUsedAngles = collectExistingRoundaboutEntryAngles(roadGraph);

  for (const [nodeId, edgeIds] of inc) {
    if (edgeIds.length !== 1) continue;
    const node = nodes.get(nodeId);
    if (!node || node.kind !== 'internal') continue;

    const edge = edges.get(edgeIds[0]);
    if (!edge) continue;
    const isFromEnd = edge.fromId === nodeId;
    const otherPt = isFromEnd
      ? edge.points[Math.min(1, edge.points.length - 1)]
      : edge.points[Math.max(0, edge.points.length - 2)];
    const dirOut = node.pos.clone().sub(otherPt);
    if (dirOut.lengthSq() < 1e-6) continue;
    dirOut.normalize();

    // Check radial attachment directly onto an existing roundabout outer asphalt ring
    let attachedToRoundabout = false;
    for (let ri = 0; ri < roadGraph.roundabouts.length; ri++) {
      const rb = roadGraph.roundabouts[ri];
      const d = node.pos.distanceTo(rb.center);
      if (d < rb.outerRadius - 0.6 || d > rb.totalRadius + 3.0) continue;

      const toCenter = rb.center.clone().sub(node.pos).normalize();
      if (dirOut.dot(toCenter) < 0.72) continue;

      const rel = rb.center.clone().sub(node.pos);
      const proj = rel.dot(dirOut);
      const perpSq = Math.max(0, rel.lengthSq() - proj * proj);
      const portR = rb.outerRadius - 0.15;
      if (perpSq >= portR * portR) continue;

      const tHit = proj - Math.sqrt(portR * portR - perpSq);
      const portPos = node.pos.clone().addScaledVector(dirOut, tHit);
      const entryAng = Math.atan2(portPos.y - rb.center.y, portPos.x - rb.center.x);
      const tooCrowded = rbUsedAngles[ri].some(
        (a) => Math.abs(Math.atan2(Math.sin(a - entryAng), Math.cos(a - entryAng))) < 0.48,
      );
      if (tooCrowded) continue;

      rbUsedAngles[ri].push(entryAng);
      node.kind = 'roundabout_port';
      node.protectedEndpoint = true;
      node.pos.copy(portPos);
      if (isFromEnd) edge.points[0].copy(portPos);
      else edge.points[edge.points.length - 1].copy(portPos);
      existingRoundaboutPortIds.add(node.id);
      attachedToRoundabout = true;
      break;
    }
    if (attachedToRoundabout) continue;

    const hit = findExternalRoadRayHit(node.pos, dirOut, roadGraph);
    if (!hit) continue;

    // Check if an existing junction sits directly across the road for 4-way alignment
    let oppBonus = 0;
    const opp = roadGraph.findOppositeJunction(
      hit.attach.segmentId,
      hit.attach.t,
      hit.attach.side,
      2.4,
    );
    if (opp && node.pos.distanceTo(otherPt) >= 1.8) {
      const seg = roadGraph.getSegmentById(hit.attach.segmentId);
      if (seg) {
        const evalOpp = roadGraph.evaluateRoadEdgePoint(seg, opp.t, hit.attach.side);
        if (-dirOut.dot(evalOpp.outwardNormal) >= 0.42) {
          hit.attach.t = opp.t;
          hit.attach.centerPoint.copy(evalOpp.centerPoint);
          hit.attach.edgePoint.copy(evalOpp.edgePoint);
          hit.attach.tangent.copy(evalOpp.tangent);
          hit.attach.outwardNormal.copy(evalOpp.outwardNormal);
          hit.attach.oppositeBranch = {
            dir: opp.branchDir.clone(),
            width: opp.branchWidth,
            sidewalk: opp.branchSidewalk,
          };
          oppBonus = 40;
        }
      }
    }

    const tierBonus = edge.tier === 'avenue' ? 100 : 0;
    const score = tierBonus + oppBonus + hit.perpScore * 20 - hit.reachDist;
    candidates.push({
      nodeId,
      edgeId: edge.id,
      isFromEnd,
      attach: hit.attach,
      score,
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  const acceptedEdgePts: THREE.Vector2[] = [];

  for (const cand of candidates) {
    const edge = edges.get(cand.edgeId);
    const node = nodes.get(cand.nodeId);
    if (!edge || !node) continue;

    const minSpacing =
      edge.tier === 'avenue' ? MIN_ENTRANCE_SPACING_AVENUE : MIN_ENTRANCE_SPACING_LOCAL;
    const tooClose = acceptedEdgePts.some(
      (pt) => pt.distanceTo(cand.attach.edgePoint) < minSpacing,
    );
    if (tooClose) continue;

    acceptedEdgePts.push(cand.attach.edgePoint.clone());
    node.kind = 'external_attach';
    node.protectedEndpoint = true;
    node.pos.copy(cand.attach.centerPoint);
    node.externalAttach = cand.attach;

    if (cand.isFromEnd) {
      edge.points[0].copy(cand.attach.centerPoint);
    } else {
      edge.points[edge.points.length - 1].copy(cand.attach.centerPoint);
    }
  }

  return existingRoundaboutPortIds;
}

function pruneDanglingStubs(
  nodes: Map<string, PlanarNode>,
  edges: Map<string, PlanarEdge>,
): void {
  let removed = true;
  while (removed) {
    removed = false;
    const inc = getIncidentEdgeIds(nodes, edges);
    for (const [nodeId, edgeIds] of inc) {
      if (edgeIds.length === 0) {
        nodes.delete(nodeId);
        removed = true;
        continue;
      }
      if (edgeIds.length === 1) {
        const node = nodes.get(nodeId);
        if (node && node.kind === 'internal' && !node.protectedEndpoint) {
          edges.delete(edgeIds[0]);
          nodes.delete(nodeId);
          removed = true;
        }
      }
    }
  }
}

function ensureAtLeastOneEntrance(
  nodes: Map<string, PlanarNode>,
  edges: Map<string, PlanarEdge>,
  boundary: THREE.Vector2[],
  sharedRoadEdges: SharedRoadEdge[],
  roadGraph: RoadGraph,
  existingRoundaboutPortIds: Set<string>,
): void {
  const hasAttach =
    existingRoundaboutPortIds.size > 0 ||
    Array.from(nodes.values()).some((n) => n.kind === 'external_attach');
  if (hasAttach || sharedRoadEdges.length === 0) return;

  let bestAttach: ExternalRoadAttach | null = null;
  let bestMaxDepth = 0;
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
      if (isNearExistingRoundabout(evalPt.centerPoint, roadGraph, 2.2)) continue;

      const probeIn = evalPt.edgePoint.clone().addScaledVector(evalPt.outwardNormal, 0.55);
      if (!pointInPolygon(probeIn, boundary)) continue;
      const hitDist = rayPolygonFirstHit(evalPt.edgePoint, evalPt.outwardNormal, boundary, 0.45);
      if (hitDist === null || hitDist < 4.5) continue;

      const centerBias = 1 - Math.abs(i / steps - 0.5) * 1.4;
      const score = hitDist + centerBias * 3.0;
      if (score > bestScore) {
        bestScore = score;
        bestMaxDepth = hitDist;
        bestAttach = {
          segmentId: parentSeg.id,
          t,
          side: shared.side,
          centerPoint: evalPt.centerPoint.clone(),
          edgePoint: evalPt.edgePoint.clone(),
          tangent: evalPt.tangent.clone(),
          outwardNormal: evalPt.outwardNormal.clone(),
          parentWidth: parentSeg.width,
          parentSidewalk: parentSeg.sidewalkMargin,
        };
      }
    }
  }

  if (!bestAttach) return;

  const oppFallback = roadGraph.findOppositeJunction(
    bestAttach.segmentId,
    bestAttach.t,
    bestAttach.side,
    2.4,
  );
  if (oppFallback) {
    const seg = roadGraph.getSegmentById(bestAttach.segmentId);
    if (seg) {
      const evalOpp = roadGraph.evaluateRoadEdgePoint(seg, oppFallback.t, bestAttach.side);
      bestAttach.t = oppFallback.t;
      bestAttach.centerPoint.copy(evalOpp.centerPoint);
      bestAttach.edgePoint.copy(evalOpp.edgePoint);
      bestAttach.tangent.copy(evalOpp.tangent);
      bestAttach.outwardNormal.copy(evalOpp.outwardNormal);
      bestAttach.oppositeBranch = {
        dir: oppFallback.branchDir.clone(),
        width: oppFallback.branchWidth,
        sidewalk: oppFallback.branchSidewalk,
      };
    }
  }

  // Find closest point on any existing edge in the planar graph
  let targetEdge: PlanarEdge | null = null;
  let targetPt: THREE.Vector2 | null = null;
  let targetSegIdx = 0;
  let bestEdgeDist = bestMaxDepth - 0.5;

  for (const edge of edges.values()) {
    for (let i = 0; i < edge.points.length - 1; i++) {
      const proj = projectPointToSegment2D(
        bestAttach.edgePoint,
        edge.points[i],
        edge.points[i + 1],
      );
      if (proj.dist < bestEdgeDist) {
        bestEdgeDist = proj.dist;
        targetEdge = edge;
        targetPt = proj.point;
        targetSegIdx = i;
      }
    }
  }

  const makeId = (prefix: string, map: Map<string, unknown>): string => {
    let idx = map.size + 1;
    while (map.has(`${prefix}-${idx}`)) idx++;
    return `${prefix}-${idx}`;
  };

  const attachNode: PlanarNode = {
    id: makeId('n-att', nodes),
    pos: bestAttach.centerPoint.clone(),
    kind: 'external_attach',
    protectedEndpoint: true,
    externalAttach: bestAttach,
  };
  nodes.set(attachNode.id, attachNode);

  if (targetEdge && targetPt) {
    // Split targetEdge cleanly at targetPt (or reuse endpoint if very close)
    const fromNode = nodes.get(targetEdge.fromId)!;
    const toNode = nodes.get(targetEdge.toId)!;
    let joinNode: PlanarNode;

    if (targetPt.distanceTo(fromNode.pos) < 0.7) {
      joinNode = fromNode;
    } else if (targetPt.distanceTo(toNode.pos) < 0.7) {
      joinNode = toNode;
    } else {
      joinNode = {
        id: makeId('n-split', nodes),
        pos: targetPt.clone(),
        kind: 'internal',
      };
      nodes.set(joinNode.id, joinNode);

      const ptsA = [...targetEdge.points.slice(0, targetSegIdx + 1), targetPt.clone()];
      const ptsB = [targetPt.clone(), ...targetEdge.points.slice(targetSegIdx + 1)];
      const origToId = targetEdge.toId;
      targetEdge.toId = joinNode.id;
      targetEdge.points = ptsA;

      const splitEdge: PlanarEdge = {
        id: makeId('e-split', edges),
        fromId: joinNode.id,
        toId: origToId,
        points: ptsB,
        tier: targetEdge.tier,
        width: targetEdge.width,
        sidewalk: targetEdge.sidewalk,
        hasDash: targetEdge.hasDash,
      };
      edges.set(splitEdge.id, splitEdge);
    }

    const connId = makeId('e-conn', edges);
    edges.set(connId, {
      id: connId,
      fromId: attachNode.id,
      toId: joinNode.id,
      points: [attachNode.pos.clone(), joinNode.pos.clone()],
      tier: 'local',
      width: LOCAL_WIDTH,
      sidewalk: LOCAL_SIDEWALK,
      hasDash: false,
    });
  } else if (bestMaxDepth >= 5.0) {
    // Narrow strip fallback: single cul-de-sac entrance road
    const endPos = bestAttach.edgePoint
      .clone()
      .addScaledVector(bestAttach.outwardNormal, Math.max(2.6, bestMaxDepth - 2.1));
    const endNode: PlanarNode = {
      id: makeId('n-cds', nodes),
      pos: endPos.clone(),
      kind: 'culdesac',
      protectedEndpoint: true,
    };
    nodes.set(endNode.id, endNode);
    const connId = makeId('e-cds', edges);
    edges.set(connId, {
      id: connId,
      fromId: attachNode.id,
      toId: endNode.id,
      points: [attachNode.pos.clone(), endPos],
      tier: 'local',
      width: LOCAL_WIDTH,
      sidewalk: LOCAL_SIDEWALK,
      hasDash: false,
    });
  }
}

function cleanupDisconnectedIslands(
  nodes: Map<string, PlanarNode>,
  edges: Map<string, PlanarEdge>,
  existingRoundaboutPortIds: Set<string>,
): void {
  const attachIds = Array.from(nodes.values())
    .filter((n) => n.kind === 'external_attach' || existingRoundaboutPortIds.has(n.id))
    .map((n) => n.id);
  if (attachIds.length === 0) return;

  const adj = new Map<string, string[]>();
  for (const id of nodes.keys()) adj.set(id, []);
  for (const e of edges.values()) {
    adj.get(e.fromId)?.push(e.toId);
    adj.get(e.toId)?.push(e.fromId);
  }

  const visited = new Set<string>();
  const queue = [...attachIds];
  for (const id of queue) visited.add(id);

  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const nxt of adj.get(cur) ?? []) {
      if (!visited.has(nxt)) {
        visited.add(nxt);
        queue.push(nxt);
      }
    }
  }

  for (const [edgeId, edge] of Array.from(edges.entries())) {
    if (!visited.has(edge.fromId) || !visited.has(edge.toId)) {
      edges.delete(edgeId);
    }
  }
  for (const nodeId of Array.from(nodes.keys())) {
    if (!visited.has(nodeId)) {
      nodes.delete(nodeId);
    }
  }
}

function mergeCollinearChains(
  nodes: Map<string, PlanarNode>,
  edges: Map<string, PlanarEdge>,
): void {
  let merged = true;
  while (merged) {
    merged = false;
    const inc = getIncidentEdgeIds(nodes, edges);

    for (const [nodeId, edgeIds] of inc) {
      if (edgeIds.length !== 2) continue;
      const node = nodes.get(nodeId);
      if (!node || node.kind !== 'internal') continue;

      const e1 = edges.get(edgeIds[0]);
      const e2 = edges.get(edgeIds[1]);
      if (!e1 || !e2 || e1.id === e2.id) continue;
      if (e1.tier !== e2.tier) continue;

      // Prevent merging a loop into itself
      const other1 = e1.fromId === nodeId ? e1.toId : e1.fromId;
      const other2 = e2.fromId === nodeId ? e2.toId : e2.fromId;
      if (other1 === other2) continue;

      const pts1 = e1.fromId === nodeId ? [...e1.points].reverse() : [...e1.points];
      const pts2 = e2.fromId === nodeId ? [...e2.points] : [...e2.points].reverse();

      const d1 = pts1[pts1.length - 1].clone().sub(pts1[pts1.length - 2]).normalize();
      const d2 = pts2[1].clone().sub(pts2[0]).normalize();
      // Merge only when gentle continuation (< ~35 deg bend)
      if (d1.dot(d2) < 0.82) continue;

      const combinedPts = [...pts1, ...pts2.slice(1)];
      e1.fromId = other1;
      e1.toId = other2;
      e1.points = combinedPts;

      edges.delete(e2.id);
      nodes.delete(nodeId);
      merged = true;
      break;
    }
  }
}

function computePadBoundary(
  boundary: THREE.Vector2[],
  metrics: DistrictMetrics,
  edgeHasAvenue: boolean[],
): THREE.Vector2[] {
  const n = boundary.length;
  if (n < 3) return boundary.map((p) => p.clone());

  const rawInsets = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    if (metrics.roadFacingEdges[i]) {
      rawInsets[i] = metrics.roadFacingHalfWidths[i] || 1.75;
    } else if (edgeHasAvenue[i]) {
      rawInsets[i] = AVENUE_TOTAL_HALF;
    }
  }

  // Collapse tiny road-curve chords (< 3.0m) along gentle bends so inward corner offsets never overshoot
  const simpPts: THREE.Vector2[] = [];
  const simpInsets: number[] = [];
  for (let i = 0; i < n; i++) {
    const prevIdx = (i - 1 + n) % n;
    const nextIdx = (i + 1) % n;
    const isGentleRoadCurvePt =
      metrics.roadFacingEdges[prevIdx] &&
      metrics.roadFacingEdges[i] &&
      Math.abs(rawInsets[prevIdx] - rawInsets[i]) < 0.2 &&
      simpPts.length > 0 &&
      simpPts[simpPts.length - 1].distanceTo(boundary[i]) < 3.2 &&
      boundary[i].distanceTo(boundary[nextIdx]) < 3.2;

    if (isGentleRoadCurvePt) {
      const d1 = boundary[i].clone().sub(simpPts[simpPts.length - 1]).normalize();
      const d2 = boundary[nextIdx].clone().sub(boundary[i]).normalize();
      if (d1.dot(d2) > 0.92) continue;
    }
    simpPts.push(boundary[i]);
    simpInsets.push(rawInsets[i]);
  }

  const inset = insetPolygonPerEdge(simpPts, simpInsets);
  if (inset.length < 3) return boundary.map((p) => p.clone());
  if (polylineSelfIntersects(inset, true)) return boundary.map((p) => p.clone());

  const area = polygonSignedArea(inset);
  if (Math.abs(area) < 4 || Math.sign(area) !== Math.sign(metrics.signedArea)) {
    return boundary.map((p) => p.clone());
  }
  return inset;
}

function sampleMarginTrees(
  boundary: THREE.Vector2[],
  roadGraph: RoadGraph,
  edges: PlanarEdge[],
  roundabouts: PlannedRoundabout[],
  spacing = 4.6,
): THREE.Vector2[] {
  const spots: THREE.Vector2[] = [];
  for (const rb of roundabouts) {
    spots.push(rb.center.clone());
  }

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
      if (roadGraph.isPointInsideRoadCorridor(p, 0.35)) continue;
      if (roadGraph.getMinDistanceToAnyRoad(p) < 1.35) continue;

      let nearPlanned = false;
      for (const e of edges) {
        const clearance = e.width * 0.5 + e.sidewalk + 0.65;
        if (distToPolyline(p, e.points) < clearance) {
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
export function planDistrictRoads(
  boundary: THREE.Vector2[],
  sharedRoadEdges: SharedRoadEdge[],
  options: DistrictRoadOptions,
  roadGraph: RoadGraph,
): DistrictRoadPlan {
  const cfg = DENSITY_CONFIG[options.density];
  const metrics = analyzeDistrict(boundary, sharedRoadEdges, roadGraph);

  const avenueResult = buildOuterAvenuePolylines(
    boundary,
    metrics,
    options.outerAvenue,
    roadGraph,
  );
  const patternResult = generatePatternCandidates(
    options.pattern,
    boundary,
    metrics,
    cfg,
    roadGraph,
    avenueResult.polylines,
  );

  const fallbackNote = patternResult.fallbackNote ?? avenueResult.fallbackNote;

  const { nodes, edges } = planarizeCandidates(
    patternResult.candidates,
    boundary,
    metrics,
    avenueResult.edgeHasAvenue,
    roadGraph,
    patternResult.roundabouts,
  );

  // If radial pattern couldn't keep its roundabout ports intact, drop unlinked roundabout
  if (patternResult.roundabouts.length > 0) {
    const portCount = Array.from(nodes.values()).filter((n) => n.kind === 'roundabout_port').length;
    if (portCount < 2) {
      patternResult.roundabouts.length = 0;
    } else {
      // Allow radial spokes to remain as clean cul-de-sacs if they didn't connect to ring/parent
      const inc = getIncidentEdgeIds(nodes, edges);
      for (const [nodeId, edgeIds] of inc) {
        if (edgeIds.length === 1) {
          const n = nodes.get(nodeId);
          if (n && n.kind === 'internal' && distToPolygonBoundary(n.pos, boundary) >= 1.55) {
            const edge = edges.get(edgeIds[0]);
            if (edge && edge.points[0].distanceTo(edge.points[edge.points.length - 1]) >= 2.6) {
              n.kind = 'culdesac';
              n.protectedEndpoint = true;
            }
          }
        }
      }
    }
  }

  const existingRbPortIds = selectExternalAttachments(nodes, edges, roadGraph);
  pruneDanglingStubs(nodes, edges);
  ensureAtLeastOneEntrance(nodes, edges, boundary, sharedRoadEdges, roadGraph, existingRbPortIds);
  cleanupDisconnectedIslands(nodes, edges, existingRbPortIds);
  mergeCollinearChains(nodes, edges);

  const finalNodes = Array.from(nodes.values());
  const finalEdges = Array.from(edges.values());

  const entranceCount =
    finalNodes.filter((n) => n.kind === 'external_attach').length +
    finalNodes.filter((n) => existingRbPortIds.has(n.id)).length;
  const localRoadCount = finalEdges.filter((e) => e.tier === 'local').length;
  const outerAvenueCount = avenueResult.polylines.length;

  const network: PlanarRoadNetwork = {
    nodes: finalNodes,
    edges: finalEdges,
    roundabouts: patternResult.roundabouts,
  };

  let finalNote = fallbackNote;
  if (finalEdges.length === 0 && !finalNote) {
    finalNote = '구역이 좁아 내부 도로가 생략되었습니다 (간격을 촘촘하게 바꿔보세요)';
  }

  const padBoundary = computePadBoundary(boundary, metrics, avenueResult.edgeHasAvenue);

  const treeSpots = sampleMarginTrees(
    padBoundary,
    roadGraph,
    finalEdges,
    patternResult.roundabouts,
  );

  return {
    options: { ...options },
    network,
    padBoundary,
    treeSpots,
    entranceCount,
    localRoadCount,
    outerAvenueCount,
    fallbackNote: finalNote,
  };
}

export function buildDistrictPlanPreview(
  boundary: THREE.Vector2[],
  plan: DistrictRoadPlan,
  _roadGraph: RoadGraph,
): THREE.Group {
  const group = new THREE.Group();

  const padPoly = plan.padBoundary.length >= 3 ? plan.padBoundary : boundary;
  const shape = new THREE.Shape();
  shape.moveTo(padPoly[0].x, -padPoly[0].y);
  for (let i = 1; i < padPoly.length; i++) {
    shape.lineTo(padPoly[i].x, -padPoly[i].y);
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

  const previewMats = {
    avenueMat: new THREE.MeshBasicMaterial({
      color: 0xe08a1e,
      transparent: true,
      opacity: 0.75,
      side: THREE.DoubleSide,
      depthWrite: false,
    }),
    localMat: new THREE.MeshBasicMaterial({
      color: 0x24a168,
      transparent: true,
      opacity: 0.74,
      side: THREE.DoubleSide,
      depthWrite: false,
    }),
    junctionMat: new THREE.MeshBasicMaterial({
      color: 0x2574d9,
      transparent: true,
      opacity: 0.7,
      side: THREE.DoubleSide,
      depthWrite: false,
    }),
  };

  group.add(buildPlanarNetworkPreview(plan.network, previewMats));
  return group;
}

export function commitDistrictRoadPlan(
  districtId: string,
  plan: DistrictRoadPlan,
  roadGraph: RoadGraph,
): DistrictRoadBuildResult {
  const segments = roadGraph.commitPlanarNetwork(districtId, plan.network);
  return {
    segments,
    treeSpots: plan.treeSpots,
    junctionCount: plan.entranceCount,
    thinRoadCount: plan.localRoadCount,
    outerAvenueCount: plan.outerAvenueCount,
    fallbackNote: plan.fallbackNote,
  };
}
