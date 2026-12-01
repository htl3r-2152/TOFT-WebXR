import type * as THREE from "three";
import type { CameraFrame, CameraSource } from "@/types";

/**
 * Raw camera access ("camera-access" feature, Chrome on Android).
 * Not part of @types/webxr yet, so the few members used here are declared locally.
 */
interface XRCamera {
  readonly width: number;
  readonly height: number;
}
type XRViewWithCamera = XRView & { readonly camera?: XRCamera };
type XRCameraBinding = XRWebGLBinding & {
  getCameraImage(camera: XRCamera): WebGLTexture | null;
};

/**
 * Android path: reads the WebXR camera image via XRWebGLBinding.getCameraImage
 * inside the XR frame callback (the only place the camera texture is valid).
 *
 * The camera image is shrunk ON THE GPU (blitFramebuffer) to at most
 * maxWidthPx before it is read back. readPixels is synchronous: reading the
 * full ~2-3 MP camera image stalled the render loop on every scan, which was
 * the stutter after a code was found. The returned frame is already small, so
 * the worker does not have to downscale it again.
 *
 * Usage per frame:
 *   source.beginFrame(frame, referenceSpace);
 *   const camFrame = source.grab();
 */
export class XRCameraSource implements CameraSource {
  /** Readback width limit (pixels). Projection data is dimensionless, so any size works. */
  maxWidthPx = 960;

  private renderer: THREE.WebGLRenderer;
  private binding: XRCameraBinding | null = null;
  /** Framebuffer the camera texture is attached to (blit source). */
  private camFbo: WebGLFramebuffer | null = null;
  /** Small framebuffer + renderbuffer the image is shrunk into (blit target). */
  private smallFbo: WebGLFramebuffer | null = null;
  private smallRb: WebGLRenderbuffer | null = null;
  private smallW = 0;
  private smallH = 0;

  private currentFrame: XRFrame | null = null;
  private currentRefSpace: XRReferenceSpace | null = null;

  constructor(renderer: THREE.WebGLRenderer) {
    this.renderer = renderer;
  }

  setBinding(binding: XRWebGLBinding): void {
    this.binding = binding as XRCameraBinding;
  }

  /** Drop the binding (session ended) and free the readback framebuffers. */
  clearBinding(): void {
    this.binding = null;
    this.currentFrame = null;
    this.currentRefSpace = null;
    const gl = this.renderer.getContext();
    if (this.camFbo) gl.deleteFramebuffer(this.camFbo);
    if (this.smallFbo) gl.deleteFramebuffer(this.smallFbo);
    if (this.smallRb) gl.deleteRenderbuffer(this.smallRb);
    this.camFbo = this.smallFbo = null;
    this.smallRb = null;
    this.smallW = this.smallH = 0;
  }

  /** Must be called at the top of the animation-frame callback. */
  beginFrame(frame: XRFrame, refSpace: XRReferenceSpace | null): void {
    this.currentFrame = frame;
    this.currentRefSpace = refSpace;
  }

  /**
   * Read the current camera image (shrunk) back to the CPU.
   * Returns a fresh pixel array on every call: the caller transfers its buffer
   * to the QR worker, which detaches it, so it cannot be reused.
   */
  grab(): CameraFrame | null {
    if (!this.binding || !this.currentFrame || !this.currentRefSpace) return null;

    const viewerPose = this.currentFrame.getViewerPose(this.currentRefSpace);
    const view = viewerPose?.views[0] as XRViewWithCamera | undefined;
    const cam = view?.camera; // only present when camera-access was granted
    if (!view || !cam || typeof this.binding.getCameraImage !== "function") return null;

    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    const texture = this.binding.getCameraImage(cam);
    if (!texture) return null;

    const scale = Math.min(1, this.maxWidthPx / cam.width);
    const width = Math.max(1, Math.round(cam.width * scale));
    const height = Math.max(1, Math.round(cam.height * scale));

    if (!this.camFbo) this.camFbo = gl.createFramebuffer();
    if (!this.smallFbo || width !== this.smallW || height !== this.smallH) {
      this.ensureSmallTarget(gl, width, height);
    }

    const px = new Uint8ClampedArray(width * height * 4);

    // Save what three.js has bound, so its state cache stays correct
    const prevRead = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const prevDraw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const scissor = gl.isEnabled(gl.SCISSOR_TEST); // blit is clipped by the scissor test

    let ok = false;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.camFbo);
    gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    if (gl.checkFramebufferStatus(gl.READ_FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE) {
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.smallFbo);
      if (scissor) gl.disable(gl.SCISSOR_TEST);
      gl.blitFramebuffer(
        0,
        0,
        cam.width,
        cam.height,
        0,
        0,
        width,
        height,
        gl.COLOR_BUFFER_BIT,
        gl.LINEAR,
      );
      if (scissor) gl.enable(gl.SCISSOR_TEST);

      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.smallFbo);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, px);
      ok = gl.getError() === gl.NO_ERROR;

      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.camFbo);
    }
    gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, prevRead);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, prevDraw);

    if (!ok) return null;

    // Force opaque alpha so the canvas in the worker doesn't zero the colors
    for (let i = 3; i < px.length; i += 4) px[i] = 255;

    return {
      data: px,
      width,
      height,
      // Copies: XRView data must not outlive the frame callback
      projection: new Float32Array(view.projectionMatrix),
      view: new Float32Array(view.transform.matrix),
    };
  }

  private ensureSmallTarget(gl: WebGL2RenderingContext, w: number, h: number): void {
    if (!this.smallFbo) this.smallFbo = gl.createFramebuffer();
    if (!this.smallRb) this.smallRb = gl.createRenderbuffer();
    const prevRb = gl.getParameter(gl.RENDERBUFFER_BINDING) as WebGLRenderbuffer | null;
    const prevDraw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;

    gl.bindRenderbuffer(gl.RENDERBUFFER, this.smallRb);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, w, h);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.smallFbo);
    gl.framebufferRenderbuffer(
      gl.DRAW_FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.RENDERBUFFER,
      this.smallRb,
    );

    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, prevDraw);
    gl.bindRenderbuffer(gl.RENDERBUFFER, prevRb);
    this.smallW = w;
    this.smallH = h;
  }

  dispose(): void {
    this.clearBinding();
  }
}
