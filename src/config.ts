/**
 * App-level configuration.
 *
 * Guide avatar model: any station whose origin sets `guideModelUrl` uses this
 * GLB instead of the placeholder capsule avatar. Drop the file at
 * `public/models/guide.glb` (path below is served from the site root).
 *
 * Model conventions:
 * - +Z is the model's facing direction (it yaws toward the visitor, and the
 *   placeholder's eyes sit on +Z, so keep the same convention);
 * - feet at y = 0 (the avatar is placed so it stands on the anchor);
 * - real-world meters.
 */
export const GUIDE_MODEL_URL = `${import.meta.env.BASE_URL}models/nathan.glb`;
export const GUIDE_HEAD_HEIGHT_M = 0.43;
