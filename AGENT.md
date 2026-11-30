# AGENT.md — Diorama City (Three.js + Tauri Wallpaper Incremental Game)

## 1. Project Overview
- **Concept**: 화이트 건축 모형(디오라마) 스타일의 3D 도시 경영 증분(Idle/Incremental) 게임.
- **Core Differentiators**:
  1. 직각 도로뿐 아니라 **자유곡선(Spline) 도로 및 회전교차로** 건설 지원.
  2. **Tauri** 기반 데스크톱 앱으로, 평소에는 Windows 바탕화면(`WorkerW`) 뒤에서 조용히 살아 움직이는 **라이브 월페이퍼**로 동작하고, 단축키/트레이로 즉시 편집 모드 전환.
  3. **저전력·저점유율 렌더링** (목표: 배경화면 모드 GPU 점유율 5~10% 이하, 30fps 기본 / 절전 15~20fps).

## 2. Visual & Art Direction (Diorama Miniature Look)
컨셉 비주얼의 핵심 요소를 모든 렌더링/에셋 제작 시 유지한다.
- **Palette & Materials**:
  - **건물**: 매트한 화이트/웜 아이보리(`#f3efe8` ~ `#faf7f2`, `roughness: 0.9`, `metalness: 0.0`). 지붕과 벽면의 미세한 명암 차이로 입체감 확보.
  - **창문 & 불빛**: 따뜻한 앰버/옐로우 발광(`#ffe19c` ~ `#ffcf70`, `emissive`), 시간대(낮/노을/밤)에 따라 강도 변화.
  - **도로**: 매트한 다크 아스팔트(`#4b4e57`) + 밝은 보도블록(`#dcd8d0`) + 흰색 점선 차선.
  - **포인트 컬러**: 원색 계열의 미니멀 차량(레드 `#d94343`, 블루 `#3b82d6`, 옐로우 `#e8c443`, 화이트 `#f5f5f5`), 선명한 그린 복셀형 나무/덤불(`#4f8f3c`, `#66ab49`, `#3a702c`), 크래프트 브라운 배송 상자(`#c89b6e`).
- **Camera & Lighting**:
  - 초저 FOV(`20°`) `PerspectiveCamera` 또는 `OrthographicCamera`로 미니어처 원근감 구현.
  - 부드러운 웜 햇빛(`DirectionalLight`, Soft PCF Shadow) + 쿨/뉴트럴 하늘 반사광(`HemisphereLight`).
  - 무거운 실시간 SSAO / 3D DoF 대신 **가벼운 상·하단 2D Tilt-Shift 블러(선택적)** 및 **컨택트 섀도우(Contact Shadow)** 활용.
- **Performance Rules**:
  - 반복 오브젝트(나무, 차량, 보행자, 상자, 건물 부품)는 반드시 `InstancedMesh` 또는 `BatchedMesh`로 배칭.
  - 불필요한 그림자 캐스터 최소화, 섀도우 맵 해상도는 품질 프리셋(`1024` / `2048`)으로 제어.

## 3. Technical Architecture

### 3.1 Tech Stack
- **Frontend / Renderer**: TypeScript, Vite, Three.js
- **Desktop Shell / OS Integration**: Tauri v2 (Rust)
- **State & Persistence**: JSON(초기) → SQLite 또는 버전 관리되는 로컬 JSON + 자동 백업 (Rust 앱 데이터 디렉토리)

### 3.2 Directory Structure (Target)
```text
diorama-city/
├── AGENT.md
├── package.json
├── vite.config.ts
├── tsconfig.json
├── index.html
├── src/
│   ├── main.ts                 # 엔트리포인트 (렌더러, 루프, 컨트롤 연결)
│   ├── style.css               # 최소한의 플로팅 HUD / Tilt-Shift 오버레이
│   ├── engine/
│   │   ├── SceneManager.ts     # WebGLRenderer, Camera, Lighting, Resize, FPS 제한
│   │   ├── CameraController.ts # 아이소메트릭 팬/줌/오빗 + 배경화면 자동 패닝
│   │   └── TimeOfDay.ts        # 낮/노을/밤 라이팅 & 창문 발광 제어
│   ├── world/
│   │   ├── DioramaAssets.ts    # 프로시저럴 건축 모형, 나무, 차량, 일꾼, 상자 생성
│   │   ├── RoadGraph.ts        # (Phase 2) Node-Edge 스플라인 도로 그래프
│   │   ├── RoadMeshBuilder.ts  # (Phase 2) 스플라인 압출 도로 + 교차로/로터리 메시
│   │   └── LotPlacer.ts        # (Phase 3) 도로 법선 오프셋 스냅 + 2D OBB 충돌
│   ├── sim/
│   │   ├── TrafficSim.ts       # 스플라인 t 기반 차량/보행자 주행 & 보간
│   │   └── EconomySim.ts       # (Phase 3) 물류(창고-트럭-상점) & 증분 재화 틱
│   └── ui/
│       └── HudOverlay.ts       # 편집/배경화면 모드 전환, FPS/시간대/품질 컨트롤
└── src-tauri/                  # Tauri v2 Rust 백엔드
    ├── Cargo.toml
    ├── tauri.conf.json
    └── src/
        ├── main.rs
        ├── lib.rs              # Tauri 명령어 (모드 전환, 저장/불러오기)
        └── wallpaper.rs        # (Phase 4) Windows WorkerW 삽입 & 전체화면 감지 절전
```

