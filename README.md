# AR Station Tour

Browser-based AR tour: scan each station's QR code and a 3D guide avatar
appears on the anchor, faces you, and tracks you with its gaze. Visit all
stations to earn a badge.

Platform support: Android runs the WebXR (`immersive-ar`) path; iPhone/
everything else falls back to a getUserMedia video path — no WebXR needed.
Both share the same QR worker, pose estimation, avatar and UI.

## Scope (intentionally minimal)

Implemented user stories:

1. Guide avatar always stands upright on the anchor (world-upright, even on
   wall-mounted codes), faces the visitor, and moves its gaze/head toward the
   camera (damped yaw + head pitch).
2. Scanning a QR code starts the experience in the browser — no install.
3. The QR payload is a URL with a `?station=<id>` parameter; each code loads
   its exact station.
4. After all stations are scanned, a small non-blocking banner with a
   "Finish tour" button appears; tapping it opens a dismissible completion
   screen with a summary and a digital badge.
5. The avatar spawns at a fixed spot on/next to the anchor and stays there.
6. A welcome screen explains the app before the tour starts.

Deliberately **not** included: manual tap alignment, placing/persisting new
objects, WebXR image markers, drift anchors, fetching extra server objects.

## Structure

- `src/main.ts` — bootstrap; wires in the QR worker
- `src/ARApplication.ts` — main application class
- `src/types.ts` — shared interfaces
- `src/qr/qr.worker.ts` — worker: image downscale + jsQR decode
- `src/platform/CameraSource.ts` — camera frame abstraction (pixels + intrinsics + view)
- `src/platform/XRCameraSource.ts` — Android: WebXR raw camera readPixels (inside frame callback)
- `src/platform/VideoCameraSource.ts` — iPhone/fallback: getUserMedia video drawn to a canvas
- `src/qr/qrWorkerMessages.ts` — message types for the worker protocol
- `src/ui/welcomeScreen.ts` — pre-session welcome screen
- `src/ui/completionScreen.ts` — end-of-tour summary + badge

## Install & run

    npm install
    npm run dev

Open the dev URL on an ARCore-compatible Android device (Chrome, WebXR AR).
WebXR requires HTTPS or localhost.

## Guide models (GLB)

The default guide is a placeholder capsule avatar. To use a real model for a
station, set `guideModelUrl` on its origin — the mock assigns `GUIDE_MODEL_URL`
(from `src/config.ts`) to "Exhibit A". Drop the file at `public/models/guide.glb`.

Model conventions: +Z is the facing direction, feet at y = 0, real-world
meters. The model loads lazily; if loading fails or the file is missing, the
placeholder avatar stays instead. Gaze yaw and head tilt still apply, because
the model is parented to the same `head` group.

## Platform notes

- The mode is picked at startup via `navigator.xr.isSessionSupported('immersive-ar')`.
- XR mode: camera pose comes from ARCore tracking; each station locks once and
  stays fixed; `camera-access` + `dom-overlay` are requested optionally.
- Video mode: the camera is the world origin (identity view). Camera intrinsics
  are assumed from a ~67 deg horizontal FOV (`VideoCameraSource` constructor) —
  adjust if your phones differ. Stations lock on first detection, then keep
  tracking the QR pose every frame, so anchors stay glued to their codes while
  visible. The three.js frustum is matched to the same FOV so virtual objects
  line up with the camera image.
- iOS Safari requires HTTPS for getUserMedia (any static host or tunnel works).

## Notes

- QR decoding runs in a Web Worker so the AR loop never janks. Camera readback
  (`gl.readPixels`) must stay on the main thread inside the frame callback.
- The worker reply arrives after the XR frame callback, when the `XRFrame` is
  no longer valid — pose estimation therefore uses copied view matrices.
- `src/main.ts` imports the worker with Vite's `?worker` suffix; for other
  bundlers use their worker syntax.
- `fetchServerOrigins()` is mocked; point it at your API. QR codes should
  contain `https://yourapp.example/ar?station=<origin id>`.
