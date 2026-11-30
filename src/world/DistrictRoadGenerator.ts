import * as THREE from 'three';
import { SharedRoadEdge } from '../tools/ZoneDrawer';
import {
  distToPolygonBoundary,
  distToSegment2D,
  pointInPolygon,
  rayPolygonFirstHit,
} from './GeometryUtils';
import { RoadGraph, RoadSegment } from './RoadGraph';

export type RoadPattern = 'grid' | 'organic' | 'culdesac' | 'radial';
export type RoadDensity = 'sparse' | 'normal' | 'dense';

export interface DistrictRoadOptions {
  pattern: RoadPattern;
  density: RoadDensity;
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
  kind: 'access' | 'thin';
  capStart: boolean;
  capEnd: boolean;
}

export interface PlannedTJunction {
  slot: AccessSlot;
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
  fallbackNote?: string;
}

export interface DistrictRoadBuildResult {
  segments: RoadSegment[];
  treeSpots: THREE.Vector2[];
  junctionCount: number;
  thinRoadCount: number;
  fallbackNote?: string;
}

// Clear road hierarchy: Main arterial (2.6m) > T-junction access (1.85m) > Thin internal street (1.15m)
const ACCESS_WIDTH = 1.85;
const ACCESS_SIDEWALK = 0.38;
const THIN_WIDTH = 1.15;
const THIN_SIDEWALK = 0.24;
const FILLET_OFFSET = 0.65;

const BOUNDARY_MARGIN = 2.4;
const MIN_ACCESS_DEPTH = 5.2;

const DENSITY_CONFIG: Record<
  RoadDensity,
  { spacingU: number; spacingV: number; firstRow: number }
> = {
  sparse: { spacingU: 13.0, spacingV: 11.0, firstRow: 8.8 },
  normal: { spacingU: 10.2, spacingV: 8.4, firstRow: 7.4 },
  dense: { spacingU: 7.8, spacingV: 6.2, firstRow: 5.8 },
};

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

function getTJunctionRibbonStart(slot: AccessSlot): THREE.Vector2 {
  const parentTotalHalf = slot.parentSegment.width * 0.5 + slot.parentSegment.sidewalkMargin;
  const dist = parentTotalHalf + FILLET_OFFSET - 0.06;
  return slot.roadCenterPt.clone().addScaledVector(slot.inwardNormal, dist);
}

function pointOnSpine(slot: AccessSlot, d: number): THREE.Vector2 {
  return slot.roadEdgePt.clone().addScaledVector(slot.inwardNormal, d);
}

function isChordBuildable(
  a: THREE.Vector2,
  b: THREE.Vector2,
  boundary: THREE.Vector2[],
  roadGraph: RoadGraph,
): boolean {
  const len = a.distanceTo(b);
  if (len < 2.6) return false;
  const checks = Math.max(4, Math.ceil(len / 1.2));
  const p = new THREE.Vector2();
  for (let i = 1; i < checks; i++) {
    p.lerpVectors(a, b, i / checks);
    if (!pointInPolygon(p, boundary)) return false;
    if (distToPolygonBoundary(p, boundary) < 0.9) return false;
    if (roadGraph.getMinDistanceToAnyRoad(p) < 1.45) return false;
  }
  return true;
}

