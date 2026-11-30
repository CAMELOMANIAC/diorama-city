import { RenderStats } from '../engine/SceneManager';
import { TimePreset } from '../engine/TimeOfDay';
import { DrawToolMode } from '../tools/ZoneDrawer';
import { RoadPattern } from '../world/DistrictRoadGenerator';

export interface HudCallbacks {
  onTimeChange: (preset: TimePreset) => void;
  onFpsChange: (fps: number) => void;
  onTiltShiftToggle: (enabled: boolean) => void;
  onWallpaperModeToggle: (enabled: boolean) => void;
  onToolModeChange: (mode: DrawToolMode) => void;
  onPatternChange: (pattern: RoadPattern) => void;
  onRestyleLast: () => void;
  onUndo: () => void;
  onClear: () => void;
}

export class HudOverlay {
  private readonly bottomPanel: HTMLDivElement;
  private readonly builderPanel: HTMLDivElement;
  private readonly hintPill: HTMLDivElement;
  private readonly statsEl: HTMLDivElement;
  private readonly restoreBtn: HTMLButtonElement;
  private readonly toolButtons = new Map<DrawToolMode, HTMLButtonElement>();

  private wallpaperMode = false;
  private tiltShiftEnabled = true;

  constructor(root: HTMLElement, callbacks: HudCallbacks) {
    this.statsEl = document.createElement('div');
    this.statsEl.className = 'hud-stats';
    this.statsEl.innerHTML = '<span>FPS: --</span><span>Draws: --</span>';
    root.appendChild(this.statsEl);

    // Top-center Step 2-3 Builder bar
    this.builderPanel = document.createElement('div');
    this.builderPanel.className = 'hud-panel hud-top';

    const toolGroup = this.createGroup('DRAW');
    const toolOpts: { id: DrawToolMode; label: string }[] = [
      { id: 'camera', label: 'Orbit (1)' },
      { id: 'polygon', label: 'Zone (2)' },
    ];
    for (const opt of toolOpts) {
      const btn = this.createButton(opt.label, opt.id === 'polygon', () => {
        this.selectTool(opt.id, callbacks.onToolModeChange);
      });
      this.toolButtons.set(opt.id, btn);
      toolGroup.appendChild(btn);
    }

    const patternGroup = this.createGroup('PATTERN');
    const patternOpts: { id: RoadPattern; label: string }[] = [
      { id: 'grid', label: 'Grid' },
      { id: 'organic', label: 'Organic' },
      { id: 'culdesac', label: 'Cul-de-sac' },
      { id: 'radial', label: 'Radial' },
    ];
    const patternButtons: HTMLButtonElement[] = [];
    for (const opt of patternOpts) {
      const btn = this.createButton(opt.label, opt.id === 'grid', () => {
        patternButtons.forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        callbacks.onPatternChange(opt.id);
      });
      patternButtons.push(btn);
      patternGroup.appendChild(btn);
    }

    const actionGroup = this.createGroup('');
    const restyleBtn = this.createButton('Apply Last', false, () => callbacks.onRestyleLast());
    const undoBtn = this.createButton('Undo', false, () => callbacks.onUndo());
    const clearBtn = this.createButton('Clear', false, () => callbacks.onClear());
    actionGroup.appendChild(restyleBtn);
    actionGroup.appendChild(undoBtn);
    actionGroup.appendChild(clearBtn);

    this.builderPanel.appendChild(toolGroup);
    this.builderPanel.appendChild(this.createDivider());
    this.builderPanel.appendChild(patternGroup);
    this.builderPanel.appendChild(this.createDivider());
    this.builderPanel.appendChild(actionGroup);
    root.appendChild(this.builderPanel);

    // Hint pill
    this.hintPill = document.createElement('div');
    this.hintPill.className = 'hud-hint hidden';
    root.appendChild(this.hintPill);

    // Bottom-center Atmosphere & Wallpaper bar
    this.bottomPanel = document.createElement('div');
    this.bottomPanel.className = 'hud-panel hud-bottom';

    const timeGroup = this.createGroup('TIME');
    const timeOptions: { id: TimePreset; label: string }[] = [
      { id: 'day', label: 'Day' },
      { id: 'sunset', label: 'Sunset' },
      { id: 'night', label: 'Night' },
    ];
    const timeButtons: HTMLButtonElement[] = [];
    for (const opt of timeOptions) {
      const btn = this.createButton(opt.label, opt.id === 'day', () => {
        timeButtons.forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        callbacks.onTimeChange(opt.id);
      });
      timeButtons.push(btn);
      timeGroup.appendChild(btn);
    }

    const fpsGroup = this.createGroup('FPS');
    const fpsButtons: HTMLButtonElement[] = [];
    for (const fps of [15, 30, 60]) {
      const btn = this.createButton(`${fps}`, fps === 30, () => {
        fpsButtons.forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        callbacks.onFpsChange(fps);
      });
      fpsButtons.push(btn);
      fpsGroup.appendChild(btn);
    }

    const viewGroup = this.createGroup('VIEW');
    const tiltBtn = this.createButton('Tilt-Shift', true, () => {
      this.tiltShiftEnabled = !this.tiltShiftEnabled;
      tiltBtn.classList.toggle('active', this.tiltShiftEnabled);
      callbacks.onTiltShiftToggle(this.tiltShiftEnabled);
    });
    const wallBtn = this.createButton('Wallpaper (H)', false, () => {
      this.toggleWallpaperMode(callbacks.onWallpaperModeToggle);
    });
    viewGroup.appendChild(tiltBtn);
    viewGroup.appendChild(wallBtn);

    this.bottomPanel.appendChild(timeGroup);
    this.bottomPanel.appendChild(this.createDivider());
    this.bottomPanel.appendChild(fpsGroup);
    this.bottomPanel.appendChild(this.createDivider());
    this.bottomPanel.appendChild(viewGroup);
    root.appendChild(this.bottomPanel);

    this.restoreBtn = document.createElement('button');
    this.restoreBtn.className = 'hud-restore-btn';
    this.restoreBtn.textContent = 'Edit Mode (H)';
    this.restoreBtn.addEventListener('click', () => {
      this.toggleWallpaperMode(callbacks.onWallpaperModeToggle);
    });
    root.appendChild(this.restoreBtn);

    window.addEventListener('keydown', (e) => {
      const k = e.key.toLowerCase();
      if (k === 'h') {
        this.toggleWallpaperMode(callbacks.onWallpaperModeToggle);
      } else if (!this.wallpaperMode) {
        if (k === '1') this.selectTool('camera', callbacks.onToolModeChange);
        else if (k === '2') this.selectTool('polygon', callbacks.onToolModeChange);
        else if ((e.ctrlKey || e.metaKey) && k === 'z') {
          e.preventDefault();
          callbacks.onUndo();
        }
      }
    });
  }

