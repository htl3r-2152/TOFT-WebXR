import * as THREE from "three";
import { ARButton } from "three/examples/jsm/webxr/ARButton.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import type {
  ServerOrigin,
  ServerSpatialObject,
  Station,
  QrLocation,
  QrWorkerRequest,
  QrWorkerResponse,
  CameraSource,
  WelcomeScreen,
} from "@/types";
import { GUIDE_MODEL_URL, GUIDE_HEAD_HEIGHT_M } from "@/config";
import { XRCameraSource } from "@/platform/XRCameraSource";
import { VideoCameraSource } from "@/platform/VideoCameraSource";
import { createWelcomeScreen } from "@/ui/welcomeScreen";
import { createCompletionScreen, type TourCompletionScreen } from "@/ui/completionScreen";
import { STATION_CONTENT, STATION_CONFIG, GUIDE_NAME } from "@/stations/content";
import { openSelfieStudio, type SelfieStudio } from "@/selfieStudio";
import { findGuideBones, applyGuideMotion, type GuideBones } from "@/guideMotion";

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

type PlatformMode = "xr" | "video";

/**
 * WebXR Anchors module ("anchors" feature, Chrome on Android). Declared locally
 * and reached through a cast, so it works whether or not @types/webxr has it.
 */
interface XRAnchorLike {
  readonly anchorSpace: XRSpace;
  delete(): void;
}
interface XRFrameAnchorsApi {
  createAnchor?: (pose: XRRigidTransform, space: XRSpace) => Promise<XRAnchorLike> | undefined;
  trackedAnchors?: { has(anchor: XRAnchorLike): boolean };
}

/** Video mode: displayed (eased) anchor pose + the latest measured target. */
interface VideoPoseState {
  pos: THREE.Vector3;
  quat: THREE.Quaternion;
  targetPos: THREE.Vector3;
  targetQuat: THREE.Quaternion;
  jump: THREE.Vector3 | null;
  jumpCount: number;
  /** performance.now() of the last accepted detection. */
  seenMs: number;
}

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

/**
 * A 3D speech bubble above a guide. It plays the station's dialogue page by
 * page, typed out like in a game: letter by letter with pauses after
 * punctuation, a blinking arrow when a page is done, auto-advance after a
 * reading time, tap to skip.
 */
interface SpeechBubble {
  station: Station;
  sprite: THREE.Sprite;
  canvas: HTMLCanvasElement;
  texture: THREE.CanvasTexture;
  /** Wrapped pages (each page = lines of text). */
  pages: string[][];
  pageIdx: number;
  /** Time (ms after page start) at which each character of the page appears. */
  reveal: number[];
  pageStartMs: number;
  shownChars: number;
  /** When the current page finished typing, or -1 while typing. */
  typedDoneMs: number;
  /** When the bubble disappears (set once the last page is typed), or -1. */
  hideAtMs: number;
  /** True while typing: the guide talks (mouth, gestures). */
  talking: boolean;
  blinkOn: boolean;
  /** Canvas height of one text line area, fixed for all pages. */
  maxPageLines: number;
  color: string;
}

/** Everything that belongs to a loaded GLB guide (filled in after loading). */
interface GuideRig {
  /** True once a GLB replaced the placeholder capsule. */
  hasModel: boolean;
  mixer: THREE.AnimationMixer | null;
  /** Bone at the crown of the head; the speech bubble follows it. */
  headTop: THREE.Object3D | null;
  /** Fallback head height (avatar-local) when no head bone was found. */
  fixedTopY: number | null;
  /** The loaded GLB scene and its bones, for the procedural wave/talk layer. */
  model: THREE.Object3D | null;
  bones: GuideBones | null;
  /** When the greeting wave started (performance.now), or -1. */
  waveStartMs: number;
  /** Smoothed 0..1 weight of the talking gestures. */
  talkWeight: number;
}

export class ARApplication {
  // ---------------------------------------------------------------------------
  // three.js core
  // ---------------------------------------------------------------------------
  private scene!: THREE.Scene;
  private camera!: THREE.PerspectiveCamera;
  private renderer!: THREE.WebGLRenderer;
  private readonly clock = new THREE.Clock();

  // ---------------------------------------------------------------------------
  // Platform state (decided once at startup in init())
  // ---------------------------------------------------------------------------
  private mode: PlatformMode = "video";
  private xrCamera: XRCameraSource | null = null;
  private videoCamera: VideoCameraSource | null = null;
  /** Video mode only: true once the visitor pressed start and the camera runs. */
  private tourStarted = false;

  // ---------------------------------------------------------------------------
  // Tour state
  // ---------------------------------------------------------------------------
  /** Stations keyed by origin id (= the id encoded in the QR payload). */
  private stations = new Map<string, Station>();
  /** Per-station GLB state (animation mixer, head bone, ...), same keys. */
  private rigs = new Map<string, GuideRig>();
  /** Names of stations locked so far, in order (for the completion summary). */
  private visitedOrder: string[] = [];
  /** Selfie studio state. */
  private selfieStudio: SelfieStudio | null = null;
  /** True while the XR session is ended on purpose to free the camera for the selfie. */
  private suspendForSelfie = false;
  /** WebXR session options (re-used to restart the session after the selfie). */
  private sessionInit: (XRSessionInit & { domOverlay?: { root: HTMLElement } }) | null = null;
  /** Last time each station's QR code was decoded (performance.now). */
  private lastQrSeenMs = new Map<string, number>();
  /** XR: since when world tracking is lost (performance.now), or -1. */
  private trackingLostSinceMs = -1;
  private lastFrameMs = performance.now();
  /** Set by the "next station" button: the visitor is looking for the next QR code. */
  private seekingNext = false;
  /** True while the XR session is ended on purpose to show the tour summary. */
  private finishingTour = false;
  /** Stations the visitor moved on from: their guide is hidden. */
  private finishedIds = new Set<string>();
  /** Video mode: smoothed anchor pose per station + a pending big jump to confirm. */
  private videoPoses = new Map<string, VideoPoseState>();
  /** XR: real WebXR anchors per station. ARCore keeps correcting them as its map improves. */
  private xrAnchors = new Map<string, XRAnchorLike>();
  /** XR: anchor poses waiting to be created (createAnchor only works inside the frame callback). */
  private pendingXrAnchors = new Map<string, THREE.Matrix4>();
  /** XR: bumped whenever a station's anchor is replaced, so late createAnchor promises are dropped. */
  private xrAnchorGen = new Map<string, number>();
  /** XR: fresh measurements of already-locked codes, used to correct drift. */
  private refineSamples = new Map<string, THREE.Matrix4[]>();
  /** XR: stations shown on their first detection whose anchor is not placed yet. */
  private unsettled = new Set<string>();
  /** Active 3D speech bubbles, keyed by station id. */
  private bubbles = new Map<string, SpeechBubble>();

  // ---------------------------------------------------------------------------
  // DOM. The status line, completion UI and in-tour buttons live in
  // overlayRoot (plain fixed DOM in video mode, the WebXR dom-overlay root in
  // XR mode). Anything appended to document.body is NOT visible during an XR
  // session. The welcome screen is only shown before a session.
  // ---------------------------------------------------------------------------
  private overlayRoot!: HTMLDivElement;
  private statusEl!: HTMLDivElement;
  private welcomeScreen!: WelcomeScreen;
  private completionScreen!: TourCompletionScreen;
  /** Edge arrow that points to the guide while it is off-screen. */
  private guideCueEl!: HTMLDivElement;
  private guideCueLabel!: HTMLSpanElement;
  /** The guide the arrow points at (the most recently found station). */
  private cueTarget: Station | null = null;
  /** "Point the camera at the QR code" cue (lost marker / lost tracking). */
  private scanCueEl!: HTMLDivElement;
  private scanCueText!: HTMLDivElement;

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
  private readonly tmpHead = new THREE.Vector3();
  private readonly tmpCue = new THREE.Vector3();
  private readonly tmpCueNdc = new THREE.Vector3();
  private readonly tmpViewInv = new THREE.Matrix4();
  private readonly tmpAnchorMatrix = new THREE.Matrix4();

  /** Geometries shared by all spatial meshes of the same type. */
  private readonly geometryCache = new Map<string, THREE.BufferGeometry>();

  // ---------------------------------------------------------------------------
  // Tuning
  // ---------------------------------------------------------------------------
  private readonly qrScanIntervalMs = 150; // XR: scan ~7x per second while searching/settling
  private readonly videoScanIntervalMs = 100; // video: scan faster for smoother tracking
  /**
   * Downscale frames to this width before decoding. Corner precision drives the
   * depth estimate: at 640 px a 12 cm code 1 m away is only ~60 px wide, so one
   * pixel of corner error is ~2 cm of depth. 960 is a good accuracy/speed trade.
   */
  private readonly qrMaxWidthPx = 960;
  private readonly qrStableSamples = 3; // agreeing detections averaged before the XR anchor is placed
  private readonly qrStableToleranceM = 0.04; // max distance of a sample from the first one (XR)
  /**
   * Max rotation of a sample from the first one (XR). jsQR corners give a noisy
   * tilt, and in XR the guide stands on world-up anyway, so this is loose:
   * a tight value kept resetting the count and made locking take ages.
   */
  private readonly qrStableToleranceRad = 0.5;
  /** XR: once everything is locked, keep checking visible codes this often to correct drift. */
  private readonly qrRefineIntervalMs = 500;
  /** XR: re-anchor when a fresh averaged measurement disagrees by more than this... */
  private readonly refineMoveM = 0.03;
  private readonly refineRotRad = 0.15;
  /** ...but only trust measurements taken this close to the code (far away = noisy depth). */
  private readonly refineMaxDistM = 1.5;
  /** GL textures are bottom-up (flip in XR); canvas pixels are top-down (no flip on video). */
  private readonly flipCameraY = true;
  private readonly gazeFollowSpeed = 0.08; // how fast the guide tracks the visitor (0..1 per frame)
  private readonly maxHeadPitch = 0.5; // max head tilt up/down, radians (placeholder only)
  /**
   * Fallback guide scale when STATION_CONFIG has none for a station. The GLB is
   * life-size (about 1.8 m): 0.5 gives a 0.9 m guide, 0.25 about 45 cm, 0.2 about 37 cm.
   * Now that the guide really stands ON the code, 0.5 looks huge next to a 12 cm code.
   */
  private readonly defaultGuideScale = 0.25;

