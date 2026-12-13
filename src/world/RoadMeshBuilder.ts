import * as THREE from 'three';
import { intersectLines2D } from './GeometryUtils';

export type RoadTier = 'arterial' | 'avenue' | 'local';

export interface ExternalRoadAttach {
  segmentId: string;
  t: number;
  side: 1 | -1;
  centerPoint: THREE.Vector2;
  edgePoint: THREE.Vector2;
  tangent: THREE.Vector2;
  outwardNormal: THREE.Vector2;
  parentWidth: number;
  parentSidewalk: number;
  oppositeBranch?: {
    dir: THREE.Vector2;
    width: number;
    sidewalk: number;
  };
}

export interface PlanarNode {
  id: string;
  pos: THREE.Vector2;
  kind: 'internal' | 'external_attach' | 'roundabout_port' | 'culdesac';
  protectedEndpoint?: boolean;
  externalAttach?: ExternalRoadAttach;
  roundaboutIndex?: number;
}

export interface PlanarEdge {
  id: string;
  fromId: string;
  toId: string;
  points: THREE.Vector2[];
  tier: RoadTier;
  width: number;
  sidewalk: number;
  hasDash: boolean;
}

export interface PlannedRoundabout {
  center: THREE.Vector2;
  outerRadius: number;
  islandRadius: number;
}

export interface PlanarRoadNetwork {
  nodes: PlanarNode[];
  edges: PlanarEdge[];
  roundabouts: PlannedRoundabout[];
}

export interface RoadMeshMaterials {
  sidewalkMat: THREE.Material;
  dashedAsphaltMat: THREE.Material;
  solidAsphaltMat: THREE.Material;
  grassMat: THREE.Material;
  dashRingMat: THREE.Material;
}

export interface PreviewMeshMaterials {
  avenueMat: THREE.Material;
  localMat: THREE.Material;
  junctionMat: THREE.Material;
}

interface IncidentEdgeInfo {
  edge: PlanarEdge;
  isFromEnd: boolean;
  dir: THREE.Vector2;
  angle: number;
  totalLen: number;
  halfW: number;
  totalHalfW: number;
}

interface EdgeSetbacks {
  start: number;
  end: number;
}

interface PolylineSampler {
  points: THREE.Vector2[];
  cumLen: number[];
  totalLen: number;
}

function buildPolylineSampler(points: THREE.Vector2[]): PolylineSampler {
  const cumLen: number[] = [0];
  let total = 0;
  for (let i = 0; i < points.length - 1; i++) {
    total += points[i].distanceTo(points[i + 1]);
    cumLen.push(total);
  }
  return { points, cumLen, totalLen: total };
}

function evalPolylineAtDist(
  sampler: PolylineSampler,
  distFromStart: number,
): { pos: THREE.Vector2; dir: THREE.Vector2 } {
  const { points, cumLen, totalLen } = sampler;
  if (points.length < 2 || totalLen < 1e-6) {
    return {
      pos: points[0]?.clone() ?? new THREE.Vector2(),
      dir: new THREE.Vector2(1, 0),
    };
  }
  const d = THREE.MathUtils.clamp(distFromStart, 0, totalLen);
  for (let i = 0; i < cumLen.length - 1; i++) {
    const d0 = cumLen[i];
    const d1 = cumLen[i + 1];
    if (d <= d1 + 1e-6 || i === cumLen.length - 2) {
      const segLen = Math.max(1e-6, d1 - d0);
      const u = THREE.MathUtils.clamp((d - d0) / segLen, 0, 1);
      const pos = new THREE.Vector2().lerpVectors(points[i], points[i + 1], u);
      const dir = points[i + 1].clone().sub(points[i]);
      if (dir.lengthSq() < 1e-8) dir.set(1, 0);
      else dir.normalize();
      return { pos, dir };
    }
  }
  const lastDir = points[points.length - 1].clone().sub(points[points.length - 2]).normalize();
  return { pos: points[points.length - 1].clone(), dir: lastDir };
}

function trimPolylinePoints(
  points: THREE.Vector2[],
  startTrim: number,
  endTrim: number,
): THREE.Vector2[] {
  const sampler = buildPolylineSampler(points);
  const { totalLen, cumLen } = sampler;
  if (totalLen - startTrim - endTrim < 0.12) return [];

  const s0 = Math.max(0, startTrim);
  const s1 = Math.min(totalLen, totalLen - Math.max(0, endTrim));
  if (s1 - s0 < 0.12) return [];

  const out: THREE.Vector2[] = [evalPolylineAtDist(sampler, s0).pos];
  for (let i = 1; i < points.length - 1; i++) {
    if (cumLen[i] > s0 + 0.08 && cumLen[i] < s1 - 0.08) {
      out.push(points[i].clone());
    }
  }
  out.push(evalPolylineAtDist(sampler, s1).pos);

  const clean: THREE.Vector2[] = [];
  for (const p of out) {
    if (clean.length === 0 || clean[clean.length - 1].distanceTo(p) >= 0.04) {
      clean.push(p);
    }
  }
  if (clean.length === 1) {
    clean.push(evalPolylineAtDist(sampler, s1).pos);
  }
  return clean;
}

