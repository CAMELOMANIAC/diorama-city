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

export interface DistrictRoadBuildResult {
  segments: RoadSegment[];
  treeSpots: THREE.Vector2[];
  junctionCount: number;
  fallbackNote?: string;
}

const LOCAL_ROAD_WIDTH = 1.85;
const LOCAL_SIDEWALK = 0.4;
const BLOCK_SPACING_U = 10.5; // Spacing between perpendicular access streets
const BLOCK_SPACING_V = 9.2; // Spacing between parallel cross-streets
const BOUNDARY_MARGIN = 2.6; // Room for outer row of houses & yards
const MIN_ACCESS_DEPTH = 5.4;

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
 * Finds clean, well-spaced perpendicular T-junction access slots along snapped road frontages.
 */
function findAccessSlots(
  boundary: THREE.Vector2[],
  sharedRoadEdges: SharedRoadEdge[],
  roadGraph: RoadGraph,
  spacing = BLOCK_SPACING_U,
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

    const endSetback = frontageLen > 9.0 ? 3.2 : frontageLen * 0.25;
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

        // Keep away from existing roundabouts
        const nearRoundabout = roadGraph.roundabouts.some(
          (rb) => evalPt.centerPoint.distanceTo(rb.center) < rb.totalRadius + 2.4,
        );
        if (nearRoundabout) continue;

        const probeIn = evalPt.edgePoint.clone().addScaledVector(evalPt.outwardNormal, 0.6);
        if (!pointInPolygon(probeIn, boundary)) continue;

        const hitDist = rayPolygonFirstHit(evalPt.edgePoint, evalPt.outwardNormal, boundary, 0.5);
        if (hitDist === null || hitDist < MIN_ACCESS_DEPTH) continue;

        // Avoid placing two slots too close together
        const tooClose = slots.some((s) => s.roadEdgePt.distanceTo(evalPt.edgePoint) < 5.5);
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

/**
 * Helper to spawn the T-junction apron on the parent road and return the clean ribbon start point.
 */
function placeTJunction(districtId: string, slot: AccessSlot, roadGraph: RoadGraph): THREE.Vector2 {
  return roadGraph.addTJunctionApron({
    districtId,
    roadCenterPt: slot.roadCenterPt,
    tangent: slot.tangent,
    inwardNormal: slot.inwardNormal,
    parentWidth: slot.parentSegment.width,
    parentSidewalk: slot.parentSegment.sidewalkMargin,
    branchWidth: LOCAL_ROAD_WIDTH,
    branchSidewalk: LOCAL_SIDEWALK,
  });
}

function sampleDistrictMarginTrees(
  boundary: THREE.Vector2[],
  roadGraph: RoadGraph,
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
      // Nudge slightly inside the zone edge
      const toCenter = center.clone().sub(p);
      if (toCenter.length() > 1.2) {
        p.addScaledVector(toCenter.normalize(), 0.95);
      }
      if (!pointInPolygon(p, boundary)) continue;
      if (roadGraph.getMinDistanceToAnyRoad(p) < 1.35) continue;
      spots.push(p);
    }
  }
  return spots;
}

/**
 * Step 2-3 Master Builder:
 * Generates clean, architectural, block-proportional internal roads branching from
 * Step 2-2 T-junction access slots according to the chosen pattern.
 */
