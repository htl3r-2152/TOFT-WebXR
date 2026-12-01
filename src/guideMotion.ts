import * as THREE from "three";

/**
 * Procedural motion layered on top of the GLB's idle clip: a greeting wave,
 * talking gestures (head nods, arms opening) and jaw movement.
 *
 * Call applyGuideMotion() every frame AFTER AnimationMixer.update(), because
 * the mixer rewrites the bone rotations each frame and this adds on top.
 *
 * Model frame: +Y up, +Z = facing direction. The character's right side is -X.
 */

export interface GuideBones {
  neck: THREE.Object3D | null;
  head: THREE.Object3D | null;
  jaw: THREE.Object3D | null;
  upperArmR: THREE.Object3D | null;
  lowerArmR: THREE.Object3D | null;
  upperArmL: THREE.Object3D | null;
  lowerArmL: THREE.Object3D | null;
}

const AX = new THREE.Vector3(1, 0, 0);
const AZ = new THREE.Vector3(0, 0, 1);

const qModel = new THREE.Quaternion();
const qDelta = new THREE.Quaternion();
const qBone = new THREE.Quaternion();
const qParent = new THREE.Quaternion();
const axisWorld = new THREE.Vector3();

/** Rotate `bone` by `angle` radians around `axisModel` (given in the model's frame). */
function rotateBone(
  model: THREE.Object3D,
  bone: THREE.Object3D | null,
  axisModel: THREE.Vector3,
  angle: number,
): void {
  if (!bone || !bone.parent || angle === 0) return;
  model.getWorldQuaternion(qModel);
  axisWorld.copy(axisModel).applyQuaternion(qModel);
  qDelta.setFromAxisAngle(axisWorld, angle);

  bone.getWorldQuaternion(qBone);
  bone.parent.getWorldQuaternion(qParent);
  qBone.premultiply(qDelta); // new world rotation
  bone.quaternion.copy(qParent.invert().multiply(qBone)); // back to local space
  bone.updateMatrixWorld(true);
}

/** Find the bones by name suffix (Mixamo names, e.g. "..._upperarm_r"). */
export function findGuideBones(model: THREE.Object3D): GuideBones {
  const get = (suffix: string): THREE.Object3D | null => {
    let found: THREE.Object3D | null = null;
    model.traverse((o) => {
      if (!found && (o as THREE.Bone).isBone && o.name.toLowerCase().endsWith("_" + suffix))
        found = o;
    });
    return found;
  };
  return {
    neck: get("neck"),
    head: get("head"),
    jaw: get("jaw"),
    upperArmR: get("upperarm_r"),
    lowerArmR: get("lowerarm_r"),
    upperArmL: get("upperarm_l"),
    lowerArmL: get("lowerarm_l"),
  };
}

const smooth = (x: number): number => {
  const c = Math.min(1, Math.max(0, x));
  return c * c * (3 - 2 * c);
};

/**
 * @param timeSec  any monotonically increasing time in seconds
 * @param wave     0..1 weight of the greeting wave (right arm)
 * @param talk     0..1 weight of the talking gestures
 * @param jawOpen  jaw opening in radians (0 = closed)
 */
export function applyGuideMotion(
  model: THREE.Object3D,
  b: GuideBones,
  timeSec: number,
  wave: number,
  talk: number,
  jawOpen: number,
): void {
  const w = smooth(wave);
  const k = smooth(talk);
  if (w === 0 && k === 0 && jawOpen === 0) return;

  const t = timeSec;
  model.updateMatrixWorld(true);

  // Greeting wave: right arm up to shoulder height, forearm up and waving
  if (w > 0) {
    rotateBone(model, b.upperArmR, AZ, -w * 1.55);
    rotateBone(model, b.lowerArmR, AZ, -w * (1.15 + Math.sin(t * 9) * 0.4));
  }

  // Talking: head nods and turns a little, arms open slightly and gesture
  if (k > 0) {
    rotateBone(model, b.neck, AX, k * Math.sin(t * 4.1) * 0.05);
    rotateBone(model, b.head, AX, k * (Math.sin(t * 6.3) * 0.06 + 0.03));
    rotateBone(model, b.head, new THREE.Vector3(0, 1, 0), k * Math.sin(t * 2.3) * 0.08);
    rotateBone(model, b.upperArmL, AZ, k * (0.22 + Math.sin(t * 3.1) * 0.12));
    rotateBone(model, b.lowerArmL, AX, -k * (0.7 + Math.sin(t * 3.1 + 0.5) * 0.3));
    if (w < 0.01) {
      rotateBone(model, b.upperArmR, AZ, -k * (0.22 + Math.sin(t * 2.7 + 1) * 0.12));
      rotateBone(model, b.lowerArmR, AX, -k * (0.7 + Math.sin(t * 2.7 + 1.5) * 0.3));
    }
  }

  // Jaw: rotating around the model's X axis opens the mouth
  if (jawOpen > 0) rotateBone(model, b.jaw, AX, jawOpen);

  model.updateMatrixWorld(true);
}
