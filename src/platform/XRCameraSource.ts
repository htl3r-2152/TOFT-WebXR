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
 * Usage per frame:
 *   source.beginFrame(frame, referenceSpace);
 *   const camFrame = source.grab();
 */
export class XRCameraSource implements CameraSource {
  private renderer: THREE.WebGLRenderer;
  private binding: XRCameraBinding | null = null;
  private camFbo: WebGLFramebuffer | null = null;

  private currentFrame: XRFrame | null = null;
  private currentRefSpace: XRReferenceSpace | null = null;

  constructor(renderer: THREE.WebGLRenderer) {
    this.renderer = renderer;
  }

  setBinding(binding: XRWebGLBinding): void {
    this.binding = binding as XRCameraBinding;
  }

  /** Drop the binding (session ended) and free the readback framebuffer. */
  clearBinding(): void {
    this.binding = null;
    this.currentFrame = null;
    this.currentRefSpace = null;
    if (this.camFbo) {
      this.renderer.getContext().deleteFramebuffer(this.camFbo);
      this.camFbo = null;
    }
  }

  /** Must be called at the top of the animation-frame callback. */
  beginFrame(frame: XRFrame, refSpace: XRReferenceSpace | null): void {
    this.currentFrame = frame;
    this.currentRefSpace = refSpace;
  }

  /**
   * Read the current camera image back to the CPU.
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
    const width = cam.width;
    const height = cam.height;

    const texture = this.binding.getCameraImage(cam);
    if (!texture) return null;

    if (!this.camFbo) this.camFbo = gl.createFramebuffer();
    const px = new Uint8ClampedArray(width * height * 4);

    // Attach the camera texture to our own framebuffer and read it back,
    // then restore the binding so three.js is unaffected.
    const previousFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    let ok = false;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.camFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE) {
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, px);
      ok = true;
    }
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, previousFbo);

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

  dispose(): void {
    this.clearBinding();
  }
}
