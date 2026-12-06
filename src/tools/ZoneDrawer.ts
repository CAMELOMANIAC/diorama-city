import * as THREE from 'three';
import {
  isPointStrictlyInsidePolygon,
  pointInPolygon,
  polygonSignedArea,
  polygonsOverlap,
  polylineSelfIntersects,
  projectPointToSegment2D,
} from '../world/GeometryUtils';
import { RoadCenterSnapHit, RoadGraph } from '../world/RoadGraph';

export type DrawToolMode = 'camera' | 'polygon';

export interface DistrictSnapHit {
  districtIndex: number;
  point: THREE.Vector2;
  edgeIndex: number;
  edgeT: number;
  tangent: THREE.Vector2;
  isVertex: boolean;
  distToEdge: number;
}

export interface DraftVertex {
  point: THREE.Vector2;
  roadSnap: RoadCenterSnapHit | null;
  districtSnap: DistrictSnapHit | null;
}

export interface SharedRoadEdge {
  segmentId: string;
  tStart: number;
  tEnd: number;
  side: 1 | -1;
  points: THREE.Vector2[];
}

export interface DistrictDraftResult {
  boundary: THREE.Vector2[];
  sharedRoadEdges: SharedRoadEdge[];
}

export interface ZoneDrawerCallbacks {
  getExistingDistrictPolygons: () => THREE.Vector2[][];
  onZoneComplete: (result: DistrictDraftResult) => void;
  onStatusHint?: (hint: string, tone?: 'normal' | 'snap' | 'error') => void;
}

export class ZoneDrawer {
  public readonly previewRoot = new THREE.Group();

  private mode: DrawToolMode = 'camera';
  private paused = false;
  private readonly camera: THREE.Camera;
  private readonly domElement: HTMLElement;
  private readonly roadGraph: RoadGraph;
  private readonly callbacks: ZoneDrawerCallbacks;

  private readonly raycaster = new THREE.Raycaster();
  private readonly groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  private readonly pointerNDC = new THREE.Vector2();
  private readonly hitPoint = new THREE.Vector3();

  private vertices: DraftVertex[] = [];
  private hoverVertex: DraftVertex | null = null;
  private hoverCanClose = false;
  private hoverInvalidReason: string | null = null;

  // Visual preview objects
  private draftGroup = new THREE.Group();
  private cursorRing: THREE.Mesh;
  private cursorTangentBar: THREE.Mesh;
  private closeRing: THREE.Mesh;

