import * as THREE from 'three';
import { ARButton } from 'three/examples/jsm/webxr/ARButton.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type {
  ServerOrigin,
  ServerSpatialObject,
  Station,
  QrLocation,
  QrWorkerRequest,
  QrWorkerResponse,
  CameraSource,
  WelcomeScreen,
  CompletionScreen
} from '@/types';
import { GUIDE_MODEL_URL, GUIDE_HEAD_HEIGHT_M } from '@/config';
import { XRCameraSource } from '@/platform/XRCameraSource';
import { VideoCameraSource } from '@/platform/VideoCameraSource';
import { createWelcomeScreen } from '@/ui/welcomeScreen';
import { createCompletionScreen } from '@/ui/completionScreen';
import { STATION_CONTENT, STATION_CONFIG } from '@/stations/content';

/**
 * AR station tour.
 *
 * Visitors walk between physical QR codes ("stations"). When a code is seen,
 * its pose in the world is estimated from the 4 corners of the code and a
 * virtual anchor (a guide avatar plus some pinned objects) is placed there.
 *
 * Two platform paths share everything except the camera source:
 *  - 'xr'    : WebXR immersive-ar (Android/Chrome). World tracking is done by
 *              WebXR, so each station is locked once and never moves again.
 *  - 'video' : getUserMedia video + transparent WebGL canvas (iPhone/fallback).
 *              There is no world tracking, so the camera is the world origin
 *              and anchors are re-posed on every QR detection.
 */

export interface ARApplicationOptions {
  /**
   * Factory that creates the QR decode worker.
   * Injected so the application class stays bundler-agnostic
   * (Vite: import WorkerFile from './qr.worker.ts?worker').
   */
  createQrWorker?: () => Worker;
}

type PlatformMode = 'xr' | 'video';

/**
 * Per-frame data the worker reply needs to turn 2D corners into a 3D pose.
 * These are COPIES: XRFrame/XRView objects are only valid inside the frame
 * callback, but the worker answers asynchronously, later.
 */
interface QrPendingPoseContext {
  projectionMatrix: Float32Array;
  viewMatrix: Float32Array;
  camWidth: number;
  camHeight: number;
}

/** Height of the guide's head above its feet, in meters (matches the placeholder). */


export class ARApplication {
  // ---------------------------------------------------------------------------
  // three.js core
  // ---------------------------------------------------------------------------
  private scene!: THREE.Scene;
  private camera!: THREE.PerspectiveCamera;
  private renderer!: THREE.WebGLRenderer;

  // ---------------------------------------------------------------------------
  // Platform state (decided once at startup in init())
  // ---------------------------------------------------------------------------
  private mode: PlatformMode = 'video';
  private xrCamera: XRCameraSource | null = null;
  private videoCamera: VideoCameraSource | null = null;
  /** Video mode only: true once the visitor pressed start and the camera runs. */
  private tourStarted = false;

  // ---------------------------------------------------------------------------
  // Tour state
  // ---------------------------------------------------------------------------
  /** Stations keyed by origin id (= the id encoded in the QR payload). */
  private stations = new Map<string, Station>();
  /** Names of stations locked so far, in order (for the completion summary). */
  private visitedOrder: string[] = [];
  private completionReached = false;

  // ---------------------------------------------------------------------------
  // DOM. The status line and completion UI live in overlayRoot (plain fixed DOM
  // in video mode, the WebXR dom-overlay root in XR mode). The welcome screen
  // is only shown before a session.
  // ---------------------------------------------------------------------------
  private overlayRoot!: HTMLDivElement;
  private statusEl!: HTMLDivElement;
  private welcomeScreen!: WelcomeScreen;
  private completionScreen!: CompletionScreen;

  // ---------------------------------------------------------------------------
  // QR scanning. Camera readback happens on the main thread (WebXR requires the
  // frame callback; video needs a canvas draw); decoding runs in a worker.
  // ---------------------------------------------------------------------------
  private lastQrScan = 0;
  private qrWorker: Worker | null = null;
  /** True while the worker owns an in-flight frame. We never queue a second one. */
  private qrWorkerBusy = false;
  private qrPendingPoseContext: QrPendingPoseContext | null = null;
  private readonly createQrWorker?: () => Worker;

  private readonly gltfLoader = new GLTFLoader();

  // Scratch objects reused every frame to avoid per-frame garbage
  private readonly tmpCamWorld = new THREE.Vector3();
  private readonly tmpCamLocal = new THREE.Vector3();
  private readonly tmpAnchorQuat = new THREE.Quaternion();

  /** Geometries shared by all spatial meshes of the same type. */
  private readonly geometryCache = new Map<string, THREE.BufferGeometry>();

  // ---------------------------------------------------------------------------
  // Tuning
  // ---------------------------------------------------------------------------
  private readonly qrScanIntervalMs = 200;     // XR: scan ~5x per second
  private readonly videoScanIntervalMs = 100;  // video: scan faster for smoother tracking
  private readonly qrMaxWidthPx = 640;         // downscale frames to this width before decoding
  private readonly qrStableSamples = 3;        // consistent detections needed before locking (XR)
  private readonly qrStableToleranceM = 0.05;  // max jump between consecutive samples (XR)
  /** GL textures are bottom-up (flip in XR); canvas pixels are top-down (no flip on video). */
  private readonly flipCameraY = true;
  private readonly gazeFollowSpeed = 0.08;     // how fast the guide tracks the visitor (0..1 per frame)
  private readonly maxHeadPitch = 0.5;         // max head tilt up/down, radians

