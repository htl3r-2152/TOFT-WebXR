// Message types shared between ARApplication (main thread) and qr.worker.ts

export interface QrWorkerRequest {
  /**
   * RGBA pixels of the camera frame (transferred, zero-copy).
   * Typed as ArrayBuffer-backed (not ArrayBufferLike) because a
   * SharedArrayBuffer cannot be transferred and ImageData rejects it.
   */
  pixels: Uint8ClampedArray<ArrayBuffer>;
  width: number;
  height: number;
  /** Decode at most this many pixels wide */
  maxWidthPx: number;
  /** GL camera textures are bottom-up; flip before decoding */
  flipY: boolean;
}

export interface QrCorner {
  x: number;
  y: number;
}

export interface QrLocation {
  topLeftCorner: QrCorner;
  topRightCorner: QrCorner;
  bottomRightCorner: QrCorner;
  bottomLeftCorner: QrCorner;
}

export interface QrWorkerResponse {
  found: boolean;
  data?: string;
  /** Corner coordinates in the *processed* (possibly downscaled) image */
  location?: QrLocation;
  processedWidth: number;
  processedHeight: number;
}