  // Speech bubble tuning
  private readonly bubbleMinWidthM = 0.22; // bubble width range, real-world meters
  private readonly bubbleMaxWidthM = 1.6;
  /** Bubble width relative to the viewing distance: keeps it readable from far away. */
  private readonly bubbleWidthPerM = 0.6;
  private readonly bubbleCharMs = 38; // typing speed per character
  private readonly bubbleCommaPauseMs = 200; // extra pause after , ; :
  private readonly bubbleSentencePauseMs = 420; // extra pause after . ! ? …
  private readonly bubbleMaxLines = 4; // longer entries are split into pages
  private readonly bubbleLastPageMs = 20000; // last page stays this long
  /**
   * Video mode: time constant (ms) of the per-frame easing toward the latest
   * measured pose. Small = sticks tightly to the code, large = steadier but lags.
   */
  private readonly videoPoseTauMs = 70;
  /**
   * Video mode: a depth change bigger than this (absolute m, or fraction of the
   * distance) or a rotation bigger than videoJumpRad is treated as a
   * misdetection... Sideways motion is always accepted: in video mode the
   * camera is the world, so simply turning the phone moves the code a lot.
   */
  private readonly videoJumpDepthM = 0.15;
  private readonly videoJumpDepthFrac = 0.3;
  private readonly videoJumpRad = 1.0;
  /** ...unless this many detections in a row agree on the new spot. */
  private readonly videoJumpConfirm = 2;
  /**
   * Video mode: hide the guide after this long without the code. Without world
   * tracking the guide is glued to the SCREEN in the meantime, so keep it short.
   */
  private readonly markerLostMs = 500;
  /** XR: show the scan cue after tracking has been lost this long. */
  private readonly trackingLostMs = 600;

  /** How far the jaw opens while talking (radians). */
  private readonly jawOpenRad = 0.3;
  private readonly waveDurationMs = 2800; // greeting wave when a station is found

  constructor(options: ARApplicationOptions = {}) {
    this.createQrWorker = options.createQrWorker;

    this.initThree();
    this.createSceneObjects();
    this.createOverlayUI();
    this.welcomeScreen = createWelcomeScreen();
    this.initQrWorker();
    this.startLoop();

    this.init().catch((e) => this.showFatalError(e));

    window.addEventListener("resize", this.onWindowResize);
  }

  private showFatalError(e: unknown): void {
    console.error("AR startup failed", e);
    this.setStatus("Startup error: " + (e instanceof Error ? e.message : String(e)));
    this.overlayRoot.style.display = "block";
  }

  /** Stop everything and release resources (call when the app is torn down). */
  dispose(): void {
    window.removeEventListener("resize", this.onWindowResize);
    this.renderer.setAnimationLoop(null);
    this.qrWorker?.terminate();
    this.qrWorker = null;
    this.xrCamera?.dispose();
    this.videoCamera?.dispose();
    this.removeAllBubbles();
    this.selfieStudio?.dispose();
    this.selfieStudio = null;
    this.rigs.forEach((r) => r.mixer?.stopAllAction());
    this.rigs.clear();
    this.geometryCache.forEach((g) => g.dispose());
    this.geometryCache.clear();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  /** Whether a tour session is running (XR session presenting / video started). */
  private isActive(): boolean {
    return this.mode === "video" ? this.tourStarted : this.renderer.xr.isPresenting;
  }

  // ---------------------------------------------------------------------------
  // Startup: detect platform, load stations, show start control
  // ---------------------------------------------------------------------------
  private async init(): Promise<void> {
    this.mode = await this.detectPlatform();

    const origins = await this.fetchServerOrigins();
    for (const origin of origins) {
      try {
        this.createStation(origin);
      } catch (e) {
        console.error("Could not create station", origin.id, e);
      }
    }

    if (this.mode === "xr") {
      this.xrCamera = new XRCameraSource(this.renderer);
      this.xrCamera.maxWidthPx = this.qrMaxWidthPx;
      this.setupARButton();
    } else {
      this.videoCamera = new VideoCameraSource();
      this.setupVideoStartButton();
    }
  }

  /** Prefer WebXR immersive-ar when the browser supports it, else plain video. */
  private async detectPlatform(): Promise<PlatformMode> {
    try {
      if ("xr" in navigator) {
        const supported = await navigator.xr!.isSessionSupported("immersive-ar");
        if (supported) return "xr";
      }
    } catch {
      /* fall through to video */
    }
    return "video";
  }

  /** iPhone path: our own start button requests the camera (needs a user gesture). */
  private setupVideoStartButton(): void {
    const btn = document.createElement("button");
    btn.id = "StartButton";
    btn.textContent = "\u25B6 Start the tour";
    this.welcomeScreen.mountStartButton(btn);
    btn.addEventListener("click", () => void this.startVideoMode());
  }

  private async startVideoMode(): Promise<void> {
    if (!this.videoCamera) return;
    try {
      await this.videoCamera.start();
    } catch (e) {
      console.warn("Camera access failed", e);
      this.setStatus("Camera access was denied. Please allow the camera and reload.");
      this.overlayRoot.style.display = "block";
      return;
    }

    this.tourStarted = true;
    this.welcomeScreen.hide();
    this.overlayRoot.style.display = "block";

    // Layering: <video> behind, transparent WebGL canvas in front
    const canvas = this.renderer.domElement;
    canvas.style.cssText += ";position:fixed;inset:0;z-index:1;";

    // Wait a tick so videoWidth/Height are known, then match the frustum
    requestAnimationFrame(() => this.updateVideoCameraFrustum());

    this.setStatus("Point the camera at a station QR code…");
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
    if (this.mode !== "video" || !this.videoCamera) return;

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
      console.warn("No createQrWorker provided; QR scanning disabled.");
      return;
    }
    try {
      this.qrWorker = this.createQrWorker();

      this.qrWorker.onmessage = (event: MessageEvent<QrWorkerResponse>) => {
        this.qrWorkerBusy = false;
        this.handleQrWorkerResult(event.data);
      };

      this.qrWorker.onerror = (err) => {
        console.warn("QR worker error; QR scanning disabled", err);
        this.qrWorker?.terminate();
        this.qrWorker = null;
        this.qrWorkerBusy = false;
        this.setStatus("QR scanning failed on this device.");
      };
    } catch (e) {
      console.warn("Could not start QR worker; QR scanning disabled", e);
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
    this.lastQrSeenMs.set(station.origin.id, performance.now());

    // A finished station scanned again: show its guide and dialogue again
    if (station.locked && this.finishedIds.has(station.origin.id)) {
      this.focusStation(station);
      station.anchor.visible = true;
      this.cueTarget = station;
      this.seekingNext = false;
      this.updateNextButton();
      const content = STATION_CONTENT[station.origin.id];
      this.showDialogue(station, content?.dialogue ?? [`Willkommen bei ${station.origin.name}!`]);
    }

    // Use the size the worker REALLY decoded at (it rounds), not a recomputed guess
    const scaleX = result.processedWidth
      ? result.processedWidth / ctx.camWidth
      : Math.min(1, this.qrMaxWidthPx / ctx.camWidth);
    const scaleY = result.processedHeight ? result.processedHeight / ctx.camHeight : scaleX;

    const pose = this.estimateQrPose(
      result.location,
      scaleX,
      scaleY,
      ctx.camWidth,
      ctx.camHeight,
      ctx.projectionMatrix,
      ctx.viewMatrix,
      station.origin.qrWidthM,
    );
    if (!pose) return;

    // XR: a locked station is anchored; fresh measurements only correct drift.
    // Video: keep going, the anchor must follow the code while it is visible.
    if (station.locked && this.mode === "xr") {
      this.refineXrStation(station, pose);
      return;
    }

    this.handleQrPose(station, pose);
  }

  // ---------------------------------------------------------------------------
  // three.js / DOM setup
  // ---------------------------------------------------------------------------
  private initThree(): void {
    this.scene = new THREE.Scene();

    this.camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.01, 20);

    // alpha: true so the camera video shows through in video mode
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(window.devicePixelRatio);
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.xr.enabled = true;
    document.body.appendChild(this.renderer.domElement);

    // Video mode: a tap on the camera view advances the speech bubble
    this.renderer.domElement.addEventListener("pointerup", () => {
      if (this.mode === "video" && this.tourStarted) this.advanceDialogue();
    });

    this.renderer.xr.addEventListener("sessionstart", () => this.onSessionStart());
    this.renderer.xr.addEventListener("sessionend", () => this.onSessionEnd());
  }