  private selectTool(mode: DrawToolMode, cb: (m: DrawToolMode) => void): void {
    this.toolButtons.forEach((btn, id) => {
      btn.classList.toggle('active', id === mode);
    });
    cb(mode);
  }

  public setHint(text: string, tone: 'normal' | 'snap' | 'error' = 'normal'): void {
    if (!text || this.wallpaperMode) {
      this.hintPill.classList.add('hidden');
      this.hintPill.textContent = '';
      return;
    }
    this.hintPill.textContent = text;
    this.hintPill.classList.remove('hidden', 'hint-snap', 'hint-error');
    if (tone === 'snap') this.hintPill.classList.add('hint-snap');
    else if (tone === 'error') this.hintPill.classList.add('hint-error');
  }

  private toggleWallpaperMode(cb: (enabled: boolean) => void): void {
    this.wallpaperMode = !this.wallpaperMode;
    this.bottomPanel.classList.toggle('hidden', this.wallpaperMode);
    this.builderPanel.classList.toggle('hidden', this.wallpaperMode);
    this.statsEl.classList.toggle('hidden', this.wallpaperMode);
    if (this.wallpaperMode) this.hintPill.classList.add('hidden');
    this.restoreBtn.classList.toggle('visible', this.wallpaperMode);
    cb(this.wallpaperMode);
  }

  private createGroup(label: string): HTMLDivElement {
    const group = document.createElement('div');
    group.className = 'hud-group';
    if (label) {
      const span = document.createElement('span');
      span.className = 'hud-label';
      span.textContent = label;
      group.appendChild(span);
    }
    return group;
  }

  private createDivider(): HTMLDivElement {
    const div = document.createElement('div');
    div.className = 'hud-divider';
    return div;
  }

  private createButton(text: string, active: boolean, onClick: () => void): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.className = active ? 'hud-btn active' : 'hud-btn';
    btn.textContent = text;
    btn.addEventListener('click', onClick);
    return btn;
  }

  public updateStats(stats: RenderStats): void {
    this.statsEl.innerHTML = `<span>FPS: ${stats.fps}</span><span>Draws: ${stats.drawCalls}</span><span>Tris: ${(stats.triangles / 1000).toFixed(1)}k</span>`;
  }
}
