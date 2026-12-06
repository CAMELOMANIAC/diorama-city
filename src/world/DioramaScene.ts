import * as THREE from 'three';
import { RoadGraph, RoadSegment } from './RoadGraph';
import { DistrictDraftResult, SharedRoadEdge } from '../tools/ZoneDrawer';
import {
  buildDistrictPlanPreview,
  commitDistrictRoadPlan,
  DistrictRoadBuildResult,
  DistrictRoadOptions,
  DistrictRoadPlan,
  planDistrictRoads,
} from './DistrictRoadGenerator';

interface VehicleAgent {
  districtId: string | null;
  group: THREE.Group;
  segment: RoadSegment;
  t: number;
  dir: number;
  speed: number;
  laneOffset: number;
}

export interface DistrictFootprint {
  id: string;
  draft: DistrictDraftResult;
  options: DistrictRoadOptions;
  boundary: THREE.Vector2[];
  sharedRoadEdges: SharedRoadEdge[];
  buildResult: DistrictRoadBuildResult;
  visualGroup: THREE.Group;
}

const DISTRICT_PAD_COLORS = [0xe4dfd3, 0xdde3d6, 0xe7dfd6, 0xdbe2e5];
const CAR_PALETTE = [0xd94343, 0x3b82d6, 0xe8c443, 0xf2f0eb];

export class DioramaWorld {
  public readonly root = new THREE.Group();
  public readonly roadGraph: RoadGraph;
  public readonly windowMaterial: THREE.MeshStandardMaterial;
  public readonly headlightMaterial: THREE.MeshStandardMaterial;

  private readonly sidewalkMaterial: THREE.MeshStandardMaterial;
  private readonly asphaltMaterial: THREE.MeshStandardMaterial;

  private readonly districts: DistrictFootprint[] = [];
  private readonly vehicles: VehicleAgent[] = [];
  private nextDistrictNum = 1;

  // Live staging preview state (before user confirms pattern & density)
  private pendingDraft: DistrictDraftResult | null = null;
  private pendingPlan: DistrictRoadPlan | null = null;
  private pendingPreviewGroup: THREE.Group | null = null;

  // Reusable scratch vectors
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpTan = new THREE.Vector3();
  private readonly tmpNormal = new THREE.Vector3();
  private readonly tmpLook = new THREE.Vector3();
  private readonly upAxis = new THREE.Vector3(0, 1, 0);

  constructor() {
    this.sidewalkMaterial = new THREE.MeshStandardMaterial({
      color: 0xe2ddd4,
      roughness: 0.94,
      metalness: 0.0,
    });

    this.windowMaterial = new THREE.MeshStandardMaterial({
      color: 0xffe4a8,
      emissive: 0xffcb6b,
      emissiveIntensity: 0.95,
      roughness: 0.35,
      metalness: 0.0,
    });
    this.headlightMaterial = new THREE.MeshStandardMaterial({
      color: 0xfff5d6,
      emissive: 0xffe59e,
      emissiveIntensity: 0.75,
      roughness: 0.2,
    });

    this.asphaltMaterial = new THREE.MeshStandardMaterial({
      map: this.createDashedRoadTexture(),
      roughness: 0.92,
      metalness: 0.02,
    });

    this.roadGraph = new RoadGraph(this.sidewalkMaterial, this.asphaltMaterial);
    this.root.add(this.roadGraph.root);

    this.buildGround();
    this.buildStarterBaseRoad();
  }

  private createDashedRoadTexture(): THREE.CanvasTexture {
    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 256;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.fillStyle = '#53565f';
      ctx.fillRect(0, 0, 256, 256);

      for (let i = 0; i < 600; i++) {
        const x = Math.random() * 256;
        const y = Math.random() * 256;
        const shade = 74 + Math.floor(Math.random() * 16);
        ctx.fillStyle = `rgb(${shade},${shade + 2},${shade + 7})`;
        ctx.fillRect(x, y, 2, 2);
      }

      ctx.fillStyle = '#656973';
      ctx.fillRect(0, 0, 8, 256);
      ctx.fillRect(248, 0, 8, 256);

      ctx.fillStyle = '#f2efe9';
      ctx.fillRect(124, 24, 8, 108);
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    return tex;
  }

  private buildGround(): void {
    const groundGeo = new THREE.PlaneGeometry(160, 160);
    const groundMat = new THREE.MeshStandardMaterial({
      color: 0xeae5dc,
      roughness: 0.96,
      metalness: 0.0,
    });
    const ground = new THREE.Mesh(groundGeo, groundMat);
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    this.root.add(ground);

    const grid = new THREE.GridHelper(88, 22, 0xd8d1c5, 0xe1dbd0);
    grid.position.y = 0.01;
    const gridMat = grid.material as THREE.Material;
    gridMat.transparent = true;
    gridMat.opacity = 0.45;
    this.root.add(grid);
  }

