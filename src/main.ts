import './style.css';
import { SceneManager } from './engine/SceneManager';
import { DioramaWorld, DistrictFootprint } from './world/DioramaScene';
import { RoadPattern } from './world/DistrictRoadGenerator';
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

let activePattern: RoadPattern = 'grid';

const reportDistrictStatus = (record: DistrictFootprint): void => {
  const { buildResult, pattern } = record;
  if (buildResult.fallbackNote) {
    hud.setHint(buildResult.fallbackNote, 'normal');
  } else {
    hud.setHint(
      `${pattern.toUpperCase()} 패턴 적용 · T자 진입로 ${buildResult.junctionCount}개 / 내부 도로 ${buildResult.segments.length}개 생성`,
      'snap',
    );
  }
};

const zoneDrawer = new ZoneDrawer(sceneManager.camera, canvas, world.roadGraph, {
  getExistingDistrictPolygons: () => world.getDistrictPolygons(),
  onZoneComplete: (result) => {
    const record = world.addDistrictFootprint(result, activePattern);
    reportDistrictStatus(record);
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
    appEl.classList.toggle('tilt-shift-disabled', !enabled);
  },
  onWallpaperModeToggle: (enabled) => {
    if (enabled) {
      zoneDrawer.setMode('camera');
      sceneManager.setLeftDragOrbit(true);
    }
    sceneManager.setWallpaperSway(enabled);
  },
  onToolModeChange: (mode) => {
    zoneDrawer.setMode(mode);
    sceneManager.setLeftDragOrbit(mode === 'camera');
  },
  onPatternChange: (pattern) => {
    activePattern = pattern;
  },
  onRestyleLast: () => {
    const updated = world.restyleLastDistrict(activePattern);
    if (updated) {
      reportDistrictStatus(updated);
    } else {
      hud.setHint('먼저 구역을 하나 그린 뒤 패턴을 교체해 보세요', 'normal');
    }
  },
  onUndo: () => {
    world.undoLastDistrict();
  },
  onClear: () => {
    world.clearAllDistricts();
  },
});

zoneDrawer.setMode('polygon');
sceneManager.setLeftDragOrbit(false);

sceneManager.start(
  (dt) => world.update(dt),
  (stats) => hud.updateStats(stats),
);
