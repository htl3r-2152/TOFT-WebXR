import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { findGuideBones, applyGuideMotion } from "@/guideMotion";

/**
 * Selfie studio: front camera (mirrored) with the animated guide on top.
 * The visitor drags the guide around and pinches to resize it, e.g. to put
 * a tiny guide on their palm ("In der Hand") or a big one next to them.
 * A 3-2-1 countdown takes the photo with a souvenir frame, which can then be
 * shared or saved.
 *
 * The front camera cannot be used while a WebXR session holds the camera, so
 * the caller ends the XR session before opening the studio and starts a new
 * one in onClose (which runs synchronously inside the tap = user gesture).
 */

export interface SelfieStudioOptions {
  modelUrl: string;
  /** Text printed on the photo frame. */
  frameTitle: string;
  /** Called synchronously from the "back to the tour" tap (a user gesture). */
  onClose: () => void;
}

export interface SelfieStudio {
  /** Close without calling onClose (e.g. when the app is torn down). */
  dispose(): void;
}

type Preset = "side" | "hand";

const STYLE_ID = "selfie-studio-styles";
const CSS = `
.ss-root{position:fixed;inset:0;z-index:50;background:#000;overflow:hidden;
  font:16px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#fff;
  -webkit-user-select:none;user-select:none;touch-action:none}
.ss-video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;transform:scaleX(-1)}
.ss-gl{position:absolute;inset:0;width:100%;height:100%;touch-action:none}
.ss-top{position:absolute;top:max(12px,env(safe-area-inset-top));left:12px;right:12px;
  display:flex;align-items:center;gap:10px;pointer-events:none}
.ss-close{pointer-events:auto;flex:none;width:44px;height:44px;border-radius:50%;border:0;
  background:rgba(0,0,0,.55);color:#fff;font:400 28px/44px sans-serif;padding:0;cursor:pointer}
.ss-hint{padding:6px 12px;border-radius:999px;background:rgba(0,0,0,.55);font-size:13px}
.ss-bottom{position:absolute;left:0;right:0;bottom:max(20px,env(safe-area-inset-bottom));
  display:flex;flex-direction:column;align-items:center;gap:14px;pointer-events:none}
.ss-presets{pointer-events:auto;display:flex;gap:4px;padding:4px;border-radius:999px;background:rgba(0,0,0,.55)}
.ss-presets button{border:0;border-radius:999px;padding:8px 16px;background:transparent;color:#fff;
  font:600 14px system-ui,sans-serif;cursor:pointer}
.ss-presets button.on{background:#fff;color:#1a1f29}
.ss-shutter{pointer-events:auto;width:78px;height:78px;border-radius:50%;border:5px solid #fff;
  background:rgba(255,255,255,.3);cursor:pointer;padding:0;transition:transform .1s}
.ss-shutter:active{transform:scale(.9)}
.ss-shutter:disabled{opacity:.4}
.ss-count{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;
  font:800 140px system-ui,sans-serif;text-shadow:0 4px 24px rgba(0,0,0,.6);pointer-events:none}
.ss-count span{animation:ss-pop .9s ease-out both}
@keyframes ss-pop{0%{transform:scale(1.7);opacity:0}25%{opacity:1}100%{transform:scale(1);opacity:.85}}
.ss-flash{position:absolute;inset:0;background:#fff;opacity:0;pointer-events:none;transition:opacity .4s}
.ss-msg{position:absolute;inset:0;display:none;flex-direction:column;align-items:center;justify-content:center;
  gap:16px;padding:24px;text-align:center;background:rgba(0,0,0,.85)}
.ss-preview{position:absolute;inset:0;display:none;flex-direction:column;align-items:center;justify-content:center;
  gap:16px;padding:16px;box-sizing:border-box;background:rgba(0,0,0,.92)}
.ss-preview img{max-width:100%;max-height:66vh;border-radius:12px;box-shadow:0 4px 24px rgba(0,0,0,.5)}
.ss-row{display:flex;gap:10px;flex-wrap:wrap;justify-content:center}
.ss-btn{border:0;border-radius:12px;padding:12px 18px;font:700 16px system-ui,sans-serif;color:#fff;
  background:#555;cursor:pointer}
.ss-btn.primary{background:#1f5fbf}
`;

function injectStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = CSS;
  document.head.appendChild(style);
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function openSelfieStudio(opts: SelfieStudioOptions): SelfieStudio {
  injectStyles();

  // ---------------------------------------------------------------------------
  // DOM
  // ---------------------------------------------------------------------------
  const root = el("div", "ss-root");
  const video = el("video", "ss-video");
  video.playsInline = true;
  video.muted = true;
  video.autoplay = true;
  video.setAttribute("playsinline", "");

  const renderer = new THREE.WebGLRenderer({
    alpha: true,
    antialias: true,
    preserveDrawingBuffer: true, // needed to copy the canvas into the photo
  });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.domElement.className = "ss-gl";

  const top = el("div", "ss-top");
  const closeBtn = el("button", "ss-close", "×");
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", "Zurück zur Tour");
  const hint = el("div", "ss-hint", "Ziehen zum Verschieben · zwei Finger zum Vergrößern");
  top.append(closeBtn, hint);

  const bottom = el("div", "ss-bottom");
  const presets = el("div", "ss-presets");
  const sideBtn = el("button", "on", "Neben mir");
  const handBtn = el("button", undefined, "In der Hand");
  sideBtn.type = handBtn.type = "button";
  presets.append(sideBtn, handBtn);
  const shutter = el("button", "ss-shutter");
  shutter.type = "button";
  shutter.setAttribute("aria-label", "Foto aufnehmen");
  bottom.append(presets, shutter);

  const count = el("div", "ss-count");
  const flash = el("div", "ss-flash");

  const msg = el("div", "ss-msg");
  const msgText = el("p");
  const msgBack = el("button", "ss-btn primary", "Zurück zur Tour");
  msgBack.type = "button";
  msg.append(msgText, msgBack);

  const preview = el("div", "ss-preview");
  const previewImg = el("img");
  previewImg.alt = "Dein Erinnerungsfoto";
  const row = el("div", "ss-row");
  const shareBtn = el("button", "ss-btn primary", "Teilen / Speichern");
  const againBtn = el("button", "ss-btn", "Nochmal");
  const backBtn = el("button", "ss-btn", "Zurück zur Tour");
  shareBtn.type = againBtn.type = backBtn.type = "button";
  row.append(shareBtn, againBtn, backBtn);
  preview.append(previewImg, row);

  root.append(video, renderer.domElement, top, bottom, count, flash, msg, preview);
  document.body.appendChild(root);

  // ---------------------------------------------------------------------------
  // 3D scene: the guide stands on the z = 0 plane, the camera looks at it
  // ---------------------------------------------------------------------------
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xffffff, 0x8899bb, 1.6));
  const sun = new THREE.DirectionalLight(0xffffff, 1.2);
  sun.position.set(1, 2, 3);
  scene.add(sun);

  const CAM_DIST = 3.2;
  const CAM_Y = 0.9;
  const camera = new THREE.PerspectiveCamera(45, window.innerWidth / window.innerHeight, 0.05, 50);
  camera.position.set(0, CAM_Y, CAM_DIST);
  camera.lookAt(0, CAM_Y, 0);

  const guide = new THREE.Group();
  scene.add(guide);

  let model: THREE.Object3D | null = null;
  let modelHeight = 1.8;
  let mixer: THREE.AnimationMixer | null = null;
  let bones: ReturnType<typeof findGuideBones> | null = null;

  /** Visible world size of the z = 0 plane. */
  const viewSize = () => {
    const h = 2 * CAM_DIST * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    return { w: h * camera.aspect, h };
  };

  /** Presets in screen terms, converted to the z = 0 plane. */
  const applyPreset = (p: Preset) => {
    const { w, h } = viewSize();
    const bottomY = CAM_Y - h / 2;
    if (p === "side") {
      // Big, upper body next to the visitor's face, head at ~85 % screen height
      const scale = (h * 0.9) / modelHeight;
      guide.scale.setScalar(scale);
      guide.position.set(w * 0.4, bottomY + h * 0.82 - modelHeight * scale, 0);
    } else {
      // Small, full body, standing at ~45 % screen height: hold out your hand
      const scale = (h * 0.22) / modelHeight;
      guide.scale.setScalar(scale);
      guide.position.set(w * 0.18, bottomY + h * 0.45, 0);
    }
    // Turn slightly toward the middle of the picture (the visitor)
    guide.rotation.y = -Math.sign(guide.position.x) * 0.35;
    sideBtn.classList.toggle("on", p === "side");
    handBtn.classList.toggle("on", p === "hand");
  };

  new GLTFLoader()
    .loadAsync(opts.modelUrl)
    .then((gltf) => {
      model = gltf.scene;
      model.traverse((o) => {
        if ((o as THREE.Mesh).isMesh) o.frustumCulled = false;
      });
      modelHeight = Math.max(0.1, new THREE.Box3().setFromObject(model).max.y);
      const clip =
        THREE.AnimationClip.findByName(gltf.animations, "idle") ??
        THREE.AnimationClip.findByName(gltf.animations, "mixamo.com") ??
        gltf.animations[0];
      if (clip) {
        mixer = new THREE.AnimationMixer(model);
        mixer.clipAction(clip).play();
      }
      bones = findGuideBones(model);
      guide.add(model);
      applyPreset("side");
    })
    .catch((e) => console.warn("Selfie studio: guide model failed to load", e));

  // ---------------------------------------------------------------------------
  // Front camera
  // ---------------------------------------------------------------------------
  let stream: MediaStream | null = null;
  let disposed = false;

  navigator.mediaDevices
    .getUserMedia({
      video: { facingMode: "user", width: { ideal: 1920 }, height: { ideal: 1080 } },
      audio: false,
    })
    .then((s) => {
      if (disposed) {
        s.getTracks().forEach((t) => t.stop());
        return;
      }
      stream = s;
      video.srcObject = s;
      return video.play();
    })
    .catch((e) => {
      console.warn("Selfie studio: front camera failed", e);
      msgText.textContent =
        "Die Frontkamera ist nicht verfügbar. Bitte erlaube den Kamerazugriff und versuch es nochmal.";
      msg.style.display = "flex";
    });

  // ---------------------------------------------------------------------------
  // Drag to move, pinch to resize
  // ---------------------------------------------------------------------------
  const pointers = new Map<number, { x: number; y: number }>();
  let pinchStart = 0;
  let scaleStart = 1;

  const canvas = renderer.domElement;
  canvas.addEventListener("pointerdown", (e) => {
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) {
      const [a, b] = Array.from(pointers.values());
      pinchStart = Math.hypot(a.x - b.x, a.y - b.y);
      scaleStart = guide.scale.x;
    }
  });
  canvas.addEventListener("pointermove", (e) => {
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    const cur = { x: e.clientX, y: e.clientY };
    pointers.set(e.pointerId, cur);

    if (pointers.size === 1) {
      const perPx = viewSize().h / window.innerHeight;
      guide.position.x += (cur.x - prev.x) * perPx;
      guide.position.y -= (cur.y - prev.y) * perPx;
      guide.rotation.y = -Math.sign(guide.position.x) * 0.35;
    } else if (pointers.size === 2 && pinchStart > 0) {
      const [a, b] = Array.from(pointers.values());
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const min = (viewSize().h * 0.08) / modelHeight;
      const max = (viewSize().h * 2.5) / modelHeight;
      guide.scale.setScalar(THREE.MathUtils.clamp((scaleStart * d) / pinchStart, min, max));
    }
    sideBtn.classList.remove("on");
    handBtn.classList.remove("on");
  });
  const endPointer = (e: PointerEvent) => {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinchStart = 0;
  };
  canvas.addEventListener("pointerup", endPointer);
  canvas.addEventListener("pointercancel", endPointer);

  sideBtn.onclick = () => applyPreset("side");
  handBtn.onclick = () => applyPreset("hand");

  // ---------------------------------------------------------------------------
  // Render loop: idle clip + a wave every few seconds (always during countdown)
  // ---------------------------------------------------------------------------
  const clock = new THREE.Clock();
  let countdownActive = false;
  const loopStart = performance.now();

  renderer.setAnimationLoop(() => {
    const dt = clock.getDelta();
    if (model && bones) {
      mixer?.update(dt);
      const t = (performance.now() - loopStart) / 1000;
      // 2.6 s wave every 7 s, with soft fade in/out
      const phase = t % 7;
      let wave = phase < 2.6 ? Math.min(1, phase / 0.4, (2.6 - phase) / 0.4) : 0;
      if (countdownActive) wave = 1;
      applyGuideMotion(model, bones, t, wave, 0, 0);
    }
    renderer.render(scene, camera);
  });

  const onResize = () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  };
  window.addEventListener("resize", onResize);

  // ---------------------------------------------------------------------------
  // Countdown + capture
  // ---------------------------------------------------------------------------
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  shutter.onclick = async () => {
    if (countdownActive || !stream) return;
    countdownActive = true;
    shutter.disabled = true;
    presets.style.visibility = "hidden";

    for (const n of [3, 2, 1]) {
      count.innerHTML = "";
      count.appendChild(el("span", undefined, String(n)));
      await sleep(900);
    }
    count.innerHTML = "";

    const blob = await capture();

    flash.style.transition = "none";
    flash.style.opacity = "1";
    requestAnimationFrame(() => {
      flash.style.transition = "opacity .4s";
      flash.style.opacity = "0";
    });

    countdownActive = false;
    shutter.disabled = false;
    presets.style.visibility = "";
    if (blob) showPreview(blob);
  };

  /** Mirrored camera image (cover crop) + guide layer + souvenir frame. */
  const capture = async (): Promise<Blob | null> => {
    const gl = renderer.domElement;
    const W = gl.width;
    const H = gl.height;
    const out = document.createElement("canvas");
    out.width = W;
    out.height = H;
    const ctx = out.getContext("2d");
    if (!ctx || !video.videoWidth) return null;

    const s = Math.max(W / video.videoWidth, H / video.videoHeight);
    const dw = video.videoWidth * s;
    const dh = video.videoHeight * s;
    ctx.save();
    ctx.translate(W, 0);
    ctx.scale(-1, 1); // mirrored like the preview
    ctx.drawImage(video, (W - dw) / 2, (H - dh) / 2, dw, dh);
    ctx.restore();

    renderer.render(scene, camera);
    ctx.drawImage(gl, 0, 0);

    // Souvenir frame: white border + bottom band with title and date
    const u = Math.min(W, H) / 100;
    ctx.lineWidth = u * 2.4;
    ctx.strokeStyle = "#fff";
    ctx.strokeRect(ctx.lineWidth / 2, ctx.lineWidth / 2, W - ctx.lineWidth, H - ctx.lineWidth);

    const bandH = u * 15;
    const grad = ctx.createLinearGradient(0, H - bandH * 1.6, 0, H);
    grad.addColorStop(0, "rgba(31,95,191,0)");
    grad.addColorStop(0.4, "rgba(31,95,191,0.85)");
    grad.addColorStop(1, "rgba(31,95,191,0.95)");
    ctx.fillStyle = grad;
    ctx.fillRect(0, H - bandH * 1.6, W, bandH * 1.6);

    ctx.fillStyle = "#fff";
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    ctx.font = `700 ${Math.round(u * 5.2)}px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
    ctx.fillText(opts.frameTitle, W / 2, H - bandH * 0.62, W * 0.9);
    ctx.font = `500 ${Math.round(u * 3.4)}px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
    ctx.fillText(
      new Date().toLocaleDateString("de-AT", { day: "numeric", month: "long", year: "numeric" }),
      W / 2,
      H - bandH * 0.22,
      W * 0.9,
    );

    return new Promise((resolve) => out.toBlob((b) => resolve(b), "image/jpeg", 0.92));
  };

  // ---------------------------------------------------------------------------
  // Preview: share / save, again, back
  // ---------------------------------------------------------------------------
  let photoUrl: string | null = null;
  let photoFile: File | null = null;

  const showPreview = (blob: Blob) => {
    if (photoUrl) URL.revokeObjectURL(photoUrl);
    photoUrl = URL.createObjectURL(blob);
    photoFile = new File([blob], "htl-rennweg-erinnerungsfoto.jpg", { type: "image/jpeg" });
    previewImg.src = photoUrl;
    preview.style.display = "flex";
  };

  shareBtn.onclick = async () => {
    if (!photoUrl || !photoFile) return;
    try {
      if (navigator.canShare?.({ files: [photoFile] })) {
        await navigator.share({ files: [photoFile], title: opts.frameTitle });
        return;
      }
    } catch {
      return; // share sheet cancelled
    }
    const a = document.createElement("a");
    a.href = photoUrl;
    a.download = photoFile.name;
    a.click();
  };

  againBtn.onclick = () => {
    preview.style.display = "none";
  };

  // ---------------------------------------------------------------------------
  // Close
  // ---------------------------------------------------------------------------
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    window.removeEventListener("resize", onResize);
    renderer.setAnimationLoop(null);
    stream?.getTracks().forEach((t) => t.stop());
    video.srcObject = null;
    mixer?.stopAllAction();
    renderer.dispose();
    if (photoUrl) URL.revokeObjectURL(photoUrl);
    root.remove();
  };

  // Synchronous on purpose: onClose may need the tap as a user gesture
  const closeAndReturn = () => {
    dispose();
    opts.onClose();
  };
  closeBtn.onclick = closeAndReturn;
  backBtn.onclick = closeAndReturn;
  msgBack.onclick = closeAndReturn;

  return { dispose };
}