  private readonly freeEdgeMat = new THREE.LineBasicMaterial({ color: 0xd97736 });
  private readonly snapEdgeMat = new THREE.LineBasicMaterial({ color: 0x2574d9 });
  private readonly districtEdgeMat = new THREE.LineBasicMaterial({ color: 0x1f9d74 });
  private readonly invalidEdgeMat = new THREE.LineBasicMaterial({ color: 0xdc4444 });
  private readonly validFillMat = new THREE.MeshBasicMaterial({
    color: 0x4b93e6,
    transparent: true,
    opacity: 0.2,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  private readonly invalidFillMat = new THREE.MeshBasicMaterial({
    color: 0xdc4444,
    transparent: true,
    opacity: 0.22,
    side: THREE.DoubleSide,
    depthWrite: false,
  });

  private readonly vertexGeo = new THREE.CylinderGeometry(0.28, 0.28, 0.16, 16);
  private readonly freeVertexMat = new THREE.MeshBasicMaterial({ color: 0xd97736 });
  private readonly snapVertexMat = new THREE.MeshBasicMaterial({ color: 0x2574d9 });
  private readonly nodeVertexMat = new THREE.MeshBasicMaterial({ color: 0xf59e0b });
  private readonly districtVertexMat = new THREE.MeshBasicMaterial({ color: 0x1f9d74 });
  private readonly startVertexMat = new THREE.MeshBasicMaterial({ color: 0x2f9e62 });

  constructor(
    camera: THREE.Camera,
    domElement: HTMLElement,
    roadGraph: RoadGraph,
    callbacks: ZoneDrawerCallbacks,
  ) {
    this.camera = camera;
    this.domElement = domElement;
    this.roadGraph = roadGraph;
    this.callbacks = callbacks;

    this.previewRoot.add(this.draftGroup);

    // Live cursor snap indicator
    const ringGeo = new THREE.RingGeometry(0.42, 0.62, 24);
    ringGeo.rotateX(-Math.PI / 2);
    this.cursorRing = new THREE.Mesh(
      ringGeo,
      new THREE.MeshBasicMaterial({
        color: 0x2574d9,
        side: THREE.DoubleSide,
        depthWrite: false,
      }),
    );
    this.cursorRing.position.y = 0.2;
    this.cursorRing.visible = false;

    // Road tangent guide bar (shown only when snapped to a road edge)
    const barGeo = new THREE.BoxGeometry(2.4, 0.05, 0.14);
    this.cursorTangentBar = new THREE.Mesh(
      barGeo,
      new THREE.MeshBasicMaterial({ color: 0x2574d9 }),
    );
    this.cursorTangentBar.position.y = 0.21;
    this.cursorTangentBar.visible = false;

    // Close-polygon ring highlight over first vertex
    const closeGeo = new THREE.RingGeometry(0.65, 0.9, 24);
    closeGeo.rotateX(-Math.PI / 2);
    this.closeRing = new THREE.Mesh(
      closeGeo,
      new THREE.MeshBasicMaterial({
        color: 0x2f9e62,
        side: THREE.DoubleSide,
        depthWrite: false,
      }),
    );
    this.closeRing.position.y = 0.22;
    this.closeRing.visible = false;

    this.previewRoot.add(this.cursorRing, this.cursorTangentBar, this.closeRing);

    this.domElement.addEventListener('pointerdown', this.onPointerDown);
    this.domElement.addEventListener('pointermove', this.onPointerMove);
    this.domElement.addEventListener('dblclick', this.onDoubleClick);
    window.addEventListener('keydown', this.onKeyDown);
  }

  public setMode(mode: DrawToolMode): void {
    this.cancelDraft();
    this.mode = mode;

    if (mode === 'polygon') {
      this.domElement.style.cursor = 'crosshair';
      this.callbacks.onStatusHint?.(
        '도로 교차점(꼭짓점)과 중심선에 자동 스냅됩니다 · 클릭으로 꼭짓점 추가 · 시작점 클릭/Enter 확정',
        'normal',
      );
    } else {
      this.domElement.style.cursor = 'grab';
      this.cursorRing.visible = false;
      this.cursorTangentBar.visible = false;
      this.closeRing.visible = false;
      this.callbacks.onStatusHint?.('');
    }
  }

  public setPaused(paused: boolean): void {
    this.paused = paused;
    if (paused) {
      this.cursorRing.visible = false;
      this.cursorTangentBar.visible = false;
      this.closeRing.visible = false;
      this.domElement.style.cursor = 'grab';
    } else if (this.mode === 'polygon') {
      this.domElement.style.cursor = 'crosshair';
    }
  }

  public cancelDraft(): void {
    this.vertices = [];
    this.hoverVertex = null;
    this.hoverCanClose = false;
    this.hoverInvalidReason = null;
    this.closeRing.visible = false;
    this.clearDraftVisuals();
  }

  private raycastGround(clientX: number, clientY: number): THREE.Vector2 | null {
    const rect = this.domElement.getBoundingClientRect();
    this.pointerNDC.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.pointerNDC.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointerNDC, this.camera);
    const hit = this.raycaster.ray.intersectPlane(this.groundPlane, this.hitPoint);
    if (!hit) return null;
    return new THREE.Vector2(
      THREE.MathUtils.clamp(this.hitPoint.x, -42, 42),
      THREE.MathUtils.clamp(this.hitPoint.z, -42, 42),
    );
  }

  private isInsideAnyDistrict(pt: THREE.Vector2, existingPolys: THREE.Vector2[][], eps = 0.08): boolean {
    for (const poly of existingPolys) {
      if (isPointStrictlyInsidePolygon(pt, poly, eps)) return true;
    }
    return false;
  }

  /**
   * Finds the closest vertex or boundary edge on any existing district polygon.
   */
  private findDistrictBoundarySnap(
    worldPt: THREE.Vector2,
    existingPolys: THREE.Vector2[][],
    vertexThreshold = 1.25,
    edgeThreshold = 2.2,
  ): DistrictSnapHit | null {
    let bestVertex: DistrictSnapHit | null = null;
    let bestEdge: DistrictSnapHit | null = null;

    for (let dIdx = 0; dIdx < existingPolys.length; dIdx++) {
      const poly = existingPolys[dIdx];
      if (poly.length < 3) continue;

      for (let i = 0; i < poly.length; i++) {
        const a = poly[i];
        const b = poly[(i + 1) % poly.length];
        const edgeVec = b.clone().sub(a);
        const edgeLen = edgeVec.length();
        if (edgeLen < 1e-4) continue;
        const tangent = edgeVec.divideScalar(edgeLen);

        const dVert = worldPt.distanceTo(a);
        if (dVert <= vertexThreshold && (!bestVertex || dVert < bestVertex.distToEdge)) {
          bestVertex = {
            districtIndex: dIdx,
            point: a.clone(),
            edgeIndex: i,
            edgeT: 0,
            tangent,
            isVertex: true,
            distToEdge: dVert,
          };
        }

        const proj = projectPointToSegment2D(worldPt, a, b);
        if (proj.dist <= edgeThreshold && (!bestEdge || proj.dist < bestEdge.distToEdge)) {
          bestEdge = {
            districtIndex: dIdx,
            point: proj.point,
            edgeIndex: i,
            edgeT: proj.t,
            tangent,
            isVertex: false,
            distToEdge: proj.dist,
          };
        }
      }
    }

    return bestVertex ?? bestEdge;
  }

  /**
   * Traces the shorter perimeter path along an existing district polygon between two boundary snaps.
   */
  private traceDistrictBoundaryPath(
    poly: THREE.Vector2[],
    snapA: DistrictSnapHit,
    snapB: DistrictSnapHit,
  ): THREE.Vector2[] {
    const n = poly.length;
    if (n < 3) return [snapA.point.clone(), snapB.point.clone()];

    // Compute cumulative perimeter distances for each vertex
    const cumLen: number[] = [0];
    for (let i = 0; i < n; i++) {
      const len = poly[i].distanceTo(poly[(i + 1) % n]);
      cumLen.push(cumLen[i] + len);
    }
    const totalPerim = cumLen[n];
    if (totalPerim < 1e-4) return [snapA.point.clone(), snapB.point.clone()];

    const edgeLenA = poly[snapA.edgeIndex].distanceTo(poly[(snapA.edgeIndex + 1) % n]);
    const edgeLenB = poly[snapB.edgeIndex].distanceTo(poly[(snapB.edgeIndex + 1) % n]);
    const sA = cumLen[snapA.edgeIndex] + edgeLenA * snapA.edgeT;
    const sB = cumLen[snapB.edgeIndex] + edgeLenB * snapB.edgeT;

    const fwdDist = (sB - sA + totalPerim) % totalPerim;
    const bwdDist = (sA - sB + totalPerim) % totalPerim;

    if (Math.min(fwdDist, bwdDist) < 0.05) {
      return [snapA.point.clone(), snapB.point.clone()];
    }

    const pts: THREE.Vector2[] = [snapA.point.clone()];
    const pushIfFar = (p: THREE.Vector2): void => {
      if (pts[pts.length - 1].distanceTo(p) > 0.05) {
        pts.push(p.clone());
      }
    };

    if (fwdDist <= bwdDist) {
      // Walk forward from snapA to snapB
      let idx = snapA.edgeIndex;
      if (idx !== snapB.edgeIndex || snapB.edgeT < snapA.edgeT) {
        let safety = 0;
        while (safety++ < n + 1) {
          const nextVertexIdx = (idx + 1) % n;
          pushIfFar(poly[nextVertexIdx]);
          idx = nextVertexIdx;
          if (idx === snapB.edgeIndex) break;
        }
      }
    } else {
      // Walk backward from snapA to snapB
      let idx = snapA.edgeIndex;
      if (idx !== snapB.edgeIndex || snapB.edgeT > snapA.edgeT) {
        let safety = 0;
        while (safety++ < n + 1) {
          pushIfFar(poly[idx]);
          idx = (idx - 1 + n) % n;
          if (idx === snapB.edgeIndex) break;
        }
      }
    }

    pushIfFar(snapB.point);
    return pts.length >= 2 ? pts : [snapA.point.clone(), snapB.point.clone()];
  }

  /**
   * Resolves raw ground cursor position into a snapped DraftVertex
   * (road junction/endpoint node -> road centerline -> district boundary -> free ground).
   */
  private resolveVertex(rawPt: THREE.Vector2): DraftVertex {
    const existingPolys = this.callbacks.getExistingDistrictPolygons();

    const roadSnap = this.roadGraph.findRoadCenterSnap(rawPt, 1.65, 2.6);
    const districtSnap = this.findDistrictBoundarySnap(rawPt, existingPolys, 1.25, 2.0);

    // 1. Highest priority: exact road junction / corner / endpoint vertex
    if (roadSnap?.isNode) {
      const snappedPt = roadSnap.point.clone();
      const coDistrictSnap = this.findDistrictBoundarySnap(snappedPt, existingPolys, 0.45, 0.45);
      return {
        point: snappedPt,
        roadSnap,
        districtSnap: coDistrictSnap,
      };
    }

    // 2. Exact existing district vertex
    if (districtSnap?.isVertex) {
      const snappedPt = districtSnap.point.clone();
      const coRoadSnap = this.roadGraph.findRoadCenterSnap(snappedPt, 0.45, 0.45);
      return {
        point: snappedPt,
        roadSnap: coRoadSnap,
        districtSnap,
      };
    }

    // 3. Road centerline vs district boundary edge
    if (roadSnap && districtSnap) {
      if (roadSnap.dist <= districtSnap.distToEdge + 0.3) {
        const snappedPt = roadSnap.point.clone();
        const coDistrictSnap = this.findDistrictBoundarySnap(snappedPt, existingPolys, 0.45, 0.35);
        return {
          point: snappedPt,
          roadSnap,
          districtSnap: coDistrictSnap,
        };
      } else {
        const snappedPt = districtSnap.point.clone();
        const coRoadSnap = this.roadGraph.findRoadCenterSnap(snappedPt, 0.35, 0.35);
        return {
          point: snappedPt,
          roadSnap: coRoadSnap,
          districtSnap,
        };
      }
    }

    if (roadSnap) {
      return { point: roadSnap.point.clone(), roadSnap, districtSnap: null };
    }

    if (districtSnap) {
      return { point: districtSnap.point.clone(), roadSnap: null, districtSnap };
    }

    return { point: rawPt.clone(), roadSnap: null, districtSnap: null };
  }

  /**
   * Builds the polyline between two adjacent vertices.
   * Hugs road centerlines when both share a road segment,
   * or hugs an existing district boundary when both lie on the same district.
   */
  private buildEdgePath(a: DraftVertex, b: DraftVertex): {
    points: THREE.Vector2[];
    isRoadHugging: boolean;
    isDistrictHugging: boolean;
    sharedMeta?: SharedRoadEdge;
  } {
    if (a.roadSnap && b.roadSnap) {
      let bestSegId: string | null = null;
      let bestTA = 0;
      let bestTB = 0;
      let bestScore = -Infinity;

      for (const refA of a.roadSnap.onSegments) {
        for (const refB of b.roadSnap.onSegments) {
          if (refA.segmentId !== refB.segmentId) continue;
          if (Math.abs(refA.t - refB.t) <= 1e-4) continue;
          const seg = this.roadGraph.getSegmentById(refA.segmentId);
          if (!seg) continue;
          const score = (seg.districtId === null ? 1000 : 0) + seg.curve.getLength();
          if (score > bestScore) {
            bestScore = score;
            bestSegId = refA.segmentId;
            bestTA = refA.t;
            bestTB = refB.t;
          }
        }
      }

      if (bestSegId) {
        const arc = this.roadGraph.sampleRoadCenterArc(bestSegId, bestTA, bestTB, 1.3);
        if (arc.length >= 2) {
          return {
            points: arc,
            isRoadHugging: true,
            isDistrictHugging: false,
            sharedMeta: {
              segmentId: bestSegId,
              tStart: bestTA,
              tEnd: bestTB,
              side: 1, // resolved accurately on polygon close
              points: arc,
            },
          };
        }
      }
    }

    if (
      a.districtSnap &&
      b.districtSnap &&
      a.districtSnap.districtIndex === b.districtSnap.districtIndex
    ) {
      const existingPolys = this.callbacks.getExistingDistrictPolygons();
      const poly = existingPolys[a.districtSnap.districtIndex];
      if (poly) {
        const path = this.traceDistrictBoundaryPath(poly, a.districtSnap, b.districtSnap);
        if (path.length >= 2) {
          return {
            points: path,
            isRoadHugging: false,
            isDistrictHugging: true,
          };
        }
      }
    }

    return {
      points: [a.point.clone(), b.point.clone()],
      isRoadHugging: false,
      isDistrictHugging: false,
    };
  }

  /**
   * Expands a vertex list into its full high-resolution polygon boundary (with curved road & district edges).
   */
  private expandBoundary(verts: DraftVertex[], closed: boolean): {
    boundary: THREE.Vector2[];
    edgeSegments: {
      points: THREE.Vector2[];
      isRoadHugging: boolean;
      isDistrictHugging: boolean;
    }[];
    sharedRoadEdges: SharedRoadEdge[];
  } {
    const boundary: THREE.Vector2[] = [];
    const edgeSegments: {
      points: THREE.Vector2[];
      isRoadHugging: boolean;
      isDistrictHugging: boolean;
    }[] = [];
    const sharedRoadEdges: SharedRoadEdge[] = [];

    const count = closed ? verts.length : verts.length - 1;
    for (let i = 0; i < count; i++) {
      const a = verts[i];
      const b = verts[(i + 1) % verts.length];
      const edge = this.buildEdgePath(a, b);
      edgeSegments.push({
        points: edge.points,
        isRoadHugging: edge.isRoadHugging,
        isDistrictHugging: edge.isDistrictHugging,
      });
      if (edge.sharedMeta) {
        sharedRoadEdges.push(edge.sharedMeta);
      }

      for (let k = 0; k < edge.points.length - 1; k++) {
        const pt = edge.points[k];
        if (boundary.length === 0 || boundary[boundary.length - 1].distanceTo(pt) > 0.05) {
          boundary.push(pt.clone());
        }
      }
    }

    if (!closed && verts.length > 0) {
      boundary.push(verts[verts.length - 1].point.clone());
    }

    // Resolve true inward side (+1 or -1) for each shared road centerline edge
    if (closed && boundary.length >= 3) {
      const tmpP = new THREE.Vector3();
      const tmpT = new THREE.Vector3();
      for (const shared of sharedRoadEdges) {
        const seg = this.roadGraph.getSegmentById(shared.segmentId);
        if (!seg) continue;
        const midT = THREE.MathUtils.clamp((shared.tStart + shared.tEnd) * 0.5, 0, 1);
        seg.curve.getPointAt(midT, tmpP);
        seg.curve.getTangentAt(midT, tmpT);
        tmpT.y = 0;
        if (tmpT.lengthSq() < 1e-6) continue;
        tmpT.normalize();
        const rightNormal = new THREE.Vector2(-tmpT.z, tmpT.x);
        const center2D = new THREE.Vector2(tmpP.x, tmpP.z);
        const probePlus = center2D.clone().addScaledVector(rightNormal, 0.65);
        if (pointInPolygon(probePlus, boundary)) {
          shared.side = 1;
        } else {
          const probeMinus = center2D.clone().addScaledVector(rightNormal, -0.65);
          shared.side = pointInPolygon(probeMinus, boundary) ? -1 : 1;
        }
      }
    }

    return { boundary, edgeSegments, sharedRoadEdges };
  }

  /**
   * Validates either a new candidate vertex or closing the polygon.
   */
  private validateCandidate(candidate: DraftVertex, closing: boolean): string | null {
    const existingPolys = this.callbacks.getExistingDistrictPolygons();

    // 1. Check candidate point isn't strictly inside an existing district (boundary points are allowed!)
    if (!closing && this.isInsideAnyDistrict(candidate.point, existingPolys, 0.2)) {
      return '다른 구역 내부에는 찍을 수 없습니다';
    }

    if (this.vertices.length === 0) return null;

    // 2. Check the new incoming edge doesn't cross any existing road centerline
    const prev = this.vertices[this.vertices.length - 1];
    const target = closing ? this.vertices[0] : candidate;
    const edge = this.buildEdgePath(prev, target);

    if (
      !edge.isRoadHugging &&
      !edge.isDistrictHugging &&
      this.roadGraph.segmentCrossesRoadCenterline(prev.point, target.point)
    ) {
      return '기존 도로를 가로지를 수 없습니다 (도로 중심선이나 교차점에 맞춰 그려주세요)';
    }

    // 3. Check polyline / closed polygon self-intersection & district overlap
    const testVerts = closing ? [...this.vertices] : [...this.vertices, candidate];
    const { boundary } = this.expandBoundary(testVerts, closing);

    if (polylineSelfIntersects(boundary, closing)) {
      return '구역 경계가 서로 교차합니다';
    }

    if (closing) {
      if (Math.abs(polygonSignedArea(boundary)) < 24) {
        return '구역 면적이 너무 작습니다 (더 넓게 그려주세요)';
      }
      for (const poly of existingPolys) {
        if (polygonsOverlap(boundary, poly)) {
          return '기존 구역과 겹칩니다';
        }
      }
      // Also ensure interior doesn't swallow a road segment
      for (const seg of this.roadGraph.segments) {
        for (let i = 0; i < seg.samples.length; i += 2) {
          if (isPointStrictlyInsidePolygon(seg.samples[i].point, boundary, 0.48)) {
            return '기존 도로를 구역 안에 포함할 수 없습니다';
          }
        }
      }
    }

    return null;
  }

  private onPointerMove = (e: PointerEvent): void => {
    if (this.mode !== 'polygon' || this.paused) return;
    const rawPt = this.raycastGround(e.clientX, e.clientY);
    if (!rawPt) return;

    const resolved = this.resolveVertex(rawPt);
    this.hoverVertex = resolved;

    // Check close-to-start snap
    this.hoverCanClose =
      this.vertices.length >= 3 && rawPt.distanceTo(this.vertices[0].point) < 1.9;

    if (this.hoverCanClose) {
      this.hoverVertex = this.vertices[0];
      this.hoverInvalidReason = this.validateCandidate(this.vertices[0], true);
      this.closeRing.position.set(this.vertices[0].point.x, 0.22, this.vertices[0].point.y);
      this.closeRing.visible = true;
      this.cursorRing.visible = false;
      this.cursorTangentBar.visible = false;
    } else {
      this.closeRing.visible = false;
      this.hoverInvalidReason = this.validateCandidate(resolved, false);

      // Update cursor indicator
      this.cursorRing.position.set(resolved.point.x, 0.2, resolved.point.y);
      this.cursorRing.scale.setScalar(1.0);
      this.cursorRing.visible = true;
      const ringMat = this.cursorRing.material as THREE.MeshBasicMaterial;
      const barMat = this.cursorTangentBar.material as THREE.MeshBasicMaterial;

      if (this.hoverInvalidReason) {
        ringMat.color.setHex(0xdc4444);
        this.cursorTangentBar.visible = false;
      } else if (resolved.roadSnap?.isNode) {
        ringMat.color.setHex(0xf59e0b);
        this.cursorRing.scale.setScalar(1.28);
        this.cursorTangentBar.visible = false;
      } else if (resolved.roadSnap) {
        ringMat.color.setHex(0x2574d9);
        barMat.color.setHex(0x2574d9);
        this.cursorTangentBar.position.set(resolved.point.x, 0.21, resolved.point.y);
        this.cursorTangentBar.rotation.y = -Math.atan2(
          resolved.roadSnap.tangent.y,
          resolved.roadSnap.tangent.x,
        );
        this.cursorTangentBar.visible = true;
      } else if (resolved.districtSnap) {
        ringMat.color.setHex(0x1f9d74);
        barMat.color.setHex(0x1f9d74);
        this.cursorTangentBar.position.set(resolved.point.x, 0.21, resolved.point.y);
        this.cursorTangentBar.rotation.y = -Math.atan2(
          resolved.districtSnap.tangent.y,
          resolved.districtSnap.tangent.x,
        );
        this.cursorTangentBar.visible = !resolved.districtSnap.isVertex;
      } else {
        ringMat.color.setHex(0xd97736);
        this.cursorTangentBar.visible = false;
      }
    }

    // Update live hint message
    if (this.hoverInvalidReason) {
      this.callbacks.onStatusHint?.(this.hoverInvalidReason, 'error');
    } else if (this.hoverCanClose) {
      this.callbacks.onStatusHint?.('클릭하여 구역 확정하기', 'snap');
    } else if (resolved.roadSnap) {
      const prev = this.vertices[this.vertices.length - 1];
      const willHug = Boolean(
        prev?.roadSnap &&
          prev.roadSnap.onSegments.some((sa) =>
            resolved.roadSnap!.onSegments.some(
              (sb) => sa.segmentId === sb.segmentId && Math.abs(sa.t - sb.t) > 1e-4,
            ),
          ),
      );
      this.callbacks.onStatusHint?.(
        willHug
          ? '도로 중심선을 따라 경계가 자동 연결됩니다 · 클릭하여 확정'
          : resolved.roadSnap.isNode
            ? '도로 교차점(꼭짓점)에 스냅됨 · 건너편 구역을 이으면 4거리 교차로가 됩니다'
            : '도로 중심선에 스냅됨 · 같은 도로의 다른 지점을 클릭하면 중심선을 따라갑니다',
        'snap',
      );
    } else if (resolved.districtSnap) {
      const prev = this.vertices[this.vertices.length - 1];
      const willHugDistrict =
        prev?.districtSnap &&
        prev.districtSnap.districtIndex === resolved.districtSnap.districtIndex;
      this.callbacks.onStatusHint?.(
        willHugDistrict
          ? '기존 구역 경계를 따라 빈틈없이 자동 연결됩니다 · 클릭하여 확정'
          : resolved.districtSnap.isVertex
            ? '기존 구역 꼭짓점에 스냅됨 · 인접 구역을 빈틈없이 이어 그릴 수 있습니다'
            : '기존 구역 경계에 스냅됨 · 같은 구역의 다른 지점을 클릭하면 경계를 따라갑니다',
        'snap',
      );
    } else {
      this.callbacks.onStatusHint?.(
        this.vertices.length === 0
          ? '도로 교차점·중심선이나 기존 구역 경계에 커서를 대면 자동 스냅됩니다 · 클릭으로 시작'
          : `꼭짓점 ${this.vertices.length}개 · 계속 클릭하거나 시작점 클릭/Enter로 확정 (Backspace 되돌리기)`,
        'normal',
      );
    }

    this.rebuildDraftVisuals();
  };

  private onPointerDown = (e: PointerEvent): void => {
    if (this.mode !== 'polygon' || this.paused || e.button !== 0) return;
    const rawPt = this.raycastGround(e.clientX, e.clientY);
    if (!rawPt) return;

    // Close polygon if clicking first vertex
    if (this.vertices.length >= 3 && rawPt.distanceTo(this.vertices[0].point) < 1.9) {
      this.tryFinalize();
      return;
    }

    const candidate = this.resolveVertex(rawPt);
    if (
      this.vertices.length > 0 &&
      candidate.point.distanceTo(this.vertices[this.vertices.length - 1].point) < 0.9
    ) {
      return;
    }

    const err = this.validateCandidate(candidate, false);
    if (err) {
      this.callbacks.onStatusHint?.(err, 'error');
      return;
    }

    this.vertices.push(candidate);
    this.rebuildDraftVisuals();
  };

  private onDoubleClick = (): void => {
    if (this.mode === 'polygon' && !this.paused && this.vertices.length >= 3) {
      this.tryFinalize();
    }
  };

  private onKeyDown = (e: KeyboardEvent): void => {
    if (this.mode !== 'polygon' || this.paused) return;
    if (e.key === 'Escape') {
      this.cancelDraft();
      this.callbacks.onStatusHint?.('구역 그리기가 취소되었습니다', 'normal');
    } else if (e.key === 'Enter' && this.vertices.length >= 3) {
      this.tryFinalize();
    } else if (e.key === 'Backspace' && this.vertices.length > 0) {
      this.vertices.pop();
      this.rebuildDraftVisuals();
    }
  };

  private tryFinalize(): void {
    if (this.vertices.length < 3) return;
    const err = this.validateCandidate(this.vertices[0], true);
    if (err) {
      this.callbacks.onStatusHint?.(err, 'error');
      return;
    }

    const { boundary, sharedRoadEdges } = this.expandBoundary(this.vertices, true);
    this.cancelDraft();
    this.callbacks.onZoneComplete({ boundary, sharedRoadEdges });
  }

  private rebuildDraftVisuals(): void {
    this.clearDraftVisuals();
    if (this.vertices.length === 0) return;

    // 1. Placed vertex pins
    this.vertices.forEach((v, idx) => {
      const mat =
        idx === 0
          ? this.startVertexMat
          : v.roadSnap?.isNode
            ? this.nodeVertexMat
            : v.roadSnap
              ? this.snapVertexMat
              : v.districtSnap
                ? this.districtVertexMat
                : this.freeVertexMat;
      const pin = new THREE.Mesh(this.vertexGeo, mat);
      pin.position.set(v.point.x, 0.16, v.point.y);
      this.draftGroup.add(pin);
    });

    // 2. Confirmed edges so far
    if (this.vertices.length >= 2) {
      const { edgeSegments } = this.expandBoundary(this.vertices, false);
      for (const seg of edgeSegments) {
        const edgeMat = seg.isRoadHugging
          ? this.snapEdgeMat
          : seg.isDistrictHugging
            ? this.districtEdgeMat
            : this.freeEdgeMat;
        this.addEdgeLine(seg.points, edgeMat);
      }
    }

    // 3. Live rubber-band edge to hover cursor
    if (this.hoverVertex) {
      const prev = this.vertices[this.vertices.length - 1];
      const liveEdge = this.buildEdgePath(prev, this.hoverVertex);
      const liveMat = this.hoverInvalidReason
        ? this.invalidEdgeMat
        : liveEdge.isRoadHugging
          ? this.snapEdgeMat
          : liveEdge.isDistrictHugging
            ? this.districtEdgeMat
            : this.freeEdgeMat;
      this.addEdgeLine(liveEdge.points, liveMat);

      // Preview closing edge when >= 2 vertices already placed and not hovering start
      if (this.vertices.length >= 2 && !this.hoverCanClose) {
        const closeEdge = this.buildEdgePath(this.hoverVertex, this.vertices[0]);
        const closeMat = closeEdge.isRoadHugging
          ? this.snapEdgeMat
          : closeEdge.isDistrictHugging
            ? this.districtEdgeMat
            : this.freeEdgeMat;
        this.addEdgeLine(closeEdge.points, closeMat, 0.45);
      }
    }

    // 4. Translucent polygon fill preview
    const previewVerts =
      this.hoverVertex && !this.hoverCanClose
        ? [...this.vertices, this.hoverVertex]
        : [...this.vertices];
    if (previewVerts.length >= 3) {
      const { boundary } = this.expandBoundary(previewVerts, true);
      if (boundary.length >= 3) {
        const shape = new THREE.Shape();
        shape.moveTo(boundary[0].x, -boundary[0].y);
        for (let i = 1; i < boundary.length; i++) {
          shape.lineTo(boundary[i].x, -boundary[i].y);
        }
        shape.closePath();

        const fillGeo = new THREE.ShapeGeometry(shape);
        fillGeo.rotateX(-Math.PI / 2);
        const fillMesh = new THREE.Mesh(
          fillGeo,
          this.hoverInvalidReason ? this.invalidFillMat : this.validFillMat,
        );
        fillMesh.position.y = 0.13;
        this.draftGroup.add(fillMesh);
      }
    }
  }

  private addEdgeLine(
    pts2D: THREE.Vector2[],
    material: THREE.LineBasicMaterial,
    opacity = 1,
  ): void {
    const pts3D = pts2D.map((p) => new THREE.Vector3(p.x, 0.2, p.y));
    const geo = new THREE.BufferGeometry().setFromPoints(pts3D);
    const mat =
      opacity < 1
        ? new THREE.LineBasicMaterial({ color: material.color, transparent: true, opacity })
        : material;
    const line = new THREE.Line(geo, mat);
    this.draftGroup.add(line);
  }

  private clearDraftVisuals(): void {
    while (this.draftGroup.children.length > 0) {
      const child = this.draftGroup.children[0];
      if (child instanceof THREE.Line || child instanceof THREE.Mesh) {
        if (child.geometry !== this.vertexGeo) {
          child.geometry.dispose();
        }
      }
      this.draftGroup.remove(child);
    }
  }

  public dispose(): void {
    this.cancelDraft();
    this.domElement.removeEventListener('pointerdown', this.onPointerDown);
    this.domElement.removeEventListener('pointermove', this.onPointerMove);
    this.domElement.removeEventListener('dblclick', this.onDoubleClick);
    window.removeEventListener('keydown', this.onKeyDown);
  }
}
