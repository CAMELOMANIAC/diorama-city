import * as THREE from 'three';
import {
  distToSegment2D,
  projectPointToSegment2D,
  segmentIntersection2D,
  segmentsProperlyIntersect,
} from './GeometryUtils';
import {
  buildPlanarNetworkMeshes,
  PlanarEdge,
  PlanarNode,
  PlanarRoadNetwork,
  RoadMeshMaterials,
  RoadTier,
} from './RoadMeshBuilder';

export interface RoadSample {
  t: number;
  point: THREE.Vector2;
  tangent: THREE.Vector2;
  rightNormal: THREE.Vector2; // (-tangent.y, tangent.x)
}

export interface RoadSegment {
  id: string;
  districtId: string | null; // null = starter base road
  curve: THREE.CatmullRomCurve3;
  closed: boolean;
  width: number;
  sidewalkMargin: number; // extra half-width on each side for sidewalk
  totalHalfWidth: number; // width * 0.5 + sidewalkMargin
  samples: RoadSample[];
}

export interface RoundaboutSpec {
  districtId: string | null;
  center: THREE.Vector2;
  outerRadius: number;
  islandRadius: number;
  totalRadius: number; // outerRadius + sidewalk
}

export interface RoadSnapHit {
  segmentId: string;
  t: number;
  side: 1 | -1;
  centerPoint: THREE.Vector2;
  edgePoint: THREE.Vector2;
  tangent: THREE.Vector2;
  outwardNormal: THREE.Vector2;
  distToEdge: number;
}

export interface RoadSnapSegmentRef {
  segmentId: string;
  t: number;
  tangent: THREE.Vector2;
}

export interface RoadSnapNode {
  id: string;
  districtId: string | null;
  pos: THREE.Vector2;
  kind: 'junction' | 'corner' | 'endpoint';
  onSegments: RoadSnapSegmentRef[];
}

export interface RoadCenterSnapHit {
  segmentId: string;
  t: number;
  point: THREE.Vector2;
  tangent: THREE.Vector2;
  isNode: boolean;
  nodeId?: string;
  onSegments: RoadSnapSegmentRef[];
  dist: number;
}

export interface ExternalJunctionRecord {
  districtId: string;
  segmentId: string;
  t: number;
  side: 1 | -1;
  pos: THREE.Vector2;
  branchDir: THREE.Vector2;
  branchWidth: number;
  branchSidewalk: number;
}

interface StoredRoadPolyline {
  id: string;
  districtId: string | null;
  points: THREE.Vector2[];
  tier: RoadTier;
  width: number;
  sidewalk: number;
  hasDash: boolean;
  closed: boolean;
  culDeSacStart?: boolean;
  culDeSacEnd?: boolean;
  roundaboutPortStart?: boolean;
  roundaboutPortEnd?: boolean;
}

export class RoadGraph {
  public readonly root = new THREE.Group();
  public readonly segments: RoadSegment[] = [];
  public readonly roundabouts: RoundaboutSpec[] = [];
  public readonly snapNodes: RoadSnapNode[] = [];
  public readonly externalJunctions: ExternalJunctionRecord[] = [];

  private readonly storedPolylines: StoredRoadPolyline[] = [];
  private readonly globalRoadGroup = new THREE.Group();
  private lastGlobalNetwork: PlanarRoadNetwork = { nodes: [], edges: [], roundabouts: [] };

  private readonly asphaltMat: THREE.MeshStandardMaterial;
  private readonly solidAsphaltMat: THREE.MeshStandardMaterial;
  private readonly sidewalkMat: THREE.MeshStandardMaterial;
  private readonly grassMat: THREE.MeshStandardMaterial;
  private readonly dashRingMat: THREE.MeshStandardMaterial;

  private nextId = 1;

