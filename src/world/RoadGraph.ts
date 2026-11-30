import * as THREE from 'three';
import { distToSegment2D, segmentsProperlyIntersect } from './GeometryUtils';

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

export class RoadGraph {
  public readonly root = new THREE.Group();
  public readonly segments: RoadSegment[] = [];
  public readonly roundabouts: RoundaboutSpec[] = [];

  private readonly districtGroups = new Map<string, THREE.Group>();
  private readonly baseGroup = new THREE.Group();

  private readonly asphaltMat: THREE.MeshStandardMaterial;
  private readonly solidAsphaltMat: THREE.MeshStandardMaterial;
  private readonly thinAsphaltMat: THREE.MeshStandardMaterial;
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
    this.thinAsphaltMat = new THREE.MeshStandardMaterial({
      color: 0x626670,
      roughness: 0.93,
      metalness: 0.01,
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

    const roadMat = noDash ? this.thinAsphaltMat : this.asphaltMat;
    const capRoadMat = noDash ? this.thinAsphaltMat : this.solidAsphaltMat;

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

  /**
   * Builds a clean flared T-junction asphalt fillet + sidewalk apron + white crosswalk dashes
   * where a side street branches perpendicularly out of an existing road.
   * Returns the exact world point where the side street's dashed ribbon should begin.
   */
  public addTJunctionApron(params: {
    districtId: string;
    roadCenterPt: THREE.Vector2;
    tangent: THREE.Vector2;
    inwardNormal: THREE.Vector2;
    parentWidth: number;
    parentSidewalk: number;
    branchWidth: number;
    branchSidewalk: number;
  }): THREE.Vector2 {
    const {
      districtId,
      roadCenterPt,
      tangent,
      inwardNormal,
      parentWidth,
      parentSidewalk,
      branchWidth,
      branchSidewalk,
    } = params;

    const targetGroup = this.getTargetGroup(districtId);
    const parentHalfW = parentWidth * 0.5;
    const parentTotalHalf = parentHalfW + parentSidewalk;
    const branchHalfW = branchWidth * 0.5;
    const branchTotalHalf = branchHalfW + branchSidewalk;
    const filletR = 0.65;

    const vBase = 0.22; // Stops just clear of parent road's dashed centerline
    const vParentEdge = parentHalfW;
    const vBranchStart = parentTotalHalf + filletR;

    // Helper to map local (u along tangent, v along inwardNormal) -> world XZ
    const toWorld = (u: number, v: number): [number, number] => [
      roadCenterPt.x + tangent.x * u + inwardNormal.x * v,
      roadCenterPt.y + tangent.y * u + inwardNormal.y * v,
    ];

    // Build flared flat polygon mesh from local (u, v) ring
    const buildApronMesh = (
      uvRing: [number, number][],
      y: number,
      material: THREE.Material,
    ): THREE.Mesh => {
      const shape = new THREE.Shape();
      const [x0, z0] = toWorld(uvRing[0][0], uvRing[0][1]);
      shape.moveTo(x0, -z0);
      for (let i = 1; i < uvRing.length; i++) {
        const [x, z] = toWorld(uvRing[i][0], uvRing[i][1]);
        shape.lineTo(x, -z);
      }
      shape.closePath();
      const geo = new THREE.ShapeGeometry(shape);
      geo.rotateX(-Math.PI / 2);
      const mesh = new THREE.Mesh(geo, material);
      mesh.position.y = y;
      mesh.receiveShadow = true;
      return mesh;
    };

    // 1. Concave curved street-corner fillets on left & right curb corners
    const arcSteps = 6;
    const asphaltRing: [number, number][] = [
      [-(branchHalfW + filletR), vBase],
      [branchHalfW + filletR, vBase],
    ];
    // Right concave fillet from (branchHalfW + filletR, vParentEdge) -> (branchHalfW, vBranchStart)
    for (let i = 0; i <= arcSteps; i++) {
      const ang = (i / arcSteps) * (Math.PI * 0.5);
      const u = branchHalfW + filletR * (1 - Math.sin(ang));
      const v = vParentEdge + (vBranchStart - vParentEdge) * (1 - Math.cos(ang));
      asphaltRing.push([u, v]);
    }
    // Left concave fillet from (-branchHalfW, vBranchStart) -> (-(branchHalfW + filletR), vParentEdge)
    for (let i = arcSteps; i >= 0; i--) {
      const ang = (i / arcSteps) * (Math.PI * 0.5);
      const u = -(branchHalfW + filletR * (1 - Math.sin(ang)));
      const v = vParentEdge + (vBranchStart - vParentEdge) * (1 - Math.cos(ang));
      asphaltRing.push([u, v]);
    }

    // 2. Concave flared sidewalk backing underneath the apron
    const swRing: [number, number][] = [
      [-(branchTotalHalf + filletR), vParentEdge],
      [branchTotalHalf + filletR, vParentEdge],
    ];
    for (let i = 0; i <= arcSteps; i++) {
      const ang = (i / arcSteps) * (Math.PI * 0.5);
      const u = branchTotalHalf + filletR * (1 - Math.sin(ang));
      const v = vParentEdge + (vBranchStart - vParentEdge) * (1 - Math.cos(ang));
      swRing.push([u, v]);
    }
    for (let i = arcSteps; i >= 0; i--) {
      const ang = (i / arcSteps) * (Math.PI * 0.5);
      const u = -(branchTotalHalf + filletR * (1 - Math.sin(ang)));
      const v = vParentEdge + (vBranchStart - vParentEdge) * (1 - Math.cos(ang));
      swRing.push([u, v]);
    }

    targetGroup.add(
      buildApronMesh(swRing, 0.064, this.sidewalkMat),
      buildApronMesh(asphaltRing, 0.104, this.solidAsphaltMat),
    );

    // 3. Subtle white dashed crosswalk / entrance markings at the side street mouth
    const dashCount = 3;
    const dashW = 0.24;
    const dashLen = 0.32;
    const dashV = parentTotalHalf + 0.18;
    const usableW = branchWidth * 0.72;
    const yaw = -Math.atan2(tangent.y, tangent.x);

    for (let i = 0; i < dashCount; i++) {
      const u = ((i + 0.5) / dashCount - 0.5) * usableW;
      const [wx, wz] = toWorld(u, dashV);
      const dashGeo = new THREE.PlaneGeometry(dashW, dashLen);
      dashGeo.rotateX(-Math.PI / 2);
      const dash = new THREE.Mesh(dashGeo, this.dashRingMat);
      dash.position.set(wx, 0.108, wz);
      dash.rotation.y = yaw;
      targetGroup.add(dash);
    }

    // Return exact start point for the branch street ribbon (slight 0.06m overlap for seamlessness)
    const [startX, startZ] = toWorld(0, vBranchStart - 0.06);
    return new THREE.Vector2(startX, startZ);
  }

  /**
   * Adds a charming rounded cul-de-sac turnaround bulb at the end of a residential access road.
   */
  public addCulDeSacBulb(
    center: THREE.Vector2,
    asphaltRadius: number,
    sidewalkMargin: number,
    districtId: string,
  ): void {
    const targetGroup = this.getTargetGroup(districtId);

    const swGeo = new THREE.CircleGeometry(asphaltRadius + sidewalkMargin, 22);
    swGeo.rotateX(-Math.PI / 2);
    const sw = new THREE.Mesh(swGeo, this.sidewalkMat);
    sw.position.set(center.x, 0.062, center.y);
    sw.receiveShadow = true;

    const asphaltGeo = new THREE.CircleGeometry(asphaltRadius, 22);
    asphaltGeo.rotateX(-Math.PI / 2);
    const asphalt = new THREE.Mesh(asphaltGeo, this.solidAsphaltMat);
    asphalt.position.set(center.x, 0.098, center.y);
    asphalt.receiveShadow = true;

    targetGroup.add(sw, asphalt);
  }

  /**
   * Places a clean solid-asphalt intersection patch where two internal roads cross or T-meet,
   * masking overlapped center dashes for crisp architectural intersections.
   */
  public addIntersectionPatch(
    center: THREE.Vector2,
    roadWidth: number,
    yawRadians: number,
    districtId: string,
  ): void {
    const targetGroup = this.getTargetGroup(districtId);
    const patchSize = roadWidth + 0.36;

    const swGeo = new THREE.PlaneGeometry(patchSize + 0.85, patchSize + 0.85);
    swGeo.rotateX(-Math.PI / 2);
    const sw = new THREE.Mesh(swGeo, this.sidewalkMat);
    sw.position.set(center.x, 0.063, center.y);
    sw.rotation.y = yawRadians;
    sw.receiveShadow = true;

    const patchGeo = new THREE.PlaneGeometry(patchSize, patchSize);
    patchGeo.rotateX(-Math.PI / 2);
    const patch = new THREE.Mesh(patchGeo, this.solidAsphaltMat);
    patch.position.set(center.x, 0.109, center.y);
    patch.rotation.y = yawRadians;
    patch.receiveShadow = true;

    targetGroup.add(sw, patch);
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
