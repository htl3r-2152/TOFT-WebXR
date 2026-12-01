import type { Vec3 } from "./ServerOrigin";

/** A primitive object pinned to a station. */
export interface ServerSpatialObject {
  id: string;
  /** Unknown types fall back to 'cube' when rendered */
  type: "cube" | "sphere" | "cylinder";
  /** Position relative to the QR code, in meters */
  offset: Vec3;
  /** CSS color, e.g. '#00ffcc' */
  color: string;
}