  constructor(sidewalkMat: THREE.MeshStandardMaterial, asphaltMat: THREE.MeshStandardMaterial) {
    this.sidewalkMat = sidewalkMat;
    this.sidewalkMat.polygonOffset = true;
    this.sidewalkMat.polygonOffsetFactor = 1;
    this.sidewalkMat.polygonOffsetUnits = 1;

    this.asphaltMat = asphaltMat;
    this.asphaltMat.polygonOffset = true;
    this.asphaltMat.polygonOffsetFactor = -1;
    this.asphaltMat.polygonOffsetUnits = -1;

    this.solidAsphaltMat = new THREE.MeshStandardMaterial({
      color: 0x53565f,
      roughness: 0.92,
      metalness: 0.02,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    this.grassMat = new THREE.MeshStandardMaterial({
      color: 0x8bb86c,
      roughness: 0.94,
    });
    this.dashRingMat = new THREE.MeshStandardMaterial({
      color: 0xeae6df,
      roughness: 0.85,
    });

    this.root.add(this.globalRoadGroup);
  }

  private sanitizePoints(points: THREE.Vector3[], closed: boolean, minSpacing = 0.65): THREE.Vector3[] {
    const out: THREE.Vector3[] = [];
    for (const p of points) {
      if (out.length === 0 || p.distanceTo(out[out.length - 1]) >= minSpacing) {
        out.push(new THREE.Vector3(p.x, 0, p.z));
      }
    }
    if (closed && out.length > 2 && out[out.length - 1].distanceTo(out[0]) < minSpacing) {
      out.pop();
    }
    return out;
  }

  public addRoad(
    points: THREE.Vector3[],
    options: {
      districtId: string | null;
      width?: number;
      sidewalkMargin?: number;
      closed?: boolean;
      dashRepeat?: number;
      capStart?: boolean;
      capEnd?: boolean;
      noDash?: boolean;
    },
  ): RoadSegment | null {
    const closed = options.closed ?? false;
    const width = options.width ?? 2.6;
    const sidewalkMargin = options.sidewalkMargin ?? 0.45;
    const totalHalfWidth = width * 0.5 + sidewalkMargin;
    const noDash = options.noDash ?? false;

    const clean = this.sanitizePoints(points, closed);
    if (closed && clean.length < 3) return null;
    if (!closed && clean.length < 2) return null;

    const ctrlPts =
      !closed && clean.length === 2
        ? [clean[0].clone(), clean[0].clone().lerp(clean[1], 0.5), clean[1].clone()]
        : clean;

    const curve = new THREE.CatmullRomCurve3(ctrlPts, closed, 'centripetal', 0.5);
    const totalLen = curve.getLength();
    if (totalLen < 1.0) return null;

    // Dense samples (~0.6m spacing) for accurate snapping & road-hugging arc tracing
    const sampleCount = Math.max(24, Math.ceil(totalLen / 0.6));
    const samples: RoadSample[] = [];
    const tmpP = new THREE.Vector3();
    const tmpT = new THREE.Vector3();

    for (let i = 0; i <= sampleCount; i++) {
      const t = i / sampleCount;
      curve.getPointAt(t, tmpP);
      curve.getTangentAt(t, tmpT);
      tmpT.y = 0;
      if (tmpT.lengthSq() < 1e-6) tmpT.set(1, 0, 0);
      else tmpT.normalize();

      const tangent = new THREE.Vector2(tmpT.x, tmpT.z);
      const rightNormal = new THREE.Vector2(-tmpT.z, tmpT.x);
      samples.push({
        t,
        point: new THREE.Vector2(tmpP.x, tmpP.z),
        tangent,
        rightNormal,
      });
    }

    const seg: RoadSegment = {
      id: `road-${this.nextId++}`,
      districtId: options.districtId,
      curve,
      closed,
      width,
      sidewalkMargin,
      totalHalfWidth,
      samples,
    };
    this.segments.push(seg);

    // Sample smooth ~2.0m polyline for unified global planar mesh generation
    const polySteps = Math.max(2, Math.ceil(totalLen / 2.0));
    const polyPts: THREE.Vector2[] = [];
    for (let i = 0; i <= polySteps; i++) {
      curve.getPointAt(i / polySteps, tmpP);
      polyPts.push(new THREE.Vector2(tmpP.x, tmpP.z));
    }
    const tier: RoadTier = width >= 2.4 ? 'arterial' : !noDash ? 'avenue' : 'local';
    this.storedPolylines.push({
      id: seg.id,
      districtId: options.districtId,
      points: polyPts,
      tier,
      width,
      sidewalk: sidewalkMargin,
      hasDash: !noDash,
      closed,
    });
    this.rebuildGlobalMeshes();

    return seg;
  }

  public addRoundabout(
    center: THREE.Vector2,
    outerRadius: number,
    islandRadius: number,
    districtId: string | null,
  ): void {
    const totalRadius = outerRadius + 0.5;
    this.roundabouts.push({
      districtId,
      center: center.clone(),
      outerRadius,
      islandRadius,
      totalRadius,
    });
    this.rebuildGlobalMeshes();
  }

  public getMaterials(): RoadMeshMaterials {
    return {
      sidewalkMat: this.sidewalkMat,
      dashedAsphaltMat: this.asphaltMat,
      solidAsphaltMat: this.solidAsphaltMat,
      grassMat: this.grassMat,
      dashRingMat: this.dashRingMat,
    };
  }

  public getGlobalNetworkSnapshot(): PlanarRoadNetwork {
    return this.lastGlobalNetwork;
  }

  /**
   * Commits a district's planned planar road network into global storage and
   * rebuilds the entire city's unified planar road & junction meshes.
   */
  public commitPlanarNetwork(districtId: string, network: PlanarRoadNetwork): RoadSegment[] {
    for (const rb of network.roundabouts) {
      this.roundabouts.push({
        districtId,
        center: rb.center.clone(),
        outerRadius: rb.outerRadius,
        islandRadius: rb.islandRadius,
        totalRadius: rb.outerRadius + 0.5,
      });
    }

    const nodeById = new Map<string, PlanarNode>();
    for (const n of network.nodes) nodeById.set(n.id, n);

    const createdSegments: RoadSegment[] = [];
    const edgeToSeg = new Map<string, RoadSegment>();
    const tmpP = new THREE.Vector3();
    const tmpT = new THREE.Vector3();

    for (const edge of network.edges) {
      const fromNode = nodeById.get(edge.fromId);
      const toNode = nodeById.get(edge.toId);
      const clean = this.sanitizePoints(
        edge.points.map((p) => new THREE.Vector3(p.x, 0, p.y)),
        false,
        0.3,
      );
      if (clean.length < 2) continue;

      const ctrlPts =
        clean.length === 2
          ? [clean[0].clone(), clean[0].clone().lerp(clean[1], 0.5), clean[1].clone()]
          : clean;
      const curve = new THREE.CatmullRomCurve3(ctrlPts, false, 'centripetal', 0.5);
      const totalLen = curve.getLength();
      if (totalLen < 1.0) continue;

      const sampleCount = Math.max(12, Math.ceil(totalLen / 0.6));
      const samples: RoadSample[] = [];
      for (let i = 0; i <= sampleCount; i++) {
        const t = i / sampleCount;
        curve.getPointAt(t, tmpP);
        curve.getTangentAt(t, tmpT);
        tmpT.y = 0;
        if (tmpT.lengthSq() < 1e-6) tmpT.set(1, 0, 0);
        else tmpT.normalize();
        samples.push({
          t,
          point: new THREE.Vector2(tmpP.x, tmpP.z),
          tangent: new THREE.Vector2(tmpT.x, tmpT.z),
          rightNormal: new THREE.Vector2(-tmpT.z, tmpT.x),
        });
      }

      const seg: RoadSegment = {
        id: `road-${this.nextId++}`,
        districtId,
        curve,
        closed: false,
        width: edge.width,
        sidewalkMargin: edge.sidewalk,
        totalHalfWidth: edge.width * 0.5 + edge.sidewalk,
        samples,
      };
      this.segments.push(seg);
      createdSegments.push(seg);
      edgeToSeg.set(edge.id, seg);

      this.storedPolylines.push({
        id: seg.id,
        districtId,
        points: edge.points.map((p) => p.clone()),
        tier: edge.tier,
        width: edge.width,
        sidewalk: edge.sidewalk,
        hasDash: edge.hasDash,
        closed: false,
        culDeSacStart: fromNode?.kind === 'culdesac',
        culDeSacEnd: toNode?.kind === 'culdesac',
        roundaboutPortStart: fromNode?.kind === 'roundabout_port',
        roundaboutPortEnd: toNode?.kind === 'roundabout_port',
      });
    }

    // Record external junction metadata for 4-way opposite-side alignment
    const incidentMap = new Map<string, { edge: PlanarEdge; isFrom: boolean }[]>();
    for (const n of network.nodes) incidentMap.set(n.id, []);
    for (const e of network.edges) {
      incidentMap.get(e.fromId)?.push({ edge: e, isFrom: true });
      incidentMap.get(e.toId)?.push({ edge: e, isFrom: false });
    }
    for (const node of network.nodes) {
      if (node.kind !== 'external_attach' || !node.externalAttach) continue;
      const att = node.externalAttach;
      const inc = incidentMap.get(node.id) ?? [];
      for (const item of inc) {
        if (!edgeToSeg.has(item.edge.id)) continue;
        const pts = item.edge.points;
        if (pts.length < 2) continue;
        const dir = item.isFrom
          ? pts[1].clone().sub(pts[0])
          : pts[pts.length - 2].clone().sub(pts[pts.length - 1]);
        if (dir.lengthSq() < 1e-6) continue;
        dir.normalize();
        this.externalJunctions.push({
          districtId,
          segmentId: att.segmentId,
          t: att.t,
          side: att.side,
          pos: att.centerPoint.clone(),
          branchDir: dir,
          branchWidth: item.edge.width,
          branchSidewalk: item.edge.sidewalk,
        });
      }
    }

    this.rebuildGlobalMeshes();
    return createdSegments;
  }

  private rebuildGlobalMeshes(): void {
    this.globalRoadGroup.traverse((obj) => {
      if (obj instanceof THREE.Mesh || obj instanceof THREE.Line) {
        obj.geometry.dispose();
      }
    });
    this.globalRoadGroup.clear();

    const network = this.buildGlobalPlanarNetwork();
    this.lastGlobalNetwork = network;

    const { group } = buildPlanarNetworkMeshes(network, this.getMaterials(), 0);
    this.globalRoadGroup.add(group);
    this.rebuildSnapNodesFromNetwork(network);
  }

  private buildGlobalPlanarNetwork(): PlanarRoadNetwork {
    interface GlobalAtomic {
      polyId: string;
      a: THREE.Vector2;
      b: THREE.Vector2;
      tier: RoadTier;
      width: number;
      sidewalk: number;
      hasDash: boolean;
      isStart: boolean;
      isEnd: boolean;
      culDeSacA: boolean;
      culDeSacB: boolean;
      rbPortA: boolean;
      rbPortB: boolean;
    }

    const atomics: GlobalAtomic[] = [];
    for (const poly of this.storedPolylines) {
      const pts = poly.points;
      if (pts.length < 2) continue;
      const segCount = poly.closed ? pts.length : pts.length - 1;
      for (let i = 0; i < segCount; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        if (a.distanceTo(b) < 0.12) continue;
        const isStart = !poly.closed && i === 0;
        const isEnd = !poly.closed && i === segCount - 1;
        atomics.push({
          polyId: poly.id,
          a: a.clone(),
          b: b.clone(),
          tier: poly.tier,
          width: poly.width,
          sidewalk: poly.sidewalk,
          hasDash: poly.hasDash,
          isStart,
          isEnd,
          culDeSacA: Boolean(isStart && poly.culDeSacStart),
          culDeSacB: Boolean(isEnd && poly.culDeSacEnd),
          rbPortA: Boolean(isStart && poly.roundaboutPortStart),
          rbPortB: Boolean(isEnd && poly.roundaboutPortEnd),
        });
      }
    }

    if (atomics.length === 0) {
      return {
        nodes: [],
        edges: [],
        roundabouts: this.roundabouts.map((rb) => ({
          center: rb.center.clone(),
          outerRadius: rb.outerRadius,
          islandRadius: rb.islandRadius,
        })),
      };
    }

    // 1. Snap open endpoints onto nearby segments of other polylines
    const SNAP_TOL = 0.65;
    for (let i = 0; i < atomics.length; i++) {
      const seg = atomics[i];
      for (const endKey of ['a', 'b'] as const) {
        const isOpenEnd = endKey === 'a' ? seg.isStart : seg.isEnd;
        const isRbPort = endKey === 'a' ? seg.rbPortA : seg.rbPortB;
        if (!isOpenEnd || isRbPort) continue;

        const pt = seg[endKey];
        let bestDist = SNAP_TOL;
        let bestPt: THREE.Vector2 | null = null;
        for (let j = 0; j < atomics.length; j++) {
          const other = atomics[j];
          if (other.polyId === seg.polyId) continue;
          const proj = projectPointToSegment2D(pt, other.a, other.b);
          if (proj.dist < bestDist) {
            bestDist = proj.dist;
            if (proj.point.distanceTo(other.a) < 0.45) bestPt = other.a.clone();
            else if (proj.point.distanceTo(other.b) < 0.45) bestPt = other.b.clone();
            else bestPt = proj.point;
          }
        }
        if (bestPt) {
          seg[endKey] = bestPt;
        }
      }
    }

    // 2. Pairwise intersections & collinear/T-point splits across different polylines
    const splitTs: number[][] = atomics.map(() => [0, 1]);
    for (let i = 0; i < atomics.length; i++) {
      for (let j = i + 1; j < atomics.length; j++) {
        if (atomics[i].polyId === atomics[j].polyId) continue;
        const hit = segmentIntersection2D(
          atomics[i].a,
          atomics[i].b,
          atomics[j].a,
          atomics[j].b,
          1e-4,
        );
        if (hit) {
          splitTs[i].push(hit.t);
          splitTs[j].push(hit.u);
        }
      }
    }

    // Ensure any endpoint touching/landing inside another polyline's segment splits that segment
    for (let i = 0; i < atomics.length; i++) {
      const seg = atomics[i];
      for (const pt of [seg.a, seg.b]) {
        for (let j = 0; j < atomics.length; j++) {
          if (atomics[j].polyId === seg.polyId) continue;
          const proj = projectPointToSegment2D(pt, atomics[j].a, atomics[j].b);
          if (proj.t > 0.02 && proj.t < 0.98 && proj.dist < 0.45) {
            splitTs[j].push(proj.t);
          }
        }
      }
    }

    interface GlobalPiece {
      a: THREE.Vector2;
      b: THREE.Vector2;
      tier: RoadTier;
      width: number;
      sidewalk: number;
      hasDash: boolean;
      culDeSacA: boolean;
      culDeSacB: boolean;
      rbPortA: boolean;
      rbPortB: boolean;
    }

    const pieces: GlobalPiece[] = [];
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
        if (p0.distanceTo(p1) < 0.15) continue;
        pieces.push({
          a: p0,
          b: p1,
          tier: seg.tier,
          width: seg.width,
          sidewalk: seg.sidewalk,
          hasDash: seg.hasDash,
          culDeSacA: seg.culDeSacA && t0 < 0.01,
          culDeSacB: seg.culDeSacB && t1 > 0.99,
          rbPortA: seg.rbPortA && t0 < 0.01,
          rbPortB: seg.rbPortB && t1 > 0.99,
        });
      }
    }

    // 3. Priority-ordered vertex welding (roundabout_port > arterial > avenue > local)
    const tierRank = (tier: RoadTier): number =>
      tier === 'arterial' ? 3 : tier === 'avenue' ? 2 : 1;
    pieces.sort((x, y) => tierRank(y.tier) - tierRank(x.tier));

    const WELD_TOL = 0.55;
    const nodes = new Map<string, PlanarNode>();
    const nodeList: PlanarNode[] = [];
    let gNodeId = 1;

    const findOrCreateGlobalNode = (
      pt: THREE.Vector2,
      isCulDeSac: boolean,
      isRbPort: boolean,
    ): PlanarNode => {
      if (isRbPort) {
        for (const n of nodeList) {
          if (n.kind === 'roundabout_port' && n.pos.distanceTo(pt) < 0.45) return n;
        }
        const n: PlanarNode = {
          id: `gn-${gNodeId++}`,
          pos: pt.clone(),
          kind: 'roundabout_port',
          protectedEndpoint: true,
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
        if (isCulDeSac && best.kind === 'internal') best.kind = 'culdesac';
        return best;
      }

      const n: PlanarNode = {
        id: `gn-${gNodeId++}`,
        pos: pt.clone(),
        kind: isCulDeSac ? 'culdesac' : 'internal',
      };
      nodeList.push(n);
      nodes.set(n.id, n);
      return n;
    };

    const edges = new Map<string, PlanarEdge>();
    const pairToEdgeId = new Map<string, string>();
    let gEdgeId = 1;

    for (const pc of pieces) {
      const nA = findOrCreateGlobalNode(pc.a, pc.culDeSacA, pc.rbPortA);
      const nB = findOrCreateGlobalNode(pc.b, pc.culDeSacB, pc.rbPortB);
      if (nA.id === nB.id) continue;
      if (nA.pos.distanceTo(nB.pos) < 0.2) continue;

      const pairKey = nA.id < nB.id ? `${nA.id}|${nB.id}` : `${nB.id}|${nA.id}`;
      const existingId = pairToEdgeId.get(pairKey);
      if (existingId) {
        const ex = edges.get(existingId)!;
        if (tierRank(pc.tier) > tierRank(ex.tier)) {
          ex.tier = pc.tier;
          ex.width = pc.width;
          ex.sidewalk = pc.sidewalk;
          ex.hasDash = pc.hasDash;
        }
        continue;
      }

      const edge: PlanarEdge = {
        id: `ge-${gEdgeId++}`,
        fromId: nA.id,
        toId: nB.id,
        points: [nA.pos.clone(), nB.pos.clone()],
        tier: pc.tier,
        width: pc.width,
        sidewalk: pc.sidewalk,
        hasDash: pc.hasDash,
      };
      edges.set(edge.id, edge);
      pairToEdgeId.set(pairKey, edge.id);
    }

    // 4. Clean up node kinds (promote connected cul-de-sacs/ports to internal junctions)
    const getIncMap = (): Map<string, string[]> => {
      const inc = new Map<string, string[]>();
      for (const id of nodes.keys()) inc.set(id, []);
      for (const e of edges.values()) {
        inc.get(e.fromId)?.push(e.id);
        inc.get(e.toId)?.push(e.id);
      }
      return inc;
    };

    const initialInc = getIncMap();
    for (const [nodeId, edgeIds] of initialInc) {
      if (edgeIds.length === 0) {
        nodes.delete(nodeId);
        continue;
      }
      const n = nodes.get(nodeId);
      if (n && edgeIds.length >= 2 && (n.kind === 'culdesac' || n.kind === 'roundabout_port')) {
        n.kind = 'internal';
      }
    }

    // 5. Merge gentle same-tier degree-2 chains so curves remain silky smooth
    let merged = true;
    while (merged) {
      merged = false;
      const inc = getIncMap();
      for (const [nodeId, edgeIds] of inc) {
        if (edgeIds.length !== 2) continue;
        const node = nodes.get(nodeId);
        if (!node || node.kind !== 'internal') continue;

        const e1 = edges.get(edgeIds[0]);
        const e2 = edges.get(edgeIds[1]);
        if (!e1 || !e2 || e1.id === e2.id) continue;
        if (e1.tier !== e2.tier || Math.abs(e1.width - e2.width) >= 0.05) continue;

        const other1 = e1.fromId === nodeId ? e1.toId : e1.fromId;
        const other2 = e2.fromId === nodeId ? e2.toId : e2.fromId;
        if (other1 === other2) continue;

        const pts1 = e1.fromId === nodeId ? [...e1.points].reverse() : [...e1.points];
        const pts2 = e2.fromId === nodeId ? [...e2.points] : [...e2.points].reverse();
        const d1 = pts1[pts1.length - 1].clone().sub(pts1[pts1.length - 2]).normalize();
        const d2 = pts2[1].clone().sub(pts2[0]).normalize();
        if (d1.dot(d2) < 0.85) continue;

        e1.fromId = other1;
        e1.toId = other2;
        e1.points = [...pts1, ...pts2.slice(1)];
        edges.delete(e2.id);
        nodes.delete(nodeId);
        merged = true;
        break;
      }
    }

    return {
      nodes: Array.from(nodes.values()),
      edges: Array.from(edges.values()),
      roundabouts: this.roundabouts.map((rb) => ({
        center: rb.center.clone(),
        outerRadius: rb.outerRadius,
        islandRadius: rb.islandRadius,
      })),
    };
  }

  private collectOnSegmentsNearPoint(pt: THREE.Vector2, maxDist = 0.65): RoadSnapSegmentRef[] {
    const tmpP = new THREE.Vector3();
    const tmpT = new THREE.Vector3();
    const onSegments: RoadSnapSegmentRef[] = [];

    for (const seg of this.segments) {
      let closestIdx = 0;
      let closestSq = Infinity;
      for (let i = 0; i < seg.samples.length; i++) {
        const dSq = seg.samples[i].point.distanceToSquared(pt);
        if (dSq < closestSq) {
          closestSq = dSq;
          closestIdx = i;
        }
      }
      if (closestSq > 1.8 * 1.8) continue;

      let lo = seg.samples[Math.max(0, closestIdx - 1)].t;
      let hi = seg.samples[Math.min(seg.samples.length - 1, closestIdx + 1)].t;
      for (let iter = 0; iter < 5; iter++) {
        const m1 = lo + (hi - lo) / 3;
        const m2 = hi - (hi - lo) / 3;
        seg.curve.getPointAt(m1, tmpP);
        const d1 = (tmpP.x - pt.x) ** 2 + (tmpP.z - pt.y) ** 2;
        seg.curve.getPointAt(m2, tmpP);
        const d2 = (tmpP.x - pt.x) ** 2 + (tmpP.z - pt.y) ** 2;
        if (d1 < d2) hi = m2;
        else lo = m1;
      }
      const tBest = (lo + hi) * 0.5;
      seg.curve.getPointAt(tBest, tmpP);
      if (Math.hypot(tmpP.x - pt.x, tmpP.z - pt.y) > maxDist) continue;

      seg.curve.getTangentAt(tBest, tmpT);
      tmpT.y = 0;
      if (tmpT.lengthSq() < 1e-6) tmpT.set(1, 0, 0);
      else tmpT.normalize();

      onSegments.push({
        segmentId: seg.id,
        t: tBest,
        tangent: new THREE.Vector2(tmpT.x, tmpT.z),
      });
    }

    return onSegments;
  }

  private rebuildSnapNodesFromNetwork(network: PlanarRoadNetwork): void {
    this.snapNodes.length = 0;

    const degreeMap = new Map<string, number>();
    for (const n of network.nodes) degreeMap.set(n.id, 0);
    for (const e of network.edges) {
      degreeMap.set(e.fromId, (degreeMap.get(e.fromId) ?? 0) + 1);
      degreeMap.set(e.toId, (degreeMap.get(e.toId) ?? 0) + 1);
    }

    for (const node of network.nodes) {
      if (node.kind === 'roundabout_port') continue;
      const deg = degreeMap.get(node.id) ?? 0;
      if (deg === 0) continue;

      const onSegments = this.collectOnSegmentsNearPoint(node.pos, 0.65);
      if (onSegments.length === 0) continue;

      const kind: RoadSnapNode['kind'] =
        deg >= 3 ? 'junction' : deg === 2 ? 'corner' : 'endpoint';
      this.snapNodes.push({
        id: `sn-${this.nextId++}`,
        districtId: null,
        pos: node.pos.clone(),
        kind,
        onSegments,
      });
    }

    // Register roundabout centers as snappable junction nodes
    for (const rb of this.roundabouts) {
      if (this.snapNodes.some((sn) => sn.pos.distanceTo(rb.center) <= 0.65)) continue;
      const onSegments = this.collectOnSegmentsNearPoint(rb.center, 0.65);
      this.snapNodes.push({
        id: `sn-${this.nextId++}`,
        districtId: null,
        pos: rb.center.clone(),
        kind: 'junction',
        onSegments,
      });
    }
  }

  /**
   * Returns the minimum distance from a 2D point to any road centerline (excluding road edge width).
   */
  public getMinDistanceToAnyRoad(pt: THREE.Vector2, excludeDistrictId?: string): number {
    let best = Infinity;
    for (const rb of this.roundabouts) {
      if (excludeDistrictId && rb.districtId === excludeDistrictId) continue;
      best = Math.min(best, Math.max(0, pt.distanceTo(rb.center) - rb.totalRadius));
    }
    for (const seg of this.segments) {
      if (excludeDistrictId && seg.districtId === excludeDistrictId) continue;
      for (let i = 0; i < seg.samples.length - 1; i++) {
        const d = distToSegment2D(pt, seg.samples[i].point, seg.samples[i + 1].point);
        best = Math.min(best, Math.max(0, d - seg.totalHalfWidth));
      }
    }
    return best;
  }

  public getSegmentById(id: string): RoadSegment | undefined {
    return this.segments.find((s) => s.id === id);
  }

  /**
   * Computes the exact point on a road's outer sidewalk edge at parameter t and side (+1 or -1).
   * If that point falls inside a roundabout, pushes it cleanly onto the roundabout outer curb.
   */
  public evaluateRoadEdgePoint(seg: RoadSegment, t: number, side: 1 | -1): {
    centerPoint: THREE.Vector2;
    edgePoint: THREE.Vector2;
    tangent: THREE.Vector2;
    outwardNormal: THREE.Vector2;
  } {
    const clampedT = THREE.MathUtils.clamp(t, 0, 1);
    const p3 = seg.curve.getPointAt(clampedT);
    const t3 = seg.curve.getTangentAt(clampedT);
    t3.y = 0;
    if (t3.lengthSq() < 1e-6) t3.set(1, 0, 0);
    else t3.normalize();

    const centerPoint = new THREE.Vector2(p3.x, p3.z);
    const tangent = new THREE.Vector2(t3.x, t3.z);
    const outwardNormal = new THREE.Vector2(-t3.z * side, t3.x * side);
    const edgePoint = centerPoint.clone().addScaledVector(outwardNormal, seg.totalHalfWidth);

    // Keep road-hugging edge cleanly outside any roundabout curb
    for (const rb of this.roundabouts) {
      const toEdge = edgePoint.clone().sub(rb.center);
      const dist = toEdge.length();
      if (dist < rb.totalRadius) {
        if (dist < 1e-4) {
          edgePoint.copy(rb.center).addScaledVector(outwardNormal, rb.totalRadius);
        } else {
          edgePoint.copy(rb.center).addScaledVector(toEdge.normalize(), rb.totalRadius);
        }
      }
    }

    return { centerPoint, edgePoint, tangent, outwardNormal };
  }

  /**
   * Finds the closest road vertex (junction/corner/endpoint) or road centerline point.
   */
  public findRoadCenterSnap(
    worldPt: THREE.Vector2,
    nodeThreshold = 1.65,
    lineThreshold = 2.6,
  ): RoadCenterSnapHit | null {
    const nodePriority = (kind: RoadSnapNode['kind']): number =>
      kind === 'junction' ? 3 : kind === 'corner' ? 2 : 1;

    let bestNode: RoadSnapNode | null = null;
    let bestNodeDist = nodeThreshold;

    for (const sn of this.snapNodes) {
      const d = worldPt.distanceTo(sn.pos);
      if (d <= nodeThreshold) {
        if (
          !bestNode ||
          d < bestNodeDist - 0.35 ||
          (Math.abs(d - bestNodeDist) <= 0.35 &&
            nodePriority(sn.kind) > nodePriority(bestNode.kind))
        ) {
          bestNode = sn;
          bestNodeDist = d;
        }
      }
    }

    const collectNodeHit = (node: RoadSnapNode, dist: number): RoadCenterSnapHit => {
      const merged = new Map<string, RoadSnapSegmentRef>();
      for (const other of this.snapNodes) {
        if (other.pos.distanceTo(node.pos) <= 0.35) {
          for (const ref of other.onSegments) {
            if (!merged.has(ref.segmentId)) {
              merged.set(ref.segmentId, {
                segmentId: ref.segmentId,
                t: ref.t,
                tangent: ref.tangent.clone(),
              });
            }
          }
        }
      }
      const onSegments = Array.from(merged.values());
      const primary = onSegments[0] ?? node.onSegments[0];
      return {
        segmentId: primary?.segmentId ?? '',
        t: primary?.t ?? 0,
        point: node.pos.clone(),
        tangent: primary ? primary.tangent.clone() : new THREE.Vector2(1, 0),
        isNode: true,
        nodeId: node.id,
        onSegments,
        dist,
      };
    };

    if (bestNode) {
      return collectNodeHit(bestNode, bestNodeDist);
    }

    let bestSeg: RoadSegment | null = null;
    let bestT = 0;
    let bestPt: THREE.Vector2 | null = null;
    let bestTan: THREE.Vector2 | null = null;
    let bestDist = lineThreshold;
    const tmpP = new THREE.Vector3();

    for (const seg of this.segments) {
      let closestIdx = 0;
      let closestSq = Infinity;
      for (let i = 0; i < seg.samples.length; i++) {
        const dSq = seg.samples[i].point.distanceToSquared(worldPt);
        if (dSq < closestSq) {
          closestSq = dSq;
          closestIdx = i;
        }
      }

      let lo = seg.samples[Math.max(0, closestIdx - 1)].t;
      let hi = seg.samples[Math.min(seg.samples.length - 1, closestIdx + 1)].t;
      for (let iter = 0; iter < 6; iter++) {
        const m1 = lo + (hi - lo) / 3;
        const m2 = hi - (hi - lo) / 3;
        seg.curve.getPointAt(m1, tmpP);
        const d1 = (tmpP.x - worldPt.x) ** 2 + (tmpP.z - worldPt.y) ** 2;
        seg.curve.getPointAt(m2, tmpP);
        const d2 = (tmpP.x - worldPt.x) ** 2 + (tmpP.z - worldPt.y) ** 2;
        if (d1 < d2) hi = m2;
        else lo = m1;
      }

      const tBest = (lo + hi) * 0.5;
      const center3 = seg.curve.getPointAt(tBest);
      const tan3 = seg.curve.getTangentAt(tBest);
      tan3.y = 0;
      if (tan3.lengthSq() < 1e-6) tan3.set(1, 0, 0);
      else tan3.normalize();

      const pt = new THREE.Vector2(center3.x, center3.z);
      const d = worldPt.distanceTo(pt);
      if (d <= bestDist) {
        bestDist = d;
        bestSeg = seg;
        bestT = tBest;
        bestPt = pt;
        bestTan = new THREE.Vector2(tan3.x, tan3.z);
      }
    }

    if (!bestSeg || !bestPt || !bestTan) return null;

    // If the centerline point sits right on a road node, snap cleanly to that node
    for (const sn of this.snapNodes) {
      if (sn.pos.distanceTo(bestPt) <= 0.45) {
        return collectNodeHit(sn, worldPt.distanceTo(sn.pos));
      }
    }

    return {
      segmentId: bestSeg.id,
      t: bestT,
      point: bestPt,
      tangent: bestTan,
      isNode: false,
      onSegments: [{ segmentId: bestSeg.id, t: bestT, tangent: bestTan.clone() }],
      dist: bestDist,
    };
  }

  /**
   * Samples a smooth polyline directly along a road segment's centerline between tStart and tEnd.
   */
  public sampleRoadCenterArc(
    segmentId: string,
    tStart: number,
    tEnd: number,
    stepMeters = 1.3,
  ): THREE.Vector2[] {
    const seg = this.getSegmentById(segmentId);
    if (!seg) return [];

    const totalLen = seg.curve.getLength();
    const arcLen = Math.abs(tEnd - tStart) * totalLen;
    const steps = Math.max(2, Math.ceil(arcLen / stepMeters));
    const pts: THREE.Vector2[] = [];
    const tmpP = new THREE.Vector3();

    for (let i = 0; i <= steps; i++) {
      const t = THREE.MathUtils.lerp(tStart, tEnd, i / steps);
      seg.curve.getPointAt(THREE.MathUtils.clamp(t, 0, 1), tmpP);
      pts.push(new THREE.Vector2(tmpP.x, tmpP.z));
    }
    return pts;
  }

  /**
   * Finds an external junction on the opposite side of `segmentId` near `t` for 4-way alignment.
   */
  public findOppositeJunction(
    segmentId: string,
    t: number,
    side: 1 | -1,
    maxWorldDist = 2.4,
  ): ExternalJunctionRecord | null {
    const seg = this.getSegmentById(segmentId);
    if (!seg) return null;
    const p3 = seg.curve.getPointAt(THREE.MathUtils.clamp(t, 0, 1));
    const targetPt = new THREE.Vector2(p3.x, p3.z);

    let best: ExternalJunctionRecord | null = null;
    let bestD = maxWorldDist;
    for (const rec of this.externalJunctions) {
      if (rec.segmentId !== segmentId || rec.side !== -side) continue;
      const d = rec.pos.distanceTo(targetPt);
      if (d < bestD) {
        bestD = d;
        best = rec;
      }
    }
    return best;
  }

  /**
   * Returns true if segment [a, b] crosses any road centerline in its strict interior
   * (ignoring endpoints sitting cleanly on road centerlines).
   */
  public segmentCrossesRoadCenterline(a: THREE.Vector2, b: THREE.Vector2): boolean {
    const len = a.distanceTo(b);
    if (len < 0.25) return false;

    for (const seg of this.segments) {
      for (let i = 0; i < seg.samples.length - 1; i++) {
        const hit = segmentIntersection2D(
          a,
          b,
          seg.samples[i].point,
          seg.samples[i + 1].point,
          1e-3,
        );
        if (hit && hit.point.distanceTo(a) > 0.45 && hit.point.distanceTo(b) > 0.45) {
          return true;
        }
      }
    }

    if (len > 2.0) {
      const probe = new THREE.Vector2();
      for (const u of [0.25, 0.5, 0.75]) {
        probe.lerpVectors(a, b, u);
        for (const seg of this.segments) {
          for (let i = 0; i < seg.samples.length - 1; i++) {
            if (distToSegment2D(probe, seg.samples[i].point, seg.samples[i + 1].point) < 0.35) {
              return true;
            }
          }
        }
      }
    }

    return false;
  }

  /**
   * Finds the closest snappable road sidewalk edge within snapThreshold meters.
   * Optional `canSnapPoint` filters out inaccessible road edges (e.g. inside an existing district).
   */
  public findRoadEdgeSnap(
    worldPt: THREE.Vector2,
    snapThreshold = 3.2,
    canSnapPoint?: (edgePoint: THREE.Vector2, seg: RoadSegment) => boolean,
  ): RoadSnapHit | null {
    let bestHit: RoadSnapHit | null = null;
    let bestDist = Infinity;

    for (const seg of this.segments) {
      let closestIdx = 0;
      let closestSq = Infinity;
      for (let i = 0; i < seg.samples.length; i++) {
        const dSq = seg.samples[i].point.distanceToSquared(worldPt);
        if (dSq < closestSq) {
          closestSq = dSq;
          closestIdx = i;
        }
      }

      // Refine t in neighborhood of closestIdx via 6-step ternary search
      const tLow = seg.samples[Math.max(0, closestIdx - 1)].t;
      const tHigh = seg.samples[Math.min(seg.samples.length - 1, closestIdx + 1)].t;
      let lo = tLow;
      let hi = tHigh;
      const tmpP = new THREE.Vector3();

      for (let iter = 0; iter < 6; iter++) {
        const m1 = lo + (hi - lo) / 3;
        const m2 = hi - (hi - lo) / 3;
        seg.curve.getPointAt(m1, tmpP);
        const d1 = (tmpP.x - worldPt.x) ** 2 + (tmpP.z - worldPt.y) ** 2;
        seg.curve.getPointAt(m2, tmpP);
        const d2 = (tmpP.x - worldPt.x) ** 2 + (tmpP.z - worldPt.y) ** 2;
        if (d1 < d2) hi = m2;
        else lo = m1;
      }

      const tBest = (lo + hi) * 0.5;
      const sampleCenter = seg.curve.getPointAt(tBest);
      const sampleTan = seg.curve.getTangentAt(tBest);
      sampleTan.y = 0;
      sampleTan.normalize();
      const rightNormal = new THREE.Vector2(-sampleTan.z, sampleTan.x);

      const rel = new THREE.Vector2(worldPt.x - sampleCenter.x, worldPt.y - sampleCenter.z);
      const signedDist = rel.dot(rightNormal);
      const preferredSide: 1 | -1 = signedDist >= 0 ? 1 : -1;
      const sidesToTry: (1 | -1)[] = canSnapPoint
        ? [preferredSide, (preferredSide * -1) as 1 | -1]
        : [preferredSide];

      for (const side of sidesToTry) {
        const evaluated = this.evaluateRoadEdgePoint(seg, tBest, side);
        if (canSnapPoint && !canSnapPoint(evaluated.edgePoint, seg)) continue;

        const distToEdge = worldPt.distanceTo(evaluated.edgePoint);
        const distToCenter = worldPt.distanceTo(evaluated.centerPoint);

        // Snap only when cursor is actually within threshold of the finite road segment or edge
        const withinSnap =
          distToEdge <= snapThreshold || distToCenter <= seg.totalHalfWidth + snapThreshold;
        if (withinSnap && distToEdge < bestDist) {
          bestDist = distToEdge;
          bestHit = {
            segmentId: seg.id,
            t: tBest,
            side,
            centerPoint: evaluated.centerPoint,
            edgePoint: evaluated.edgePoint,
            tangent: evaluated.tangent,
            outwardNormal: evaluated.outwardNormal,
            distToEdge,
          };
        }
        break;
      }
    }

    return bestHit;
  }

  /**
   * Samples a smooth road-hugging polyline along a road's outer sidewalk edge between tStart and tEnd.
   */
  public sampleRoadEdgeArc(
    segmentId: string,
    tStart: number,
    tEnd: number,
    side: 1 | -1,
    stepMeters = 1.4,
  ): THREE.Vector2[] {
    const seg = this.getSegmentById(segmentId);
    if (!seg) return [];

    const totalLen = seg.curve.getLength();
    const arcLen = Math.abs(tEnd - tStart) * totalLen;
    const steps = Math.max(2, Math.ceil(arcLen / stepMeters));
    const pts: THREE.Vector2[] = [];

    for (let i = 0; i <= steps; i++) {
      const t = THREE.MathUtils.lerp(tStart, tEnd, i / steps);
      pts.push(this.evaluateRoadEdgePoint(seg, t, side).edgePoint);
    }
    return pts;
  }

  /**
   * Returns true if a point lies strictly inside any road asphalt/sidewalk corridor or roundabout.
   */
  public isPointInsideRoadCorridor(pt: THREE.Vector2, clearanceMargin = -0.15): boolean {
    for (const rb of this.roundabouts) {
      if (pt.distanceTo(rb.center) < rb.totalRadius + clearanceMargin) {
        return true;
      }
    }
    for (const seg of this.segments) {
      const limit = seg.totalHalfWidth + clearanceMargin;
      for (let i = 0; i < seg.samples.length - 1; i++) {
        const d = distToSegment2D(pt, seg.samples[i].point, seg.samples[i + 1].point);
        if (d < limit) return true;
      }
    }
    return false;
  }

  /**
   * Returns true if a straight segment [a, b] crosses any road centerline or enters a road corridor
   * (sampled along its interior, ignoring exact endpoints that may sit cleanly on the sidewalk edge).
   */
  public segmentCrossesRoad(a: THREE.Vector2, b: THREE.Vector2): boolean {
    const len = a.distanceTo(b);
    if (len < 0.2) return false;

    // 1. Check direct intersection with any road centerline polyline
    for (const seg of this.segments) {
      for (let i = 0; i < seg.samples.length - 1; i++) {
        if (segmentsProperlyIntersect(a, b, seg.samples[i].point, seg.samples[i + 1].point, 1e-3)) {
          return true;
        }
      }
    }

    // 2. Sample interior points to ensure the chord doesn't slice into a curved road or roundabout
    const checks = Math.max(3, Math.ceil(len / 1.1));
    const probe = new THREE.Vector2();
    for (let i = 1; i < checks; i++) {
      const u = i / checks;
      probe.lerpVectors(a, b, u);
      if (this.isPointInsideRoadCorridor(probe, -0.25)) {
        return true;
      }
    }
    return false;
  }

  public removeDistrict(districtId: string): void {
    for (let i = this.storedPolylines.length - 1; i >= 0; i--) {
      if (this.storedPolylines[i].districtId === districtId) {
        this.storedPolylines.splice(i, 1);
      }
    }
    for (let i = this.segments.length - 1; i >= 0; i--) {
      if (this.segments[i].districtId === districtId) {
        this.segments.splice(i, 1);
      }
    }
    for (let i = this.roundabouts.length - 1; i >= 0; i--) {
      if (this.roundabouts[i].districtId === districtId) {
        this.roundabouts.splice(i, 1);
      }
    }
    for (let i = this.externalJunctions.length - 1; i >= 0; i--) {
      if (this.externalJunctions[i].districtId === districtId) {
        this.externalJunctions.splice(i, 1);
      }
    }
    this.rebuildGlobalMeshes();
  }

  /**
   * Builds a lightweight flat ribbon mesh for live road previewing (without mutating RoadGraph).
   */
  public createPreviewRibbon(
    points: THREE.Vector3[],
    width: number,
    y: number,
    material: THREE.Material,
  ): THREE.Mesh | null {
    const clean = this.sanitizePoints(points, false, 0.45);
    if (clean.length < 2) return null;
    const ctrlPts =
      clean.length === 2
        ? [clean[0].clone(), clean[0].clone().lerp(clean[1], 0.5), clean[1].clone()]
        : clean;
    const curve = new THREE.CatmullRomCurve3(ctrlPts, false, 'centripetal', 0.5);
    const totalLen = curve.getLength();
    if (totalLen < 0.6) return null;
    const divisions = Math.max(10, Math.min(80, Math.ceil(totalLen * 2.2)));
    return this.buildRibbonMesh(curve, width, y, divisions, material, 2.4);
  }

  private buildRibbonMesh(
    curve: THREE.CatmullRomCurve3,
    width: number,
    y: number,
    segments: number,
    material: THREE.Material,
    dashRepeatLength: number,
  ): THREE.Mesh {
    const positions: number[] = [];
    const normals: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];

    const totalLen = curve.getLength();
    const halfW = width * 0.5;
    const p = new THREE.Vector3();
    const t = new THREE.Vector3();
    const n = new THREE.Vector3();

    for (let i = 0; i <= segments; i++) {
      const u = i / segments;
      curve.getPointAt(u, p);
      curve.getTangentAt(u, t);
      t.y = 0;
      if (t.lengthSq() < 1e-6) t.set(1, 0, 0);
      else t.normalize();
      n.set(-t.z, 0, t.x);

      positions.push(
        p.x - n.x * halfW,
        y,
        p.z - n.z * halfW,
        p.x + n.x * halfW,
        y,
        p.z + n.z * halfW,
      );
      normals.push(0, 1, 0, 0, 1, 0);

      const vCoord = (u * totalLen) / dashRepeatLength;
      uvs.push(0, vCoord, 1, vCoord);

      if (i < segments) {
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

    const mesh = new THREE.Mesh(geo, material);
    mesh.receiveShadow = true;
    return mesh;
  }
}
