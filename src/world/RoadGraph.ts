import * as THREE from 'three';
import {
  distToSegment2D,
  segmentIntersection2D,
  segmentsProperlyIntersect,
} from './GeometryUtils';
import {
  buildPlanarNetworkMeshes,
  PlanarRoadNetwork,
  RoadMeshMaterials,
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

export class RoadGraph {
  public readonly root = new THREE.Group();
  public readonly segments: RoadSegment[] = [];
  public readonly roundabouts: RoundaboutSpec[] = [];
  public readonly snapNodes: RoadSnapNode[] = [];
  public readonly externalJunctions: ExternalJunctionRecord[] = [];

  private readonly districtGroups = new Map<string, THREE.Group>();
  private readonly baseGroup = new THREE.Group();

  private readonly asphaltMat: THREE.MeshStandardMaterial;
  private readonly solidAsphaltMat: THREE.MeshStandardMaterial;
  private readonly sidewalkMat: THREE.MeshStandardMaterial;
  private readonly grassMat: THREE.MeshStandardMaterial;
  private readonly dashRingMat: THREE.MeshStandardMaterial;

  private nextId = 1;
  private layerOffsetIndex = 0;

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

    this.root.add(this.baseGroup);
  }

  private getTargetGroup(districtId: string | null): THREE.Group {
    if (!districtId) return this.baseGroup;
    let group = this.districtGroups.get(districtId);
    if (!group) {
      group = new THREE.Group();
      this.districtGroups.set(districtId, group);
      this.root.add(group);
    }
    return group;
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
    const dashRepeat = options.dashRepeat ?? 2.4;
    const capStart = options.capStart ?? true;
    const capEnd = options.capEnd ?? true;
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

    const divisions = Math.max(16, Math.min(140, Math.ceil(totalLen * 2.5)));
    const targetGroup = this.getTargetGroup(options.districtId);

    this.layerOffsetIndex = (this.layerOffsetIndex + 1) % 30;
    const microY = this.layerOffsetIndex * 0.0004;
    const sidewalkY = 0.06 + microY * 0.5;
    const asphaltY = 0.095 + microY;

    const roadMat = noDash ? this.solidAsphaltMat : this.asphaltMat;
    const capRoadMat = this.solidAsphaltMat;

    const sidewalkMesh = this.buildRibbonMesh(
      curve,
      totalHalfWidth * 2,
      sidewalkY,
      divisions,
      this.sidewalkMat,
      dashRepeat,
    );
    const asphaltMesh = this.buildRibbonMesh(
      curve,
      width,
      asphaltY,
      divisions,
      roadMat,
      dashRepeat,
    );

    targetGroup.add(sidewalkMesh, asphaltMesh);

    if (!closed) {
      const ends: THREE.Vector3[] = [];
      if (capStart) ends.push(ctrlPts[0]);
      if (capEnd) ends.push(ctrlPts[ctrlPts.length - 1]);
      for (const endPt of ends) {
        const swCapGeo = new THREE.CircleGeometry(totalHalfWidth, 18);
        swCapGeo.rotateX(-Math.PI / 2);
        const swCap = new THREE.Mesh(swCapGeo, this.sidewalkMat);
        swCap.position.set(endPt.x, sidewalkY - 0.001, endPt.z);
        swCap.receiveShadow = true;

        const roadCapGeo = new THREE.CircleGeometry(width * 0.5, 18);
        roadCapGeo.rotateX(-Math.PI / 2);
        const roadCap = new THREE.Mesh(roadCapGeo, capRoadMat);
        roadCap.position.set(endPt.x, asphaltY - 0.001, endPt.z);
        roadCap.receiveShadow = true;

        targetGroup.add(swCap, roadCap);
      }
    }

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

    if (!closed && samples.length >= 2) {
      const s0 = samples[0];
      const s1 = samples[samples.length - 1];
      this.snapNodes.push(
        {
          id: `sn-${this.nextId++}`,
          districtId: options.districtId,
          pos: s0.point.clone(),
          kind: 'endpoint',
          onSegments: [{ segmentId: seg.id, t: 0, tangent: s0.tangent.clone() }],
        },
        {
          id: `sn-${this.nextId++}`,
          districtId: options.districtId,
          pos: s1.point.clone(),
          kind: 'endpoint',
          onSegments: [{ segmentId: seg.id, t: 1, tangent: s1.tangent.clone() }],
        },
      );
    }

    return seg;
  }

  public addRoundabout(
    center: THREE.Vector2,
    outerRadius: number,
    islandRadius: number,
    districtId: string | null,
  ): void {
    const targetGroup = this.getTargetGroup(districtId);
    const totalRadius = outerRadius + 0.5;

    const swRing = new THREE.Mesh(
      new THREE.CylinderGeometry(totalRadius, totalRadius, 0.06, 32),
      this.sidewalkMat,
    );
    swRing.position.set(center.x, 0.032, center.y);
    swRing.receiveShadow = true;

    const asphaltDisc = new THREE.Mesh(
      new THREE.CylinderGeometry(outerRadius, outerRadius, 0.105, 32),
      this.solidAsphaltMat,
    );
    asphaltDisc.position.set(center.x, 0.056, center.y);
    asphaltDisc.receiveShadow = true;

    const midR = (outerRadius + islandRadius) * 0.52;
    const dashRing = new THREE.Mesh(
      new THREE.RingGeometry(midR - 0.06, midR + 0.06, 32),
      this.dashRingMat,
    );
    dashRing.rotation.x = -Math.PI / 2;
    dashRing.position.set(center.x, 0.114, center.y);

    const islandCurb = new THREE.Mesh(
      new THREE.CylinderGeometry(islandRadius, islandRadius + 0.08, 0.22, 24),
      this.sidewalkMat,
    );
    islandCurb.position.set(center.x, 0.11, center.y);
    islandCurb.castShadow = true;
    islandCurb.receiveShadow = true;

    const islandGrass = new THREE.Mesh(
      new THREE.CylinderGeometry(islandRadius * 0.84, islandRadius * 0.86, 0.24, 24),
      this.grassMat,
    );
    islandGrass.position.set(center.x, 0.12, center.y);
    islandGrass.receiveShadow = true;

    targetGroup.add(swRing, asphaltDisc, dashRing, islandCurb, islandGrass);
    this.roundabouts.push({
      districtId,
      center: center.clone(),
      outerRadius,
      islandRadius,
      totalRadius,
    });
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

  /**
   * Commits a planar road network (nodes, edges, roundabouts) into the 3D scene
   * and registers its drivable/snappable segments and roundabouts in the graph.
   */
  public commitPlanarNetwork(districtId: string, network: PlanarRoadNetwork): RoadSegment[] {
    const targetGroup = this.getTargetGroup(districtId);
    const { group, nextLayerIndex } = buildPlanarNetworkMeshes(
      network,
      this.getMaterials(),
      this.layerOffsetIndex,
    );
    this.layerOffsetIndex = nextLayerIndex;
    targetGroup.add(group);

    for (const rb of network.roundabouts) {
      this.roundabouts.push({
        districtId,
        center: rb.center.clone(),
        outerRadius: rb.outerRadius,
        islandRadius: rb.islandRadius,
        totalRadius: rb.outerRadius + 0.5,
      });
    }

    const createdSegments: RoadSegment[] = [];
    const edgeToSeg = new Map<string, RoadSegment>();
    const tmpP = new THREE.Vector3();
    const tmpT = new THREE.Vector3();

    for (const edge of network.edges) {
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
    }

    // Register snap nodes and external junction records for centerline/node snapping
    const incidentMap = new Map<string, { edge: (typeof network.edges)[number]; isFrom: boolean }[]>();
    for (const n of network.nodes) incidentMap.set(n.id, []);
    for (const e of network.edges) {
      incidentMap.get(e.fromId)?.push({ edge: e, isFrom: true });
      incidentMap.get(e.toId)?.push({ edge: e, isFrom: false });
    }

    for (const node of network.nodes) {
      const inc = incidentMap.get(node.id) ?? [];
      if (inc.length === 0) continue;

      const onSegments: RoadSnapSegmentRef[] = [];
      for (const item of inc) {
        const seg = edgeToSeg.get(item.edge.id);
        if (!seg) continue;
        const sample = item.isFrom ? seg.samples[0] : seg.samples[seg.samples.length - 1];
        onSegments.push({
          segmentId: seg.id,
          t: item.isFrom ? 0 : 1,
          tangent: sample.tangent.clone(),
        });
      }

      if (node.kind === 'external_attach' && node.externalAttach) {
        const att = node.externalAttach;
        onSegments.push({
          segmentId: att.segmentId,
          t: att.t,
          tangent: att.tangent.clone(),
        });
        this.snapNodes.push({
          id: `sn-${this.nextId++}`,
          districtId,
          pos: node.pos.clone(),
          kind: 'junction',
          onSegments,
        });

        for (const item of inc) {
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
      } else if (node.kind === 'internal' && inc.length >= 2) {
        this.snapNodes.push({
          id: `sn-${this.nextId++}`,
          districtId,
          pos: node.pos.clone(),
          kind: inc.length >= 3 ? 'junction' : 'corner',
          onSegments,
        });
      } else if (node.kind === 'culdesac') {
        this.snapNodes.push({
          id: `sn-${this.nextId++}`,
          districtId,
          pos: node.pos.clone(),
          kind: 'endpoint',
          onSegments,
        });
      }
    }

    return createdSegments;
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
        segmentId: primary.segmentId,
        t: primary.t,
        point: node.pos.clone(),
        tangent: primary.tangent.clone(),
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
    const group = this.districtGroups.get(districtId);
    if (group) {
      group.traverse((obj) => {
        if (obj instanceof THREE.Mesh) {
          obj.geometry.dispose();
        }
      });
      this.root.remove(group);
      this.districtGroups.delete(districtId);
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
    for (let i = this.snapNodes.length - 1; i >= 0; i--) {
      if (this.snapNodes[i].districtId === districtId) {
        this.snapNodes.splice(i, 1);
      }
    }
    for (let i = this.externalJunctions.length - 1; i >= 0; i--) {
      if (this.externalJunctions[i].districtId === districtId) {
        this.externalJunctions.splice(i, 1);
      }
    }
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