  /**
   * Clean starter arterial road with a gentle S-curve and central roundabout,
   * leaving both sides completely open for testing Step 2-1 road-edge snapping.
   */
  private buildStarterBaseRoad(): void {
    const arterial = this.roadGraph.addRoad(
      [
        new THREE.Vector3(-40, 0, 15),
        new THREE.Vector3(-19, 0, 9),
        new THREE.Vector3(0, 0, 0),
        new THREE.Vector3(18, 0, -9),
        new THREE.Vector3(40, 0, -11),
      ],
      { districtId: null, width: 2.6, sidewalkMargin: 0.45, closed: false },
    );

    this.roadGraph.addRoundabout(new THREE.Vector2(0, 0), 3.0, 1.35, null);

    // Roundabout island voxel trees
    this.root.add(
      this.buildInstancedTreeCluster([
        new THREE.Vector2(0, 0),
        new THREE.Vector2(-0.5, 0.38),
        new THREE.Vector2(0.45, -0.32),
      ]),
    );

    if (arterial) {
      for (let i = 0; i < 3; i++) {
        this.spawnVehicleOnSegment(arterial, null, (i * 0.31 + 0.1) % 1, i % 2 === 0 ? 1 : -1);
      }
    }
  }

  /**
   * Starts or updates a live 3D preview of the drawn district before committing to RoadGraph.
   */
  public setPendingDistrict(
    draft: DistrictDraftResult,
    options: DistrictRoadOptions,
  ): DistrictRoadPlan {
    this.pendingDraft = {
      boundary: draft.boundary.map((p) => p.clone()),
      sharedRoadEdges: draft.sharedRoadEdges.map((e) => ({
        ...e,
        points: e.points.map((p) => p.clone()),
      })),
    };
    return this.rebuildPendingPreview(options)!;
  }

  public updatePendingOptions(options: DistrictRoadOptions): DistrictRoadPlan | null {
    if (!this.pendingDraft) return null;
    return this.rebuildPendingPreview(options);
  }

  public hasPendingDistrict(): boolean {
    return this.pendingDraft !== null;
  }

  public cancelPendingDistrict(): void {
    this.clearPendingPreviewMesh();
    this.pendingDraft = null;
    this.pendingPlan = null;
  }

  public confirmPendingDistrict(): DistrictFootprint | null {
    if (!this.pendingDraft || !this.pendingPlan) return null;
    const draft = this.pendingDraft;
    const plan = this.pendingPlan;
    this.cancelPendingDistrict();
    return this.commitPlannedDistrict(draft, plan);
  }

  private rebuildPendingPreview(options: DistrictRoadOptions): DistrictRoadPlan | null {
    if (!this.pendingDraft) return null;
    this.clearPendingPreviewMesh();

    const plan = planDistrictRoads(
      this.pendingDraft.boundary,
      this.pendingDraft.sharedRoadEdges,
      options,
      this.roadGraph,
    );
    this.pendingPlan = plan;
    this.pendingPreviewGroup = buildDistrictPlanPreview(
      this.pendingDraft.boundary,
      plan,
      this.roadGraph,
    );
    this.root.add(this.pendingPreviewGroup);
    return plan;
  }

  private clearPendingPreviewMesh(): void {
    if (!this.pendingPreviewGroup) return;
    this.pendingPreviewGroup.traverse((obj) => {
      if (obj instanceof THREE.Mesh || obj instanceof THREE.Line) {
        obj.geometry.dispose();
      }
    });
    this.root.remove(this.pendingPreviewGroup);
    this.pendingPreviewGroup = null;
  }

  private commitPlannedDistrict(
    draft: DistrictDraftResult,
    plan: DistrictRoadPlan,
  ): DistrictFootprint {
    const id = `district-${this.nextDistrictNum++}`;
    const visualGroup = new THREE.Group();
    const { boundary, sharedRoadEdges } = draft;
    const padPoly = plan.padBoundary.length >= 3 ? plan.padBoundary : boundary;

    // 1. Raised architectural diorama zone pad (inset cleanly inside road curbs)
    const shape = new THREE.Shape();
    shape.moveTo(padPoly[0].x, -padPoly[0].y);
    for (let i = 1; i < padPoly.length; i++) {
      shape.lineTo(padPoly[i].x, -padPoly[i].y);
    }
    shape.closePath();

    const padGeo = new THREE.ExtrudeGeometry(shape, {
      depth: 0.045,
      bevelEnabled: false,
    });
    padGeo.rotateX(-Math.PI / 2);
    const padColor = DISTRICT_PAD_COLORS[(this.nextDistrictNum - 2) % DISTRICT_PAD_COLORS.length];
    const padMat = new THREE.MeshStandardMaterial({
      color: padColor,
      roughness: 0.94,
      metalness: 0.0,
    });
    const padMesh = new THREE.Mesh(padGeo, padMat);
    padMesh.position.y = 0.008;
    padMesh.receiveShadow = true;
    visualGroup.add(padMesh);

    // 2. Crisp perimeter outline
    const borderPts = padPoly.map((p) => new THREE.Vector3(p.x, 0.058, p.y));
    borderPts.push(borderPts[0].clone());
    const borderLine = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(borderPts),
      new THREE.LineBasicMaterial({ color: 0xb7afa2 }),
    );
    visualGroup.add(borderLine);

