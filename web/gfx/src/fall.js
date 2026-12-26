// Poses a fallen rider from the joint positions the simulation hands over
// (crates/runtime/src/ragdoll.rs): fifteen named joints in world space, so
// it says nothing about how the rider is modelled. A rider made of parts
// asks for a matrix per part; a skinned one can aim its bones at the joints.

import * as THREE from 'three';
import { FALL_STRIDE } from './layout.js';

// Joint order. Paired joints are the left one; the right one is at +1.
export const J = {
  PELVIS: 0, NECK: 1, HEAD: 2, SHOULDER: 3, ELBOW: 5, HAND: 7, HIP: 9, KNEE: 11, FOOT: 13, COUNT: 15,
};

// The same three points on the rider sitting on the bike (bike space).
const REST = {
  pelvis: new THREE.Vector3(0, 1.0, 0.2),
  neck: new THREE.Vector3(0, 1.36, -0.27),
  head: new THREE.Vector3(0, 1.46, -0.34),
};

const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();

// A frame at `at` whose y runs along `up` and whose x is `right`, squared up.
function frame(at, up, right, out) {
  _y.copy(up).normalize();
  _x.copy(right).addScaledVector(_y, -right.dot(_y)).normalize();
  _z.crossVectors(_x, _y);
  return out.makeBasis(_x, _y, _z).setPosition(at);
}

const RIGHT = new THREE.Vector3(1, 0, 0);
const TORSO_REST_INV = frame(REST.pelvis, REST.neck.clone().sub(REST.pelvis), RIGHT, new THREE.Matrix4()).invert();
const HEAD_REST_INV = frame(new THREE.Vector3(), REST.head.clone().sub(REST.neck), RIGHT, new THREE.Matrix4()).invert();

export class FallPose {
  constructor() {
    this.joints = Array.from({ length: J.COUNT }, () => new THREE.Vector3());
    // Riding-pose space to fallen: apply to anything modelled in place.
    this.torso = new THREE.Matrix4();
    // For a helmet modelled about its own centre.
    this.head = new THREE.Matrix4();
    // The rider's own right, and back (away from the chest).
    this.right = new THREE.Vector3();
    this.back = new THREE.Vector3();
    this._up = new THREE.Vector3();
  }

  // Reads one rider's block of `falls`, taking the joints from world space
  // through `toLocal`.
  read(falls, offset, toLocal) {
    const p = this.joints;
    for (let i = 0; i < J.COUNT; i++) p[i].fromArray(falls, offset + 1 + i * 3).applyMatrix4(toLocal);
    this.right.subVectors(p[J.SHOULDER + 1], p[J.SHOULDER]);
    this._up.subVectors(p[J.NECK], p[J.PELVIS]);
    frame(p[J.PELVIS], this._up, this.right, this.torso);
    this.back.setFromMatrixColumn(this.torso, 2);
    this.torso.multiply(TORSO_REST_INV);
    this._up.subVectors(p[J.HEAD], p[J.NECK]);
    frame(p[J.HEAD], this._up, this.right, this.head).multiply(HEAD_REST_INV);
    this.right.normalize();
    return this;
  }
}

// Bike index -> offset of its rider's block in `falls`.
export function fallIndex(falls) {
  const at = new Map();
  for (let o = 0; falls && o + FALL_STRIDE <= falls.length; o += FALL_STRIDE) at.set(falls[o], o);
  return at;
}
