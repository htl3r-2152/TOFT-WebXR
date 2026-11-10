/** One camera image plus the matrices needed to turn QR corners into a 3D pose. */
export interface CameraFrame {
  /** RGBA pixels, transferred to the QR worker */
  data: Uint8ClampedArray<ArrayBuffer>;
  width: number;
  height: number;
  /** Camera projection matrix (column-major, 16 floats) */
  projection: Float32Array;
  /** Camera -> world matrix (column-major, 16 floats). Identity in video mode. */
  view: Float32Array;
}

/** Anything that can hand over one camera frame for QR decoding. */
export interface CameraSource {
  grab(): CameraFrame | null;
}