export function buildDistrictPatternRoads(
  districtId: string,
  boundary: THREE.Vector2[],
  sharedRoadEdges: SharedRoadEdge[],
  pattern: RoadPattern,
  roadGraph: RoadGraph,
): DistrictRoadBuildResult {
  const segments: RoadSegment[] = [];
  const treeSpots: THREE.Vector2[] = [];

  const spacing = pattern === 'radial' ? 14.0 : BLOCK_SPACING_U;
  const slots = findAccessSlots(boundary, sharedRoadEdges, roadGraph, spacing);

  if (slots.length === 0) {
    return {
      segments,
      treeSpots: sampleDistrictMarginTrees(boundary, roadGraph),
      junctionCount: 0,
      fallbackNote: '도로 접면이 좁거나 로터리와 가까워 진입로가 생략되었습니다',
    };
  }

  let fallbackNote: string | undefined;

  if (pattern === 'culdesac') {
    buildCulDeSacPattern(districtId, boundary, slots, roadGraph, segments);
  } else if (pattern === 'grid') {
    buildGridPattern(districtId, boundary, slots, roadGraph, segments);
  } else if (pattern === 'organic') {
    buildOrganicPattern(districtId, boundary, slots, roadGraph, segments);
  } else if (pattern === 'radial') {
    const ok = buildRadialPattern(districtId, boundary, slots, roadGraph, segments, treeSpots);
    if (!ok) {
      roadGraph.removeDistrict(districtId);
      segments.length = 0;
      treeSpots.length = 0;
      buildCulDeSacPattern(districtId, boundary, slots, roadGraph, segments);
      fallbackNote = '구역 폭이 로터리에 비해 좁아 골목(Cul-de-sac)형으로 자동 전환되었습니다';
    }
  }

  const edgeTrees = sampleDistrictMarginTrees(boundary, roadGraph);
  treeSpots.push(...edgeTrees);

  return {
    segments,
    treeSpots,
    junctionCount: slots.length,
    fallbackNote,
  };
}