  private onSessionStart(): void {
    this.overlayRoot.style.display = "block";
    this.welcomeScreen.hide();

    const session = this.renderer.xr.getSession();
    const features = session?.enabledFeatures;

    // camera-access lets us read the live camera image to decode QR codes.
    // If the browser doesn't report enabledFeatures, optimistically assume yes.
    const cameraGranted = features ? features.includes("camera-access") : true;
    const hasBinding = typeof XRWebGLBinding !== "undefined";
    this.xrCamera?.clearBinding();

    if (session && cameraGranted && hasBinding && this.xrCamera) {
      try {
        this.xrCamera.setBinding(new XRWebGLBinding(session, this.renderer.getContext()));
      } catch (e) {
        console.warn("Could not create XRWebGLBinding; QR scanning disabled", e);
      }
    }

    // XR mode: a tap on the screen (outside the overlay buttons) advances the bubble
    session?.addEventListener("select", () => this.advanceDialogue());
    this.trackingLostSinceMs = -1;

    this.setStatus(
      this.xrCamera
        ? this.visitedOrder.length > 0
          ? "Scan the QR code again to bring the guide back."
          : "Point the camera at a station QR code…"
        : "QR scanning not available on this device.",
    );
  }

  private onSessionEnd(): void {
    this.overlayRoot.style.display = "none";
    this.xrCamera?.clearBinding();

    // Drop the pending context so a late worker reply is ignored. qrWorkerBusy
    // is deliberately NOT reset: the worker clears it itself when it answers,
    // otherwise a stale reply could be paired with the next session's frame.
    this.qrPendingPoseContext = null;

    if (this.finishingTour) {
      // Ended on purpose: show the summary outside AR
      this.finishingTour = false;
      this.resetStations(true);
      this.completionScreen.showSummary();
      return;
    }

    if (this.suspendForSelfie) {
      // Ended on purpose for the selfie studio: keep the tour progress. The
      // anchors belong to the old session, so they must be scanned again.
      this.suspendForSelfie = false;
      this.resetStations(true);
      return;
    }

    this.welcomeScreen.show();
    this.resetStations(false);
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
    this.overlayRoot = document.createElement("div");
    this.overlayRoot.style.cssText =
      "display:none;position:fixed;top:12px;left:12px;right:12px;z-index:10;font:14px sans-serif;";

    this.statusEl = document.createElement("div");
    this.statusEl.style.cssText =
      "display:inline-block;padding:8px 12px;border-radius:8px;white-space:pre-wrap;" +
      "background:rgba(0,0,0,0.65);color:#fff;";

    document.body.appendChild(this.overlayRoot);
    this.overlayRoot.appendChild(this.statusEl);

    this.completionScreen = createCompletionScreen({
      guideName: GUIDE_NAME,
      onFinish: () => this.finishTour(),
      onClose: () => this.onSummaryClosed(),
    });
    this.overlayRoot.appendChild(this.completionScreen.element);

    // Taps on overlay buttons must not also count as an XR "select" (= tap on the scene)
    this.overlayRoot.addEventListener("beforexrselect", (e) => {
      if ((e.target as HTMLElement | null)?.closest("button")) e.preventDefault();
    });

    this.createGuideCue();
    this.createScanCue();
  }

  /**
   * Silent visual cue: an animated QR frame with a short text, shown when the
   * visitor should point the camera (back) at the station's QR code.
   */
  private createScanCue(): void {
    if (!document.getElementById("scan-cue-styles")) {
      const style = document.createElement("style");
      style.id = "scan-cue-styles";
      style.textContent =
        "@keyframes scanCueBreath{0%,100%{transform:scale(1);opacity:.85}50%{transform:scale(1.08);opacity:1}}" +
        "@keyframes scanCueLine{0%{top:8%}50%{top:86%}100%{top:8%}}";
      document.head.appendChild(style);
    }

    this.scanCueEl = document.createElement("div");
    this.scanCueEl.style.cssText =
      "display:none;position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:14;" +
      "pointer-events:none;flex-direction:column;align-items:center;gap:14px;";

    // Four white corner brackets with a moving scan line
    const frame = document.createElement("div");
    frame.style.cssText =
      "position:relative;width:150px;height:150px;animation:scanCueBreath 1.6s ease-in-out infinite;";
    const corner = (css: string) => {
      const c = document.createElement("div");
      c.style.cssText =
        "position:absolute;width:38px;height:38px;border:0 solid #fff;" +
        "filter:drop-shadow(0 1px 3px rgba(0,0,0,.6));" +
        css;
      return c;
    };
    frame.append(
      corner(
        "left:0;top:0;border-left-width:6px;border-top-width:6px;border-top-left-radius:12px;",
      ),
      corner(
        "right:0;top:0;border-right-width:6px;border-top-width:6px;border-top-right-radius:12px;",
      ),
      corner(
        "left:0;bottom:0;border-left-width:6px;border-bottom-width:6px;border-bottom-left-radius:12px;",
      ),
      corner(
        "right:0;bottom:0;border-right-width:6px;border-bottom-width:6px;border-bottom-right-radius:12px;",
      ),
    );
    const line = document.createElement("div");
    line.style.cssText =
      "position:absolute;left:12%;right:12%;height:3px;border-radius:2px;background:#4da3ff;" +
      "box-shadow:0 0 10px #4da3ff;animation:scanCueLine 2s ease-in-out infinite;";
    frame.appendChild(line);

    this.scanCueText = document.createElement("div");
    this.scanCueText.style.cssText =
      "max-width:80vw;padding:8px 16px;border-radius:14px;background:rgba(0,0,0,0.7);color:#fff;" +
      "font:600 15px sans-serif;text-align:center;";

    this.scanCueEl.append(frame, this.scanCueText);
    this.overlayRoot.appendChild(this.scanCueEl);
  }

  /**
   * Decide every frame whether the scan cue is needed:
   *  - nothing found yet: "find a QR code";
   *  - XR: world tracking lost (the guide may drift);
   *  - video: the code left the picture. There is no world tracking in video
   *    mode, so the guide is hidden until the code is seen again.
   * Returns true when the cue is shown.
   */
  private updateScanCue(): boolean {
    const hide = () => {
      this.scanCueEl.style.display = "none";
      return false;
    };
    if (!this.isActive() || this.selfieStudio) return hide();

    const now = performance.now();
    let anyLocked = false;
    let anyVisible = false;

    this.stations.forEach((s, id) => {
      if (!s.locked) return;
      anyLocked = true;
      if (this.finishedIds.has(id)) {
        s.anchor.visible = false;
        return;
      }
      if (this.mode === "video") {
        const seen = now - (this.lastQrSeenMs.get(id) ?? 0) < this.markerLostMs;
        s.anchor.visible = seen;
        if (seen) anyVisible = true;
      }
    });

    let text: string | null = null;
    if (!anyLocked) {
      text = "Richte die Kamera auf den QR-Code einer Station";
    } else if (this.seekingNext) {
      text = `Nächste Station · ${this.visitedOrder.length + 1}/${this.stations.size}`;
    } else if (
      this.mode === "xr" &&
      this.trackingLostSinceMs >= 0 &&
      now - this.trackingLostSinceMs > this.trackingLostMs
    ) {
      text = "Tracking unterbrochen: richte die Kamera wieder auf den QR-Code";
    } else if (this.mode === "video" && !anyVisible) {
      text = "Richte die Kamera wieder auf den QR-Code";
    }

    if (!text) return hide();
    this.scanCueText.textContent = text;
    this.scanCueEl.style.display = "flex";
    return true;
  }

  /** Pulsing arrow at the screen edge, pointing toward an off-screen guide. */
  private createGuideCue(): void {
    if (!document.getElementById("guide-cue-styles")) {
      const style = document.createElement("style");
      style.id = "guide-cue-styles";
      style.textContent =
        "@keyframes guideCuePulse{0%,100%{transform:translateX(0)}50%{transform:translateX(8px)}}";
      document.head.appendChild(style);
    }

    this.guideCueEl = document.createElement("div");
    this.guideCueEl.style.cssText =
      "display:none;position:fixed;left:0;top:0;z-index:15;pointer-events:none;" +
      "flex-direction:column;align-items:center;gap:4px;";

    // The arrow points right; the wrapper rotates it toward the guide
    const arrowWrap = document.createElement("div");
    arrowWrap.className = "guide-cue-arrow";
    const arrow = document.createElement("div");
    arrow.style.cssText =
      "width:56px;height:56px;border-radius:50%;background:#1f5fbf;color:#fff;" +
      "display:flex;align-items:center;justify-content:center;font:700 30px sans-serif;" +
      "box-shadow:0 2px 10px rgba(0,0,0,0.4);animation:guideCuePulse 1s ease-in-out infinite;";
    arrow.textContent = "\u279C"; // heavy right arrow
    arrowWrap.appendChild(arrow);

    this.guideCueLabel = document.createElement("span");
    this.guideCueLabel.style.cssText =
      "padding:4px 10px;border-radius:12px;background:rgba(0,0,0,0.7);color:#fff;" +
      "font:600 13px sans-serif;white-space:nowrap;";

    this.guideCueEl.append(arrowWrap, this.guideCueLabel);
    this.overlayRoot.appendChild(this.guideCueEl);
  }

