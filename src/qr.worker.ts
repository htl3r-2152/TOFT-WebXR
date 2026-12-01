/// <reference lib="webworker" />
import jsQR from "jsqr";
import type { QrWorkerRequest, QrWorkerResponse } from "@/types";

/**
 * QR decode worker.
 * Receives raw RGBA camera pixels from the main thread, downscales them
 * with OffscreenCanvas, runs jsQR, and posts the decoded payload back.
 * Everything heavy happens here, off the AR render loop.
 *
 * The canvases are created once and only resized when the frame size changes:
 * allocating two canvases per frame made every scan slower, and a slower scan
 * means an older pose by the time it is applied.
 *
 * processedWidth/Height are the EXACT decode size (after rounding); the main
 * thread uses them to map corners back to full resolution.
 */
let srcCanvas: OffscreenCanvas | null = null;
let srcCtx: OffscreenCanvasRenderingContext2D | null = null;
let workCanvas: OffscreenCanvas | null = null;
let workCtx: OffscreenCanvasRenderingContext2D | null = null;

self.onmessage = (event: MessageEvent<QrWorkerRequest>) => {
  const { pixels, width, height, maxWidthPx, flipY } = event.data;

  // Never upscale: scale is at most 1
  const scale = Math.min(1, maxWidthPx / width);
  const w = Math.round(width * scale);
  const h = Math.round(height * scale);

  // Full-size canvas holding the transferred pixels
  if (!srcCanvas || srcCanvas.width !== width || srcCanvas.height !== height) {
    srcCanvas = new OffscreenCanvas(width, height);
    srcCtx = srcCanvas.getContext("2d", { willReadFrequently: true })!;
  }
  srcCtx!.putImageData(new ImageData(pixels, width, height), 0, 0);

  // Downscaled working canvas, flipped vertically for bottom-up GL textures
  if (!workCanvas || workCanvas.width !== w || workCanvas.height !== h) {
    workCanvas = new OffscreenCanvas(w, h);
    workCtx = workCanvas.getContext("2d", { willReadFrequently: true })!;
    workCtx.imageSmoothingQuality = "high"; // sharper module edges = better corners
  }
  const ctx = workCtx!;

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  if (flipY) ctx.setTransform(1, 0, 0, -1, 0, h);
  ctx.drawImage(srcCanvas, 0, 0, width, height, 0, 0, w, h);
  ctx.setTransform(1, 0, 0, 1, 0, 0);

  const imageData = ctx.getImageData(0, 0, w, h);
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