### 3.3 Core Systems Design
1. **District-Driven Procedural Road System (Phase 2)**
   - 플레이어는 도로를 직접 긋지 않고, 기본 간선 도로(Base Road)가 놓인 맵 위에 **다각형(Polygon)** 또는 **브러쉬(Brush)**로 구역(District)을 그린다.
   - 구역이 확정되면 선택한 패턴 옵션에 따라 내부 도로망이 자동 생성되고, 기존 도로망의 가장 가까운 지점과 진입 도로로 자동 연결된다.
   - **지원 도로 패턴 옵션**:
     - `Grid` (직교 격자): 구역의 주축(가장 긴 변)에 정렬된 직교 도로망.
     - `Organic` (유기적 곡선): 구역 윤곽을 따라 흐르는 스플라인 곡선 + 연결 지선.
     - `Radial` (방사형 로터리): 구역 중심에 회전교차로(Roundabout)를 배치하고 외곽 순환로와 방사형 곡선 도로로 연결.
     - `Loop` (외곽 순환 + 지선): 구역 외곽을 감싸는 순환 도로와 내부 횡단/막다른 길(Cul-de-sac).
   - 도로 데이터는 `RoadGraph`(Node-Edge 스플라인 그래프)로 관리하며, UV `v` 좌표를 누적 길이(m)로 매핑해 곡선에서도 흰색 점선 차선을 유지한다.
2. **Auto Building & Lot Placement (Phase 3)**
   - 자동 생성된 구역 내부 도로의 접선(Tangent)/법선(Normal)을 따라 건물이 자동으로 자라나거나 스냅 배치.
   - 2D OBB + Spatial Hash Grid로 건물·도로·나무 간 충돌 검사.
3. **Decoupled Simulation & Rendering**
   - 경제/생산/오프라인 수익 계산: 고정 틱(1초 1~2회), 렌더링 일시정지 중에도 유지.
   - 시각적 에이전트(차량/일꾼/연기): 도로 스플라인 `t (0..1)` 및 차선 오프셋 보간.
4. **Tauri Desktop Wallpaper & Power Management (Phase 4)**
   - Windows `Progman` → `0x052C` → `WorkerW` 레이어에 `SetParent`로 웹뷰 창 삽입.
   - 트레이 아이콘 및 전역 단축키로 **배경화면 모드(클릭 투과, UI 숨김)** ↔ **편집 모드(상호작용 가능)** 전환.
   - 전체화면 앱 실행 감지 / 화면 잠금 / 배터리 모드 시 렌더링 루프 자동 일시정지(Smart Pause) 및 FPS 캡(`15`/`30`/`60`).

## 4. Roadmap & Milestones
- [x] **Phase 1 — Look & Feel Prototype**: Three.js + Tauri 초기 프로젝트 세팅, 화이트 디오라마 룩·창문 발광·복셀 나무·차량/일꾼·미니어처 카메라/조명·FPS 제한 및 시간대 전환 HUD 구현.
- [ ] **Phase 2 — Zone-Driven Procedural Roads (Current)**:
  - [x] **Step 2-1**: 기존 도로 가장자리 스냅, 곡선 도로 자동 추적, 침범/겹침 실시간 검증 및 구역 패드 확정.
  - [ ] **Step 2-2**: 도로 접면(Shared Edge) 기반 수직 T자 진입로 & 깔끔한 아스팔트 교차로 패드(필렛/정지선).
  - [ ] **Step 2-3**: 컨셉 블록 비율(`70% 블록 / 30% 슬림 도로`)에 맞춘 내부 도로 패턴(`Grid` / `Organic` / `Cul-de-sac` / `Radial`).
  - [ ] **Step 2-4**: 구역 변 드래그 곡선화(Bezier Edge Bending) 및 브러쉬 도구 통합 (후순위).
- [ ] **Phase 3 — Auto Zoning & Incremental Loop**: 구역 타입(주거/상업/물류)별 건물 자동 성장, 창고-일꾼-트럭-상점 물류 순환, 업그레이드/해금 UI, 로컬 세이브/로드.
- [ ] **Phase 4 — Wallpaper Mode & Optimization**: Windows `WorkerW` 바탕화면 통합, 클릭 투과/편집 토글, 전체화면 감지 자동 절전, 부팅 시 자동 실행 및 배포 패키징.

## 5. Conventions
- **TypeScript Strict Mode** 유지, 프레임 루프 내 불필요한 객체(`new THREE.Vector3()`, `new THREE.Matrix4()`) 할당 금지(재사용 풀/임시 변수 사용).
- **저전력 우선**: 새 시각 효과를 추가할 때는 항상 30fps 제한과 GPU 부하 영향을 고려하고, 토글 가능하게 설계한다.
- 모든 Tauri OS 종속 코드(Windows API 등)는 `#[cfg(target_os = "windows")]`로 가드하여 크로스플랫폼 빌드 안정성을 확보한다.