  /** Server base URL (unused while the origins are mocked). */
  private readonly apiBaseUrl = 'https://api.example.com/ar';

  constructor(options: ARApplicationOptions = {}) {
    this.createQrWorker = options.createQrWorker;

    this.initThree();
    this.createSceneObjects();
    this.createOverlayUI();
    this.initQrWorker();
    this.startLoop();

    // Async startup (platform detection, station loading). Errors must not be
    // swallowed by the floating promise.
    this.init().catch((e) => {
      console.error('AR startup failed', e);
      this.setStatus('Could not start the tour. Please reload.');
      this.overlayRoot.style.display = 'block';
    });

    window.addEventListener('resize', this.onWindowResize);
  }

  /** Stop everything and release resources (call when the app is torn down). */
  dispose(): void {
    window.removeEventListener('resize', this.onWindowResize);
    this.renderer.setAnimationLoop(null);
    this.qrWorker?.terminate();
    this.qrWorker = null;
    this.xrCamera?.dispose();
    this.videoCamera?.dispose();
    this.geometryCache.forEach((g) => g.dispose());
    this.geometryCache.clear();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  /** Whether a tour session is running (XR session presenting / video started). */
  private isActive(): boolean {
    return this.mode === 'video' ? this.tourStarted : this.renderer.xr.isPresenting;
  }

  // ---------------------------------------------------------------------------
  // Startup: detect platform, load stations, show welcome + start control
  // ---------------------------------------------------------------------------
  private async init(): Promise<void> {
    this.mode = await this.detectPlatform();

    const origins = await this.fetchServerOrigins();
    for (const origin of origins) {
      this.createStation(origin);
    }

    // The welcome screen takes an optional options object ({ title?, logoUrl? }).
    this.welcomeScreen = createWelcomeScreen();

    if (this.mode === 'xr') {
      this.xrCamera = new XRCameraSource(this.renderer);
      this.setupARButton(); // ARButton becomes the welcome screen's start button
    } else {
      this.videoCamera = new VideoCameraSource();
      this.setupVideoStartButton();
    }
  }

  /** Prefer WebXR immersive-ar when the browser supports it, else plain video. */
  private async detectPlatform(): Promise<PlatformMode> {
    try {
      if ('xr' in navigator) {
        const supported = await navigator.xr!.isSessionSupported('immersive-ar');
        if (supported) return 'xr';
      }
    } catch {
      /* fall through to video */
    }
    return 'video';
  }

  /** iPhone path: our own start button requests the camera (needs a user gesture). */
  private setupVideoStartButton(): void {
    const btn = document.createElement('button');
    btn.id = 'StartButton';
    btn.textContent = '\u25B6 Start the tour';
    this.welcomeScreen.mountStartButton(btn);
    btn.addEventListener('click', () => void this.startVideoMode());
  }

  private async startVideoMode(): Promise<void> {
    if (!this.videoCamera) return;
    try {
      await this.videoCamera.start();
    } catch (e) {
      console.warn('Camera access failed', e);
      this.setStatus('Camera access was denied. Please allow the camera and reload.');
      this.overlayRoot.style.display = 'block';
      return;
    }

    this.tourStarted = true;
    this.welcomeScreen.hide();
    this.overlayRoot.style.display = 'block';

    // Layering: <video> behind, transparent WebGL canvas in front
    const canvas = this.renderer.domElement;
    canvas.style.cssText += ';position:fixed;inset:0;z-index:1;';

    // Wait a tick so videoWidth/Height are known, then match the frustum
    requestAnimationFrame(() => this.updateVideoCameraFrustum());

    this.setStatus('Point the camera at a station QR code…');
  }

  /**
   * Match the three.js camera to the camera image so virtual objects line up
   * with it. The video is rendered with object-fit: cover, which crops the
   * frame when the screen aspect differs from the frame aspect, so the
   * *visible* horizontal FOV (not the full-frame one) must be matched:
   *
   *  - screen narrower than the frame (portrait phone): width is cropped,
   *    visible hFOV shrinks by screenAspect / frameAspect;
   *  - screen wider (landscape phone): height is cropped, visible hFOV = hFOV.
   *
   * three.js wants a vertical FOV, so the result is converted via the aspect.
   */
  private updateVideoCameraFrustum(): void {
    if (this.mode !== 'video' || !this.videoCamera) return;

    const screenAspect = window.innerWidth / window.innerHeight;
    const frameAspect = this.videoCamera.frameAspect;
    const tanHalfH = Math.tan(this.videoCamera.horizontalFovRad / 2);
    const visibleFraction = Math.min(1, screenAspect / frameAspect);
    const tanHalfVisibleH = tanHalfH * visibleFraction;

    this.camera.fov = (2 * Math.atan(tanHalfVisibleH / screenAspect) * 180) / Math.PI;
    this.camera.aspect = screenAspect;
    this.camera.updateProjectionMatrix();
  }

  // ---------------------------------------------------------------------------
  // QR worker
  // ---------------------------------------------------------------------------
  private initQrWorker(): void {
    if (!this.createQrWorker) {
      console.warn('No createQrWorker provided; QR scanning disabled.');
      return;
    }
    try {
      this.qrWorker = this.createQrWorker();

      this.qrWorker.onmessage = (event: MessageEvent<QrWorkerResponse>) => {
        this.qrWorkerBusy = false;
        this.handleQrWorkerResult(event.data);
      };

      this.qrWorker.onerror = (err) => {
        console.warn('QR worker error; QR scanning disabled', err);
        this.qrWorker?.terminate();
        this.qrWorker = null;
        this.qrWorkerBusy = false;
        this.setStatus('QR scanning failed on this device.');
      };
    } catch (e) {
      console.warn('Could not start QR worker; QR scanning disabled', e);
      this.qrWorker = null;
    }
  }

  /**
   * Called on the main thread when the worker has decoded a frame.
   * This runs outside the XR frame callback (XRFrame is invalid here), so
   * pose estimation uses the matrices copied into the pending context.
   */
  private handleQrWorkerResult(result: QrWorkerResponse): void {
    const ctx = this.qrPendingPoseContext;
    this.qrPendingPoseContext = null;

    if (!ctx || !result.found || !result.data || !result.location) return;

    const station = this.stationFromPayload(result.data);
    if (!station) return;

    // XR: a locked station is final, ignore further detections.
    // Video: keep going, the anchor must follow the code while it is visible.
    if (station.locked && this.mode === 'xr') return;

    const scale = Math.min(1, this.qrMaxWidthPx / ctx.camWidth);

    const pose = this.estimateQrPose(
      result.location,
      scale,
      ctx.camWidth,
      ctx.camHeight,
      ctx.projectionMatrix,
      ctx.viewMatrix,
      station.origin.qrWidthM
    );
    if (!pose) return;

    this.handleQrPose(station, pose);
  }

  // ---------------------------------------------------------------------------
  // three.js / DOM setup
  // ---------------------------------------------------------------------------
  private initThree(): void {
    this.scene = new THREE.Scene();

    this.camera = new THREE.PerspectiveCamera(
      70,
      window.innerWidth / window.innerHeight,
      0.01,
      20
    );

    // alpha: true so the camera video shows through in video mode
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(window.devicePixelRatio);
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.xr.enabled = true;
    document.body.appendChild(this.renderer.domElement);

    this.renderer.xr.addEventListener('sessionstart', () => this.onSessionStart());
    this.renderer.xr.addEventListener('sessionend', () => this.onSessionEnd());
  }

  private onSessionStart(): void {
    this.overlayRoot.style.display = 'block';
    this.welcomeScreen.hide();

    const session = this.renderer.xr.getSession() as any;
    const features: string[] | undefined = session?.enabledFeatures;

    // camera-access lets us read the live camera image to decode QR codes.
    // If the browser doesn't report enabledFeatures, optimistically assume yes.
    const cameraGranted = features ? features.includes('camera-access') : true;
    const XRWebGLBindingCtor = (window as any).XRWebGLBinding;
    this.xrCamera?.clearBinding();

    if (cameraGranted && XRWebGLBindingCtor && this.xrCamera) {
      try {
        this.xrCamera.setBinding(new XRWebGLBindingCtor(session, this.renderer.getContext()));
      } catch (e) {
        console.warn('Could not create XRWebGLBinding; QR scanning disabled', e);
      }
    }

    this.setStatus(
      this.xrCamera
        ? 'Point the camera at a station QR code…'
        : 'QR scanning not available on this device.'
    );
  }

  private onSessionEnd(): void {
    this.overlayRoot.style.display = 'none';
    this.welcomeScreen.show();
    this.xrCamera?.clearBinding();

    // Drop the pending context so a late worker reply is ignored. qrWorkerBusy
    // is deliberately NOT reset: the worker clears it itself when it answers,
    // otherwise a stale reply could be paired with the next session's frame.
    this.qrPendingPoseContext = null;
    this.resetStations();
  }

  private createSceneObjects(): void {
    const light = new THREE.HemisphereLight(0xffffff, 0xbbbbff, 1);
    light.position.set(0.5, 1, 0.25);
    this.scene.add(light);
  }

  /**
   * Status line + completion UI host. In XR mode this root is also the
   * WebXR dom-overlay; in video mode it is just fixed DOM.
   */
  private createOverlayUI(): void {
    this.overlayRoot = document.createElement('div');
    this.overlayRoot.style.cssText =
      'display:none;position:fixed;top:12px;left:12px;right:12px;z-index:10;font:14px sans-serif;';

    this.statusEl = document.createElement('div');
    this.statusEl.style.cssText =
      'display:inline-block;padding:8px 12px;border-radius:8px;' +
      'background:rgba(0,0,0,0.65);color:#fff;';

    document.body.appendChild(this.overlayRoot);

    // The screen wires its own buttons. It takes an optional options object
    // ({ logoUrl? }) and no longer needs the visited-stations getter.
    this.completionScreen = createCompletionScreen();
    this.overlayRoot.appendChild(this.completionScreen.element);
  }

  private setStatus(text: string): void {
    this.statusEl.textContent = text;
  }

  /**
   * Android path: create ARButton and mount it into the welcome card as the
   * "Start the tour" control (its click is the user gesture WebXR needs).
   */
  private setupARButton(): void {
    const sessionInit = {
      optionalFeatures: ['dom-overlay', 'camera-access'],
      domOverlay: { root: this.overlayRoot }
    };

    document.body.appendChild(ARButton.createButton(this.renderer, sessionInit));

    const btn = document.getElementById('ARButton');
    if (btn) {
      btn.textContent = '\u25B6 Start the tour';
      this.welcomeScreen.mountStartButton(btn);
    }
  }

  // ---------------------------------------------------------------------------
  // Stations
  // ---------------------------------------------------------------------------
  private async fetchServerOrigins(): Promise<ServerOrigin[]> {
    try {
      // Real call would look like:
      // const res = await fetch(this.apiBaseUrl + '/origins');
      // return (await res.json()) as ServerOrigin[];

      // Mock server response. The QR code of each station contains a URL with
      // its id as parameter, e.g. "https://yourapp.example/ar?station=origin_lobby_01"
      return [
        // {
        // id: 'origin_lobby_01',
        // name: 'Entrance',
        // qrWidthM: 0.12,
        // mount: 'wall',
        // guideOffset: { x: 0.12, y: 0.15, z: 0 },
        // guideScale: 1.0,
        // guideColor: '#3377ff',
        // anchoredObjects: [
        //   { id: 'obj_1', type: 'cube', offset: { x: 0.2, y: 0.05, z: -0.4 }, color: '#00ffcc' },
        // { id: 'obj_2', type: 'sphere', offset: { x: -0.3, y: 0.1, z: -0.6 }, color: '#ff0077' }
        // ]
        // },
        {
          id: 'origin_exhibit_a',
          name: 'Exhibit A',
          qrWidthM: 0.12,
          mount: 'flat',
          guideOffset: { x: -0.05, y: 0, z: 0 },
          guideScale: 0.05,
          guideColor: '#ff7733',
          guideModelUrl: GUIDE_MODEL_URL, // this station's guide uses the GLB model
          anchoredObjects: []
        }
      ];
    } catch (err) {
      console.error('Failed to load server spatial origins:', err);
      return [];
    }
  }

  /**
   * Build the anchor group, guide avatar and pinned objects for one station.
   * The anchor stays hidden until the physical code has been found.
   *
   * Hierarchy: anchor (posed from the QR code)
   *              ├─ objects (pinned meshes)
   *              └─ avatar > gaze > head
   */
  private createStation(origin: ServerOrigin): void {
    const anchor = new THREE.Group();
    anchor.visible = false;

    const objects = new THREE.Group();
    for (const o of origin.anchoredObjects) {
      const mesh = this.createSpatialMesh(o);
      mesh.position.set(o.offset.x, o.offset.y, o.offset.z);
      objects.add(mesh);
    }

    const { avatar, gaze, head, placeholder } = this.createGuideAvatar(origin.guideColor);
    avatar.position.set(origin.guideOffset.x, origin.guideOffset.y, origin.guideOffset.z);
    avatar.scale.setScalar(origin.guideScale ?? 1);
    if (origin.guideModelUrl) {
      void this.loadGuideModel(head, placeholder, origin.guideModelUrl);
    }

    anchor.add(objects, avatar);
    this.scene.add(anchor);

    this.stations.set(origin.id, {
      origin,
      anchor,
      objects,
      avatar,
      gaze,
      head,
      currentYaw: 0,
      headPitch: 0,
      qrSamples: [],
      locked: false
    });
  }

  /**
   * Guide avatar (feet at local y = 0).
   *
   * Hierarchy: avatar (positioned at guideOffset)
   *              > gaze (yaws toward the visitor)
   *                > head (tilts toward the camera height) > placeholder (+ GLB later)
   *
   * +Z of the gaze/head groups is the guide's "face" direction.
   * The placeholder geometry can be replaced by a GLB: keep the gaze/head groups.
   */
  private createGuideAvatar(color = '#3377ff'): {
    avatar: THREE.Group;
    gaze: THREE.Group;
    head: THREE.Group;
    placeholder: THREE.Group;
  } {
    const avatar = new THREE.Group();
    const gaze = new THREE.Group();
    const head = new THREE.Group();
    // All placeholder visuals in one group, so a loaded GLB can hide them at once.
    const placeholder = new THREE.Group();

    const body = new THREE.Mesh(
      new THREE.CapsuleGeometry(0.08, 0.25, 4, 12),
      new THREE.MeshStandardMaterial({ color: new THREE.Color(color) })
    );
    body.position.y = 0.205;

    const headMesh = new THREE.Mesh(
      new THREE.SphereGeometry(0.07, 16, 16),
      new THREE.MeshStandardMaterial({ color: 0xffd9b3 })
    );
    headMesh.position.y = GUIDE_HEAD_HEIGHT_M;

    // Eyes on the +Z side of the head so the facing direction is visible
    const eyeMat = new THREE.MeshBasicMaterial({ color: 0x111111 });
    const eyeGeo = new THREE.SphereGeometry(0.012, 8, 8);
    const eyeL = new THREE.Mesh(eyeGeo, eyeMat);
    eyeL.position.set(-0.028, 0.45, 0.062);
    const eyeR = new THREE.Mesh(eyeGeo, eyeMat);
    eyeR.position.set(0.028, 0.45, 0.062);

    placeholder.add(body, headMesh, eyeL, eyeR);
    head.add(placeholder);
    gaze.add(head);
    avatar.add(gaze);
    return { avatar, gaze, head, placeholder };
  }

  /**
   * Load a GLB guide model into the head group (so gaze yaw and head tilt keep
   * working). Model conventions: +Z = facing direction, feet at y = 0,
   * real-world meters (see src/config.ts). Falls back to the placeholder on failure.
   */
  private async loadGuideModel(
    head: THREE.Group,
    placeholder: THREE.Group,
    url: string
  ): Promise<void> {
    try {
      const gltf = await this.gltfLoader.loadAsync(url);
      placeholder.visible = false;
      head.add(gltf.scene);
    } catch (e) {
      console.warn('Guide model failed to load; keeping placeholder avatar:', url, e);
    }
  }

  /** Simple primitive for a server-defined object. Geometry is shared per type. */
  private createSpatialMesh(data: ServerSpatialObject): THREE.Mesh {
    const type = data.type === 'sphere' || data.type === 'cylinder' ? data.type : 'cube';

    let geo = this.geometryCache.get(type);
    if (!geo) {
      switch (type) {
        case 'sphere':
          geo = new THREE.SphereGeometry(0.06, 16, 16);
          break;
        case 'cylinder':
          geo = new THREE.CylinderGeometry(0.05, 0.05, 0.1, 16);
          break;
        default:
          geo = new THREE.BoxGeometry(0.1, 0.1, 0.1);
      }
      this.geometryCache.set(type, geo);
    }

    // Materials are per object because each has its own color
    const mat = new THREE.MeshStandardMaterial({ color: new THREE.Color(data.color) });
    return new THREE.Mesh(geo, mat);
  }

  /**
   * Show the station and mark it as found.
   *
   * XR: called once, after the QR pose was confirmed stable. The tracked
   * anchor never moves again.
   *
   * Video: called on the first detection; handleQrPose keeps updating the pose
   * on every later detection.
   */
  private finalizeLock(station: Station): void {
    // The WebXR QR frame has its Y axis along the code's normal. For a code
    // mounted on a wall, tilt the pinned objects so they sit on the wall.
    const upright = station.origin.mount === 'wall' ? -Math.PI / 2 : 0;
    station.objects.rotation.set(upright, 0, 0);

    station.anchor.visible = true;
    station.locked = true;
    station.qrSamples = [];

    this.visitedOrder.push(station.origin.name);
    const total = this.stations.size;
    this.setStatus(
      'Locked: ' + station.origin.name +
        ' (' + this.visitedOrder.length + '/' + total + ')' +
        (this.visitedOrder.length < total ? ' — find the next QR code!' : '')
    );

    // Tour complete: show the small non-blocking banner with a "Finish tour"
    // button. The full summary opens only when the visitor taps it.
    if (this.visitedOrder.length >= total) {
      this.completionScreen.showBanner();
      return;
    }

    // Add selfie button when station is locked
    this.showSelfieButton(station);

    // Show tracking cue when needed
    this.showTrackingCue();

    // Show speech bubble with guide message specific to this station
    const stationId = station.origin.id;
    const content = STATION_CONTENT[stationId];
    if (content) {
      this.showSpeechBubble(station, content.guideMessage);
    } else {
      this.showSpeechBubble(station, `Welcome to ${station.origin.name}!`);
    }

    // Apply station-specific configuration
    const config = STATION_CONFIG[stationId];
    if (config) {
      // Update guide color or model if needed
      if (config.guideColor) {
        // This would update the guide's appearance
        console.log(`Setting guide color for ${stationId} to ${config.guideColor}`);
      }
      if (config.guideModelUrl) {
        // This would load a custom guide model
        console.log(`Loading custom guide model for ${stationId}`);
      }
    }
  }

  /** Back to the initial state (after an XR session ended). */
  private resetStations(): void {
    this.stations.forEach((s) => {
      s.locked = false;
      s.qrSamples = [];
      s.anchor.visible = false;
      s.currentYaw = 0;
      s.headPitch = 0;
      s.gaze.rotation.set(0, 0, 0);
      s.head.rotation.set(0, 0, 0);
    });
    this.visitedOrder = [];
    this.completionReached = false;
    this.completionScreen.hideAll();
  }

  // ---------------------------------------------------------------------------
  // Frame loop
  // ---------------------------------------------------------------------------
  private startLoop(): void {
    this.renderer.setAnimationLoop((_time: number, frame?: XRFrame) => {
      if (this.mode === 'xr') {
        // `frame` is only defined while an XR session is running
        if (frame) this.updateQrScan(frame);
      } else {
        this.updateQrScanVideo();
      }
      this.updateAvatarGaze();
      this.render();
    });
  }

  /**
   * Every frame, each locked station's guide stands upright in world space
   * and turns to face the visitor:
   *
   *  1. the avatar root counter-rotates against the anchor, so the guide stands
   *     upright no matter how the QR frame is oriented (table or wall);
   *  2. the gaze group yaws around its own vertical axis toward the camera,
   *     shortest-path damped, so the head visibly "moves" its gaze;
   *  3. the head group tilts up/down toward the camera height (clamped).
   *
   * In video mode the scene camera sits at the world origin, so the "camera
   * world position" is simply where the visitor holds the phone.
   */
  private updateAvatarGaze(): void {
    if (!this.isActive()) return;

    this.camera.getWorldPosition(this.tmpCamWorld);

    this.stations.forEach((s) => {
      if (!s.locked) return;

      // 1. Stand upright: cancel the anchor's world rotation (the avatar is a
      //    direct child of the anchor).
      s.anchor.getWorldQuaternion(this.tmpAnchorQuat);
      s.avatar.quaternion.copy(this.tmpAnchorQuat).invert();
      s.avatar.updateMatrixWorld(true);

      // 2. Camera position in the avatar's local (upright) space
      this.tmpCamLocal.copy(this.tmpCamWorld);
      s.avatar.worldToLocal(this.tmpCamLocal);
      const camLocal = this.tmpCamLocal;

      // 3. Yaw so the face (+Z) points at the visitor: shortest arc, damped
      const targetYaw = Math.atan2(camLocal.x, camLocal.z);
      let delta = targetYaw - s.currentYaw;
      delta = Math.atan2(Math.sin(delta), Math.cos(delta)); // wrap to [-PI, PI]
      s.currentYaw += delta * this.gazeFollowSpeed;
      s.gaze.rotation.set(0, s.currentYaw, 0);

      // 4. Tilt the head toward the camera height, clamped and damped
      const dxz = Math.hypot(camLocal.x, camLocal.z);
      let targetPitch = Math.atan2(camLocal.y - GUIDE_HEAD_HEIGHT_M, dxz);
      targetPitch = Math.max(-this.maxHeadPitch, Math.min(this.maxHeadPitch, targetPitch));
      s.headPitch += (targetPitch - s.headPitch) * this.gazeFollowSpeed;
      s.head.rotation.set(-s.headPitch, 0, 0);
    });
  }

  // ---------------------------------------------------------------------------
  // QR scanning dispatch: grab a frame from the active camera source and hand
  // the pixels to the worker. Decoding/locking happens in the worker reply.
  // ---------------------------------------------------------------------------
  private updateQrScan(frame: XRFrame): void {
    const refSpace = this.renderer.xr.getReferenceSpace();
    this.xrCamera?.beginFrame(frame, refSpace);

    // XR locks are permanent: stop scanning once every station is found
    let anyUnlocked = false;
    this.stations.forEach((s) => {
      if (!s.locked) anyUnlocked = true;
    });
    if (!anyUnlocked) return;

    this.scanFromSource(this.xrCamera, this.qrScanIntervalMs, this.flipCameraY);
  }

  private updateQrScanVideo(): void {
    if (!this.tourStarted) return;
    // Video: keep scanning even locked stations, so anchors stay glued to
    // their codes while visible (there is no other world tracking here).
    this.scanFromSource(this.videoCamera, this.videoScanIntervalMs, false);
  }

  private scanFromSource(source: CameraSource | null, intervalMs: number, flipY: boolean): void {
    if (!source || !this.qrWorker) return;

    // Throttle
    const now = performance.now();
    if (now - this.lastQrScan < intervalMs) return;
    this.lastQrScan = now;

    // Never queue frames: if the worker is still busy, skip this scan
    if (this.qrWorkerBusy) return;

    const camFrame = source.grab();
    if (!camFrame) return;

    this.qrWorkerBusy = true;

    this.qrPendingPoseContext = {
      projectionMatrix: camFrame.projection,
      viewMatrix: camFrame.view,
      camWidth: camFrame.width,
      camHeight: camFrame.height
    };

    const message: QrWorkerRequest = {
      pixels: camFrame.data,
      width: camFrame.width,
      height: camFrame.height,
      maxWidthPx: this.qrMaxWidthPx,
      flipY
    };

    // Transfer (not copy) the pixel buffer to the worker
    this.qrWorker.postMessage(message, [camFrame.data.buffer]);
  }

  /**
   * The QR must hold a URL with the station parameter,
   * e.g. https://yourapp.example/ar?station=origin_lobby_01
   * A bare station id as raw payload is accepted too.
   */
  private stationFromPayload(payload: string): Station | undefined {
    let id = payload.trim();
    try {
      const fromUrl = new URL(payload).searchParams.get('station');
      if (fromUrl) id = fromUrl;
    } catch {
      /* not a URL: use the raw payload */
    }
    return this.stations.get(id);
  }

  // ---------------------------------------------------------------------------
  // Pose estimation
  // ---------------------------------------------------------------------------

  /**
   * Estimate the QR code's pose in world coordinates from its 4 corners.
   *
   * The code is a planar square of known size, so the homography between the
   * square and its image gives rotation + translation relative to the camera.
   * XR: viewMatrix maps camera -> reference space.
   * Video: the camera IS the world (identity view), so the result is directly
   * the anchor's world pose.
   *
   * @param loc   corner positions in the (downscaled) image the worker decoded
   * @param scale downscale factor applied before decoding (1 = full size)
   * @param sizeM physical side length of the printed code, in meters
   */
  private estimateQrPose(
    loc: QrLocation,
    scale: number,
    imgW: number,
    imgH: number,
    projection: ArrayLike<number>,
    viewMatrix: ArrayLike<number>,
    sizeM: number
  ): THREE.Matrix4 | null {
    const P = projection as Float32Array;
    const half = sizeM / 2;

    // Pixel (downscaled image) -> normalized camera-plane coords (x/z, y/z),
    // using the camera intrinsics encoded in the projection matrix.
    const toNorm = (pt: { x: number; y: number }): [number, number] => {
      const px = pt.x / scale; // back to full-resolution pixels
      const py = pt.y / scale;
      const ndcX = (2 * px) / imgW - 1;
      const ndcY = 1 - (2 * py) / imgH;
      const xn = (ndcX + P[8]) / P[0];
      const yn = (ndcY + P[9]) / P[5];
      return [xn, -yn]; // -yn: image y points down in the CV convention
    };

    // Plane coordinates in units of half the code size: TL, TR, BR, BL
    const plane: [number, number][] = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    const image: [number, number][] = [
      toNorm(loc.topLeftCorner),
      toNorm(loc.topRightCorner),
      toNorm(loc.bottomRightCorner),
      toNorm(loc.bottomLeftCorner)
    ];

    const h = this.solveHomography(plane, image);
    if (!h) return null;

    // Homography columns are ~ [half*r1, half*r2, t] up to a common scale
    const g1 = new THREE.Vector3(h[0], h[3], h[6]);
    const g2 = new THREE.Vector3(h[1], h[4], h[7]);
    const g3 = new THREE.Vector3(h[2], h[5], 1);

    // Recover the scale from the known physical size
    const mu = (half * 2) / (g1.length() + g2.length());
    const t = g3.clone().multiplyScalar(mu);
    if (t.z < 0) {
      // A homography is defined up to sign: the code must be in front of the camera
      t.negate();
      g1.negate();
      g2.negate();
    }

    // Orthonormal axes of the code in the camera frame
    // (CV convention: x right, y down, z forward)
    const xAxis = g1.clone().normalize();
    const zAxis = g2.clone().sub(xAxis.clone().multiplyScalar(xAxis.dot(g2))).normalize();
    const yAxis = new THREE.Vector3().crossVectors(zAxis, xAxis); // code normal, toward the camera

    // CV camera frame -> three.js camera frame (x right, y up, z backward)
    const flip = (v: THREE.Vector3) => new THREE.Vector3(v.x, -v.y, -v.z);
    const markerInCamera = new THREE.Matrix4().makeBasis(flip(xAxis), flip(yAxis), flip(zAxis));
    markerInCamera.setPosition(flip(t));

    // Camera frame -> world
    return ARApplication.toMatrix4(viewMatrix).multiply(markerInCamera);
  }

  /**
   * Solve the 8-unknown homography from 4 point pairs (Gauss-Jordan with
   * partial pivoting). Returns [h11,h12,h13,h21,h22,h23,h31,h32] (h33 = 1),
   * or null if the points are degenerate (e.g. collinear corners).
   */
  private solveHomography(src: [number, number][], dst: [number, number][]): number[] | null {
    // Each point pair yields two linear equations; last column is the RHS
    const A: number[][] = [];
    for (let i = 0; i < 4; i++) {
      const [a, b] = src[i];
      const [u, v] = dst[i];
      A.push([a, b, 1, 0, 0, 0, -u * a, -u * b, u]);
      A.push([0, 0, 0, a, b, 1, -v * a, -v * b, v]);
    }

    for (let col = 0; col < 8; col++) {
      // Pick the row with the largest pivot for numerical stability
      let pivot = col;
      for (let r = col + 1; r < 8; r++) {
        if (Math.abs(A[r][col]) > Math.abs(A[pivot][col])) pivot = r;
      }
      if (Math.abs(A[pivot][col]) < 1e-12) return null;
      [A[col], A[pivot]] = [A[pivot], A[col]];

      // Normalize the pivot row, then eliminate the column from all other rows
      const div = A[col][col];
      for (let k = col; k < 9; k++) A[col][k] /= div;

      for (let r = 0; r < 8; r++) {
        if (r === col) continue;
        const f = A[r][col];
        if (f === 0) continue;
        for (let k = col; k < 9; k++) A[r][k] -= f * A[col][k];
      }
    }
    return A.map((row) => row[8]);
  }

  /**
   * React to a freshly estimated QR pose.
   *
   * XR: only lock once several consecutive detections agree, to avoid locking
   * onto a bad frame. A jump larger than the tolerance restarts the count.
   *
   * Video: the pose IS the tracking. Apply it on every detection and show the
   * station on the first one. When the code leaves the frame the anchor simply
   * stays at its last pose.
   */
  private handleQrPose(station: Station, pose: THREE.Matrix4): void {
    if (this.mode === 'video') {
      this.applyAnchorMatrix(station.anchor, pose);
      if (!station.locked) {
        this.finalizeLock(station);
      }
      return;
    }

    const pos = new THREE.Vector3().setFromMatrixPosition(pose);
    const last = station.qrSamples[station.qrSamples.length - 1];

    if (last) {
      const lastPos = new THREE.Vector3().setFromMatrixPosition(last);
      if (lastPos.distanceTo(pos) > this.qrStableToleranceM) {
        station.qrSamples = []; // jumped: start over
      }
    }
    station.qrSamples.push(pose);

    this.setStatus(
      'Found ' + station.origin.name + '… hold steady (' +
      station.qrSamples.length + '/' + this.qrStableSamples + ')'
    );

    if (station.qrSamples.length < this.qrStableSamples) return;

    this.applyAnchorMatrix(station.anchor, pose);
    this.finalizeLock(station);
  }

  /** Copy a world-space pose matrix into a group's position/rotation/scale. */
  private applyAnchorMatrix(anchor: THREE.Group, m: THREE.Matrix4): void {
    m.decompose(anchor.position, anchor.quaternion, anchor.scale);
    anchor.updateMatrixWorld(true);
  }

  private static toMatrix4(m: ArrayLike<number>): THREE.Matrix4 {
    return new THREE.Matrix4().fromArray(Array.from(m));
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------
  private render(): void {
    this.renderer.render(this.scene, this.camera);
  }

  /**
   * Arrow function so the same reference can be passed to both
   * addEventListener and removeEventListener (see dispose()).
   */
  private readonly onWindowResize = (): void => {
    this.camera.aspect = window.innerWidth / window.innerHeight;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    // In video mode the FOV depends on the aspect, so recompute it
    this.updateVideoCameraFrustum();
  };

  /**
   * Show a selfie button when a station is locked
   */
  private showSelfieButton(station: Station): void {
    // Remove any existing selfie buttons
    const existingButtons = document.querySelectorAll('.selfie-button');
    existingButtons.forEach(btn => btn.remove());

    // Create new selfie button
    const button = document.createElement('button');
    button.textContent = '📸 Take Selfie';
    button.className = 'selfie-button';
    button.onclick = () => this.takeSelfie(station);

    // Add to body
    document.body.appendChild(button);
  }

  /**
   * Handle taking a selfie
   */
  private takeSelfie(station: Station): void {
    alert(`📸 Selfie taken at ${station.origin.name}!`);
    console.log(`Taking selfie at station: ${station.origin.name}`);
  }

  /**
   * Show visual cue when tracking is lost
   */
  private showTrackingCue(): void {
    // Remove any existing cues
    const existingCue = document.querySelector('.tracking-cue');
    if (existingCue) {
      existingCue.remove();
    }

    // Create tracking cue
    const cue = document.createElement('div');
    cue.className = 'tracking-cue';
    cue.textContent = '📍 Point camera at QR code to recenter';
    
    // Style the cue
    Object.assign(cue.style, {
      position: 'absolute',
      top: '20px',
      left: '50%',
      transform: 'translateX(-50%)',
      padding: '10px 20px',
      background: 'rgba(0, 0, 0, 0.7)',
      color: 'white',
      borderRadius: '20px',
      fontSize: '14px',
      zIndex: '200',
      backdropFilter: 'blur(5px)'
    });

    document.body.appendChild(cue);
    
    // Auto-hide after 3 seconds
    setTimeout(() => {
      if (cue.parentNode) {
        cue.remove();
      }
    }, 3000);
  }

  /**
   * Show 3D speech bubble for guide communication
   */
  private showSpeechBubble(station: Station, message: string): void {
    // This would create a 3D speech bubble next to the guide avatar
    console.log(`Speech bubble for ${station.origin.name}: ${message}`);
    
    // In a real implementation, this would create a 3D element in the scene
    const bubble = document.createElement('div');
    bubble.className = 'speech-bubble';
    bubble.textContent = message;
    
    Object.assign(bubble.style, {
      position: 'absolute',
      bottom: '100px',
      left: '50%',
      transform: 'translateX(-50%)',
      padding: '8px 16px',
      background: 'rgba(255, 255, 255, 0.9)',
      borderRadius: '16px',
      fontSize: '14px',
      zIndex: '150',
      boxShadow: '0 2px 8px rgba(0,0,0,0.2)'
    });

    document.body.appendChild(bubble);
    
    // Auto-hide after 5 seconds
    setTimeout(() => {
      if (bubble.parentNode) {
        bubble.remove();
      }
    }, 5000);
  }

  /**
   * Show permission prompt
   */
  private showPermissionPrompt(): void {
    // Remove any existing prompts
    const existingPrompt = document.querySelector('.permission-prompt');
    if (existingPrompt) {
      existingPrompt.remove();
    }

    // Create permission prompt
    const prompt = document.createElement('div');
    prompt.className = 'permission-prompt';
    prompt.innerHTML = `
      <div style="position: fixed; top: 0; left: 0; width: 100%; height: 100%; background: rgba(0,0,0,0.8); z-index: 300; display: flex; align-items: center; justify-content: center;">
        <div style="background: white; padding: 30px; border-radius: 10px; text-align: center; max-width: 400px;">
          <h3>Permission Required</h3>
          <p>This app needs camera and motion access to work properly.</p>
          <p>These permissions are only used for AR tracking and content delivery.</p>
          <button onclick="this.closest('.permission-prompt').remove()" style="margin-top: 20px; padding: 10px 20px; background: #4A90E2; color: white; border: none; border-radius: 5px; cursor: pointer;">Got it</button>
        </div>
      </div>
    `;

    document.body.appendChild(prompt);
  }
}