function findAccessSlots(
  boundary: THREE.Vector2[],
  sharedRoadEdges: SharedRoadEdge[],
  roadGraph: RoadGraph,
  spacing: number,
): AccessSlot[] {
  const slots: AccessSlot[] = [];

  for (const sharedEdge of sharedRoadEdges) {
    const parentSeg = roadGraph.getSegmentById(sharedEdge.segmentId);
    if (!parentSeg) continue;

    const totalLen = parentSeg.curve.getLength();
    const tMin = Math.min(sharedEdge.tStart, sharedEdge.tEnd);
    const tMax = Math.max(sharedEdge.tStart, sharedEdge.tEnd);
    const frontageLen = (tMax - tMin) * totalLen;
    if (frontageLen < 3.6) continue;

    const endSetback = frontageLen > 9.0 ? 3.0 : frontageLen * 0.24;
    const tPad = endSetback / totalLen;
    const usableMin = tMin + tPad;
    const usableMax = tMax - tPad;
    if (usableMax < usableMin) continue;

    const usableLen = (usableMax - usableMin) * totalLen;
    const desiredCount = Math.min(4, Math.max(1, Math.round(usableLen / spacing)));

    const candidateTs: number[] = [];
    if (desiredCount === 1) {
      candidateTs.push((usableMin + usableMax) * 0.5);
    } else {
      for (let i = 0; i < desiredCount; i++) {
        candidateTs.push(THREE.MathUtils.lerp(usableMin, usableMax, i / (desiredCount - 1)));
      }
    }

    for (const baseT of candidateTs) {
      for (const dt of [0, 0.025, -0.025, 0.055, -0.055]) {
        const t = THREE.MathUtils.clamp(baseT + dt, usableMin, usableMax);
        const evalPt = roadGraph.evaluateRoadEdgePoint(parentSeg, t, sharedEdge.side);

        const nearRoundabout = roadGraph.roundabouts.some(
          (rb) => evalPt.centerPoint.distanceTo(rb.center) < rb.totalRadius + 2.3,
        );
        if (nearRoundabout) continue;

        const probeIn = evalPt.edgePoint.clone().addScaledVector(evalPt.outwardNormal, 0.6);
        if (!pointInPolygon(probeIn, boundary)) continue;

        const hitDist = rayPolygonFirstHit(evalPt.edgePoint, evalPt.outwardNormal, boundary, 0.5);
        if (hitDist === null || hitDist < MIN_ACCESS_DEPTH) continue;

        const tooClose = slots.some((s) => s.roadEdgePt.distanceTo(evalPt.edgePoint) < 5.0);
        if (tooClose) continue;

        slots.push({
          parentSegment: parentSeg,
          parentT: t,
          side: sharedEdge.side,
          roadCenterPt: evalPt.centerPoint,
          roadEdgePt: evalPt.edgePoint,
          tangent: evalPt.tangent,
          inwardNormal: evalPt.outwardNormal,
          maxDepth: hitDist,
        });
        break;
      }
    }
  }

  return slots;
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
        for (let k = 0; k < r.points.length - 1; k++) {
          if (distToSegment2D(p, r.points[k], r.points[k + 1]) < 1.6) {
            nearPlanned = true;
            break;
          }
        }
        if (nearPlanned) break;
      }
      if (!nearPlanned) spots.push(p);
    }
  }
  return spots;
}

/**
 * Pure planner: computes T-junction access roads + thin internal roads without mutating RoadGraph.
 * Used identically for both live 3D preview and final commit.
 */
export function planDistrictRoads(
  boundary: THREE.Vector2[],
  sharedRoadEdges: SharedRoadEdge[],
  options: DistrictRoadOptions,
  roadGraph: RoadGraph,
): DistrictRoadPlan {
  const cfg = DENSITY_CONFIG[options.density];
  const spacingU = options.pattern === 'radial' ? cfg.spacingU * 1.25 : cfg.spacingU;
  const slots = findAccessSlots(boundary, sharedRoadEdges, roadGraph, spacingU);

  const plan: DistrictRoadPlan = {
    options: { ...options },
    tJunctions: [],
    roads: [],
    roundabouts: [],
    intersections: [],
    culDeSacs: [],
    treeSpots: [],
  };

  if (slots.length === 0) {
    plan.fallbackNote = '도로 접면이 좁거나 로터리와 가까워 진입로가 생략되었습니다';
    plan.treeSpots = sampleMarginTrees(boundary, roadGraph, plan.roads);
    return plan;
  }

  if (options.pattern === 'grid') {
    planGridPattern(boundary, slots, cfg, roadGraph, plan);
  } else if (options.pattern === 'organic') {
    planOrganicPattern(boundary, slots, cfg, roadGraph, plan);
  } else if (options.pattern === 'culdesac') {
    planCulDeSacPattern(boundary, slots, cfg, plan);
  } else if (options.pattern === 'radial') {
    const ok = planRadialPattern(boundary, slots, roadGraph, plan);
    if (!ok) {
      plan.tJunctions = [];
      plan.roads = [];
      plan.roundabouts = [];
      plan.intersections = [];
      plan.culDeSacs = [];
      plan.treeSpots = [];
      planCulDeSacPattern(boundary, slots, cfg, plan);
      plan.fallbackNote = '구역 폭이 로터리에 비해 좁아 골목(Cul-de-sac)형으로 자동 전환되었습니다';
    }
  }

  plan.treeSpots.push(...sampleMarginTrees(boundary, roadGraph, plan.roads));
  return plan;
}

