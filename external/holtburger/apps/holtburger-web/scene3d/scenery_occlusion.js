// ?sceneryOcclusion=on. After the outdoor camera settles, test up to four
// static batches per frame against opaque depth. Only batches whose *padded
// boxes* passed no samples can join a group. Recheck each group every frame
// in one instanced draw. A single passing sample restores the whole group.
//
// This filters one opaque world list, never node visibility. Reflections,
// picking, shadow maps, other cameras and transparent ordering stay intact.
// An occluder can move between query and result, so keep this opt-in.
const PROBES = 4;
const MAX_INSTANCES = 640;
const MAX_GROUPS = 16;
const PER_GROUP = 16;
const GROUP_CAPACITY = 2400;
const SETTLE = 8;

export function sceneryOcclusionEnabled(search) {
  const value = new URLSearchParams(search || "").get("sceneryOcclusion");
  return /^(on|1|true|yes)$/i.test(value || "");
}

function marginFor(renderer, material, depthFunc) {
  if (material.transparent || material.displacementMap || !material.depthTest ||
      material.depthFunc !== depthFunc ||
      !material.depthWrite || !material.colorWrite || material.wireframe || material.polygonOffset ||
      material.clippingPlanes?.length || material.stencilWrite) return -1;
  const effect = material.userData?.__vfxSetKey;
  if (!effect) return 0.25;
  if (effect !== "deformation.windSwayGpu") return -1;
  const u = renderer.properties.get(material)?.uniforms;
  const amp = Math.abs(u?.uWindAmp?.value), flutter = Math.abs(u?.uWindFlutter?.value);
  if (!Number.isFinite(amp + flutter)) return -1;
  // windSwayGpu clamps its cantilever below 29. Fronds add at most
  // 1.35 * 5.4 * (1.45 + .72 * 1.4) times the secondary amplitude.
  return 0.25 + amp * (29 * (1 + flutter) + 18 * (0.45 + 0.85 * flutter));
}

export class SceneryOcclusion {
  constructor(owner) {
    this.owner = owner;
    const { THREE, renderer } = owner;
    this.renderer = renderer;
    this.gl = owner.gl;
    this.root = new THREE.Group();
    this.root.name = "scenery-queries";
    // Query *after* the complete opaque image (including terrain-last,
    // phase 3) but before glass, particles or other depth-writing blends.
    this.root.userData.__punchPhase = 4;
    this.root.renderOrder = 2147483000;
    this.material = owner.material.clone();
    this.material.name = "scenery-query-depth";
    this.material.transparent = false;
    this.root.matrixAutoUpdate = this.root.visible = false;
    owner.group.add(this.root);
    this.still = 0;
    this.candidates = new Map();
    this.queue = [];
    this.next = 0;
    this.ready = [];
    this.probes = [];
    this.groups = [];
    this.box = new THREE.Box3();
    this.matrix = new THREE.Matrix4();
    this.xform = new THREE.Matrix4();
    this.origin = new THREE.Vector3();
    this.size = new THREE.Vector3();
    this.stats = { tests: 0, clear: 0, groupTests: 0, revealed: 0, resets: 0, stale: 0,
      delayed: 0, skipped: 0, last: 0, buildMs: 0, peakMs: 0, failures: 0 };
  }

  // A camera can move after the visibility walk and before list sorting.
  // Check the actual matrices here, including the projection and layer mask.
  filter(camera, scene, opaque) {
    const o = this.owner;
    if (!this.root.visible || scene !== o.scene) return;
    const rt = this.renderer.getRenderTarget();
    if (camera !== o.camera || scene.overrideMaterial || rt?.texture?.name !== "MsaaWorld.Buffer") {
      // A depth/normal override would otherwise draw the boxes themselves.
      let dst = 0;
      for (const item of opaque) if (item.material !== this.material) opaque[dst++] = item;
      opaque.length = dst;
      return;
    }
    const v = rt.viewport;
    if (this.camera !== camera || this.layers !== camera.layers.mask ||
        !o._lastView.equals(camera.matrixWorld) || !o._lastProjection.equals(camera.projectionMatrix) ||
        rt.scissorTest || v.x !== 0 || v.y !== 0 || v.z !== rt.width || v.w !== rt.height ||
        this.renderer.clippingPlanes?.length || this.renderer.xr?.isPresenting ||
        (this.target && (rt !== this.target || rt.width !== this.width ||
         rt.height !== this.height || rt.samples !== this.samples))) {
      this.reset();
      return;
    }
    this.target = rt;
    this.width = rt.width;
    this.height = rt.height;
    this.samples = rt.samples;
    this.listFrame = o.frame;
    let dst = 0;
    for (const item of opaque) {
      const bm = item.object;
      if (bm.isBatchedMesh && bm.userData.__staticBatchCrossLb && bm.userData.__memo &&
          !item.group && item.material === bm.material && this.canSkip(bm)) continue;
      opaque[dst++] = item;
    }
    opaque.length = dst;
  }