function normalizeAnglePositive(rad: number): number {
  let a = rad % (Math.PI * 2);
  if (a <= 0) a += Math.PI * 2;
  return a;
}

function buildShapeMeshFromXZ(
  ringXZ: THREE.Vector2[],
  y: number,
  material: THREE.Material,
  receiveShadow: boolean,
): THREE.Mesh | null {
  const clean: THREE.Vector2[] = [];
  for (const p of ringXZ) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    if (clean.length === 0 || clean[clean.length - 1].distanceTo(p) >= 0.012) {
      clean.push(p);
    }
  }
  if (clean.length >= 2 && clean[0].distanceTo(clean[clean.length - 1]) < 0.012) {
    clean.pop();
  }
  if (clean.length < 3) return null;

  const shape = new THREE.Shape();
  shape.moveTo(clean[0].x, -clean[0].y);
  for (let i = 1; i < clean.length; i++) {
    shape.lineTo(clean[i].x, -clean[i].y);
  }
  shape.closePath();

  const geo = new THREE.ShapeGeometry(shape);
  geo.rotateX(-Math.PI / 2);
  const mesh = new THREE.Mesh(geo, material);
  mesh.position.y = y;
  mesh.receiveShadow = receiveShadow;
  return mesh;
}

function sampleQuadBezier(
  p0: THREE.Vector2,
  ctrl: THREE.Vector2,
  p1: THREE.Vector2,
  steps = 5,
): THREE.Vector2[] {
  const pts: THREE.Vector2[] = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    pts.push(
      new THREE.Vector2(
        mt * mt * p0.x + 2 * mt * t * ctrl.x + t * t * p1.x,
        mt * mt * p0.y + 2 * mt * t * ctrl.y + t * t * p1.y,
      ),
    );
  }
  return pts;
}

