import * as THREE from 'three';
import {
  pointInPolygon,
  polygonSignedArea,
  polygonsOverlap,
  polylineSelfIntersects,
} from '../world/GeometryUtils';
import { RoadGraph, RoadSnapHit } from '../world/RoadGraph';

export type DrawToolMode = 'camera' | 'polygon';

export interface DraftVertex {
  point: THREE.Vector2;
  roadSnap: RoadSnapHit | null;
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
        '기존 도로 가장자리에 커서를 대면 자동 스냅됩니다 · 클릭으로 꼭짓점 추가 · 시작점 클릭/Enter 확정',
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

  /**
   * Resolves raw ground cursor position into a snapped DraftVertex (road edge or free ground).
   */
  private resolveVertex(rawPt: THREE.Vector2): DraftVertex {
    const roadSnap = this.roadGraph.findRoadEdgeSnap(rawPt, 3.0);
    if (roadSnap) {
      return { point: roadSnap.edgePoint.clone(), roadSnap };
    }
    return { point: rawPt.clone(), roadSnap: null };
  }

  /**
   * Builds the polyline between two adjacent vertices.
   * If both lie on the same road segment & same side, automatically hugs the road curve!
   */
  private buildEdgePath(a: DraftVertex, b: DraftVertex): {
    points: THREE.Vector2[];
    isRoadHugging: boolean;
    sharedMeta?: SharedRoadEdge;
  } {
    if (
      a.roadSnap &&
      b.roadSnap &&
      a.roadSnap.segmentId === b.roadSnap.segmentId &&
      a.roadSnap.side === b.roadSnap.side
    ) {
      const arc = this.roadGraph.sampleRoadEdgeArc(
        a.roadSnap.segmentId,
        a.roadSnap.t,
        b.roadSnap.t,
        a.roadSnap.side,
        1.3,
      );
      if (arc.length >= 2) {
        return {
          points: arc,
          isRoadHugging: true,
          sharedMeta: {
            segmentId: a.roadSnap.segmentId,
            tStart: a.roadSnap.t,
            tEnd: b.roadSnap.t,
            side: a.roadSnap.side,
            points: arc,
          },
        };
      }
    }
    return {
      points: [a.point.clone(), b.point.clone()],
      isRoadHugging: false,
    };
  }

  /**
   * Expands a vertex list into its full high-resolution polygon boundary (with curved road edges).
   */
  private expandBoundary(verts: DraftVertex[], closed: boolean): {
    boundary: THREE.Vector2[];
    edgeSegments: { points: THREE.Vector2[]; isRoadHugging: boolean }[];
    sharedRoadEdges: SharedRoadEdge[];
  } {
    const boundary: THREE.Vector2[] = [];
    const edgeSegments: { points: THREE.Vector2[]; isRoadHugging: boolean }[] = [];
    const sharedRoadEdges: SharedRoadEdge[] = [];

    const count = closed ? verts.length : verts.length - 1;
    for (let i = 0; i < count; i++) {
      const a = verts[i];
      const b = verts[(i + 1) % verts.length];
      const edge = this.buildEdgePath(a, b);
      edgeSegments.push({ points: edge.points, isRoadHugging: edge.isRoadHugging });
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
    return { boundary, edgeSegments, sharedRoadEdges };
  }

  /**
   * Validates either a new candidate vertex or closing the polygon.
   */
  private validateCandidate(candidate: DraftVertex, closing: boolean): string | null {
    const existingPolys = this.callbacks.getExistingDistrictPolygons();

    // 1. Check candidate point isn't strictly inside an existing district
    if (!closing) {
      for (const poly of existingPolys) {
        if (pointInPolygon(candidate.point, poly)) {
          return '다른 구역 내부에는 찍을 수 없습니다';
        }
      }
    }

    if (this.vertices.length === 0) return null;

    // 2. Check the new incoming edge doesn't cross any existing road
    const prev = this.vertices[this.vertices.length - 1];
    const target = closing ? this.vertices[0] : candidate;
    const edge = this.buildEdgePath(prev, target);

    if (!edge.isRoadHugging && this.roadGraph.segmentCrossesRoad(prev.point, target.point)) {
      return '기존 도로를 가로지를 수 없습니다 (도로 한쪽 편에 맞춰 그려주세요)';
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
          if (pointInPolygon(seg.samples[i].point, boundary)) {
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
      this.cursorRing.visible = true;
      const ringMat = this.cursorRing.material as THREE.MeshBasicMaterial;

      if (this.hoverInvalidReason) {
        ringMat.color.setHex(0xdc4444);
        this.cursorTangentBar.visible = false;
      } else if (resolved.roadSnap) {
        ringMat.color.setHex(0x2574d9);
        this.cursorTangentBar.position.set(resolved.point.x, 0.21, resolved.point.y);
        this.cursorTangentBar.rotation.y = -Math.atan2(
          resolved.roadSnap.tangent.y,
          resolved.roadSnap.tangent.x,
        );
        this.cursorTangentBar.visible = true;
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
      const willHug =
        prev?.roadSnap &&
        prev.roadSnap.segmentId === resolved.roadSnap.segmentId &&
        prev.roadSnap.side === resolved.roadSnap.side;
      this.callbacks.onStatusHint?.(
        willHug
          ? '도로 곡선을 따라 경계가 자동 연결됩니다 · 클릭하여 확정'
          : '기존 도로 가장자리에 스냅됨 · 같은 도로의 다른 지점을 클릭하면 곡선을 따라갑니다',
        'snap',
      );
    } else {
      this.callbacks.onStatusHint?.(
        this.vertices.length === 0
          ? '기존 도로 가장자리에 커서를 대면 자동 스냅됩니다 · 클릭으로 시작'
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
          : v.roadSnap
            ? this.snapVertexMat
            : this.freeVertexMat;
      const pin = new THREE.Mesh(this.vertexGeo, mat);
      pin.position.set(v.point.x, 0.16, v.point.y);
      this.draftGroup.add(pin);
    });

    // 2. Confirmed edges so far
    if (this.vertices.length >= 2) {
      const { edgeSegments } = this.expandBoundary(this.vertices, false);
      for (const seg of edgeSegments) {
        this.addEdgeLine(seg.points, seg.isRoadHugging ? this.snapEdgeMat : this.freeEdgeMat);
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
          : this.freeEdgeMat;
      this.addEdgeLine(liveEdge.points, liveMat);

      // Preview closing edge when >= 2 vertices already placed and not hovering start
      if (this.vertices.length >= 2 && !this.hoverCanClose) {
        const closeEdge = this.buildEdgePath(this.hoverVertex, this.vertices[0]);
        this.addEdgeLine(
          closeEdge.points,
          closeEdge.isRoadHugging ? this.snapEdgeMat : this.freeEdgeMat,
          0.45,
        );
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