// ---------------------------------------------------------------------------
// Pattern 1: Cul-de-sac (Clean residential dead-end streets with bulbs)
// ---------------------------------------------------------------------------
function buildCulDeSacPattern(
  districtId: string,
  boundary: THREE.Vector2[],
  slots: AccessSlot[],
  roadGraph: RoadGraph,
  outSegments: RoadSegment[],
): void {
  const placedSpines: [THREE.Vector2, THREE.Vector2][] = [];

  for (const slot of slots) {
    const rearSetback = Math.min(3.2, Math.max(2.2, slot.maxDepth * 0.24));
    const depth = slot.maxDepth - rearSetback;
    if (depth < 2.6) continue;

    const endPt = slot.roadEdgePt.clone().addScaledVector(slot.inwardNormal, depth);
    const conflict = placedSpines.some(
      ([a, b]) =>
        distToSegment2D(slot.roadEdgePt, a, b) < 4.5 || distToSegment2D(endPt, a, b) < 4.5,
    );
    if (conflict) continue;

    const ribbonStart = placeTJunction(districtId, slot, roadGraph);
    const seg = roadGraph.addRoad(
      [
        new THREE.Vector3(ribbonStart.x, 0, ribbonStart.y),
        new THREE.Vector3(endPt.x, 0, endPt.y),
      ],
      {
        districtId,
        width: LOCAL_ROAD_WIDTH,
        sidewalkMargin: LOCAL_SIDEWALK,
        capStart: false,
        capEnd: true,
      },
    );
    if (!seg) continue;

    outSegments.push(seg);
    placedSpines.push([slot.roadEdgePt.clone(), endPt.clone()]);

    if (distToPolygonBoundary(endPt, boundary) >= 1.9) {
      roadGraph.addCulDeSacBulb(endPt, 1.35, LOCAL_SIDEWALK, districtId);
    }

    // If the cul-de-sac is very deep (> 15m), add 1 tidy side twig midway
    if (depth >= 15.0) {
      const midPt = slot.roadEdgePt.clone().addScaledVector(slot.inwardNormal, depth * 0.54);
      const yaw = -Math.atan2(slot.tangent.y, slot.tangent.x);

      for (const sideDir of [1, -1] as const) {
        const twigDir = slot.tangent.clone().multiplyScalar(sideDir);
        const sideHit = rayPolygonFirstHit(midPt, twigDir, boundary, 0.5);
        if (sideHit !== null && sideHit >= 7.5) {
          const twigEnd = midPt.clone().addScaledVector(twigDir, sideHit - BOUNDARY_MARGIN);
          const nearOther = placedSpines.some(
            ([a, b]) => distToSegment2D(twigEnd, a, b) < 4.5,
          );
          if (nearOther) continue;

          const twigStart = midPt.clone().addScaledVector(twigDir, LOCAL_ROAD_WIDTH * 0.5);
          const twigSeg = roadGraph.addRoad(
            [
              new THREE.Vector3(twigStart.x, 0, twigStart.y),
              new THREE.Vector3(twigEnd.x, 0, twigEnd.y),
            ],
            {
              districtId,
              width: LOCAL_ROAD_WIDTH,
              sidewalkMargin: LOCAL_SIDEWALK,
              capStart: false,
              capEnd: true,
            },
          );
          if (twigSeg) {
            outSegments.push(twigSeg);
            roadGraph.addIntersectionPatch(midPt, LOCAL_ROAD_WIDTH, yaw, districtId);
            if (distToPolygonBoundary(twigEnd, boundary) >= 1.9) {
              roadGraph.addCulDeSacBulb(twigEnd, 1.3, LOCAL_SIDEWALK, districtId);
            }
          }
          break;
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Pattern 2: Grid (Connected ladder network: spines + cross-streets that always
// meet exactly on spine centerlines, so no dangling ends or overshoot)
// ---------------------------------------------------------------------------
const GRID_FIRST_ROW = 8.2;

function pointOnSpine(slot: AccessSlot, d: number): THREE.Vector2 {
  return slot.roadEdgePt.clone().addScaledVector(slot.inwardNormal, d);
}

/**
 * Validates the interior of a straight chord: must stay inside the district, keep clear of the
 * district outline, and stay clear of every road that belongs to other districts / the parent road.
 */
function isChordBuildable(
  a: THREE.Vector2,
  b: THREE.Vector2,
  boundary: THREE.Vector2[],
  roadGraph: RoadGraph,
  districtId: string,
): boolean {
  const len = a.distanceTo(b);
  if (len < 3.0) return false;
  const checks = Math.max(4, Math.ceil(len / 1.2));
  const p = new THREE.Vector2();
  for (let i = 1; i < checks; i++) {
    p.lerpVectors(a, b, i / checks);
    if (!pointInPolygon(p, boundary)) return false;
    if (distToPolygonBoundary(p, boundary) < 1.0) return false;
    if (roadGraph.getMinDistanceToAnyRoad(p, districtId) < 1.6) return false;
  }
  return true;
}

function buildGridPattern(
  districtId: string,
  boundary: THREE.Vector2[],
  slots: AccessSlot[],
  roadGraph: RoadGraph,
  outSegments: RoadSegment[],
): void {
  interface SpineInfo {
    fullLen: number;
    usedMaxD: number;
  }
  interface PendingStreet {
    a: THREE.Vector2;
    b: THREE.Vector2;
    deadEnd: boolean;
  }
  interface PendingPatch {
    pt: THREE.Vector2;
    yaw: number;
  }

  const info = new Map<AccessSlot, SpineInfo>();
  for (const s of slots) {
    info.set(s, { fullLen: s.maxDepth - BOUNDARY_MARGIN, usedMaxD: 0 });
  }

  // Group slots by the road edge they hang from (same road + same side), ordered along the road
  const groups = new Map<string, AccessSlot[]>();
  for (const s of slots) {
    const key = `${s.parentSegment.id}:${s.side}`;
    const list = groups.get(key);
    if (list) list.push(s);
    else groups.set(key, [s]);
  }

  const streets: PendingStreet[] = [];
  const patches: PendingPatch[] = [];
  const stubEnds: THREE.Vector2[] = [];

  const yawOf = (s: AccessSlot): number => -Math.atan2(s.inwardNormal.y, s.inwardNormal.x);

  for (const group of groups.values()) {
    group.sort((a, b) => a.parentT - b.parentT);

    let maxFull = 0;
    for (const s of group) maxFull = Math.max(maxFull, info.get(s)!.fullLen);
    const rowDs: number[] = [];
    for (let d = GRID_FIRST_ROW; d <= maxFull - 1.5; d += BLOCK_SPACING_V) rowDs.push(d);

    // 1. Cross-streets that connect neighbouring spines at the same depth (follows curved parents)
    for (let i = 0; i < group.length - 1; i++) {
      const A = group[i];
      const B = group[i + 1];
      const iA = info.get(A)!;
      const iB = info.get(B)!;
      for (const d of rowDs) {
        if (d > iA.fullLen - 1.5 || d > iB.fullLen - 1.5) continue;
        const pa = pointOnSpine(A, d);
        const pb = pointOnSpine(B, d);
        if (!isChordBuildable(pa, pb, boundary, roadGraph, districtId)) continue;

        streets.push({ a: pa, b: pb, deadEnd: false });
        patches.push({ pt: pa, yaw: yawOf(A) }, { pt: pb, yaw: yawOf(B) });
        iA.usedMaxD = Math.max(iA.usedMaxD, d);
        iB.usedMaxD = Math.max(iB.usedMaxD, d);
      }
    }

    // 2. Outer stubs on the first / last spine to fill wide districts (dead-end, never dangling)
    const outerSides: { spine: AccessSlot; dirSign: 1 | -1 }[] = [];
    if (group.length === 1) {
      outerSides.push({ spine: group[0], dirSign: 1 }, { spine: group[0], dirSign: -1 });
    } else {
      outerSides.push({ spine: group[0], dirSign: -1 });
      outerSides.push({ spine: group[group.length - 1], dirSign: 1 });
    }

    for (const { spine, dirSign } of outerSides) {
      const sInfo = info.get(spine)!;
      const dir = spine.tangent.clone().multiplyScalar(dirSign);
      for (const d of rowDs) {
        if (d > sInfo.fullLen - 1.5) continue;
        const origin = pointOnSpine(spine, d);
        const hit = rayPolygonFirstHit(origin, dir, boundary, 0.5);
        if (hit === null) continue;

        const len = Math.min(hit - BOUNDARY_MARGIN, BLOCK_SPACING_U);
        if (len < 5.5) continue;

        const end = origin.clone().addScaledVector(dir, len);
        if (!isChordBuildable(origin, end, boundary, roadGraph, districtId)) continue;
        if (roadGraph.getMinDistanceToAnyRoad(end, districtId) < 2.2) continue;
        if (stubEnds.some((e) => e.distanceTo(end) < 4.0)) continue;

        streets.push({ a: origin, b: end, deadEnd: true });
        patches.push({ pt: origin, yaw: yawOf(spine) });
        stubEnds.push(end);
        sInfo.usedMaxD = Math.max(sInfo.usedMaxD, d);
      }
    }
  }

  // 3. Build the spines (T-junction on the parent road -> last junction row or full depth)
  for (const slot of slots) {
    const sInfo = info.get(slot)!;
    const tail = sInfo.fullLen - sInfo.usedMaxD;
    const endD = sInfo.usedMaxD > 0 && tail < 8.0 ? sInfo.usedMaxD : sInfo.fullLen;
    if (endD < 2.6) continue;

    const endPt = pointOnSpine(slot, endD);
    const ribbonStart = placeTJunction(districtId, slot, roadGraph);
    const seg = roadGraph.addRoad(
      [
        new THREE.Vector3(ribbonStart.x, 0, ribbonStart.y),
        new THREE.Vector3(endPt.x, 0, endPt.y),
      ],
      {
        districtId,
        width: LOCAL_ROAD_WIDTH,
        sidewalkMargin: LOCAL_SIDEWALK,
        capStart: false,
        capEnd: true,
      },
    );
    if (seg) outSegments.push(seg);
  }

  // 4. Build cross-streets / stubs (start & connected ends are flush with spine centerlines)
  for (const st of streets) {
    const seg = roadGraph.addRoad(
      [new THREE.Vector3(st.a.x, 0, st.a.y), new THREE.Vector3(st.b.x, 0, st.b.y)],
      {
        districtId,
        width: LOCAL_ROAD_WIDTH,
        sidewalkMargin: LOCAL_SIDEWALK,
        capStart: false,
        capEnd: st.deadEnd,
      },
    );
    if (seg) outSegments.push(seg);
  }

  // 5. Solid asphalt patches hide overlapping dashes at every junction
  for (const p of patches) {
    roadGraph.addIntersectionPatch(p.pt, LOCAL_ROAD_WIDTH, p.yaw, districtId);
  }
}

// ---------------------------------------------------------------------------
// Pattern 3: Organic (Graceful sweeping crescent / curved suburban collector)
// ---------------------------------------------------------------------------
function buildOrganicPattern(
  districtId: string,
  boundary: THREE.Vector2[],
  slots: AccessSlot[],
  roadGraph: RoadGraph,
  outSegments: RoadSegment[],
): void {
  const centroid = computePolygonCentroid(boundary);

  if (slots.length >= 2) {
    // Connect the first and last T-junctions with a silky sweeping crescent curve through the district!
    const first = slots[0];
    const last = slots[slots.length - 1];

    const startRibbon = placeTJunction(districtId, first, roadGraph);
    const endRibbon = placeTJunction(districtId, last, roadGraph);

    const p1 = first.roadEdgePt
      .clone()
      .addScaledVector(first.inwardNormal, Math.min(first.maxDepth * 0.48, 7.5));
    const p2 = last.roadEdgePt
      .clone()
      .addScaledVector(last.inwardNormal, Math.min(last.maxDepth * 0.48, 7.5));

    // Gently pull midpoint toward district centroid so the curve hugs the neighborhood shape
    const mid = p1.clone().lerp(p2, 0.5).lerp(centroid, 0.45);
    const ctrl2D: THREE.Vector2[] = [startRibbon];
    if (pointInPolygon(p1, boundary)) ctrl2D.push(p1);
    if (pointInPolygon(mid, boundary) && mid.distanceTo(p1) > 2.5 && mid.distanceTo(p2) > 2.5) {
      ctrl2D.push(mid);
    }
    if (pointInPolygon(p2, boundary)) ctrl2D.push(p2);
    ctrl2D.push(endRibbon);

    const crescent = roadGraph.addRoad(
      ctrl2D.map((p) => new THREE.Vector3(p.x, 0, p.y)),
      {
        districtId,
        width: LOCAL_ROAD_WIDTH,
        sidewalkMargin: LOCAL_SIDEWALK,
        capStart: false,
        capEnd: false,
      },
    );
    if (crescent) {
      outSegments.push(crescent);

      // If district has deep space behind the crescent, add 1 cozy curved spur into the rear
      const mid3 = crescent.curve.getPointAt(0.5);
      const midPt = new THREE.Vector2(mid3.x, mid3.z);
      const tan3 = crescent.curve.getTangentAt(0.5);
      const tan2 = new THREE.Vector2(tan3.x, tan3.z).normalize();
      let rearNormal = new THREE.Vector2(-tan2.y, tan2.x);
      if (rearNormal.dot(first.inwardNormal) < 0) rearNormal.negate();

      const rearHit = rayPolygonFirstHit(midPt, rearNormal, boundary, 0.5);
      if (rearHit !== null && rearHit >= 7.5) {
        const spurEnd = midPt.clone().addScaledVector(rearNormal, rearHit - BOUNDARY_MARGIN);
        const spurMid = midPt
          .clone()
          .lerp(spurEnd, 0.5)
          .addScaledVector(tan2, 1.1);
        const spurStart = midPt.clone().addScaledVector(rearNormal, LOCAL_ROAD_WIDTH * 0.45);
        const spurPts = pointInPolygon(spurMid, boundary)
          ? [spurStart, spurMid, spurEnd]
          : [spurStart, spurEnd];

        const spurSeg = roadGraph.addRoad(
          spurPts.map((p) => new THREE.Vector3(p.x, 0, p.y)),
          {
            districtId,
            width: LOCAL_ROAD_WIDTH,
            sidewalkMargin: LOCAL_SIDEWALK,
            capStart: false,
            capEnd: true,
          },
        );
        if (spurSeg) {
          outSegments.push(spurSeg);
          const yaw = -Math.atan2(tan2.y, tan2.x);
          roadGraph.addIntersectionPatch(midPt, LOCAL_ROAD_WIDTH, yaw, districtId);
          if (distToPolygonBoundary(spurEnd, boundary) >= 1.9) {
            roadGraph.addCulDeSacBulb(spurEnd, 1.32, LOCAL_SIDEWALK, districtId);
          }
        }
      }
    }
  } else {
    // Single access junction: sweeping S-curve street curving gently toward the wider side
    const slot = slots[0];
    const ribbonStart = placeTJunction(districtId, slot, roadGraph);
    const depth = slot.maxDepth - BOUNDARY_MARGIN;
    if (depth < 2.6) return;

    const pEntry = slot.roadEdgePt
      .clone()
      .addScaledVector(slot.inwardNormal, Math.min(3.4, depth * 0.32));

    // Curve gently toward whichever side of the entry the district centroid sits on
    const sideSign = centroid.clone().sub(slot.roadEdgePt).dot(slot.tangent) >= 0 ? 1 : -1;
    const sweepDist = Math.min(3.0, depth * 0.28);
    const pMid = slot.roadEdgePt
      .clone()
      .addScaledVector(slot.inwardNormal, depth * 0.62)
      .addScaledVector(slot.tangent, sideSign * sweepDist);

    const pEnd = slot.roadEdgePt
      .clone()
      .addScaledVector(slot.inwardNormal, depth * 0.94)
      .addScaledVector(slot.tangent, sideSign * sweepDist * 0.6);

    const pts2D: THREE.Vector2[] = [ribbonStart, pEntry];
    if (pointInPolygon(pMid, boundary) && distToPolygonBoundary(pMid, boundary) >= 1.8) {
      pts2D.push(pMid);
    }
    const finalEnd =
      pointInPolygon(pEnd, boundary) && distToPolygonBoundary(pEnd, boundary) >= 1.9
        ? pEnd
        : slot.roadEdgePt.clone().addScaledVector(slot.inwardNormal, depth);
    pts2D.push(finalEnd);

    const seg = roadGraph.addRoad(
      pts2D.map((p) => new THREE.Vector3(p.x, 0, p.y)),
      {
        districtId,
        width: LOCAL_ROAD_WIDTH,
        sidewalkMargin: LOCAL_SIDEWALK,
        capStart: false,
        capEnd: true,
      },
    );
    if (seg) {
      outSegments.push(seg);
      if (distToPolygonBoundary(finalEnd, boundary) >= 1.9) {
        roadGraph.addCulDeSacBulb(finalEnd, 1.35, LOCAL_SIDEWALK, districtId);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Pattern 4: Radial (Central mini roundabout + clean entry & outward spokes)
// ---------------------------------------------------------------------------
function buildRadialPattern(
  districtId: string,
  boundary: THREE.Vector2[],
  slots: AccessSlot[],
  roadGraph: RoadGraph,
  outSegments: RoadSegment[],
  outTreeSpots: THREE.Vector2[],
): boolean {
  const center = computePolygonCentroid(boundary);
  const clearance = distToPolygonBoundary(center, boundary);

  // Need enough interior room for a mini roundabout + surrounding buildable lots
  if (!pointInPolygon(center, boundary) || clearance < 5.8) {
    return false;
  }
  if (roadGraph.getMinDistanceToAnyRoad(center, districtId) < 4.5) {
    return false;
  }

  const outerR = Math.min(2.6, Math.max(2.1, clearance * 0.28));
  const islandR = outerR * 0.46;

  // 1. Place central mini roundabout + voxel tree in center island
  roadGraph.addRoundabout(center, outerR, islandR, districtId);
  outTreeSpots.push(center.clone());

  // 2. Connect T-junction access slots smoothly into the roundabout rim
  const usedAngles: number[] = [];
  for (const slot of slots.slice(0, 2)) {
    const dirToCenter = center.clone().sub(slot.roadEdgePt);
    if (dirToCenter.length() < outerR + 2.2) continue;

    const ribbonStart = placeTJunction(districtId, slot, roadGraph);
    const rimDir = slot.roadEdgePt.clone().sub(center).normalize();
    const rimPt = center.clone().addScaledVector(rimDir, outerR - 0.15);

    const mid = ribbonStart
      .clone()
      .lerp(rimPt, 0.45)
      .lerp(
        slot.roadEdgePt.clone().addScaledVector(slot.inwardNormal, 3.2),
        0.35,
      );

    const pts = pointInPolygon(mid, boundary)
      ? [ribbonStart, mid, rimPt]
      : [ribbonStart, rimPt];

    const seg = roadGraph.addRoad(
      pts.map((p) => new THREE.Vector3(p.x, 0, p.y)),
      {
        districtId,
        width: LOCAL_ROAD_WIDTH,
        sidewalkMargin: LOCAL_SIDEWALK,
        capStart: false,
        capEnd: false,
      },
    );
    if (seg) {
      outSegments.push(seg);
      usedAngles.push(Math.atan2(rimDir.y, rimDir.x));
    }
  }

  if (usedAngles.length === 0) return false;

  // 3. Radiate 2~3 clean outward spokes into open directions away from entry angles
  const candidateCount = 6;
  const baseAngle = usedAngles[0];
  for (let i = 1; i < candidateCount; i++) {
    const ang = baseAngle + (i / candidateCount) * Math.PI * 2;
    const tooCloseAngle = usedAngles.some((u) => {
      const diff = Math.abs(Math.atan2(Math.sin(ang - u), Math.cos(ang - u)));
      return diff < 0.85;
    });
    if (tooCloseAngle) continue;

    const dir = new THREE.Vector2(Math.cos(ang), Math.sin(ang));
    const hit = rayPolygonFirstHit(center, dir, boundary, outerR);
    if (hit === null || hit < outerR + BOUNDARY_MARGIN + 2.6) continue;

    const spokeStart = center.clone().addScaledVector(dir, outerR - 0.15);
    const spokeEnd = center.clone().addScaledVector(dir, hit - BOUNDARY_MARGIN);

    // Ensure spoke doesn't approach parent road too closely
    if (roadGraph.getMinDistanceToAnyRoad(spokeEnd, districtId) < 2.2) continue;

    const seg = roadGraph.addRoad(
      [
        new THREE.Vector3(spokeStart.x, 0, spokeStart.y),
        new THREE.Vector3(spokeEnd.x, 0, spokeEnd.y),
      ],
      {
        districtId,
        width: LOCAL_ROAD_WIDTH,
        sidewalkMargin: LOCAL_SIDEWALK,
        capStart: false,
        capEnd: true,
      },
    );
    if (seg) {
      outSegments.push(seg);
      usedAngles.push(ang);
      if (distToPolygonBoundary(spokeEnd, boundary) >= 1.9) {
        roadGraph.addCulDeSacBulb(spokeEnd, 1.3, LOCAL_SIDEWALK, districtId);
      }
    }
    if (usedAngles.length >= 4) break;
  }

  return true;
}
