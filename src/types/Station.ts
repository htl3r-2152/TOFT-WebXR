import type * as THREE from "three";
import type { ServerOrigin } from "./ServerOrigin";

/** Runtime state of one station: server data plus its scene objects. */
export interface Station {
  origin: ServerOrigin;

  /** Posed from the QR code; hidden until the code has been found */
  anchor: THREE.Group;
  /** Pinned objects (child of anchor) */
  objects: THREE.Group;

  /** Guide root, counter-rotated so the guide always stands upright (child of anchor) */
  avatar: THREE.Group;
  /** Yaws toward the visitor (child of avatar) */
  gaze: THREE.Group;
  /** Tilts toward the camera height (child of gaze) */
  head: THREE.Group;

  /** Current gaze yaw, radians (damped toward the visitor) */
  currentYaw: number;
  /** Current head pitch, radians (damped, clamped) */
  headPitch: number;

  /** XR: recent QR poses, used to confirm a stable detection before locking */
  qrSamples: THREE.Matrix4[];
  /** True once the station was found (XR: final; video: still re-posed on every detection) */
  locked: boolean;

  /** Visual cue indicator for when camera strays from station */
  cueIndicator?: THREE.Mesh;
}
