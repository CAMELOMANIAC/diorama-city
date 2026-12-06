import './style.css';
import { SceneManager } from './engine/SceneManager';
import { DioramaWorld } from './world/DioramaScene';
import { DistrictRoadOptions, DistrictRoadPlan } from './world/DistrictRoadGenerator';
import { ZoneDrawer } from './tools/ZoneDrawer';
import { HudOverlay } from './ui/HudOverlay';

const appEl = document.getElementById('app');
const canvas = document.getElementById('scene-canvas') as HTMLCanvasElement | null;
const hudRoot = document.getElementById('hud-root');

if (!appEl || !canvas || !hudRoot) {
  throw new Error('Required DOM containers (#app, #scene-canvas, #hud-root) not found.');
}

const sceneManager = new SceneManager(canvas);
const world = new DioramaWorld();

sceneManager.scene.add(world.root);
sceneManager.timeOfDay.bindEmissiveMaterials(world.windowMaterial, world.headlightMaterial);

const activeOptions: DistrictRoadOptions = {
  pattern: 'grid',
  density: 'normal',
  outerAvenue: 'auto',
};

let userTiltShiftEnabled = true;
let isTopView = false;

const syncTiltShift = (): void => {
  appEl.classList.toggle('tilt-shift-disabled', !userTiltShiftEnabled || isTopView);
};

const showPlanHint = (plan: DistrictRoadPlan): void => {
  if (plan.fallbackNote) {
    hud.setHint(`${plan.fallbackNote} · 옵션을 바꾸거나 Enter로 확정하세요`, 'normal');
    return;
  }
  const avenuePart = plan.outerAvenueCount > 0 ? ` · 외곽 대로(주황)` : '';
  hud.setHint(
    `미리보기: 진입로 ${plan.entranceCount}개(파랑) · 내부 도로 ${plan.localRoadCount}개(초록)${avenuePart} · 옵션 선택 후 확정`,
    'snap',
  );
};

const enterPreviewMode = (): void => {
  zoneDrawer.setPaused(true);
  sceneManager.setLeftDragOrbit(true);
  hud.setPreviewBarVisible(true);
};

const exitPreviewMode = (): void => {
  hud.setPreviewBarVisible(false);
  zoneDrawer.setPaused(false);
  sceneManager.setLeftDragOrbit(false);
};

const zoneDrawer = new ZoneDrawer(sceneManager.camera, canvas, world.roadGraph, {
  getExistingDistrictPolygons: () => world.getDistrictPolygons(),
  onZoneComplete: (result) => {
    const plan = world.setPendingDistrict(result, activeOptions);
    enterPreviewMode();
    showPlanHint(plan);
  },
  onStatusHint: (hint, tone) => {
    hud.setHint(hint, tone);
  },
});
sceneManager.scene.add(zoneDrawer.previewRoot);

const hud = new HudOverlay(hudRoot, {
  onTimeChange: (preset) => sceneManager.timeOfDay.setPreset(preset),
  onFpsChange: (fps) => sceneManager.setFpsCap(fps),
  onTiltShiftToggle: (enabled) => {
    userTiltShiftEnabled = enabled;
    syncTiltShift();
  },
  onWallpaperModeToggle: (enabled) => {
    if (enabled) {
      if (world.hasPendingDistrict()) {
        world.cancelPendingDistrict();
        hud.setPreviewBarVisible(false);
      }
      zoneDrawer.setMode('camera');
      sceneManager.setLeftDragOrbit(true);
      hud.setToolMode('camera');
      sceneManager.setTopView(false);
    }
    sceneManager.setWallpaperSway(enabled);
  },
  onToolModeChange: (mode) => {
    if (world.hasPendingDistrict()) {
      world.cancelPendingDistrict();
      hud.setPreviewBarVisible(false);
    }
    zoneDrawer.setPaused(false);
    zoneDrawer.setMode(mode);
    sceneManager.setLeftDragOrbit(mode === 'camera');
    sceneManager.setTopView(mode === 'polygon');
  },
  onTopViewToggle: () => {
    sceneManager.toggleTopView();
  },
  onPatternChange: (pattern) => {
    activeOptions.pattern = pattern;
    const plan = world.updatePendingOptions(activeOptions);
    if (plan) showPlanHint(plan);
  },
  onDensityChange: (density) => {
    activeOptions.density = density;
    const plan = world.updatePendingOptions(activeOptions);
    if (plan) showPlanHint(plan);
  },
  onOuterAvenueChange: (mode) => {
    activeOptions.outerAvenue = mode;
    const plan = world.updatePendingOptions(activeOptions);
    if (plan) showPlanHint(plan);
  },
  onConfirmPreview: () => {
    const record = world.confirmPendingDistrict();
    exitPreviewMode();
    zoneDrawer.setMode('camera');
    sceneManager.setLeftDragOrbit(true);
    hud.setToolMode('camera');
    sceneManager.setTopView(false);
    if (record) {
      const avText = record.buildResult.outerAvenueCount > 0 ? ' · 외곽 대로 포함' : '';
      hud.setHint(
        `구역 확정 완료! 진입로 ${record.buildResult.junctionCount}개 · 내부 도로 ${record.buildResult.thinRoadCount}개${avText}`,
        'snap',
      );
    }
  },
  onCancelPreview: () => {
    world.cancelPendingDistrict();
    exitPreviewMode();
    hud.setHint('구역 미리보기가 취소되었습니다 · 새 구역을 그려보세요', 'normal');
  },
  onUndo: () => {
    if (world.hasPendingDistrict()) {
      world.cancelPendingDistrict();
      exitPreviewMode();
      return;
    }
    world.undoLastDistrict();
  },
  onClear: () => {
    world.cancelPendingDistrict();
    exitPreviewMode();
    world.clearAllDistricts();
  },
});

sceneManager.setOnTopViewChange((active) => {
  isTopView = active;
  hud.setTopViewActive(active);
  syncTiltShift();
});

zoneDrawer.setMode('camera');
sceneManager.setLeftDragOrbit(true);
hud.setToolMode('camera');
hud.setHint('Zone (2)를 눌러 구역을 그려보세요 · T로 탑뷰 전환', 'normal');

sceneManager.start(
  (dt) => world.update(dt),
  (stats) => hud.updateStats(stats),
);