    // 3. Commit planned T-junctions & thin internal roads to RoadGraph
    const buildResult = commitDistrictRoadPlan(id, plan, this.roadGraph);

    // 4. Populate instanced voxel trees on district margins & roundabout islands
    if (buildResult.treeSpots.length > 0) {
      visualGroup.add(this.buildInstancedTreeCluster(buildResult.treeSpots, 0.06));
    }

    // 5. Spawn 1~2 gentle miniature cars on the longest newly generated streets
    const drivable = buildResult.segments
      .filter((s) => s.curve.getLength() >= 4.8)
      .sort((a, b) => b.curve.getLength() - a.curve.getLength());
    const carCount = Math.min(2, drivable.length);
    for (let i = 0; i < carCount; i++) {
      this.spawnVehicleOnSegment(drivable[i], id, (0.28 + i * 0.35) % 0.9, i % 2 === 0 ? 1 : -1);
    }

    this.root.add(visualGroup);

    const record: DistrictFootprint = {
      id,
      draft,
      options: { ...plan.options },
      boundary: boundary.map((p) => p.clone()),
      sharedRoadEdges,
      buildResult,
      visualGroup,
    };
    this.districts.push(record);
    return record;
  }

  public restyleLastDistrict(options: DistrictRoadOptions): DistrictFootprint | null {
    const last = this.districts.pop();
    if (!last) return null;
    const savedDraft = last.draft;
    this.disposeDistrictVisuals(last);
    const plan = planDistrictRoads(
      savedDraft.boundary,
      savedDraft.sharedRoadEdges,
      options,
      this.roadGraph,
    );
    return this.commitPlannedDistrict(savedDraft, plan);
  }

  public getDistrictPolygons(): THREE.Vector2[][] {
    return this.districts.map((d) => d.boundary);
  }

  public undoLastDistrict(): boolean {
    const last = this.districts.pop();
    if (!last) return false;
    this.disposeDistrictVisuals(last);
    return true;
  }

  public clearAllDistricts(): void {
    while (this.districts.length > 0) {
      const d = this.districts.pop()!;
      this.disposeDistrictVisuals(d);
    }
  }

  private disposeDistrictVisuals(record: DistrictFootprint): void {
    this.roadGraph.removeDistrict(record.id);
    record.visualGroup.traverse((obj) => {
      if (obj instanceof THREE.Mesh || obj instanceof THREE.Line) {
        obj.geometry.dispose();
      }
    });
    this.root.remove(record.visualGroup);

    for (let i = this.vehicles.length - 1; i >= 0; i--) {
      if (this.vehicles[i].districtId === record.id) {
        this.root.remove(this.vehicles[i].group);
        this.vehicles.splice(i, 1);
      }
    }
  }

  private buildInstancedTreeCluster(coords: THREE.Vector2[], baseY = 0.22): THREE.Group {
    const group = new THREE.Group();
    const count = coords.length;
    if (count === 0) return group;

    const trunkGeo = new THREE.BoxGeometry(0.24, 0.72, 0.24);
    const trunkMat = new THREE.MeshStandardMaterial({ color: 0x7a573d, roughness: 0.95 });
    const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, count);
    trunks.castShadow = true;

    const crownLowerGeo = new THREE.BoxGeometry(0.82, 0.88, 0.82);
    const crownLowerMat = new THREE.MeshStandardMaterial({ color: 0x4b8f39, roughness: 0.9 });
    const crownsLower = new THREE.InstancedMesh(crownLowerGeo, crownLowerMat, count);
    crownsLower.castShadow = true;
    crownsLower.receiveShadow = true;

    const crownTopGeo = new THREE.BoxGeometry(0.56, 0.62, 0.56);
    const crownTopMat = new THREE.MeshStandardMaterial({ color: 0x67b34a, roughness: 0.88 });
    const crownsTop = new THREE.InstancedMesh(crownTopGeo, crownTopMat, count);
    crownsTop.castShadow = true;

    const dummy = new THREE.Object3D();
    coords.forEach((pt, idx) => {
      const s = 0.78 + ((idx * 37) % 10) * 0.04;
      // Lift slightly if standing on a roundabout grass island
      const onIsland = this.roadGraph.roundabouts.some((rb) => pt.distanceTo(rb.center) <= rb.islandRadius);
      const y0 = onIsland ? 0.22 : baseY;

      dummy.rotation.set(0, (idx * 0.7) % Math.PI, 0);
      dummy.scale.set(s, s, s);

      dummy.position.set(pt.x, y0 + 0.36 * s, pt.y);
      dummy.updateMatrix();
      trunks.setMatrixAt(idx, dummy.matrix);

      dummy.position.set(pt.x, y0 + 1.02 * s, pt.y);
      dummy.updateMatrix();
      crownsLower.setMatrixAt(idx, dummy.matrix);

      dummy.position.set(pt.x, y0 + 1.56 * s, pt.y);
      dummy.updateMatrix();
      crownsTop.setMatrixAt(idx, dummy.matrix);
    });

    group.add(trunks, crownsLower, crownsTop);
    return group;
  }

  private createCarMesh(colorHex: number): THREE.Group {
    const group = new THREE.Group();
    const bodyMat = new THREE.MeshStandardMaterial({
      color: colorHex,
      roughness: 0.45,
      metalness: 0.05,
    });
    const wheelMat = new THREE.MeshStandardMaterial({ color: 0x2b2d33, roughness: 0.9 });
    const glassMat = new THREE.MeshStandardMaterial({ color: 0x3a4654, roughness: 0.25 });

    const chassis = new THREE.Mesh(new THREE.BoxGeometry(0.68, 0.34, 1.24), bodyMat);
    chassis.position.y = 0.25;
    chassis.castShadow = true;
    group.add(chassis);

    const cabin = new THREE.Mesh(new THREE.BoxGeometry(0.58, 0.28, 0.64), bodyMat);
    cabin.position.set(0, 0.54, -0.04);
    cabin.castShadow = true;
    group.add(cabin);

    const windshield = new THREE.Mesh(new THREE.BoxGeometry(0.6, 0.19, 0.56), glassMat);
    windshield.position.set(0, 0.54, -0.04);
    group.add(windshield);

    const hlGeo = new THREE.BoxGeometry(0.13, 0.1, 0.06);
    const hlL = new THREE.Mesh(hlGeo, this.headlightMaterial);
    hlL.position.set(-0.2, 0.27, 0.63);
    const hlR = new THREE.Mesh(hlGeo, this.headlightMaterial);
    hlR.position.set(0.2, 0.27, 0.63);
    group.add(hlL, hlR);

    const wheelGeo = new THREE.BoxGeometry(0.76, 0.17, 0.22);
    const wF = new THREE.Mesh(wheelGeo, wheelMat);
    wF.position.set(0, 0.11, 0.36);
    const wB = new THREE.Mesh(wheelGeo, wheelMat);
    wB.position.set(0, 0.11, -0.36);
    group.add(wF, wB);

    return group;
  }

  private spawnVehicleOnSegment(
    segment: RoadSegment,
    districtId: string | null,
    startT: number,
    dir: number,
  ): void {
    const color = CAR_PALETTE[this.vehicles.length % CAR_PALETTE.length];
    const group = this.createCarMesh(color);
    this.root.add(group);

    const len = Math.max(segment.curve.getLength(), 5);
    const worldSpeed = districtId ? 2.1 : 3.2 + (this.vehicles.length % 3) * 0.5;
    this.vehicles.push({
      districtId,
      group,
      segment,
      t: startT,
      dir,
      speed: worldSpeed / len,
      laneOffset: Math.min(0.48, segment.width * 0.24) * dir,
    });
  }

  public update(dt: number): void {
    for (const v of this.vehicles) {
      v.t += v.speed * v.dir * dt;
      if (v.t >= 0.98) {
        v.t = 0.98;
        v.dir = -1;
      } else if (v.t <= 0.02) {
        v.t = 0.02;
        v.dir = 1;
      }

      v.segment.curve.getPointAt(v.t, this.tmpPos);
      v.segment.curve.getTangentAt(v.t, this.tmpTan).normalize();
      if (v.dir < 0) this.tmpTan.negate();

      this.tmpNormal.crossVectors(this.upAxis, this.tmpTan).normalize();
      this.tmpPos.addScaledVector(this.tmpNormal, Math.abs(v.laneOffset));
      this.tmpPos.y = 0.1;
      v.group.position.copy(this.tmpPos);

      this.tmpLook.copy(this.tmpPos).add(this.tmpTan);
      v.group.lookAt(this.tmpLook);
    }
  }
}
