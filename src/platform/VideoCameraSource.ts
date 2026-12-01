import type { CameraFrame, CameraSource } from "@/types";

/**
 * iPhone / fallback path: no WebXR on iOS Safari, so we use getUserMedia and
 * treat the camera as the world origin. Content is anchored purely to the QR
 * codes (which this app does anyway), so no SLAM world tracking is needed.
 *
 * Intrinsics: Safari does not expose the real camera intrinsics, so we assume
 * a typical phone field of view. A wrong guess shifts the depth estimate
 * slightly; the pose still locks on nicely at QR-code distances.
 */
export class VideoCameraSource implements CameraSource {
  /**
   * Frames are drawn already shrunk to at most this width. Reading the full
   * 1080p/4K frame with getImageData every scan stalled the main thread.
   * Projection data is dimensionless, so pose estimation works at any size.
   */
  maxWidthPx = 960;

  /**
   * Assumed field of view along the sensor's LONG side, in radians
   * (~67 deg, typical phone main camera in landscape).
   */
  private readonly longSideFovRad: number;

  private video: HTMLVideoElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private stream: MediaStream | null = null;

  private projection = new Float32Array(16);
  /** Video mode has no world tracking: the camera is the world origin. */
  private identity = new Float32Array(16);
  private lastW = 0;
  private lastH = 0;

  constructor(longSideFovDeg = 67) {
    this.longSideFovRad = (longSideFovDeg * Math.PI) / 180;

    this.video = document.createElement("video");
    this.video.playsInline = true;
    this.video.muted = true;
    this.video.autoplay = true;

    this.canvas = document.createElement("canvas");
    this.ctx = this.canvas.getContext("2d", { willReadFrequently: true })!;

    // 4x4 identity (column-major)
    const I = this.identity;
    I[0] = I[5] = I[10] = I[15] = 1;
  }

  async start(): Promise<void> {
    if (this.stream) return; // already running

    this.stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "environment" },
      audio: false,
    });
    this.video.srcObject = this.stream;
    await this.video.play();

    // Full-screen camera feed behind the transparent WebGL canvas
    this.video.style.cssText =
      "position:fixed;inset:0;width:100%;height:100%;object-fit:cover;z-index:0;";
    document.body.appendChild(this.video);
  }

  isReady(): boolean {
    return this.video.readyState >= 2 && this.video.videoWidth > 0;
  }

  /** Aspect of the camera frame (width/height); falls back to 4:3 before startup. */
  get frameAspect(): number {
    return this.isReady() ? this.video.videoWidth / this.video.videoHeight : 4 / 3;
  }

  /**
   * Horizontal FOV of the CURRENT frame, in radians.
   *
   * The assumed FOV belongs to the sensor's long side. In a landscape frame
   * that is the horizontal axis; in a portrait frame (phone held upright) the
   * horizontal axis is the short side, whose FOV is smaller. With square
   * pixels: tan(short/2) = tan(long/2) * (short / long).
   */
  get horizontalFovRad(): number {
    const aspect = this.frameAspect; // width / height
    if (aspect >= 1) return this.longSideFovRad;
    return 2 * Math.atan(Math.tan(this.longSideFovRad / 2) * aspect);
  }

  grab(): CameraFrame | null {
    if (!this.isReady()) return null;

    const vw = this.video.videoWidth;
    const vh = this.video.videoHeight;
    const scale = Math.min(1, this.maxWidthPx / vw);
    const w = Math.max(1, Math.round(vw * scale));
    const h = Math.max(1, Math.round(vh * scale));

    // (Re)build canvas size and intrinsics when the frame size changes
    // (first frame, or the phone was rotated)
    if (w !== this.lastW || h !== this.lastH) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.lastW = w;
      this.lastH = h;

      // Dimensionless pinhole intrinsics in the same convention as a WebXR
      // projection matrix (what estimateQrPose expects):
      //   x/z = ndcX / P[0],  y/z = ndcY / P[5]
      // Horizontal FOV gives P[0]; square pixels give P[5] via the frame aspect.
      const frameAspect = vw / vh;
      const invTanHalf = 1 / Math.tan(this.horizontalFovRad / 2);
      this.projection[0] = invTanHalf;
      this.projection[5] = invTanHalf * frameAspect;
      this.projection[8] = 0;
      this.projection[9] = 0;
    }

    // Downscale while drawing (much cheaper than reading the full frame)
    this.ctx.drawImage(this.video, 0, 0, vw, vh, 0, 0, w, h);
    // getImageData returns a fresh ArrayBuffer-backed array every call, so the
    // caller can transfer it to the worker without affecting later frames.
    // A video frame drawn onto a fresh canvas is always opaque: no alpha fix-up needed
    const px = this.ctx.getImageData(0, 0, w, h).data;

    return {
      data: px,
      width: w,
      height: h,
      // Shared, read-only in practice: only rewritten when the frame size changes
      projection: this.projection,
      view: this.identity,
    };
  }

  dispose(): void {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.video.remove();
  }
}
