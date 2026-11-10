import type { ServerSpatialObject } from './ServerSpatialObject';

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

/** One physical station (a QR code) as described by the server. */
export interface ServerOrigin {
  /** Unique id, also encoded in the QR payload (?station=<id>) */
  id: string;
  /** Display name shown in the status line and completion summary */
  name: string;
  /** Physical side length of the printed QR code, in meters */
  qrWidthM: number;
  /** 'wall': objects are tilted upright against the wall. 'flat': they lie on the code's surface. */
  mount: 'wall' | 'flat';
  /** Guide position relative to the QR code, in meters */
  guideOffset: Vec3;
  /** Uniform guide scale (default 1) */
  guideScale?: number;
  /** CSS color of the placeholder guide's body */
  guideColor?: string;
  /** Optional GLB model replacing the placeholder guide */
  guideModelUrl?: string;
  /** Objects pinned relative to the QR code */
  anchoredObjects: ServerSpatialObject[];
}