  /**
   * Every frame: if the guide is outside the view (or behind the visitor),
   * show the arrow at the screen edge in the guide's direction; hide it as
   * soon as the guide is on screen. Runs after render(), because in XR the
   * camera matrices are updated during render().
   */
  private updateGuideCue(scanCueShown: boolean): void {
    const target = this.cueTarget;
    if (!target || !target.locked || !target.anchor.visible || !this.isActive() || scanCueShown) {
      this.guideCueEl.style.display = "none";
      return;
    }

    // Aim at the guide's chest/head area
    const rig = this.rigs.get(target.origin.id);
    if (rig?.headTop) {
      rig.headTop.getWorldPosition(this.tmpCue);
    } else {
      target.avatar.getWorldPosition(this.tmpCue);
      this.tmpCue.y += GUIDE_HEAD_HEIGHT_M * (target.avatar.scale.y || 1);
    }

    // Camera space: x right, y up, -z forward
    this.tmpViewInv.copy(this.camera.matrixWorld).invert();
    const p = this.tmpCue.applyMatrix4(this.tmpViewInv);
    const inFront = p.z < 0;

    if (inFront) {
      const ndc = this.tmpCueNdc.copy(p).applyMatrix4(this.camera.projectionMatrix);
      if (Math.abs(ndc.x) < 0.85 && Math.abs(ndc.y) < 0.85) {
        this.guideCueEl.style.display = "none"; // visible: no cue needed
        return;
      }
    }

    // Direction on screen. Behind the visitor: x/y still say left/right/up/down.
    let dx = p.x;
    let dy = p.y;
    if (!inFront && Math.hypot(dx, dy) < 1e-3) dx = 1; // straight behind: point right
    const angle = Math.atan2(dy, dx);

    // Place the cue on the screen border in that direction
    const W = window.innerWidth;
    const H = window.innerHeight;
    const mx = W / 2 - 56;
    const my = H / 2 - 90;
    const c = Math.cos(angle);
    const sn = Math.sin(angle);
    const k = Math.min(mx / Math.max(1e-6, Math.abs(c)), my / Math.max(1e-6, Math.abs(sn)));
    const x = W / 2 + c * k;
    const y = H / 2 - sn * k;

    const el = this.guideCueEl;
    el.style.display = "flex";
    el.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%)`;
    (el.firstElementChild as HTMLElement).style.transform = `rotate(${-angle}rad)`;
    this.guideCueLabel.textContent = (inFront ? "" : "Turn around: ") + target.origin.name;
  }

  private setStatus(text: string): void {
    this.statusEl.textContent = text;
  }

  /**
   * Android path: create ARButton and mount it into the welcome card as the
   * "Start the tour" control (its click is the user gesture WebXR needs).
   */
  private setupARButton(): void {
    this.sessionInit = {
      // anchors: ARCore keeps anchored content glued to the real world even
      // when it corrects its map, which is what stops the guide from drifting
      optionalFeatures: ["dom-overlay", "camera-access", "anchors"],
      domOverlay: { root: this.overlayRoot },
    };

    document.body.appendChild(ARButton.createButton(this.renderer, this.sessionInit));

    const btn = document.getElementById("ARButton");
    if (btn) {
      btn.textContent = "\u25B6 Start the tour";
      this.welcomeScreen.mountStartButton(btn);
    }
  }

  // ---------------------------------------------------------------------------
  // Stations
  // ---------------------------------------------------------------------------
  private async fetchServerOrigins(): Promise<ServerOrigin[]> {
    return Object.entries(STATION_CONTENT).map(([id, content]) => {
      const config = STATION_CONFIG[id];
      return {
        id, // = the value in the QR code (?station=hand-portal)
        name: content.name,
        qrWidthM: 0.12,
        mount: "flat",
        guideOffset: { x: -0.05, y: 0, z: 0 },
        guideScale: config?.guideScale ?? this.defaultGuideScale,
        guideColor: config?.guideColor ?? "#3377ff",
        guideModelUrl: config?.guideModelUrl ?? GUIDE_MODEL_URL,
        anchoredObjects: [],
      } satisfies ServerOrigin;
    });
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

    const rig: GuideRig = {
      hasModel: false,
      mixer: null,
      headTop: null,
      fixedTopY: null,
      model: null,
      bones: null,
      waveStartMs: -1,
      talkWeight: 0,
    };
    this.rigs.set(origin.id, rig);
    if (origin.guideModelUrl) {
      void this.loadGuideModel(head, placeholder, origin.guideModelUrl, rig);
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
      locked: false,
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
  private createGuideAvatar(color = "#3377ff"): {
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
      new THREE.MeshStandardMaterial({ color: new THREE.Color(color) }),
    );
    body.position.y = 0.205;

    const headMesh = new THREE.Mesh(
      new THREE.SphereGeometry(0.07, 16, 16),
      new THREE.MeshStandardMaterial({ color: 0xffd9b3 }),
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
   * Load a GLB guide model into the head group (so gaze yaw keeps working),
   * start its idle animation and find the head/jaw bones. Model conventions:
   * +Z = facing direction, feet at y = 0, real-world meters. Falls back to the
   * placeholder on failure.
   */
  private async loadGuideModel(
    head: THREE.Group,
    placeholder: THREE.Group,
    url: string,
    rig: GuideRig,
  ): Promise<void> {
    try {
      const gltf = await this.gltfLoader.loadAsync(url);
      const model = gltf.scene;

      let headEnd: THREE.Object3D | null = null;
      let headBone: THREE.Object3D | null = null;
      model.traverse((o) => {
        // Skinned meshes get wrong bounding spheres once animated: never cull them
        if ((o as THREE.Mesh).isMesh) o.frustumCulled = false;

        const n = o.name.toLowerCase();
        if (n.endsWith("head_end")) headEnd = o;
        else if (n === "head" || n.endsWith("_head")) headBone = o;
      });
      rig.headTop = headEnd ?? headBone;
      rig.model = model;
      rig.bones = findGuideBones(model);

      // No head bone: fall back to the top of the model's bounding box
      if (!rig.headTop) {
        rig.fixedTopY = new THREE.Box3().setFromObject(model).max.y;
      }

      // Idle animation: the clip is called "idle" in the slimmed file,
      // "mixamo.com" in the original export. Otherwise use the first clip.
      const clips = gltf.animations;
      const clip =
        THREE.AnimationClip.findByName(clips, "idle") ??
        THREE.AnimationClip.findByName(clips, "mixamo.com") ??
        clips[0];
      if (clip) {
        rig.mixer = new THREE.AnimationMixer(model);
        rig.mixer.clipAction(clip).play();
      } else {
        console.warn("Guide model has no animation clips; it will stay in its bind pose.");
        this.setStatus("Guide model has no animation clips: " + url);
      }

      rig.hasModel = true;
      placeholder.visible = false;
      head.add(model);
      this.warmUpModel(model);
    } catch (e) {
      console.warn("Guide model failed to load; keeping placeholder avatar:", url, e);
      this.setStatus("Guide model failed to load: " + url);
    }
  }

  /**
   * Compile the model's shaders and upload its textures NOW, while the welcome
   * screen is up. Otherwise this all happens in the first frame the guide is
   * visible, which is exactly the big freeze right after a code is scanned.
   */
  private warmUpModel(model: THREE.Object3D): void {
    try {
      model.traverse((o) => {
        const mats = (o as THREE.Mesh).material;
        if (!mats) return;
        for (const m of Array.isArray(mats) ? mats : [mats]) {
          for (const v of Object.values(m)) {
            if (v instanceof THREE.Texture) this.renderer.initTexture(v);
          }
        }
      });
      // The anchor is hidden, so compile the model itself (it is visible
      // locally), using the real scene's lights so the programs match.
      this.renderer.compile(model, this.camera, this.scene);
    } catch (e) {
      console.warn("Guide warm-up failed (harmless, first frame may stutter)", e);
    }
  }

  /** Simple primitive for a server-defined object. Geometry is shared per type. */
  private createSpatialMesh(data: ServerSpatialObject): THREE.Mesh {
    const type = data.type === "sphere" || data.type === "cylinder" ? data.type : "cube";

    let geo = this.geometryCache.get(type);
    if (!geo) {
      switch (type) {
        case "sphere":
          geo = new THREE.SphereGeometry(0.06, 16, 16);
          break;
        case "cylinder":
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
    const upright = station.origin.mount === "wall" ? -Math.PI / 2 : 0;
    station.objects.rotation.set(upright, 0, 0);

    station.anchor.visible = true;
    station.locked = true;
    station.qrSamples = [];

    // A station found again (e.g. after the selfie) does not count twice
    const firstVisit = !this.visitedOrder.includes(station.origin.name);
    if (firstVisit) this.visitedOrder.push(station.origin.name);
    const total = this.stations.size;
    this.completionScreen.setVisited(this.visitedOrder, total);
    this.setStatus(
      "Locked: " +
        station.origin.name +
        " (" +
        this.visitedOrder.length +
        "/" +
        total +
        ")" +
        (this.visitedOrder.length < total ? " — find the next QR code!" : ""),
    );

    this.showSelfieButton();
    this.focusStation(station);
    this.seekingNext = false;
    this.updateNextButton();

    // The guide waves hello while it starts talking
    const rig = this.rigs.get(station.origin.id);
    if (rig) rig.waveStartMs = performance.now();

    // The off-screen arrow now points at this guide
    this.cueTarget = station;

    // The guide "says" the station's dialogue in a 3D bubble above its head
    const content = STATION_CONTENT[station.origin.id];
    this.showDialogue(station, content?.dialogue ?? [`Willkommen bei ${station.origin.name}!`]);

    // Tour complete: show the non-blocking banner with a "Finish tour" button
    if (firstVisit && this.visitedOrder.length >= total) {
      this.completionScreen.showBanner();
    }
  }

  /**
   * Unlock all stations (after an XR session ended). With keepProgress the
   * visited list, completion banner and selfie button stay (selfie break).
   */
  private resetStations(keepProgress: boolean): void {
    this.stations.forEach((s) => {
      s.locked = false;
      s.qrSamples = [];
      s.anchor.visible = false;
      s.currentYaw = 0;
      s.headPitch = 0;
      s.gaze.rotation.set(0, 0, 0);
      s.head.rotation.set(0, 0, 0);
    });
    this.rigs.forEach((r) => {
      r.waveStartMs = -1;
      r.talkWeight = 0;
    });
    this.cueTarget = null;
    this.guideCueEl.style.display = "none";
    this.scanCueEl.style.display = "none";
    this.lastQrSeenMs.clear();
    this.videoPoses.clear();
    this.clearXrAnchors();
    this.removeAllBubbles();
    this.seekingNext = false;
    this.finishedIds.clear();
    if (keepProgress) {
      this.updateNextButton();
      return;
    }

    this.visitedOrder = [];
    this.completionScreen.hideAll();
    this.overlayRoot.querySelectorAll(".selfie-button,.next-button").forEach((e) => e.remove());
  }

  // ---------------------------------------------------------------------------
  // Frame loop
  // ---------------------------------------------------------------------------
  private startLoop(): void {
    this.renderer.setAnimationLoop((_time: number, frame?: XRFrame) => {
      const dt = this.clock.getDelta();

      const now = performance.now();
      const frameMs = Math.min(250, now - this.lastFrameMs);
      this.lastFrameMs = now;

      if (this.mode === "xr") {
        // `frame` is only defined while an XR session is running
        if (frame) {
          this.updateTrackingState(frame);
          this.updateXrAnchors(frame);
          this.updateQrScan(frame);
        }
      } else {
        this.updateQrScanVideo();
        this.updateVideoAnchors(frameMs);
      }
      const scanCueShown = this.updateScanCue();
      this.updateAnimations(dt);
      this.updateAvatarGaze();
      this.updateBubbles(frameMs);
      this.render();
      this.updateGuideCue(scanCueShown);
    });
  }

  /** XR: remember when world tracking is lost (no pose or only an emulated one). */
  private updateTrackingState(frame: XRFrame): void {
    const refSpace = this.renderer.xr.getReferenceSpace();
    const pose = refSpace ? frame.getViewerPose(refSpace) : undefined;
    const lost = !pose || pose.emulatedPosition;
    if (lost) {
      if (this.trackingLostSinceMs < 0) this.trackingLostSinceMs = performance.now();
    } else {
      this.trackingLostSinceMs = -1;
    }
  }

  /**
   * Advance the idle clip of every visible guide, then layer the procedural
   * motion on top (greeting wave, talking gestures, jaw). The procedural part
   * must run after the mixer, which rewrites the bone rotations every frame.
   */
  private updateAnimations(dt: number): void {
    if (!this.isActive()) return;
    const nowMs = performance.now();

    this.stations.forEach((s, id) => {
      if (!s.locked) return;
      const rig = this.rigs.get(id);
      if (!rig?.hasModel || !rig.model || !rig.bones) return;

      rig.mixer?.update(dt);

      // Greeting wave: fade in 0.4 s, hold, fade out 0.4 s
      let wave = 0;
      if (rig.waveStartMs >= 0) {
        const t = nowMs - rig.waveStartMs;
        wave = Math.min(1, t / 400) * Math.min(1, (this.waveDurationMs - t) / 400);
        if (t > this.waveDurationMs) rig.waveStartMs = -1;
        wave = Math.max(0, wave);
      }

      // Talking gestures follow the typewriter: on while typing, fade out after
      const talking = this.bubbles.get(id)?.talking ?? false;
      rig.talkWeight += ((talking ? 1 : 0) - rig.talkWeight) * Math.min(1, dt * 6);

      const jaw = talking ? Math.abs(Math.sin(nowMs / 95)) * this.jawOpenRad : 0;
      applyGuideMotion(rig.model, rig.bones, nowMs / 1000, wave, rig.talkWeight, jaw);
    });
  }

  /**
   * Every frame, each locked station's guide stands upright in world space
   * and turns to face the visitor:
   *
   *  1. the avatar root counter-rotates against the anchor, so the guide stands
   *     upright no matter how the QR frame is oriented (table or wall);
   *  2. the gaze group yaws around its own vertical axis toward the camera,
   *     shortest-path damped, so the whole guide turns toward the visitor;
   *  3. placeholder only: the head group tilts up/down toward the camera
   *     height and nods while talking. A life-size GLB stays upright (tilting
   *     the whole body around its feet would make it lean over).
   *
   * In video mode the scene camera sits at the world origin, so the "camera
   * world position" is simply where the visitor holds the phone.
   */
  private updateAvatarGaze(): void {
    if (!this.isActive()) return;

    this.camera.getWorldPosition(this.tmpCamWorld);
    const nowMs = performance.now();

    this.stations.forEach((s) => {
      if (!s.locked) return;

      // 1. Stand upright.
      if (this.mode === "xr") {
        // XR world space is gravity-aligned: cancel the anchor's world rotation
        // (the avatar is a direct child of the anchor).
        s.anchor.getWorldQuaternion(this.tmpAnchorQuat);
        s.avatar.quaternion.copy(this.tmpAnchorQuat).invert();
      } else {
        // Video: the "world" is the phone camera, so world-up is SCREEN-up.
        // Cancelling the anchor rotation would make the guide tilt with the
        // phone and slide off the code. Stand on the code itself instead:
        // flat code -> its normal (anchor +Y) is up; wall code -> the code's
        // top edge direction is up and the face looks out of the wall.
        s.avatar.rotation.set(s.origin.mount === "wall" ? -Math.PI / 2 : 0, 0, 0);
      }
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

      // 4. Placeholder only: tilt toward the camera height and nod while talking
      if (this.rigs.get(s.origin.id)?.hasModel) return;

      const dxz = Math.hypot(camLocal.x, camLocal.z);
      let targetPitch = Math.atan2(camLocal.y - GUIDE_HEAD_HEIGHT_M, dxz);
      targetPitch = Math.max(-this.maxHeadPitch, Math.min(this.maxHeadPitch, targetPitch));
      s.headPitch += (targetPitch - s.headPitch) * this.gazeFollowSpeed;
      const nod = this.bubbles.get(s.origin.id)?.talking ? Math.sin(nowMs / 90) * 0.06 : 0;
      s.head.rotation.set(-s.headPitch + nod, 0, 0);
    });
  }

  // ---------------------------------------------------------------------------
  // QR scanning dispatch: grab a frame from the active camera source and hand
  // the pixels to the worker. Decoding/locking happens in the worker reply.
  // ---------------------------------------------------------------------------
  private updateQrScan(frame: XRFrame): void {
    const refSpace = this.renderer.xr.getReferenceSpace();
    this.xrCamera?.beginFrame(frame, refSpace);

    // Once every station is found, keep scanning slower: seeing a code again
    // lets refineXrStation correct any drift.
    let anyUnlocked = false;
    this.stations.forEach((s) => {
      if (!s.locked) anyUnlocked = true;
    });
    const interval =
      anyUnlocked || this.unsettled.size > 0 ? this.qrScanIntervalMs : this.qrRefineIntervalMs;

    this.scanFromSource(this.xrCamera, interval, this.flipCameraY);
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
      camHeight: camFrame.height,
    };

    const message: QrWorkerRequest = {
      pixels: camFrame.data,
      width: camFrame.width,
      height: camFrame.height,
      maxWidthPx: this.qrMaxWidthPx,
      flipY,
    };

    // Transfer (not copy) the pixel buffer to the worker
    this.qrWorker.postMessage(message, [camFrame.data.buffer]);
  }

  /**
   * The QR must hold a URL with the station parameter,
   * e.g. https://yourapp.example/ar?station=hand-portal
   * A bare station id as raw payload is accepted too.
   */
  private stationFromPayload(payload: string): Station | undefined {
    let id = payload.trim();
    try {
      const fromUrl = new URL(payload).searchParams.get("station");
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
   * @param scaleX downscale factor applied before decoding (1 = full size), per axis
   * @param sizeM physical side length of the printed code, in meters
   */
  private estimateQrPose(
    loc: QrLocation,
    scaleX: number,
    scaleY: number,
    imgW: number,
    imgH: number,
    projection: ArrayLike<number>,
    viewMatrix: ArrayLike<number>,
    sizeM: number,
  ): THREE.Matrix4 | null {
    const P = projection as Float32Array;
    const half = sizeM / 2;

    // Pixel (downscaled image) -> normalized camera-plane coords (x/z, y/z),
    // using the camera intrinsics encoded in the projection matrix.
    const toNorm = (pt: { x: number; y: number }): [number, number] => {
      const px = pt.x / scaleX; // back to full-resolution pixels
      const py = pt.y / scaleY;
      const ndcX = (2 * px) / imgW - 1;
      const ndcY = 1 - (2 * py) / imgH;
      const xn = (ndcX + P[8]) / P[0];
      const yn = (ndcY + P[9]) / P[5];
      return [xn, -yn]; // -yn: image y points down in the CV convention
    };

    // Plane coordinates in units of half the code size: TL, TR, BR, BL
    const plane: [number, number][] = [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ];
    const image: [number, number][] = [
      toNorm(loc.topLeftCorner),
      toNorm(loc.topRightCorner),
      toNorm(loc.bottomRightCorner),
      toNorm(loc.bottomLeftCorner),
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
    const zAxis = g2
      .clone()
      .sub(xAxis.clone().multiplyScalar(xAxis.dot(g2)))
      .normalize();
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
    if (this.mode === "video") {
      if (this.applyVideoPose(station, pose)) station.anchor.visible = true;
      if (!station.locked) this.finalizeLock(station);
      return;
    }

    // Show the guide on the very first detection (no "hold steady" wait).
    // The next few detections are averaged in refineXrStation, which then
    // places the real WebXR anchor at the averaged ("settled") pose.
    this.applyAnchorMatrix(station.anchor, pose);
    this.unsettled.add(station.origin.id);
    this.refineSamples.set(station.origin.id, [pose]);
    this.finalizeLock(station);
  }

  /**
   * Add a sample if it agrees with the first one (position AND rotation),
   * otherwise start a new series with it. Comparing against the first sample
   * (not the previous one) stops a slow slide from counting as "stable".
   */
  private addStableSample(samples: THREE.Matrix4[], pose: THREE.Matrix4): THREE.Matrix4[] {
    const first = samples[0];
    if (first) {
      const p0 = new THREE.Vector3();
      const q0 = new THREE.Quaternion();
      const p1 = new THREE.Vector3();
      const q1 = new THREE.Quaternion();
      const s = new THREE.Vector3();
      first.decompose(p0, q0, s);
      pose.decompose(p1, q1, s);
      if (
        p0.distanceTo(p1) > this.qrStableToleranceM ||
        q0.angleTo(q1) > this.qrStableToleranceRad
      ) {
        return [pose];
      }
    }
    samples.push(pose);
    return samples;
  }

  /** Mean position + incrementally averaged rotation, unit scale. */
  private averagePoses(poses: THREE.Matrix4[]): THREE.Matrix4 {
    const sum = new THREE.Vector3();
    const q = new THREE.Quaternion();
    const p = new THREE.Vector3();
    const qi = new THREE.Quaternion();
    const s = new THREE.Vector3();
    poses.forEach((m, i) => {
      m.decompose(p, qi, s);
      sum.add(p);
      if (i === 0) q.copy(qi);
      else q.slerp(qi, 1 / (i + 1));
    });
    return new THREE.Matrix4().compose(
      sum.divideScalar(Math.max(1, poses.length)),
      q,
      new THREE.Vector3(1, 1, 1),
    );
  }

  /**
   * XR: a locked code was seen again. Collect a few agreeing measurements
   * (only from close by, where they are accurate). If their average disagrees
   * with where the guide stands now, the world map has drifted: move the
   * station back onto the code and re-anchor it there.
   */
  private refineXrStation(station: Station, pose: THREE.Matrix4): void {
    const id = station.origin.id;
    const settling = this.unsettled.has(id);
    const pos = new THREE.Vector3().setFromMatrixPosition(pose);
    this.camera.getWorldPosition(this.tmpCamWorld);
    if (!settling && pos.distanceTo(this.tmpCamWorld) > this.refineMaxDistM) {
      this.refineSamples.delete(id);
      return;
    }

    const samples = this.addStableSample(this.refineSamples.get(id) ?? [], pose);
    if (samples.length < this.qrStableSamples) {
      this.refineSamples.set(id, samples);
      return;
    }
    this.refineSamples.delete(id);

    const avg = this.averagePoses(samples);
    const avgPos = new THREE.Vector3();
    const avgQuat = new THREE.Quaternion();
    avg.decompose(avgPos, avgQuat, new THREE.Vector3());

    // The anchor group is a direct child of the scene: local = world
    if (settling) {
      // First settle after the instant lock: always anchor at the average
      this.unsettled.delete(id);
    } else {
      const moved = station.anchor.position.distanceTo(avgPos);
      const turned = station.anchor.quaternion.angleTo(avgQuat);
      if (moved < this.refineMoveM && turned < this.refineRotRad) return; // still on the code
    }

    this.applyAnchorMatrix(station.anchor, avg);
    this.requestXrAnchor(station, avg);
  }

  // ---------------------------------------------------------------------------
  // WebXR anchors
  // ---------------------------------------------------------------------------

  /** Queue an anchor at this pose; it is created in the next XR frame callback. */
  private requestXrAnchor(station: Station, pose: THREE.Matrix4): void {
    if (this.mode !== "xr") return;
    this.pendingXrAnchors.set(station.origin.id, pose.clone());
  }

  /**
   * Every XR frame:
   *  1. create queued anchors (only possible inside the frame callback);
   *  2. copy each anchor's CURRENT pose onto its station. ARCore moves anchors
   *     when it refines its map (loop closure, relocalization), so the guide
   *     moves with the real world instead of staying at stale coordinates.
   * Without the "anchors" feature this does nothing and the fixed lock pose
   * (plus refineXrStation) is used.
   */
  private updateXrAnchors(frame: XRFrame): void {
    const refSpace = this.renderer.xr.getReferenceSpace();
    if (!refSpace) return;
    const api = frame as unknown as XRFrameAnchorsApi;

    if (this.pendingXrAnchors.size > 0) {
      if (typeof api.createAnchor === "function") {
        for (const [id, m] of this.pendingXrAnchors) {
          const gen = (this.xrAnchorGen.get(id) ?? 0) + 1;
          this.xrAnchorGen.set(id, gen);

          const p = new THREE.Vector3();
          const q = new THREE.Quaternion();
          m.decompose(p, q, new THREE.Vector3());
          const transform = new XRRigidTransform(
            { x: p.x, y: p.y, z: p.z },
            { x: q.x, y: q.y, z: q.z, w: q.w },
          );

          let promise: Promise<XRAnchorLike> | undefined;
          try {
            promise = api.createAnchor.call(frame, transform, refSpace);
          } catch (e) {
            console.warn("createAnchor failed; using the fixed pose", e);
          }
          promise
            ?.then((anchor) => {
              // Replaced or reset in the meantime: throw this one away
              if (this.xrAnchorGen.get(id) !== gen || !this.renderer.xr.isPresenting) {
                anchor.delete();
                return;
              }
              this.xrAnchors.get(id)?.delete();
              this.xrAnchors.set(id, anchor);
            })
            .catch((e) => console.warn("Could not create XR anchor; using the fixed pose", e));
        }
      }
      this.pendingXrAnchors.clear();
    }

    for (const [id, anchor] of this.xrAnchors) {
      const station = this.stations.get(id);
      if (!station) continue;

      // An anchor the system stopped tracking for good: keep the last pose
      if (api.trackedAnchors && !api.trackedAnchors.has(anchor)) {
        this.xrAnchors.delete(id);
        continue;
      }

      const pose = frame.getPose(anchor.anchorSpace, refSpace);
      if (!pose) continue; // briefly not tracked: keep the last pose
      this.tmpAnchorMatrix.fromArray(pose.transform.matrix);
      this.applyAnchorMatrix(station.anchor, this.tmpAnchorMatrix);
    }
  }

  /** Drop all anchors (session ended / reset). Late promises are discarded via the generation. */
  private clearXrAnchors(): void {
    this.xrAnchors.forEach((a) => {
      try {
        a.delete();
      } catch {
        /* already invalid with the old session */
      }
    });
    this.xrAnchors.clear();
    this.pendingXrAnchors.clear();
    this.refineSamples.clear();
    this.unsettled.clear();
    this.stations.forEach((_s, id) =>
      this.xrAnchorGen.set(id, (this.xrAnchorGen.get(id) ?? 0) + 1),
    );
  }

  /**
   * Video mode: every detection re-poses the anchor. A single bad detection
   * (blur, partial code, glare) would make the guide jump, so:
   *  - small changes are smoothed (no jitter);
   *  - big jumps are ignored until several detections in a row agree.
   * Returns false when the detection was rejected.
   */
  private applyVideoPose(station: Station, pose: THREE.Matrix4): boolean {
    const id = station.origin.id;
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    pose.decompose(pos, quat, scale);

    const now = performance.now();
    let state = this.videoPoses.get(id);
    // First sighting, or back after the code was gone: snap, don't glide in
    if (!state || !station.locked || now - state.seenMs > this.markerLostMs) {
      state = {
        pos: pos.clone(),
        quat: quat.clone(),
        targetPos: pos.clone(),
        targetQuat: quat.clone(),
        jump: null,
        jumpCount: 0,
        seenMs: now,
      };
      this.videoPoses.set(id, state);
      this.writeVideoAnchor(station, state);
      return true;
    }

    // Misdetections show up as depth or tilt errors; plain sideways motion is
    // real (the visitor turned the phone) and is accepted immediately.
    const oldDist = state.targetPos.length();
    const depthJump = Math.abs(pos.length() - oldDist);
    const bigJump =
      depthJump > Math.max(this.videoJumpDepthM, oldDist * this.videoJumpDepthFrac) ||
      state.targetQuat.angleTo(quat) > this.videoJumpRad;

    if (bigJump) {
      // Count consistent detections at the new spot before accepting it
      if (state.jump && state.jump.distanceTo(pos) < this.qrStableToleranceM * 2) {
        state.jumpCount++;
      } else {
        state.jump = pos.clone();
        state.jumpCount = 1;
      }
      if (state.jumpCount < this.videoJumpConfirm) return false;
    }
    state.jump = null;
    state.jumpCount = 0;
    state.targetPos.copy(pos);
    state.targetQuat.copy(quat);
    state.seenMs = now;
    return true;
  }

  /**
   * Video mode, every frame: ease each displayed anchor toward its latest
   * measurement. Time-based (not per detection), so the guide follows the code
   * smoothly between the ~10 Hz detections instead of lagging behind it.
   */
  private updateVideoAnchors(frameMs: number): void {
    if (this.videoPoses.size === 0) return;
    const k = 1 - Math.exp(-frameMs / this.videoPoseTauMs);
    this.videoPoses.forEach((state, id) => {
      const station = this.stations.get(id);
      if (!station) return;
      state.pos.lerp(state.targetPos, k);
      state.quat.slerp(state.targetQuat, k);
      this.writeVideoAnchor(station, state);
    });
  }

  private writeVideoAnchor(station: Station, state: VideoPoseState): void {
    station.anchor.position.copy(state.pos);
    station.anchor.quaternion.copy(state.quat);
    station.anchor.scale.set(1, 1, 1);
    station.anchor.updateMatrixWorld(true);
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

  // ---------------------------------------------------------------------------
  // 3D speech bubble with game-style dialogue
  // ---------------------------------------------------------------------------

  private readonly bubbleLayout = {
    W: 768,
    PAD: 40,
    NAME_H: 64, // name plate, overlapping the top edge of the box
    LINE_H: 56,
    FOOT_H: 40, // page counter / "next" arrow
    TAIL_H: 40,
    font: '600 42px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
    nameFont: '700 32px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
    footFont: '500 24px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
  };

  /**
   * Start the station's dialogue in a bubble above the guide's head. The sprite
   * is a child of the (always upright) avatar and follows the head bone every
   * frame (layoutBubble). A Sprite always faces the camera.
   */
  private showDialogue(station: Station, dialogue: string[]): void {
    const id = station.origin.id;
    this.removeBubble(id);

    const L = this.bubbleLayout;
    const canvas = document.createElement("canvas");
    canvas.width = L.W;
    const measure = canvas.getContext("2d")!;
    measure.font = L.font;

    // Wrap every entry; entries longer than bubbleMaxLines become several pages
    const pages: string[][] = [];
    for (const entry of dialogue) {
      const lines = this.wrapText(measure, entry, L.W - L.PAD * 2);
      for (let i = 0; i < lines.length; i += this.bubbleMaxLines) {
        pages.push(lines.slice(i, i + this.bubbleMaxLines));
      }
    }
    if (pages.length === 0) return;

    // Same size for all pages, so the bubble does not jump between pages
    const maxPageLines = Math.max(...pages.map((p) => p.length));
    canvas.height = L.NAME_H + L.PAD * 0.6 + maxPageLines * L.LINE_H + L.FOOT_H + L.TAIL_H + 12;

    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.minFilter = THREE.LinearFilter;
    texture.generateMipmaps = false;

    const material = new THREE.SpriteMaterial({
      map: texture,
      transparent: true,
      depthTest: false, // never hidden inside the model
      depthWrite: false,
      toneMapped: false,
    });
    const sprite = new THREE.Sprite(material);
    sprite.renderOrder = 10;
    sprite.center.set(0.5, 0); // the tail tip at the bottom is the anchor point
    sprite.visible = false; // shown after the first layout in updateBubbles
    station.avatar.add(sprite);

    const bubble: SpeechBubble = {
      station,
      sprite,
      canvas,
      texture,
      pages,
      pageIdx: 0,
      reveal: this.buildReveal(pages[0]),
      pageStartMs: performance.now(),
      shownChars: -1, // forces the first draw
      typedDoneMs: -1,
      hideAtMs: -1,
      talking: true,
      blinkOn: false,
      maxPageLines,
      color: station.origin.guideColor ?? "#1f5fbf",
    };
    this.bubbles.set(id, bubble);
    this.drawBubble(bubble);
  }

  /** When each character of a page appears: steady typing, pauses after punctuation. */
  private buildReveal(page: string[]): number[] {
    const times: number[] = [];
    let t = 0;
    const text = page.join(" ");
    for (let i = 0; i < text.length; i++) {
      times.push(t);
      const c = text[i];
      const next = text[i + 1];
      t += this.bubbleCharMs;
      if (next === undefined || next === " ") {
        if (".!?…".includes(c)) t += this.bubbleSentencePauseMs;
        else if (",;:".includes(c)) t += this.bubbleCommaPauseMs;
      }
    }
    // Spaces between lines are not drawn: drop them so counts match drawn chars
    const result: number[] = [];
    let k = 0;
    page.forEach((line, li) => {
      for (let j = 0; j < line.length; j++) result.push(times[k++]);
      if (li < page.length - 1) k++; // the joining space
    });
    return result;
  }

  /** Reading time after a page is fully typed (roughly 200 words per minute, min 2.5 s). */
  private readingMs(page: string[]): number {
    const chars = page.reduce((n, l) => n + l.length, 0);
    return Math.min(9000, Math.max(2500, 1500 + chars * 55));
  }

  private gotoPage(b: SpeechBubble, idx: number): void {
    b.pageIdx = idx;
    b.reveal = this.buildReveal(b.pages[idx]);
    b.pageStartMs = performance.now();
    b.typedDoneMs = -1;
    b.hideAtMs = -1;
    b.shownChars = -1;
  }

  /**
   * Tap: while typing, show the whole page at once; when the page is done,
   * go to the next page. Applies to the guide the visitor is looking at.
   */
  private advanceDialogue(): void {
    const id = this.cueTarget?.origin.id;
    const b = id ? this.bubbles.get(id) : undefined;
    if (!b || !b.station.anchor.visible) return;

    const total = b.reveal.length;
    if (b.typedDoneMs < 0) {
      b.pageStartMs = performance.now() - (b.reveal[total - 1] ?? 0) - 1;
    } else if (b.pageIdx < b.pages.length - 1) {
      this.gotoPage(b, b.pageIdx + 1);
    }
  }

  /** Typing, reading time, auto-advance, follow the head. Paused while hidden. */
  private updateBubbles(frameMs: number): void {
    if (this.bubbles.size === 0) return;
    const now = performance.now();

    for (const [id, b] of this.bubbles) {
      const visible = b.station.locked && b.station.anchor.visible;
      b.sprite.visible = visible;

      // Hidden (code out of view, video mode): freeze the dialogue
      if (!visible) {
        b.pageStartMs += frameMs;
        if (b.typedDoneMs >= 0) b.typedDoneMs += frameMs;
        if (b.hideAtMs >= 0) b.hideAtMs += frameMs;
        b.talking = false;
        continue;
      }

      const page = b.pages[b.pageIdx];
      const isLast = b.pageIdx === b.pages.length - 1;
      const elapsed = now - b.pageStartMs;
      let shown = 0;
      while (shown < b.reveal.length && b.reveal[shown] <= elapsed) shown++;

      if (shown >= b.reveal.length && b.typedDoneMs < 0) {
        b.typedDoneMs = now;
        if (isLast) b.hideAtMs = now + this.bubbleLastPageMs;
      }
      b.talking = b.typedDoneMs < 0;

      if (b.hideAtMs >= 0 && now >= b.hideAtMs) {
        this.removeBubble(id);
        continue;
      }
      if (b.typedDoneMs >= 0 && !isLast && now - b.typedDoneMs > this.readingMs(page)) {
        this.gotoPage(b, b.pageIdx + 1);
        continue;
      }

      const blink = b.typedDoneMs >= 0 && !isLast && Math.floor(now / 450) % 2 === 0;
      if (shown !== b.shownChars || blink !== b.blinkOn) {
        b.shownChars = shown;
        b.blinkOn = blink;
        this.drawBubble(b);
      }

      this.layoutBubble(b);
    }
  }

  /**
   * Put the bubble right above the guide's head. Its width grows with the
   * viewing distance, so the text stays readable from far away. Sprite
   * size/position are avatar-local, and the avatar is scaled by guideScale,
   * so real-world meters are divided by that scale.
   */
  private layoutBubble(b: SpeechBubble): void {
    const station = b.station;
    const rig = this.rigs.get(station.origin.id);
    const s = station.avatar.scale.x || 1;

    // Head top in world space (for the distance) and in avatar-local space
    let x = 0;
    let z = 0;
    let topY: number;
    if (rig?.headTop) {
      rig.headTop.getWorldPosition(this.tmpHead);
      this.camera.getWorldPosition(this.tmpCamWorld);
      const dist = this.tmpHead.distanceTo(this.tmpCamWorld);
      station.avatar.worldToLocal(this.tmpHead);
      x = this.tmpHead.x;
      z = this.tmpHead.z;
      topY = this.tmpHead.y;
      this.tmpHead.set(dist, 0, 0); // stash the distance
    } else {
      topY = rig?.fixedTopY ?? GUIDE_HEAD_HEIGHT_M + 0.07; // placeholder: top of the head sphere
      station.avatar.localToWorld(this.tmpHead.set(0, topY, 0));
      this.camera.getWorldPosition(this.tmpCamWorld);
      this.tmpHead.set(this.tmpHead.distanceTo(this.tmpCamWorld), 0, 0);
    }
    const distM = this.tmpHead.x;

    const guideHeightM = Math.max(0.05, topY * s);
    const widthM = THREE.MathUtils.clamp(
      Math.max(guideHeightM * 0.55, distM * this.bubbleWidthPerM),
      this.bubbleMinWidthM,
      this.bubbleMaxWidthM,
    );
    const heightM = widthM * (b.canvas.height / b.canvas.width);
    const gapM = THREE.MathUtils.clamp(guideHeightM * 0.06, 0.02, 0.1);

    b.sprite.scale.set(widthM / s, heightM / s, 1);
    b.sprite.position.set(x, topY + gapM / s, z);
  }

  /** Name plate, box with tail, typed text, page counter and blinking "next" arrow. */
  private drawBubble(b: SpeechBubble): void {
    const L = this.bubbleLayout;
    const { W, PAD, NAME_H, LINE_H, FOOT_H, TAIL_H } = L;
    const ctx = b.canvas.getContext("2d")!;
    const H = b.canvas.height;
    const shown = Math.max(0, b.shownChars);

    ctx.clearRect(0, 0, W, H);

    // Box + tail as one shape
    const r = 34;
    const x = 4;
    const y = NAME_H / 2;
    const w = W - 8;
    const h = H - TAIL_H - y - 4;
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(W / 2 + 30, y + h);
    ctx.lineTo(W / 2, H - 2); // tail tip
    ctx.lineTo(W / 2 - 30, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
    ctx.fillStyle = "rgba(255,255,255,0.97)";
    ctx.fill();
    ctx.lineWidth = 6;
    ctx.strokeStyle = b.color;
    ctx.stroke();

    // Name plate
    ctx.font = L.nameFont;
    const name = GUIDE_NAME;
    const plateW = ctx.measureText(name).width + 44;
    const plateH = NAME_H - 12;
    this.roundRect(ctx, 32, 4, plateW, plateH, plateH / 2);
    ctx.fillStyle = b.color;
    ctx.fill();
    ctx.fillStyle = "#fff";
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.fillText(name, 54, 4 + plateH / 2 + 1);

    // Typed text (layout is fixed per page, so words do not jump while typing)
    ctx.font = L.font;
    ctx.fillStyle = "#1a1f29";
    ctx.textBaseline = "top";
    const textTop = NAME_H + PAD * 0.6;
    let remaining = shown;
    const page = b.pages[b.pageIdx];
    for (let i = 0; i < page.length && remaining > 0; i++) {
      ctx.fillText(page[i].slice(0, remaining), PAD, textTop + i * LINE_H);
      remaining -= page[i].length;
    }

    // Footer: page counter left, blinking arrow right
    const footY = textTop + b.maxPageLines * LINE_H + FOOT_H / 2 - 4;
    ctx.font = L.footFont;
    ctx.fillStyle = "#8a93a3";
    ctx.textBaseline = "middle";
    const counter =
      b.pages.length > 1
        ? `${b.pageIdx + 1}/${b.pages.length}` + (b.pageIdx === 0 ? "  ·  Tippen = weiter" : "")
        : "";
    ctx.fillText(counter, PAD, footY);

    if (b.blinkOn) {
      const ax = W - PAD - 10;
      ctx.beginPath();
      ctx.moveTo(ax - 14, footY - 9);
      ctx.lineTo(ax + 14, footY - 9);
      ctx.lineTo(ax, footY + 11);
      ctx.closePath();
      ctx.fillStyle = b.color;
      ctx.fill();
    }

    b.texture.needsUpdate = true;
  }

  private roundRect(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
  ): void {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  /** Greedy word wrap for a canvas 2D context (font must already be set). */
  private wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
    const words = text.split(/\s+/).filter(Boolean);
    const lines: string[] = [];
    let line = "";
    for (const word of words) {
      const test = line ? line + " " + word : word;
      if (line && ctx.measureText(test).width > maxWidth) {
        lines.push(line);
        line = word;
      } else {
        line = test;
      }
    }
    if (line) lines.push(line);
    return lines.length ? lines : [""];
  }

  private removeBubble(id: string): void {
    const b = this.bubbles.get(id);
    if (!b) return;
    b.sprite.parent?.remove(b.sprite);
    b.texture.dispose();
    (b.sprite.material as THREE.SpriteMaterial).dispose();
    this.bubbles.delete(id);
  }

  private removeAllBubbles(): void {
    for (const id of Array.from(this.bubbles.keys())) this.removeBubble(id);
  }

  // ---------------------------------------------------------------------------
  // Tour end
  // ---------------------------------------------------------------------------

  /**
   * "Abschließen" in the completion banner: end the AR part and show the
   * summary. In XR the session is ended first, so the summary is a normal
   * full-screen page instead of an overlay on the camera view.
   */
  private finishTour(): void {
    this.completionScreen.setVisited(this.visitedOrder, this.stations.size);

    if (this.mode === "xr") {
      const session = this.renderer.xr.getSession();
      if (session) {
        this.finishingTour = true;
        session.end().catch(() => {});
        return;
      }
    } else {
      this.tourStarted = false;
      this.overlayRoot.style.display = "none";
      this.videoCamera?.dispose();
      this.videoCamera = null;
    }
    this.completionScreen.showSummary();
  }

  /** "Fertig" in the summary: reset everything for the next visitor. */
  private onSummaryClosed(): void {
    this.resetStations(false);
    if (this.mode === "video") this.videoCamera = new VideoCameraSource();
    this.welcomeScreen.show();
  }

  // ---------------------------------------------------------------------------
  // "Next station" button
  // ---------------------------------------------------------------------------

  /**
   * Round button, bottom center: ends the current station (stops the guide's
   * dialogue, stops the arrow pointing back to it) and shows the scan cue for
   * the next QR code. Hidden once every station has been found.
   */
  private updateNextButton(): void {
    let button = this.overlayRoot.querySelector<HTMLButtonElement>(".next-button");
    const remaining = this.stations.size - this.visitedOrder.length;
    const show = this.visitedOrder.length > 0 && remaining > 0 && !this.seekingNext;

    if (!button) {
      button = document.createElement("button");
      button.className = "next-button";
      button.type = "button";
      button.setAttribute("aria-label", "Zur nächsten Station");
      button.title = "Nächste Station";
      // QR scan frame with an arrow pointing right
      button.innerHTML =
        '<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
        'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2"/>' +
        '<path d="M8 12h8M13 9l3 3-3 3"/></svg>';
      button.style.cssText =
        "position:fixed;left:50%;transform:translateX(-50%);" +
        "bottom:max(24px,env(safe-area-inset-bottom));z-index:20;" +
        "width:64px;height:64px;padding:0;align-items:center;justify-content:center;" +
        "border:3px solid #1f5fbf;border-radius:50%;background:#fff;color:#1f5fbf;" +
        "box-shadow:0 3px 12px rgba(0,0,0,0.35);cursor:pointer;pointer-events:auto;" +
        "-webkit-tap-highlight-color:transparent;transition:transform .1s;";
      button.onpointerdown = () => (button!.style.transform = "translateX(-50%) scale(0.9)");
      button.onpointerup = button.onpointerleave = () =>
        (button!.style.transform = "translateX(-50%)");
      button.onclick = () => this.goToNextStation();
      this.overlayRoot.appendChild(button);
    }
    button.style.display = show ? "flex" : "none";
  }

  /**
   * Only one guide at a time: the given station becomes the active one, every
   * other found station is hidden and stops talking. Scanning one of those
   * codes again brings its guide back (and hides this one).
   */
  private focusStation(station: Station): void {
    this.finishedIds.delete(station.origin.id);
    this.stations.forEach((other, id) => {
      if (other === station || !other.locked) return;
      this.finishedIds.add(id);
      other.anchor.visible = false;
      this.removeBubble(id);
    });
  }

  private goToNextStation(): void {
    const current = this.cueTarget;
    if (current) {
      this.removeBubble(current.origin.id);
      this.finishedIds.add(current.origin.id); // hide this guide; scanning it again brings it back
      current.anchor.visible = false;
    }
    this.cueTarget = null; // the arrow stops pointing back
    this.seekingNext = true;
    this.updateNextButton();
    this.setStatus(
      "Find the next QR code (" + (this.visitedOrder.length + 1) + "/" + this.stations.size + ")",
    );
  }

  // ---------------------------------------------------------------------------
  // Selfie
  // ---------------------------------------------------------------------------

  /** Round camera button, bottom right (inside overlayRoot so it is visible in WebXR). */
  private showSelfieButton(): void {
    if (this.overlayRoot.querySelector(".selfie-button")) return;

    const button = document.createElement("button");
    button.className = "selfie-button";
    button.type = "button";
    button.setAttribute("aria-label", "Erinnerungsfoto mit dem Guide");
    button.title = "Erinnerungsfoto";
    button.innerHTML =
      '<svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
      'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>' +
      '<circle cx="12" cy="13" r="4"/></svg>';
    button.style.cssText =
      "position:fixed;right:max(20px,env(safe-area-inset-right));" +
      "bottom:max(24px,env(safe-area-inset-bottom));z-index:20;" +
      "width:64px;height:64px;padding:0;display:flex;align-items:center;justify-content:center;" +
      "border:3px solid #fff;border-radius:50%;background:rgba(31,95,191,0.9);color:#fff;" +
      "box-shadow:0 3px 12px rgba(0,0,0,0.35);cursor:pointer;pointer-events:auto;" +
      "-webkit-tap-highlight-color:transparent;transition:transform .1s;";
    button.onpointerdown = () => (button.style.transform = "scale(0.9)");
    button.onpointerup = button.onpointerleave = () => (button.style.transform = "");
    button.onclick = () => this.openSelfie();
    this.overlayRoot.appendChild(button);
  }

  /**
   * Open the selfie studio (front camera + guide). The camera is shared, so
   * the tour pauses first: in XR the session is ended (tour progress is kept),
   * in video mode the back camera is released.
   */
  private openSelfie(): void {
    if (this.selfieStudio) return;

    const modelUrl = this.cueTarget?.origin.guideModelUrl ?? GUIDE_MODEL_URL;
    const start = () => {
      this.selfieStudio = openSelfieStudio({
        modelUrl,
        frameTitle: "Tag der offenen Tür · HTL Rennweg",
        onClose: () => this.closeSelfie(),
      });
    };

    if (this.mode === "xr") {
      const session = this.renderer.xr.getSession();
      if (session) {
        this.suspendForSelfie = true;
        session
          .end()
          .catch(() => {})
          .finally(start);
        return;
      }
      start();
    } else {
      this.tourStarted = false;
      this.overlayRoot.style.display = "none";
      this.videoCamera?.dispose();
      this.videoCamera = null;
      start();
    }
  }

  /**
   * Back to the tour. Runs synchronously inside the tap on "Zurück zur Tour",
   * so requestSession still counts as a user gesture.
   */
  private closeSelfie(): void {
    this.selfieStudio = null;

    if (this.mode === "xr") {
      const xr = navigator.xr;
      if (!xr || !this.sessionInit) {
        this.welcomeScreen.show();
        return;
      }
      xr.requestSession("immersive-ar", this.sessionInit)
        .then((session) => this.renderer.xr.setSession(session))
        .catch((e) => {
          console.warn("Could not restart the AR session", e);
          this.welcomeScreen.show();
        });
    } else {
      this.videoCamera = new VideoCameraSource();
      void this.startVideoMode();
    }
  }
}