  canSkip(bm) {
    const frame = this.owner.frame;
    const c = this.candidates.get(bm);
    if (!c) {
      if (this.candidates.size < 768) {
        const item = { bm, frame, group: null };
        this.candidates.set(bm, item);
        this.queue.push(item);
      }
      return false;
    }
    c.frame = frame;
    const p = c.group;
    if (!p || p.clear < 2 || p.checked !== frame) return false;
    if (c.epoch !== bm.userData.__memo.epoch || c.mat !== bm.material || c.version !== c.mat.version ||
        c.matrixVersion !== bm._matricesTexture?.version || !c.world.equals(bm.matrixWorld) ||
        c.pad !== marginFor(this.renderer, c.mat, this.material.depthFunc)) {
      c.group = null;
      this.stats.stale++;
      return false;
    }
    this.stats.skipped++;
    this.stats.last++;
    return true;
  }

  makeProbe(count, trial) {
    const o = this.owner, T = o.THREE;
    const mesh = new T.InstancedMesh(o.geometry, this.material, count);
    mesh.count = 0;
    mesh.visible = mesh.frustumCulled = mesh.matrixAutoUpdate = false;
    mesh.instanceMatrix.setUsage(T.DynamicDrawUsage);
    mesh.renderOrder = 2147483000;
    mesh.raycast = () => {};
    mesh.name = "scenery-query";
    const p = { trial, mesh, pending: false, query: null, members: [], clear: 0 };
    mesh.onBeforeRender = (renderer, scene, camera) => {
      if (this.listFrame !== o.frame || !this.root.visible || p.pending || p.issued === o.frame ||
          camera !== o.camera || scene !== o.scene || renderer.getRenderTarget() !== this.target) return;
      const gl = this.gl;
      try {
        if (!p.query) p.query = gl.createQuery();
        if (!p.query) return;
        p.calls = renderer.info.render.calls;
        gl.beginQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE, p.query);
        p.open = true;
      } catch { this.stats.failures++; }
    };
    mesh.onAfterRender = (renderer) => {
      if (!p.open) return;
      p.open = false;
      try {
        this.gl.endQuery(this.gl.ANY_SAMPLES_PASSED_CONSERVATIVE);
        p.pending = true;
        p.issued = o.frame;
        p.drew = renderer.info.render.calls > p.calls;
        if (trial) this.stats.tests++;
        else this.stats.groupTests++;
      } catch { this.stats.failures++; }
    };
    this.root.add(mesh);
    return p;
  }

  drop(p) {
    if (p.pending && p.query) {
      this.gl.deleteQuery(p.query);
      p.query = null;
    }
    p.open = p.pending = p.mesh.visible = false;
    p.clear = p.mesh.count = 0;
    for (const c of p.members) if (c.group === p) c.group = null;
    p.members.length = 0;
  }

  poll(p) {
    p.mesh.visible = false;
    if (!p.members.length) return;
    const gl = this.gl, frame = this.owner.frame;
    if (!p.pending || !p.drew || frame - p.issued > 3) {
      this.stats.delayed++;
      this.drop(p);
      return;
    }
    let visible;
    try {
      if (!gl.getQueryParameter(p.query, gl.QUERY_RESULT_AVAILABLE)) return;
      visible = gl.getQueryParameter(p.query, gl.QUERY_RESULT);
      p.pending = false;
    } catch { this.stats.failures++; }
    if (visible !== false && visible !== 0) {
      if (p.clear >= 2) this.stats.revealed += p.members.length;
      this.drop(p);
    } else if (p.trial) {
      const c = p.members[0];
      c.boxes = p.mesh.instanceMatrix.array.slice(0, 16 * p.mesh.count);
      this.ready.push(c);
      this.stats.clear++;
      this.drop(p);
    } else {
      // Waiting for a result always draws the original batch. Never suppress
      // on an older frame's verdict even if the camera is still locked.
      if (p.issued === frame - 1) {
        p.clear++;
        p.checked = frame;
      }
      p.mesh.visible = true;
    }
  }

  fill(p, c) {
    const bm = c.bm;
    if (this.owner.frame - c.frame !== 1 || !bm.parent || !bm.userData.__memo ||
        !bm._instanceInfo?.length || bm._instanceInfo.length > MAX_INSTANCES) return false;
    const pad = marginFor(this.renderer, bm.material, this.material.depthFunc);
    if (pad < 0) return false;
    const box = this.box, tr = this.xform;
    let count = 0;
    for (let i = 0; i < bm._instanceInfo.length; ++i) {
      const it = bm._instanceInfo[i];
      if (!it.active) continue; // include parked instances, even if currently invisible
      bm.getMatrixAt(i, this.matrix);
      bm.getBoundingBoxAt(it.geometryIndex, box);
      if (box.isEmpty()) return false;
      box.expandByScalar(pad);
      box.getCenter(this.origin);
      box.getSize(this.size);
      tr.makeScale(this.size.x, this.size.y, this.size.z).setPosition(this.origin);
      tr.premultiply(this.matrix).premultiply(bm.matrixWorld);
      // A clipped front face (camera inside a proxy) cannot establish
      // occlusion. Reject any box close enough to touch the near plane.
      this.origin.setFromMatrixPosition(tr);
      // Triangle inequality on the three transformed half-axes. This also
      // bounds sheared boxes (a rotated child under nonuniform scaling).
      const e = tr.elements;
      const radius = this.nearRadius + 0.5 * (Math.hypot(e[0], e[1], e[2]) +
        Math.hypot(e[4], e[5], e[6]) + Math.hypot(e[8], e[9], e[10]));
      if (!(this.origin.distanceToSquared(this.owner._camPos) > radius * radius)) return false;
      p.mesh.setMatrixAt(count++, tr);
    }
    if (!count) return false;
    c.world = bm.matrixWorld.clone();
    c.pad = pad;
    c.mat = bm.material;
    c.version = c.mat.version;
    c.epoch = bm.userData.__memo.epoch;
    c.matrixVersion = bm._matricesTexture?.version;
    p.members.push(c);
    p.mesh.count = count;
    p.mesh.visible = true;
    p.mesh.instanceMatrix.needsUpdate = true;
    return true;
  }

  assign() {
    if (!this.ready.length) return;
    if (this.ready.length < PER_GROUP &&
        (this.queue.length > this.next || this.probes.some(p => p.pending))) return;
    let p = this.groups.find(v => !v.members.length);
    if (!p && this.groups.length < MAX_GROUPS) {
      p = this.makeProbe(GROUP_CAPACITY, false);
      this.groups.push(p);
    }
    if (!p) return;
    const mesh = p.mesh;
    while (this.ready.length && p.members.length < PER_GROUP) {
      const c = this.ready[this.ready.length - 1];
      if (mesh.count + c.boxes.length / 16 > GROUP_CAPACITY) break;
      this.ready.pop();
      if (this.owner.frame - c.frame === 1 && c.bm.userData.__memo?.epoch === c.epoch) {
        mesh.instanceMatrix.array.set(c.boxes, mesh.count * 16);
        mesh.count += c.boxes.length / 16;
        p.members.push(c);
        c.group = p;
      }
      c.boxes = null;
    }
    if (mesh.count) {
      mesh.instanceMatrix.needsUpdate = true;
      mesh.visible = true;
    }
  }

  begin() {
    const o = this.owner;
    this.stats.last = 0;
    if (!o.armed || !o._stationary || o.layer !== 0 || !o.camera.isPerspectiveCamera ||
        (this.camera && (this.camera !== o.camera || this.layers !== o.camera.layers.mask))) {
      if (this.still) this.reset();
      return;
    }
    if (++this.still < SETTLE) return;
    this.root.visible = true;
    this.camera = o.camera;
    // Distance to the farthest near-plane corner, including off-axis views.
    const e = this.camera.projectionMatrix.elements;
    this.nearRadius = this.camera.near * Math.hypot(1,
      (1 + Math.abs(e[8])) / e[0], (1 + Math.abs(e[9])) / e[5]);
    this.layers = o.camera.layers.mask;
    for (const p of this.probes) this.poll(p);
    for (const p of this.groups) this.poll(p);
    this.assign();
    if (this.next >= this.queue.length) return;
    const start = performance.now();
    for (let i = 0; i < PROBES && this.next < this.queue.length; ++i) {
      const p = this.probes[i] ?? (this.probes[i] = this.makeProbe(MAX_INSTANCES, true));
      if (p.pending) continue;
      while (this.next < this.queue.length) {
        const c = this.queue[this.next++];
        try { if (this.fill(p, c)) break; }
        catch { this.stats.failures++; this.drop(p); }
        if (performance.now() - start > 0.5) break;
      }
      if (performance.now() - start > 0.5) break;
    }
    const t = performance.now() - start;
    this.stats.buildMs += t;
    this.stats.peakMs = Math.max(this.stats.peakMs, t);
  }

  status() {
    return { ...this.stats, active: this.root.visible, still: this.still, candidates: this.candidates.size,
      queue: this.queue.length - this.next, ready: this.ready.length,
      groups: this.groups.filter(p => p.clear >= 2).length,
      boxes: this.groups.reduce((s, p) => s + (p.clear >= 2 ? p.mesh.count : 0), 0) };
  }

  reset(lost = false) {
    if (this.root.visible) this.stats.resets++;
    this.still = this.stats.last = 0;
    this.root.visible = false;
    this.target = this.camera = null;
    this.candidates.clear();
    this.queue.length = this.next = this.ready.length = 0;
    for (const p of [...this.probes, ...this.groups]) {
      if (lost) p.query = null;
      this.drop(p);
    }
  }

  dispose() {
    this.reset();
    for (const p of [...this.probes, ...this.groups]) {
      if (p.query) this.gl.deleteQuery(p.query);
      p.mesh.dispose();
    }
    this.owner.group.remove(this.root);
    this.material.dispose();
  }
}
