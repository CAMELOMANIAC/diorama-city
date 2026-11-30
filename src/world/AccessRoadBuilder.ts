import * as THREE from 'three';
import { SharedRoadEdge } from '../tools/ZoneDrawer';
import {
  distToPolygonBoundary,
  distToSegment2D,
  pointInPolygon,
  rayPolygonFirstHit,
} from './GeometryUtils';
import { RoadGraph, RoadSegment } from './RoadGraph';

export interface AccessJunctionNode {
  districtId: string;
  parentSegmentId: string;
  parentT: number;
  side: 1 | -1;
  roadCenterPt: THREE.Vector2;
  roadEdgePt: THREE.Vector2;
  tangent: THREE.Vector2;
  inwardNormal: THREE.Vector2;
  branchSegment: RoadSegment;
  endPoint: THREE.Vector2;
}

const BRANCH_WIDTH = 1.85;
const BRANCH_SIDEWALK = 0.4;
const TARGET_JUNCTION_SPACING = 12.5;
const MIN_ACCESS_DEPTH = 5.2;
const MIN_CLEARANCE_BETWEEN_BRANCHES = 5.0;

/**
 * Step 2-2: Analyzes all road-snapped frontage edges of a district and spawns clean
 * perpendicular (90-degree) T-junction access roads with flared intersection aprons.
 */
export function buildDistrictAccessRoads(
  districtId: string,
  boundary: THREE.Vector2[],
  sharedRoadEdges: SharedRoadEdge[],
  roadGraph: RoadGraph,
): AccessJunctionNode[] {
  const createdNodes: AccessJunctionNode[] = [];
  const createdSpines: [THREE.Vector2, THREE.Vector2][] = [];

  for (const sharedEdge of sharedRoadEdges) {
    const parentSeg = roadGraph.getSegmentById(sharedEdge.segmentId);
    if (!parentSeg) continue;

    const totalLen = parentSeg.curve.getLength();
    const tMin = Math.min(sharedEdge.tStart, sharedEdge.tEnd);
    const tMax = Math.max(sharedEdge.tStart, sharedEdge.tEnd);
    const frontageLen = (tMax - tMin) * totalLen;

    if (frontageLen < 3.6) continue;

    // Keep clean setback from frontage endpoints when frontage is wide enough
    const endSetbackMeters = frontageLen > 9.0 ? 3.2 : frontageLen * 0.25;
    const tPad = endSetbackMeters / totalLen;
    const usableTMin = tMin + tPad;
    const usableTMax = tMax - tPad;

    if (usableTMax < usableTMin) continue;

    const usableLen = (usableTMax - usableTMin) * totalLen;
    const desiredCount = Math.min(3, Math.max(1, Math.round(usableLen / TARGET_JUNCTION_SPACING)));

    const candidateTs: number[] = [];
    if (desiredCount === 1) {
      candidateTs.push((usableTMin + usableTMax) * 0.5);
    } else {
      for (let i = 0; i < desiredCount; i++) {
        candidateTs.push(THREE.MathUtils.lerp(usableTMin, usableTMax, i / (desiredCount - 1)));
      }
    }

    for (const baseT of candidateTs) {
      // Try exact slot first, then small shifts if near roundabout or shallow corner
      const tOffsets = [0, 0.03, -0.03, 0.06, -0.06];
      for (const dt of tOffsets) {
        const t = THREE.MathUtils.clamp(baseT + dt, usableTMin, usableTMax);
        const evalPt = roadGraph.evaluateRoadEdgePoint(parentSeg, t, sharedEdge.side);

        // 1. Keep away from roundabouts so T-junctions never stab into a rotary
        const nearRoundabout = roadGraph.roundabouts.some(
          (rb) => evalPt.centerPoint.distanceTo(rb.center) < rb.totalRadius + 2.4,
        );
        if (nearRoundabout) continue;

        // 2. Verify inwardNormal actually enters the district interior
        const probeInside = evalPt.edgePoint.clone().addScaledVector(evalPt.outwardNormal, 0.6);
        if (!pointInPolygon(probeInside, boundary)) continue;

        // 3. Measure available straight depth into the district
        const hitDist = rayPolygonFirstHit(evalPt.edgePoint, evalPt.outwardNormal, boundary, 0.5);
        if (hitDist === null || hitDist < MIN_ACCESS_DEPTH) continue;

        // Leave rear building setback behind the access road end
        const rearSetback = Math.min(3.2, Math.max(2.0, hitDist * 0.26));
        const branchDepth = hitDist - rearSetback;
        if (branchDepth < 2.8) continue;

        const endPt = evalPt.edgePoint.clone().addScaledVector(evalPt.outwardNormal, branchDepth);

        // 4. Keep comfortable block spacing from other access roads in this district
        let tooClose = false;
        for (const [sA, sB] of createdSpines) {
          const dStart = distToSegment2D(evalPt.edgePoint, sA, sB);
          const dEnd = distToSegment2D(endPt, sA, sB);
          if (Math.min(dStart, dEnd) < MIN_CLEARANCE_BETWEEN_BRANCHES) {
            tooClose = true;
            break;
          }
        }
        if (tooClose) continue;

        // 5. Ensure the branch doesn't collide with any other existing road
        const testStart = evalPt.edgePoint.clone().addScaledVector(evalPt.outwardNormal, 0.4);
        if (roadGraph.segmentCrossesRoad(testStart, endPt)) continue;

        // Verify ribbon will still have comfortable length beyond the 0.65m T-junction fillet
        const filletExtension = 0.65;
        if (branchDepth - filletExtension < 1.8) continue;

        // 6. Build the flared T-junction apron & crosswalk at the parent road edge
        const branchRibbonStart = roadGraph.addTJunctionApron({
          districtId,
          roadCenterPt: evalPt.centerPoint,
          tangent: evalPt.tangent,
          inwardNormal: evalPt.outwardNormal,
          parentWidth: parentSeg.width,
          parentSidewalk: parentSeg.sidewalkMargin,
          branchWidth: BRANCH_WIDTH,
          branchSidewalk: BRANCH_SIDEWALK,
        });

        const branchSeg = roadGraph.addRoad(
          [
            new THREE.Vector3(branchRibbonStart.x, 0, branchRibbonStart.y),
            new THREE.Vector3(endPt.x, 0, endPt.y),
          ],
          {
            districtId,
            width: BRANCH_WIDTH,
            sidewalkMargin: BRANCH_SIDEWALK,
            closed: false,
            capStart: false, // Flush with T-junction fillet
            capEnd: true,
          },
        );
        if (!branchSeg) continue;

        // Add subtle cul-de-sac bulb if there's enough clearance from polygon walls
        if (distToPolygonBoundary(endPt, boundary) >= 1.95) {
          roadGraph.addCulDeSacBulb(endPt, 1.32, BRANCH_SIDEWALK, districtId);
        }

        createdSpines.push([evalPt.edgePoint.clone(), endPt.clone()]);
        createdNodes.push({
          districtId,
          parentSegmentId: parentSeg.id,
          parentT: t,
          side: sharedEdge.side,
          roadCenterPt: evalPt.centerPoint,
          roadEdgePt: evalPt.edgePoint,
          tangent: evalPt.tangent,
          inwardNormal: evalPt.outwardNormal,
          branchSegment: branchSeg,
          endPoint: endPt,
        });
        break; // Slot satisfied
      }
    }
  }

  return createdNodes;
}
