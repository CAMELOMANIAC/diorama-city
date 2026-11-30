import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TimeOfDayController } from './TimeOfDay';

export interface RenderStats {
  fps: number;
  drawCalls: number;
  triangles: number;
}

export class SceneManager {
  public readonly scene: THREE.Scene;
  public readonly camera: THREE.PerspectiveCamera;
  public readonly renderer: THREE.WebGLRenderer;
  public readonly controls: OrbitControls;
  public readonly timeOfDay: TimeOfDayController;

  private fpsCap = 30;
  private wallpaperSway = false;
  private swayTime = 0;
  private baseCameraOffset = new THREE.Vector3(34, 28, 34);

  private rafId = 0;
  private lastFrameTime = 0;
  private accumTime = 0;
  private framesInSec = 0;
  private statsTimer = 0;
  private currentFps = 0;
  private isPaused = false;

  private onTick: ((dt: number) => void) | null = null;
  private onStats: ((stats: RenderStats) => void) | null = null;

  constructor(canvas: HTMLCanvasElement) {
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0xede8df);
    this.scene.fog = new THREE.Fog(0xede8df, 58, 125);

    // Low-FOV miniature diorama camera
    this.camera = new THREE.PerspectiveCamera(
      22,
      window.innerWidth / window.innerHeight,
      0.5,
      200,
    );
    this.camera.position.copy(this.baseCameraOffset);

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: 'low-power',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.75));
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.06;

    // Soft diorama lighting
    const sunLight = new THREE.DirectionalLight(0xfff5e4, 1.85);
    sunLight.position.set(24, 34, 18);
    sunLight.castShadow = true;
    sunLight.shadow.mapSize.set(2048, 2048);
    sunLight.shadow.camera.near = 5;
    sunLight.shadow.camera.far = 90;
    const d = 28;
    sunLight.shadow.camera.left = -d;
    sunLight.shadow.camera.right = d;
    sunLight.shadow.camera.top = d;
    sunLight.shadow.camera.bottom = -d;
    sunLight.shadow.bias = -0.0004;
    sunLight.shadow.normalBias = 0.035;
    this.scene.add(sunLight);

    const hemiLight = new THREE.HemisphereLight(0xf7f9ff, 0xd9cfc2, 1.05);
    this.scene.add(hemiLight);

    const ambientLight = new THREE.AmbientLight(0xffffff, 0.28);
    this.scene.add(ambientLight);

    this.timeOfDay = new TimeOfDayController(this.scene, sunLight, hemiLight, ambientLight);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.06;
    this.controls.maxPolarAngle = Math.PI * 0.42;
    this.controls.minPolarAngle = Math.PI * 0.16;
    this.controls.minDistance = 24;
    this.controls.maxDistance = 78;
    this.controls.target.set(0, 0, 0);
    this.controls.update();

    window.addEventListener('resize', this.handleResize);
    document.addEventListener('visibilitychange', this.handleVisibility);
  }

  public setFpsCap(fps: number): void {
    this.fpsCap = fps;
  }

  public getFpsCap(): number {
    return this.fpsCap;
  }

  public setWallpaperSway(enabled: boolean): void {
    this.wallpaperSway = enabled;
    this.controls.enabled = !enabled;
    if (enabled) {
      this.baseCameraOffset.copy(this.camera.position).sub(this.controls.target);
      this.swayTime = 0;
    }
  }

  public setLeftDragOrbit(enabled: boolean): void {
    this.controls.mouseButtons.LEFT = enabled ? THREE.MOUSE.ROTATE : null;
  }

  public start(onTick: (dt: number) => void, onStats?: (stats: RenderStats) => void): void {
    this.onTick = onTick;
    this.onStats = onStats ?? null;
    this.lastFrameTime = performance.now();
    this.loop(this.lastFrameTime);
  }

  private loop = (now: number): void => {
    this.rafId = requestAnimationFrame(this.loop);
    if (this.isPaused) {
      this.lastFrameTime = now;
      return;
    }

    const rawDt = Math.min((now - this.lastFrameTime) / 1000, 0.1);
    this.lastFrameTime = now;

    const frameInterval = 1 / this.fpsCap;
    this.accumTime += rawDt;
    if (this.accumTime < frameInterval * 0.96) {
      return;
    }

    const dt = Math.min(this.accumTime, 0.1);
    this.accumTime = 0;

    if (this.wallpaperSway) {
      this.swayTime += dt;
      const swayX = Math.sin(this.swayTime * 0.14) * 2.2;
      const swayZ = Math.cos(this.swayTime * 0.11) * 1.4;
      this.camera.position.set(
        this.controls.target.x + this.baseCameraOffset.x + swayX,
        this.controls.target.y + this.baseCameraOffset.y,
        this.controls.target.z + this.baseCameraOffset.z + swayZ,
      );
      this.camera.lookAt(this.controls.target);
    } else {
      this.controls.update();
    }

    this.timeOfDay.update(dt);
    this.onTick?.(dt);
    this.renderer.render(this.scene, this.camera);

    this.framesInSec += 1;
    this.statsTimer += dt;
    if (this.statsTimer >= 0.5) {
      this.currentFps = Math.round(this.framesInSec / this.statsTimer);
      this.framesInSec = 0;
      this.statsTimer = 0;
      this.onStats?.({
        fps: this.currentFps,
        drawCalls: this.renderer.info.render.calls,
        triangles: this.renderer.info.render.triangles,
      });
    }
  };

  private handleResize = (): void => {
    this.camera.aspect = window.innerWidth / window.innerHeight;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(window.innerWidth, window.innerHeight);
  };

  private handleVisibility = (): void => {
    this.isPaused = document.hidden;
  };

  public dispose(): void {
    cancelAnimationFrame(this.rafId);
    window.removeEventListener('resize', this.handleResize);
    document.removeEventListener('visibilitychange', this.handleVisibility);
    this.controls.dispose();
    this.renderer.dispose();
  }
}
