/// <reference lib="webworker" />
import jsQR from "jsqr";
import type { QrWorkerRequest, QrWorkerResponse } from "@/types";

/**
 * QR decode worker.
 * Receives raw RGBA camera pixels from the main thread, downscales them
 * with OffscreenCanvas, runs jsQR, and posts the decoded payload back.
 * Everything heavy happens here, off the AR render loop.
 */
self.onmessage = (event: MessageEvent<QrWorkerRequest>) => {
  const { pixels, width, height, maxWidthPx, flipY } = event.data;

  // Never upscale: scale is at most 1
  const scale = Math.min(1, maxWidthPx / width);
  const w = Math.round(width * scale);
  const h = Math.round(height * scale);

  // Full-size canvas holding the transferred pixels
  const srcCanvas = new OffscreenCanvas(width, height);
  const srcCtx = srcCanvas.getContext("2d", { willReadFrequently: true })!;
  srcCtx.putImageData(new ImageData(pixels, width, height), 0, 0);

  // Downscaled working canvas, flipped vertically for bottom-up GL textures
  const workCanvas = new OffscreenCanvas(w, h);
  const workCtx = workCanvas.getContext("2d", { willReadFrequently: true })!;

  workCtx.save();
  if (flipY) {
    workCtx.translate(0, h);
    workCtx.scale(1, -1);
  }
  workCtx.drawImage(srcCanvas, 0, 0, width, height, 0, 0, w, h);
  workCtx.restore();

  const imageData = workCtx.getImageData(0, 0, w, h);
  const code = jsQR(imageData.data, w, h, { inversionAttempts: "dontInvert" });

  const response: QrWorkerResponse = code
    ? {
        found: true,
        data: code.data,
        location: code.location,
        processedWidth: w,
        processedHeight: h,
      }
    : { found: false, processedWidth: w, processedHeight: h };

  (self as unknown as Worker).postMessage(response);
};