/**
 * Renders a lightweight, live 3D preview of the planned T-junctions & thin internal roads.
 */
export function buildDistrictPlanPreview(
  boundary: THREE.Vector2[],
  plan: DistrictRoadPlan,
  roadGraph: RoadGraph,
): THREE.Group {
  const group = new THREE.Group();

  // Translucent staging zone pad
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

  // Zone outline
  const borderPts = boundary.map((p) => new THREE.Vector3(p.x, 0.15, p.y));
  borderPts.push(borderPts[0].clone());
  group.add(
    new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(borderPts),
      new THREE.LineBasicMaterial({ color: 0x2574d9 }),
    ),
  );

  // Preview materials: blue for T-junction access roads, bright teal-green for thin internal streets
  const accessPreviewMat = new THREE.MeshBasicMaterial({
    color: 0x2574d9,
    transparent: true,
    opacity: 0.65,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const thinPreviewMat = new THREE.MeshBasicMaterial({
    color: 0x24a168,
    transparent: true,
    opacity: 0.72,
    side: THREE.DoubleSide,
    depthWrite: false,
  });

  // Preview T-junction stubs connecting into the parent road
  for (const tj of plan.tJunctions) {
    const start3 = new THREE.Vector3(tj.slot.roadCenterPt.x, 0, tj.slot.roadCenterPt.y);
    const ribbonStart = getTJunctionRibbonStart(tj.slot);
    const end3 = new THREE.Vector3(ribbonStart.x, 0, ribbonStart.y);
    const stub = roadGraph.createPreviewRibbon([start3, end3], ACCESS_WIDTH, 0.17, accessPreviewMat);
    if (stub) group.add(stub);
  }

  // Preview roads
  for (const r of plan.roads) {
    const pts3 = r.points.map((p) => new THREE.Vector3(p.x, 0, p.y));
    const w = r.kind === 'access' ? ACCESS_WIDTH : THIN_WIDTH;
    const mat = r.kind === 'access' ? accessPreviewMat : thinPreviewMat;
    const y = r.kind === 'access' ? 0.17 : 0.175;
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
      branchWidth: ACCESS_WIDTH,
      branchSidewalk: ACCESS_SIDEWALK,
    });
  }

  for (const rb of plan.roundabouts) {
    roadGraph.addRoundabout(rb.center, rb.outerRadius, rb.islandRadius, districtId);
  }

  for (const r of plan.roads) {
    const isThin = r.kind === 'thin';
    const seg = roadGraph.addRoad(
      r.points.map((p) => new THREE.Vector3(p.x, 0, p.y)),
      {
        districtId,
        width: isThin ? THIN_WIDTH : ACCESS_WIDTH,
        sidewalkMargin: isThin ? THIN_SIDEWALK : ACCESS_SIDEWALK,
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
    fallbackNote: plan.fallbackNote,
  };
}

// ---------------------------------------------------------------------------
// Pattern 1: Grid (Access spines + Thin connected internal cross-streets)
// ---------------------------------------------------------------------------
function planGridPattern(
  boundary: THREE.Vector2[],
  slots: AccessSlot[],
  cfg: { spacingU: number; spacingV: number; firstRow: number },
  roadGraph: RoadGraph,
  plan: DistrictRoadPlan,
): void {
  const info = new Map<AccessSlot, { fullLen: number; usedMaxD: number }>();
  for (const s of slots) {
    info.set(s, { fullLen: s.maxDepth - BOUNDARY_MARGIN, usedMaxD: 0 });
  }

  const groups = new Map<string, AccessSlot[]>();
  for (const s of slots) {
    const key = `${s.parentSegment.id}:${s.side}`;
    const list = groups.get(key);
    if (list) list.push(s);
    else groups.set(key, [s]);
  }

  const stubEnds: THREE.Vector2[] = [];
  const yawOf = (s: AccessSlot): number => -Math.atan2(s.inwardNormal.y, s.inwardNormal.x);

  for (const group of groups.values()) {
    group.sort((a, b) => a.parentT - b.parentT);

    let maxFull = 0;
    for (const s of group) maxFull = Math.max(maxFull, info.get(s)!.fullLen);
    const rowDs: number[] = [];
    for (let d = cfg.firstRow; d <= maxFull - 1.4; d += cfg.spacingV) rowDs.push(d);

    // 1. Thin cross-streets connecting neighbouring access spines at matching depth
    for (let i = 0; i < group.length - 1; i++) {
      const A = group[i];
      const B = group[i + 1];
      const iA = info.get(A)!;
      const iB = info.get(B)!;
      for (const d of rowDs) {
        if (d > iA.fullLen - 1.4 || d > iB.fullLen - 1.4) continue;
        const pa = pointOnSpine(A, d);
        const pb = pointOnSpine(B, d);
        if (!isChordBuildable(pa, pb, boundary, roadGraph)) continue;

        plan.roads.push({ points: [pa, pb], kind: 'thin', capStart: false, capEnd: false });
        plan.intersections.push(
          { point: pa, width: ACCESS_WIDTH, yaw: yawOf(A) },
          { point: pb, width: ACCESS_WIDTH, yaw: yawOf(B) },
        );
        iA.usedMaxD = Math.max(iA.usedMaxD, d);
        iB.usedMaxD = Math.max(iB.usedMaxD, d);
      }
    }

    // 2. Thin outer stubs on the first / last spine to fill wide districts
    const outerSides: { spine: AccessSlot; dirSign: 1 | -1 }[] =
      group.length === 1
        ? [
            { spine: group[0], dirSign: 1 },
            { spine: group[0], dirSign: -1 },
          ]
        : [
            { spine: group[0], dirSign: -1 },
            { spine: group[group.length - 1], dirSign: 1 },
          ];

    for (const { spine, dirSign } of outerSides) {
      const sInfo = info.get(spine)!;
      const dir = spine.tangent.clone().multiplyScalar(dirSign);
      for (const d of rowDs) {
        if (d > sInfo.fullLen - 1.4) continue;
        const origin = pointOnSpine(spine, d);
        const hit = rayPolygonFirstHit(origin, dir, boundary, 0.5);
        if (hit === null) continue;

        const len = Math.min(hit - BOUNDARY_MARGIN, cfg.spacingU);
        if (len < 4.8) continue;

        const end = origin.clone().addScaledVector(dir, len);
        if (!isChordBuildable(origin, end, boundary, roadGraph)) continue;
        if (roadGraph.getMinDistanceToAnyRoad(end) < 2.0) continue;
        if (stubEnds.some((e) => e.distanceTo(end) < 3.6)) continue;

        plan.roads.push({ points: [origin, end], kind: 'thin', capStart: false, capEnd: true });
        plan.intersections.push({ point: origin, width: ACCESS_WIDTH, yaw: yawOf(spine) });
        stubEnds.push(end);
        sInfo.usedMaxD = Math.max(sInfo.usedMaxD, d);
      }
    }
  }

  // 3. T-junction access spines
  for (const slot of slots) {
    const sInfo = info.get(slot)!;
    const tail = sInfo.fullLen - sInfo.usedMaxD;
    const endD = sInfo.usedMaxD > 0 && tail < 6.5 ? sInfo.usedMaxD : sInfo.fullLen;
    if (endD < 2.6) continue;

    plan.tJunctions.push({ slot });
    const ribbonStart = getTJunctionRibbonStart(slot);
    const endPt = pointOnSpine(slot, endD);
    plan.roads.push({
      points: [ribbonStart, endPt],
      kind: 'access',
      capStart: false,
      capEnd: true,
    });
  }
}

// ---------------------------------------------------------------------------
// Pattern 2: Organic (T-junction entries + Thin flowing crescent & curved twigs)
// ---------------------------------------------------------------------------
function planOrganicPattern(
  boundary: THREE.Vector2[],
  slots: AccessSlot[],
  cfg: { spacingU: number; spacingV: number; firstRow: number },
  roadGraph: RoadGraph,
  plan: DistrictRoadPlan,
): void {
  const centroid = computePolygonCentroid(boundary);

  if (slots.length >= 2) {
    const first = slots[0];
    const last = slots[slots.length - 1];

    plan.tJunctions.push({ slot: first }, { slot: last });
    const startRibbon = getTJunctionRibbonStart(first);
    const endRibbon = getTJunctionRibbonStart(last);

    const depth1 = Math.min(first.maxDepth * 0.48, cfg.firstRow + 1.2);
    const depth2 = Math.min(last.maxDepth * 0.48, cfg.firstRow + 1.2);
    const p1 = pointOnSpine(first, depth1);
    const p2 = pointOnSpine(last, depth2);

    // Short T-junction entry stubs leading into the thin curved collector
    plan.roads.push(
      { points: [startRibbon, p1], kind: 'access', capStart: false, capEnd: false },
      { points: [endRibbon, p2], kind: 'access', capStart: false, capEnd: false },
    );

    const mid = p1.clone().lerp(p2, 0.5).lerp(centroid, 0.45);
    const curvePts: THREE.Vector2[] = [p1];
    if (pointInPolygon(mid, boundary) && mid.distanceTo(p1) > 2.2 && mid.distanceTo(p2) > 2.2) {
      curvePts.push(mid);
    }
    curvePts.push(p2);

    plan.roads.push({ points: curvePts, kind: 'thin', capStart: false, capEnd: false });

    const yaw1 = -Math.atan2(first.inwardNormal.y, first.inwardNormal.x);
    const yaw2 = -Math.atan2(last.inwardNormal.y, last.inwardNormal.x);
    plan.intersections.push(
      { point: p1, width: ACCESS_WIDTH, yaw: yaw1 },
      { point: p2, width: ACCESS_WIDTH, yaw: yaw2 },
    );

    // Optional thin rear curved spur if district has deep space behind the crescent
    const anchor = curvePts.length === 3 ? mid : p1.clone().lerp(p2, 0.5);
    const rearDir = first.inwardNormal.clone().add(last.inwardNormal).normalize();
    const rearHit = rayPolygonFirstHit(anchor, rearDir, boundary, 0.5);
    if (rearHit !== null && rearHit >= 6.8) {
      const spurEnd = anchor.clone().addScaledVector(rearDir, rearHit - BOUNDARY_MARGIN);
      const perp = new THREE.Vector2(-rearDir.y, rearDir.x);
      const spurMid = anchor.clone().lerp(spurEnd, 0.5).addScaledVector(perp, 1.0);
      const pts = pointInPolygon(spurMid, boundary) ? [anchor, spurMid, spurEnd] : [anchor, spurEnd];
      plan.roads.push({ points: pts, kind: 'thin', capStart: false, capEnd: true });
      if (distToPolygonBoundary(spurEnd, boundary) >= 1.6) {
        plan.culDeSacs.push({ center: spurEnd, radius: 0.95, kind: 'thin' });
      }
    }
  } else {
    // Single T-junction entry branching into a thin sweeping S-curve lane
    const slot = slots[0];
    const depth = slot.maxDepth - BOUNDARY_MARGIN;
    if (depth < 2.6) return;

    plan.tJunctions.push({ slot });
    const ribbonStart = getTJunctionRibbonStart(slot);
    const entryLen = Math.min(3.8, depth * 0.36);
    const entryEnd = pointOnSpine(slot, entryLen);

    plan.roads.push({
      points: [ribbonStart, entryEnd],
      kind: 'access',
      capStart: false,
      capEnd: false,
    });

    const sideSign = centroid.clone().sub(slot.roadEdgePt).dot(slot.tangent) >= 0 ? 1 : -1;
    const sweepDist = Math.min(3.0, depth * 0.28);
    const pMid = slot.roadEdgePt
      .clone()
      .addScaledVector(slot.inwardNormal, depth * 0.65)
      .addScaledVector(slot.tangent, sideSign * sweepDist);
    const pEnd = slot.roadEdgePt
      .clone()
      .addScaledVector(slot.inwardNormal, depth * 0.95)
      .addScaledVector(slot.tangent, sideSign * sweepDist * 0.55);

    const curvePts: THREE.Vector2[] = [entryEnd];
    if (pointInPolygon(pMid, boundary) && distToPolygonBoundary(pMid, boundary) >= 1.6) {
      curvePts.push(pMid);
    }
    const finalEnd =
      pointInPolygon(pEnd, boundary) && distToPolygonBoundary(pEnd, boundary) >= 1.7
        ? pEnd
        : pointOnSpine(slot, depth);
    if (isChordBuildable(entryEnd, finalEnd, boundary, roadGraph)) {
      curvePts.push(finalEnd);
      plan.roads.push({ points: curvePts, kind: 'thin', capStart: false, capEnd: true });
      if (distToPolygonBoundary(finalEnd, boundary) >= 1.6) {
        plan.culDeSacs.push({ center: finalEnd, radius: 0.95, kind: 'thin' });
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Pattern 3: Cul-de-sac (T-junction spines + Thin residential side-twigs)
// ---------------------------------------------------------------------------
function planCulDeSacPattern(
  boundary: THREE.Vector2[],
  slots: AccessSlot[],
  cfg: { spacingU: number; spacingV: number; firstRow: number },
  plan: DistrictRoadPlan,
): void {
  const placedSpines: [THREE.Vector2, THREE.Vector2][] = [];

  for (const slot of slots) {
    const rearSetback = Math.min(3.0, Math.max(2.0, slot.maxDepth * 0.24));
    const depth = slot.maxDepth - rearSetback;
    if (depth < 2.6) continue;

    const endPt = pointOnSpine(slot, depth);
    const conflict = placedSpines.some(
      ([a, b]) =>
        distToSegment2D(slot.roadEdgePt, a, b) < 4.4 || distToSegment2D(endPt, a, b) < 4.4,
    );
    if (conflict) continue;

    plan.tJunctions.push({ slot });
    const ribbonStart = getTJunctionRibbonStart(slot);
    plan.roads.push({
      points: [ribbonStart, endPt],
      kind: 'access',
      capStart: false,
      capEnd: true,
    });
    placedSpines.push([slot.roadEdgePt.clone(), endPt.clone()]);

    if (distToPolygonBoundary(endPt, boundary) >= 1.8) {
      plan.culDeSacs.push({ center: endPt, radius: 1.28, kind: 'access' });
    }

    // Add thin side cul-de-sac alleys along deeper spines
    const yaw = -Math.atan2(slot.inwardNormal.y, slot.inwardNormal.x);
    for (let d = cfg.firstRow; d <= depth - 2.6; d += cfg.spacingV) {
      const origin = pointOnSpine(slot, d);
      for (const sideDir of [1, -1] as const) {
        const twigDir = slot.tangent.clone().multiplyScalar(sideDir);
        const sideHit = rayPolygonFirstHit(origin, twigDir, boundary, 0.5);
        if (sideHit === null || sideHit < 6.4) continue;

        const twigLen = Math.min(sideHit - BOUNDARY_MARGIN, cfg.spacingU * 0.65);
        if (twigLen < 3.6) continue;
        const twigEnd = origin.clone().addScaledVector(twigDir, twigLen);

        const nearOther = placedSpines.some(
          ([a, b]) => distToSegment2D(twigEnd, a, b) < 3.8,
        );
        if (nearOther) continue;

        plan.roads.push({ points: [origin, twigEnd], kind: 'thin', capStart: false, capEnd: true });
        plan.intersections.push({ point: origin, width: ACCESS_WIDTH, yaw });
        if (distToPolygonBoundary(twigEnd, boundary) >= 1.5) {
          plan.culDeSacs.push({ center: twigEnd, radius: 0.92, kind: 'thin' });
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Pattern 4: Radial (Central mini roundabout + Access entry + Thin outward spokes)
// ---------------------------------------------------------------------------
function planRadialPattern(
  boundary: THREE.Vector2[],
  slots: AccessSlot[],
  roadGraph: RoadGraph,
  plan: DistrictRoadPlan,
): boolean {
  const center = computePolygonCentroid(boundary);
  const clearance = distToPolygonBoundary(center, boundary);

  if (!pointInPolygon(center, boundary) || clearance < 5.6) return false;
  if (roadGraph.getMinDistanceToAnyRoad(center) < 4.5) return false;

  const outerR = Math.min(2.5, Math.max(2.0, clearance * 0.27));
  const islandR = outerR * 0.46;

  plan.roundabouts.push({ center: center.clone(), outerRadius: outerR, islandRadius: islandR });
  plan.treeSpots.push(center.clone());

  const usedAngles: number[] = [];
  for (const slot of slots.slice(0, 2)) {
    if (center.distanceTo(slot.roadEdgePt) < outerR + 2.2) continue;

    plan.tJunctions.push({ slot });
    const ribbonStart = getTJunctionRibbonStart(slot);
    const rimDir = slot.roadEdgePt.clone().sub(center).normalize();
    const rimPt = center.clone().addScaledVector(rimDir, outerR - 0.15);
    const mid = ribbonStart
      .clone()
      .lerp(rimPt, 0.45)
      .lerp(pointOnSpine(slot, 3.2), 0.35);

    const pts = pointInPolygon(mid, boundary) ? [ribbonStart, mid, rimPt] : [ribbonStart, rimPt];
    plan.roads.push({ points: pts, kind: 'access', capStart: false, capEnd: false });
    usedAngles.push(Math.atan2(rimDir.y, rimDir.x));
  }

  if (usedAngles.length === 0) return false;

  // Radiate thin outward neighborhood spokes from the roundabout
  const candidateCount = 6;
  const baseAngle = usedAngles[0];
  for (let i = 1; i < candidateCount; i++) {
    const ang = baseAngle + (i / candidateCount) * Math.PI * 2;
    const tooClose = usedAngles.some((u) => {
      const diff = Math.abs(Math.atan2(Math.sin(ang - u), Math.cos(ang - u)));
      return diff < 0.85;
    });
    if (tooClose) continue;

    const dir = new THREE.Vector2(Math.cos(ang), Math.sin(ang));
    const hit = rayPolygonFirstHit(center, dir, boundary, outerR);
    if (hit === null || hit < outerR + BOUNDARY_MARGIN + 2.4) continue;

    const spokeStart = center.clone().addScaledVector(dir, outerR - 0.12);
    const spokeEnd = center.clone().addScaledVector(dir, hit - BOUNDARY_MARGIN);
    if (roadGraph.getMinDistanceToAnyRoad(spokeEnd) < 2.0) continue;

    plan.roads.push({
      points: [spokeStart, spokeEnd],
      kind: 'thin',
      capStart: false,
      capEnd: true,
    });
    usedAngles.push(ang);
    if (distToPolygonBoundary(spokeEnd, boundary) >= 1.55) {
      plan.culDeSacs.push({ center: spokeEnd, radius: 0.92, kind: 'thin' });
    }
    if (usedAngles.length >= 4) break;
  }

  return true;
}