export function buildRibbonGeometryFromPoints(
  pointsXZ: THREE.Vector2[],
  width: number,
  y: number,
  dashRepeatLength = 2.4,
): THREE.BufferGeometry | null {
  const clean: THREE.Vector2[] = [];
  for (const p of pointsXZ) {
    if (clean.length === 0 || clean[clean.length - 1].distanceTo(p) >= 0.08) {
      clean.push(p);
    }
  }
  if (clean.length < 2) return null;

  const isStraight = clean.length === 2;
  let samplePts: THREE.Vector2[];
  let sampleTans: THREE.Vector2[];
  let cumLens: number[];
  let totalLen = 0;

  if (isStraight) {
    const d = clean[1].clone().sub(clean[0]);
    totalLen = d.length();
    if (totalLen < 0.1) return null;
    const tan = d.divideScalar(totalLen);
    samplePts = [clean[0], clean[1]];
    sampleTans = [tan, tan];
    cumLens = [0, totalLen];
  } else {
    const ctrl = clean.map((p) => new THREE.Vector3(p.x, 0, p.y));
    const curve = new THREE.CatmullRomCurve3(ctrl, false, 'centripetal', 0.5);
    totalLen = curve.getLength();
    if (totalLen < 0.1) return null;
    const divisions = Math.max(8, Math.min(120, Math.ceil(totalLen * 2.5)));
    samplePts = [];
    sampleTans = [];
    cumLens = [];
    const tmpP = new THREE.Vector3();
    const tmpT = new THREE.Vector3();
    for (let i = 0; i <= divisions; i++) {
      const u = i / divisions;
      curve.getPointAt(u, tmpP);
      curve.getTangentAt(u, tmpT);
      tmpT.y = 0;
      if (tmpT.lengthSq() < 1e-6) tmpT.set(1, 0, 0);
      else tmpT.normalize();
      samplePts.push(new THREE.Vector2(tmpP.x, tmpP.z));
      sampleTans.push(new THREE.Vector2(tmpT.x, tmpT.z));
      cumLens.push(u * totalLen);
    }
  }

  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const halfW = width * 0.5;

  for (let i = 0; i < samplePts.length; i++) {
    const p = samplePts[i];
    const t = sampleTans[i];
    const nx = -t.y;
    const nz = t.x;
    positions.push(
      p.x - nx * halfW,
      y,
      p.y - nz * halfW,
      p.x + nx * halfW,
      y,
      p.y + nz * halfW,
    );
    normals.push(0, 1, 0, 0, 1, 0);
    const vCoord = cumLens[i] / dashRepeatLength;
    uvs.push(0, vCoord, 1, vCoord);

    if (i < samplePts.length - 1) {
      const base = i * 2;
      indices.push(base, base + 1, base + 2);
      indices.push(base + 1, base + 3, base + 2);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  return geo;
}

function getEdgeLength(edge: PlanarEdge): number {
  let len = 0;
  for (let i = 0; i < edge.points.length - 1; i++) {
    len += edge.points[i].distanceTo(edge.points[i + 1]);
  }
  return len;
}

function getOutgoingDirFromNode(edge: PlanarEdge, isFromEnd: boolean): THREE.Vector2 {
  const pts = edge.points;
  if (pts.length < 2) return new THREE.Vector2(1, 0);
  if (isFromEnd) {
    const origin = pts[0];
    for (let i = 1; i < pts.length; i++) {
      const d = pts[i].clone().sub(origin);
      if (d.lengthSq() > 1e-6) return d.normalize();
    }
  } else {
    const origin = pts[pts.length - 1];
    for (let i = pts.length - 2; i >= 0; i--) {
      const d = pts[i].clone().sub(origin);
      if (d.lengthSq() > 1e-6) return d.normalize();
    }
  }
  return new THREE.Vector2(1, 0);
}

function computeNetworkTopology(network: PlanarRoadNetwork): {
  nodeMap: Map<string, PlanarNode>;
  incidentMap: Map<string, IncidentEdgeInfo[]>;
  setbacks: Map<string, EdgeSetbacks>;
  edgeSamplers: Map<string, PolylineSampler>;
} {
  const nodeMap = new Map<string, PlanarNode>();
  const incidentMap = new Map<string, IncidentEdgeInfo[]>();
  const setbacks = new Map<string, EdgeSetbacks>();
  const edgeSamplers = new Map<string, PolylineSampler>();

  for (const n of network.nodes) {
    nodeMap.set(n.id, n);
    incidentMap.set(n.id, []);
  }

  for (const e of network.edges) {
    const len = getEdgeLength(e);
    setbacks.set(e.id, { start: 0, end: 0 });
    edgeSamplers.set(e.id, buildPolylineSampler(e.points));

    const fromList = incidentMap.get(e.fromId);
    if (fromList) {
      const dir = getOutgoingDirFromNode(e, true);
      fromList.push({
        edge: e,
        isFromEnd: true,
        dir,
        angle: Math.atan2(dir.y, dir.x),
        totalLen: len,
        halfW: e.width * 0.5,
        totalHalfW: e.width * 0.5 + e.sidewalk,
      });
    }

    const toList = incidentMap.get(e.toId);
    if (toList) {
      const dir = getOutgoingDirFromNode(e, false);
      toList.push({
        edge: e,
        isFromEnd: false,
        dir,
        angle: Math.atan2(dir.y, dir.x),
        totalLen: len,
        halfW: e.width * 0.5,
        totalHalfW: e.width * 0.5 + e.sidewalk,
      });
    }
  }

  for (const [nodeId, list] of incidentMap) {
    list.sort((a, b) => a.angle - b.angle);
    const node = nodeMap.get(nodeId);
    if (!node) continue;

    if (node.kind === 'roundabout_port') {
      continue;
    }

    if (node.kind === 'external_attach' && node.externalAttach) {
      const att = node.externalAttach;
      const parentTotalHalf = att.parentWidth * 0.5 + att.parentSidewalk;
      for (const info of list) {
        const du = info.dir.dot(att.tangent);
        const dv = Math.max(0.25, info.dir.dot(att.outwardNormal));
        const w = info.totalHalfW;
        const sRight = (parentTotalHalf + w * du) / dv;
        const sLeft = (parentTotalHalf - w * du) / dv;
        const filletR = Math.min(0.62, info.edge.width * 0.45);
        const rawSetback = Math.max(0, Math.max(sRight, sLeft) + filletR);
        const clamped = Math.min(rawSetback, info.totalLen * 0.46);
        const sb = setbacks.get(info.edge.id)!;
        if (info.isFromEnd) sb.start = Math.max(sb.start, clamped);
        else sb.end = Math.max(sb.end, clamped);
      }
      continue;
    }

    if (list.length < 2) continue;

    // Skip setback if degree === 2 and nearly straight with matching width
    if (list.length === 2) {
      const dot = list[0].dir.dot(list[1].dir);
      const sameWidth = Math.abs(list[0].totalHalfW - list[1].totalHalfW) < 0.05;
      if (dot < -0.96 && sameWidth) continue;
    }

    const reqSetbacks = new Array<number>(list.length).fill(0.32);
    for (let i = 0; i < list.length; i++) {
      const cur = list[i];
      const nxt = list[(i + 1) % list.length];
      const delta = normalizeAnglePositive(nxt.angle - cur.angle);

      const filletPad = Math.max(cur.edge.width, nxt.edge.width) >= 2.0 ? 0.55 : 0.42;
      if (delta < Math.PI - 0.12) {
        const curN = new THREE.Vector2(-cur.dir.y, cur.dir.x); // ccw normal faces nxt
        const nxtN = new THREE.Vector2(nxt.dir.y, -nxt.dir.x); // cw normal faces cur
        const p1 = node.pos.clone().addScaledVector(curN, cur.totalHalfW);
        const p2 = node.pos.clone().addScaledVector(nxtN, nxt.totalHalfW);
        const hit = intersectLines2D(p1, cur.dir, p2, nxt.dir);

        const maxReach = (cur.totalHalfW + nxt.totalHalfW) * 1.9;
        let s = 0;
        let t = 0;
        if (hit) {
          s = THREE.MathUtils.clamp(hit.s, 0, maxReach);
          t = THREE.MathUtils.clamp(hit.t, 0, maxReach);
        } else {
          s = cur.totalHalfW;
          t = nxt.totalHalfW;
        }
        reqSetbacks[i] = Math.max(reqSetbacks[i], s + filletPad);
        reqSetbacks[(i + 1) % list.length] = Math.max(
          reqSetbacks[(i + 1) % list.length],
          t + filletPad,
        );
      } else {
        const fallback = Math.max(cur.totalHalfW, nxt.totalHalfW) * 0.45 + 0.28;
        reqSetbacks[i] = Math.max(reqSetbacks[i], fallback);
        reqSetbacks[(i + 1) % list.length] = Math.max(
          reqSetbacks[(i + 1) % list.length],
          fallback,
        );
      }
    }

    for (let i = 0; i < list.length; i++) {
      const info = list[i];
      const clamped = Math.min(reqSetbacks[i], info.totalLen * 0.42);
      const sb = setbacks.get(info.edge.id)!;
      if (info.isFromEnd) sb.start = Math.max(sb.start, clamped);
      else sb.end = Math.max(sb.end, clamped);
    }
  }

  return { nodeMap, incidentMap, setbacks, edgeSamplers };
}

function buildInternalJunctionRing(
  _node: PlanarNode,
  list: IncidentEdgeInfo[],
  setbacks: Map<string, EdgeSetbacks>,
  edgeSamplers: Map<string, PolylineSampler>,
  useSidewalk: boolean,
): THREE.Vector2[] {
  interface MouthGeom {
    rightCorner: THREE.Vector2;
    leftCorner: THREE.Vector2;
    dir: THREE.Vector2;
    w: number;
    angle: number;
  }

  const mouths: MouthGeom[] = [];
  for (const info of list) {
    const sb = setbacks.get(info.edge.id)!;
    const distFromNode = info.isFromEnd ? sb.start : sb.end;
    const sampler = edgeSamplers.get(info.edge.id)!;
    const evalDist = info.isFromEnd ? distFromNode : sampler.totalLen - distFromNode;
    const sampled = evalPolylineAtDist(sampler, evalDist);

    // Outgoing direction away from junction node
    const dir = info.isFromEnd ? sampled.dir.clone() : sampled.dir.clone().negate();
    const ccwN = new THREE.Vector2(-dir.y, dir.x);
    const cwN = new THREE.Vector2(dir.y, -dir.x);
    const w = useSidewalk ? info.totalHalfW : info.halfW;

    mouths.push({
      rightCorner: sampled.pos.clone().addScaledVector(cwN, w),
      leftCorner: sampled.pos.clone().addScaledVector(ccwN, w),
      dir,
      w,
      angle: Math.atan2(dir.y, dir.x),
    });
  }

  const ring: THREE.Vector2[] = [];
  for (let i = 0; i < mouths.length; i++) {
    const cur = mouths[i];
    const nxt = mouths[(i + 1) % mouths.length];
    ring.push(cur.rightCorner, cur.leftCorner);

    const delta = normalizeAnglePositive(nxt.angle - cur.angle);
    if (Math.abs(delta - Math.PI) <= 0.14) {
      // Nearly flat straight-through side of a T-junction
      continue;
    }

    const hit = intersectLines2D(cur.leftCorner, cur.dir, nxt.rightCorner, nxt.dir);
    if (hit) {
      const maxCtrlDist = (cur.w + nxt.w) * 2.1 + 1.2;
      if (
        hit.point.distanceTo(cur.leftCorner) <= maxCtrlDist &&
        hit.point.distanceTo(nxt.rightCorner) <= maxCtrlDist
      ) {
        ring.push(...sampleQuadBezier(cur.leftCorner, hit.point, nxt.rightCorner, 5));
        continue;
      }
    }

    const midCtrl = cur.leftCorner.clone().lerp(nxt.rightCorner, 0.5);
    ring.push(...sampleQuadBezier(cur.leftCorner, midCtrl, nxt.rightCorner, 4));
  }

  return ring;
}

function buildExternalAttachRing(
  att: ExternalRoadAttach,
  info: IncidentEdgeInfo,
  setback: number,
  sampler: PolylineSampler,
  useSidewalk: boolean,
): { ring: THREE.Vector2[]; mouthCenter: THREE.Vector2; mouthDir: THREE.Vector2 } {
  const parentHalf = useSidewalk ? att.parentWidth * 0.5 + att.parentSidewalk : att.parentWidth * 0.5;
  const vBase = useSidewalk ? att.parentWidth * 0.5 : 0.2;
  const w = useSidewalk ? info.totalHalfW : info.halfW;

  const evalDist = info.isFromEnd ? setback : sampler.totalLen - setback;
  const sampled = evalPolylineAtDist(sampler, evalDist);
  const mouthDir = info.isFromEnd ? sampled.dir.clone() : sampled.dir.clone().negate();

  const relMouth = sampled.pos.clone().sub(att.centerPoint);
  const mouthU = relMouth.dot(att.tangent);
  const mouthV = relMouth.dot(att.outwardNormal);

  const du = mouthDir.dot(att.tangent);
  const dv = Math.max(0.25, mouthDir.dot(att.outwardNormal));

  const mouthRightU = mouthU + w * dv;
  const mouthRightV = mouthV - w * du;
  const mouthLeftU = mouthU - w * dv;
  const mouthLeftV = mouthV + w * du;

  // Intersect branch left & right lines backwards onto parent edge v = parentHalf
  const tRightBack = (parentHalf - mouthRightV) / dv;
  const uRightEdge = mouthRightU + tRightBack * du;
  const tLeftBack = (parentHalf - mouthLeftV) / dv;
  const uLeftEdge = mouthLeftU + tLeftBack * du;

  const flare = Math.min(0.6, info.edge.width * 0.45);
  const uMin = Math.min(uLeftEdge, uRightEdge) - flare;
  const uMax = Math.max(uLeftEdge, uRightEdge) + flare;

  const toWorld = (u: number, v: number): THREE.Vector2 =>
    att.centerPoint.clone().addScaledVector(att.tangent, u).addScaledVector(att.outwardNormal, v);

  const pBackLeft = toWorld(uMin, vBase);
  const pBackRight = toWorld(uMax, vBase);
  const pEdgeRightOut = toWorld(uRightEdge + flare, parentHalf);
  const pEdgeRightCtrl = toWorld(uRightEdge, parentHalf);
  const pMouthRight = toWorld(mouthRightU, mouthRightV);
  const pMouthLeft = toWorld(mouthLeftU, mouthLeftV);
  const pEdgeLeftCtrl = toWorld(uLeftEdge, parentHalf);
  const pEdgeLeftOut = toWorld(uLeftEdge - flare, parentHalf);

  const ring: THREE.Vector2[] = [
    pBackLeft,
    pBackRight,
    pEdgeRightOut,
    ...sampleQuadBezier(pEdgeRightOut, pEdgeRightCtrl, pMouthRight, 5),
    pMouthLeft,
    ...sampleQuadBezier(pMouthLeft, pEdgeLeftCtrl, pEdgeLeftOut, 5),
  ];

  return { ring, mouthCenter: sampled.pos, mouthDir };
}

function buildFourWayAttachRing(
  att: ExternalRoadAttach,
  info: IncidentEdgeInfo,
  setback: number,
  sampler: PolylineSampler,
  useSidewalk: boolean,
): { ring: THREE.Vector2[]; mouthCenter: THREE.Vector2; mouthDir: THREE.Vector2 } {
  const opp = att.oppositeBranch;
  if (!opp) {
    return buildExternalAttachRing(att, info, setback, sampler, useSidewalk);
  }

  const evalDist = info.isFromEnd ? setback : sampler.totalLen - setback;
  const sampled = evalPolylineAtDist(sampler, evalDist);
  const mouthDir = info.isFromEnd ? sampled.dir.clone() : sampled.dir.clone().negate();

  const parentW = useSidewalk ? att.parentWidth * 0.5 + att.parentSidewalk : att.parentWidth * 0.5;
  const branchW = useSidewalk ? info.totalHalfW : info.halfW;
  const oppW = useSidewalk ? opp.width * 0.5 + opp.sidewalk : opp.width * 0.5;

  const parentTotalHalf = att.parentWidth * 0.5 + att.parentSidewalk;
  const oppTotalHalf = opp.width * 0.5 + opp.sidewalk;
  const duOpp = opp.dir.dot(att.tangent);
  const dvOpp = Math.max(0.25, -opp.dir.dot(att.outwardNormal));
  const sRightOpp = (parentTotalHalf + oppTotalHalf * duOpp) / dvOpp;
  const sLeftOpp = (parentTotalHalf - oppTotalHalf * duOpp) / dvOpp;
  const oppSetback = Math.max(0.5, Math.max(sRightOpp, sLeftOpp) + Math.min(0.62, opp.width * 0.45));

  const parentSetback = Math.max(info.totalHalfW, oppTotalHalf) + 0.65;

  interface FourWayArm {
    dir: THREE.Vector2;
    mouthPos: THREE.Vector2;
    w: number;
    angle: number;
  }

  const rawArms: FourWayArm[] = [
    {
      dir: att.tangent.clone(),
      mouthPos: att.centerPoint.clone().addScaledVector(att.tangent, parentSetback),
      w: parentW,
      angle: Math.atan2(att.tangent.y, att.tangent.x),
    },
    {
      dir: att.tangent.clone().negate(),
      mouthPos: att.centerPoint.clone().addScaledVector(att.tangent, -parentSetback),
      w: parentW,
      angle: Math.atan2(-att.tangent.y, -att.tangent.x),
    },
    {
      dir: mouthDir.clone(),
      mouthPos: sampled.pos.clone(),
      w: branchW,
      angle: Math.atan2(mouthDir.y, mouthDir.x),
    },
    {
      dir: opp.dir.clone(),
      mouthPos: att.centerPoint.clone().addScaledVector(opp.dir, oppSetback),
      w: oppW,
      angle: Math.atan2(opp.dir.y, opp.dir.x),
    },
  ];

  rawArms.sort((a, b) => a.angle - b.angle);

  for (let i = 0; i < rawArms.length; i++) {
    const nxt = rawArms[(i + 1) % rawArms.length];
    if (normalizeAnglePositive(nxt.angle - rawArms[i].angle) < 0.22) {
      return buildExternalAttachRing(att, info, setback, sampler, useSidewalk);
    }
  }

  const ring: THREE.Vector2[] = [];
  for (let i = 0; i < rawArms.length; i++) {
    const cur = rawArms[i];
    const nxt = rawArms[(i + 1) % rawArms.length];
    const curCcw = new THREE.Vector2(-cur.dir.y, cur.dir.x);
    const curCw = new THREE.Vector2(cur.dir.y, -cur.dir.x);
    const nxtCw = new THREE.Vector2(nxt.dir.y, -nxt.dir.x);

    const curRight = cur.mouthPos.clone().addScaledVector(curCw, cur.w);
    const curLeft = cur.mouthPos.clone().addScaledVector(curCcw, cur.w);
    const nxtRight = nxt.mouthPos.clone().addScaledVector(nxtCw, nxt.w);

    ring.push(curRight, curLeft);

    const delta = normalizeAnglePositive(nxt.angle - cur.angle);
    if (Math.abs(delta - Math.PI) <= 0.14) continue;

    const hit = intersectLines2D(curLeft, cur.dir, nxtRight, nxt.dir);
    if (hit) {
      const maxCtrlDist = (cur.w + nxt.w) * 2.1 + 1.2;
      if (
        hit.point.distanceTo(curLeft) <= maxCtrlDist &&
        hit.point.distanceTo(nxtRight) <= maxCtrlDist
      ) {
        ring.push(...sampleQuadBezier(curLeft, hit.point, nxtRight, 5));
        continue;
      }
    }

    const midCtrl = curLeft.clone().lerp(nxtRight, 0.5);
    ring.push(...sampleQuadBezier(curLeft, midCtrl, nxtRight, 4));
  }

  return { ring, mouthCenter: sampled.pos, mouthDir };
}

function addCrosswalkDashes(
  group: THREE.Group,
  mouthCenter: THREE.Vector2,
  mouthDir: THREE.Vector2,
  roadWidth: number,
  dashRingMat: THREE.Material,
): void {
  const dashCount = 3;
  const dashW = 0.22;
  const dashLen = 0.3;
  const crossTan = new THREE.Vector2(-mouthDir.y, mouthDir.x);
  const yaw = -Math.atan2(crossTan.y, crossTan.x);
  const usableW = roadWidth * 0.72;
  const dashCenter = mouthCenter.clone().addScaledVector(mouthDir, -0.22);
  for (let i = 0; i < dashCount; i++) {
    const offset = ((i + 0.5) / dashCount - 0.5) * usableW;
    const pos = dashCenter.clone().addScaledVector(crossTan, offset);
    const dashGeo = new THREE.PlaneGeometry(dashW, dashLen);
    dashGeo.rotateX(-Math.PI / 2);
    const dash = new THREE.Mesh(dashGeo, dashRingMat);
    dash.position.set(pos.x, 0.106, pos.y);
    dash.rotation.y = yaw;
    group.add(dash);
  }
}

export function buildPlanarNetworkMeshes(
  network: PlanarRoadNetwork,
  materials: RoadMeshMaterials,
  startLayerIndex = 0,
): { group: THREE.Group; nextLayerIndex: number } {
  const group = new THREE.Group();
  const { nodeMap, incidentMap, setbacks, edgeSamplers } = computeNetworkTopology(network);
  let layerIdx = startLayerIndex;

  // 1. Edge ribbons
  for (const edge of network.edges) {
    const sb = setbacks.get(edge.id)!;
    const trimmed = trimPolylinePoints(
      edge.points,
      Math.max(0, sb.start - 0.03),
      Math.max(0, sb.end - 0.03),
    );
    if (trimmed.length < 2) continue;

    layerIdx = (layerIdx + 1) % 30;
    const microY = layerIdx * 0.0003;
    const swY = 0.06 + microY * 0.5;
    const roadY = 0.095 + microY;

    const swGeo = buildRibbonGeometryFromPoints(trimmed, edge.width + edge.sidewalk * 2, swY, 2.4);
    const roadGeo = buildRibbonGeometryFromPoints(trimmed, edge.width, roadY, 2.4);
    if (swGeo) {
      const m = new THREE.Mesh(swGeo, materials.sidewalkMat);
      m.receiveShadow = true;
      group.add(m);
    }
    if (roadGeo) {
      const mat = edge.hasDash ? materials.dashedAsphaltMat : materials.solidAsphaltMat;
      const m = new THREE.Mesh(roadGeo, mat);
      m.receiveShadow = true;
      group.add(m);
    }
  }

  // 2. Junction polygons, external attach aprons, cul-de-sacs, and open end caps
  for (const [nodeId, list] of incidentMap) {
    const node = nodeMap.get(nodeId);
    if (!node || list.length === 0) continue;

    if (node.kind === 'roundabout_port') continue;

    if (node.kind === 'external_attach' && node.externalAttach) {
      const att = node.externalAttach;
      for (const info of list) {
        const sb = setbacks.get(info.edge.id)!;
        const setback = info.isFromEnd ? sb.start : sb.end;
        const sampler = edgeSamplers.get(info.edge.id)!;

        const isFourWay = Boolean(att.oppositeBranch);
        const swApron = isFourWay
          ? buildFourWayAttachRing(att, info, setback, sampler, true)
          : buildExternalAttachRing(att, info, setback, sampler, true);
        const roadApron = isFourWay
          ? buildFourWayAttachRing(att, info, setback, sampler, false)
          : buildExternalAttachRing(att, info, setback, sampler, false);

        const swMesh = buildShapeMeshFromXZ(
          swApron.ring,
          isFourWay ? 0.0635 : 0.063,
          materials.sidewalkMat,
          true,
        );
        const roadMesh = buildShapeMeshFromXZ(
          roadApron.ring,
          isFourWay ? 0.100 : 0.099,
          materials.solidAsphaltMat,
          true,
        );
        if (swMesh) group.add(swMesh);
        if (roadMesh) group.add(roadMesh);

        // Subtle crosswalk dashes at the entrance mouth for avenues
        if (info.edge.tier === 'avenue') {
          addCrosswalkDashes(
            group,
            roadApron.mouthCenter,
            roadApron.mouthDir,
            info.edge.width,
            materials.dashRingMat,
          );
        }
      }
      continue;
    }

    if (list.length === 1) {
      const info = list[0];
      const radius =
        node.kind === 'culdesac' ? Math.max(0.95, info.edge.width * 0.8) : info.halfW;
      const swGeo = new THREE.CircleGeometry(radius + info.edge.sidewalk, 20);
      swGeo.rotateX(-Math.PI / 2);
      const sw = new THREE.Mesh(swGeo, materials.sidewalkMat);
      sw.position.set(node.pos.x, 0.061, node.pos.y);
      sw.receiveShadow = true;

      const roadGeo = new THREE.CircleGeometry(radius, 20);
      roadGeo.rotateX(-Math.PI / 2);
      const road = new THREE.Mesh(roadGeo, materials.solidAsphaltMat);
      road.position.set(node.pos.x, 0.097, node.pos.y);
      road.receiveShadow = true;

      group.add(sw, road);
      continue;
    }

    if (list.length === 2) {
      const dot = list[0].dir.dot(list[1].dir);
      const sameWidth = Math.abs(list[0].totalHalfW - list[1].totalHalfW) < 0.05;
      if (dot < -0.96 && sameWidth) continue;
    }

    const swRing = buildInternalJunctionRing(node, list, setbacks, edgeSamplers, true);
    const roadRing = buildInternalJunctionRing(node, list, setbacks, edgeSamplers, false);
    const swMesh = buildShapeMeshFromXZ(swRing, 0.062, materials.sidewalkMat, true);
    const roadMesh = buildShapeMeshFromXZ(roadRing, 0.098, materials.solidAsphaltMat, true);
    if (swMesh) group.add(swMesh);
    if (roadMesh) group.add(roadMesh);

    if (list.length >= 3 && list.some((i) => i.edge.tier === 'arterial')) {
      for (const info of list) {
        if (info.edge.tier !== 'avenue') continue;
        const sb = setbacks.get(info.edge.id)!;
        const distFromNode = info.isFromEnd ? sb.start : sb.end;
        const sampler = edgeSamplers.get(info.edge.id)!;
        const evalDist = info.isFromEnd ? distFromNode : sampler.totalLen - distFromNode;
        const sampled = evalPolylineAtDist(sampler, evalDist);
        const mouthDir = info.isFromEnd ? sampled.dir.clone() : sampled.dir.clone().negate();
        addCrosswalkDashes(group, sampled.pos, mouthDir, info.edge.width, materials.dashRingMat);
      }
    }
  }

  // 3. Roundabouts
  for (const rb of network.roundabouts) {
    const totalRadius = rb.outerRadius + 0.5;
    const swRing = new THREE.Mesh(
      new THREE.CylinderGeometry(totalRadius, totalRadius, 0.06, 32),
      materials.sidewalkMat,
    );
    swRing.position.set(rb.center.x, 0.032, rb.center.y);
    swRing.receiveShadow = true;

    const asphaltDisc = new THREE.Mesh(
      new THREE.CylinderGeometry(rb.outerRadius, rb.outerRadius, 0.105, 32),
      materials.solidAsphaltMat,
    );
    asphaltDisc.position.set(rb.center.x, 0.056, rb.center.y);
    asphaltDisc.receiveShadow = true;

    const midR = (rb.outerRadius + rb.islandRadius) * 0.52;
    const dashRing = new THREE.Mesh(
      new THREE.RingGeometry(midR - 0.06, midR + 0.06, 32),
      materials.dashRingMat,
    );
    dashRing.rotation.x = -Math.PI / 2;
    dashRing.position.set(rb.center.x, 0.114, rb.center.y);

    const islandCurb = new THREE.Mesh(
      new THREE.CylinderGeometry(rb.islandRadius, rb.islandRadius + 0.08, 0.22, 24),
      materials.sidewalkMat,
    );
    islandCurb.position.set(rb.center.x, 0.11, rb.center.y);
    islandCurb.castShadow = true;
    islandCurb.receiveShadow = true;

    const islandGrass = new THREE.Mesh(
      new THREE.CylinderGeometry(rb.islandRadius * 0.84, rb.islandRadius * 0.86, 0.24, 24),
      materials.grassMat,
    );
    islandGrass.position.set(rb.center.x, 0.12, rb.center.y);
    islandGrass.receiveShadow = true;

    group.add(swRing, asphaltDisc, dashRing, islandCurb, islandGrass);
  }

  return { group, nextLayerIndex: layerIdx };
}

export function buildPlanarNetworkPreview(
  network: PlanarRoadNetwork,
  materials: PreviewMeshMaterials,
): THREE.Group {
  const group = new THREE.Group();
  const { nodeMap, incidentMap, setbacks, edgeSamplers } = computeNetworkTopology(network);

  for (const edge of network.edges) {
    const sb = setbacks.get(edge.id)!;
    const trimmed = trimPolylinePoints(
      edge.points,
      Math.max(0, sb.start - 0.03),
      Math.max(0, sb.end - 0.03),
    );
    if (trimmed.length < 2) continue;

    const y = edge.tier === 'avenue' ? 0.178 : 0.174;
    const mat = edge.tier === 'avenue' ? materials.avenueMat : materials.localMat;
    const geo = buildRibbonGeometryFromPoints(trimmed, edge.width, y, 2.4);
    if (geo) group.add(new THREE.Mesh(geo, mat));
  }

  for (const [nodeId, list] of incidentMap) {
    const node = nodeMap.get(nodeId);
    if (!node || list.length === 0) continue;
    if (node.kind === 'roundabout_port') continue;

    if (node.kind === 'external_attach' && node.externalAttach) {
      const att = node.externalAttach;
      for (const info of list) {
        const sb = setbacks.get(info.edge.id)!;
        const setback = info.isFromEnd ? sb.start : sb.end;
        const sampler = edgeSamplers.get(info.edge.id)!;
        const isFourWay = Boolean(att.oppositeBranch);
        const roadApron = isFourWay
          ? buildFourWayAttachRing(att, info, setback, sampler, false)
          : buildExternalAttachRing(att, info, setback, sampler, false);
        const m = buildShapeMeshFromXZ(roadApron.ring, 0.179, materials.junctionMat, false);
        if (m) group.add(m);
      }
      continue;
    }

    if (list.length === 1) {
      const info = list[0];
      const radius =
        node.kind === 'culdesac' ? Math.max(0.95, info.edge.width * 0.8) : info.halfW;
      const geo = new THREE.CircleGeometry(radius, 18);
      geo.rotateX(-Math.PI / 2);
      const mat = info.edge.tier === 'avenue' ? materials.avenueMat : materials.localMat;
      const m = new THREE.Mesh(geo, mat);
      m.position.set(node.pos.x, 0.175, node.pos.y);
      group.add(m);
      continue;
    }

    if (list.length === 2) {
      const dot = list[0].dir.dot(list[1].dir);
      const sameWidth = Math.abs(list[0].totalHalfW - list[1].totalHalfW) < 0.05;
      if (dot < -0.96 && sameWidth) continue;
    }

    const roadRing = buildInternalJunctionRing(node, list, setbacks, edgeSamplers, false);
    const hasAvenue = list.some((i) => i.edge.tier === 'avenue');
    const mat = hasAvenue ? materials.avenueMat : materials.localMat;
    const m = buildShapeMeshFromXZ(roadRing, 0.176, mat, false);
    if (m) group.add(m);
  }

  for (const rb of network.roundabouts) {
    const ringGeo = new THREE.RingGeometry(rb.islandRadius, rb.outerRadius, 28);
    ringGeo.rotateX(-Math.PI / 2);
    const ring = new THREE.Mesh(ringGeo, materials.junctionMat);
    ring.position.set(rb.center.x, 0.18, rb.center.y);
    group.add(ring);
  }

  return group;
}
