import * as THREE from 'three';

export type TimePreset = 'day' | 'sunset' | 'night';

interface TimeProfile {
  bgColor: THREE.Color;
  fogColor: THREE.Color;
  sunColor: THREE.Color;
  sunIntensity: number;
  sunPosition: THREE.Vector3;
  hemiSky: THREE.Color;
  hemiGround: THREE.Color;
  hemiIntensity: number;
  ambientIntensity: number;
  windowEmissiveIntensity: number;
  headlightIntensity: number;
}

const PROFILES: Record<TimePreset, TimeProfile> = {
  day: {
    bgColor: new THREE.Color(0xede8df),
    fogColor: new THREE.Color(0xede8df),
    sunColor: new THREE.Color(0xfff5e4),
    sunIntensity: 1.85,
    sunPosition: new THREE.Vector3(24, 34, 18),
    hemiSky: new THREE.Color(0xf7f9ff),
    hemiGround: new THREE.Color(0xd9cfc2),
    hemiIntensity: 1.05,
    ambientIntensity: 0.28,
    windowEmissiveIntensity: 0.95,
    headlightIntensity: 0.75,
  },
  sunset: {
    bgColor: new THREE.Color(0xe6cfc2),
    fogColor: new THREE.Color(0xe6cfc2),
    sunColor: new THREE.Color(0xffb47a),
    sunIntensity: 1.75,
    sunPosition: new THREE.Vector3(34, 18, 12),
    hemiSky: new THREE.Color(0xffd6ba),
    hemiGround: new THREE.Color(0x9b8287),
    hemiIntensity: 0.9,
    ambientIntensity: 0.22,
    windowEmissiveIntensity: 1.75,
    headlightIntensity: 1.6,
  },
  night: {
    bgColor: new THREE.Color(0x222836),
    fogColor: new THREE.Color(0x222836),
    sunColor: new THREE.Color(0x9eb8e6),
    sunIntensity: 0.65,
    sunPosition: new THREE.Vector3(-18, 28, 22),
    hemiSky: new THREE.Color(0x4a5d82),
    hemiGround: new THREE.Color(0x2a2833),
    hemiIntensity: 0.65,
    ambientIntensity: 0.25,
    windowEmissiveIntensity: 2.3,
    headlightIntensity: 2.4,
  },
};

export class TimeOfDayController {
  private currentPreset: TimePreset = 'day';
  private targetProfile: TimeProfile = PROFILES.day;

  private readonly scene: THREE.Scene;
  private readonly sunLight: THREE.DirectionalLight;
  private readonly hemiLight: THREE.HemisphereLight;
  private readonly ambientLight: THREE.AmbientLight;
  private windowMat: THREE.MeshStandardMaterial | null = null;
  private headlightMat: THREE.MeshStandardMaterial | null = null;

  constructor(
    scene: THREE.Scene,
    sunLight: THREE.DirectionalLight,
    hemiLight: THREE.HemisphereLight,
    ambientLight: THREE.AmbientLight,
  ) {
    this.scene = scene;
    this.sunLight = sunLight;
    this.hemiLight = hemiLight;
    this.ambientLight = ambientLight;
    this.applyImmediate('day');
  }

  public bindEmissiveMaterials(
    windowMat: THREE.MeshStandardMaterial,
    headlightMat: THREE.MeshStandardMaterial,
  ): void {
    this.windowMat = windowMat;
    this.headlightMat = headlightMat;
    this.windowMat.emissiveIntensity = this.targetProfile.windowEmissiveIntensity;
    this.headlightMat.emissiveIntensity = this.targetProfile.headlightIntensity;
  }

  public setPreset(preset: TimePreset): void {
    this.currentPreset = preset;
    this.targetProfile = PROFILES[preset];
  }

  public getPreset(): TimePreset {
    return this.currentPreset;
  }

  private applyImmediate(preset: TimePreset): void {
    const p = PROFILES[preset];
    this.scene.background = p.bgColor.clone();
    if (this.scene.fog instanceof THREE.Fog) {
      this.scene.fog.color.copy(p.fogColor);
    }
    this.sunLight.color.copy(p.sunColor);
    this.sunLight.intensity = p.sunIntensity;
    this.sunLight.position.copy(p.sunPosition);
    this.hemiLight.color.copy(p.hemiSky);
    this.hemiLight.groundColor.copy(p.hemiGround);
    this.hemiLight.intensity = p.hemiIntensity;
    this.ambientLight.intensity = p.ambientIntensity;
  }

  public update(dt: number): void {
    const alpha = Math.min(1, dt * 3.2);
    const p = this.targetProfile;

    if (this.scene.background instanceof THREE.Color) {
      this.scene.background.lerp(p.bgColor, alpha);
    }
    if (this.scene.fog instanceof THREE.Fog) {
      this.scene.fog.color.lerp(p.fogColor, alpha);
    }
    this.sunLight.color.lerp(p.sunColor, alpha);
    this.sunLight.intensity = THREE.MathUtils.lerp(this.sunLight.intensity, p.sunIntensity, alpha);
    this.sunLight.position.lerp(p.sunPosition, alpha);

    this.hemiLight.color.lerp(p.hemiSky, alpha);
    this.hemiLight.groundColor.lerp(p.hemiGround, alpha);
    this.hemiLight.intensity = THREE.MathUtils.lerp(this.hemiLight.intensity, p.hemiIntensity, alpha);
    this.ambientLight.intensity = THREE.MathUtils.lerp(
      this.ambientLight.intensity,
      p.ambientIntensity,
      alpha,
    );

    if (this.windowMat) {
      this.windowMat.emissiveIntensity = THREE.MathUtils.lerp(
        this.windowMat.emissiveIntensity,
        p.windowEmissiveIntensity,
        alpha,
      );
    }
    if (this.headlightMat) {
      this.headlightMat.emissiveIntensity = THREE.MathUtils.lerp(
        this.headlightMat.emissiveIntensity,
        p.headlightIntensity,
        alpha,
      );
    }
  }
}
