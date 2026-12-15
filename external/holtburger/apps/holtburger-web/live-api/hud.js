import { globalPoint } from "./spatial.js";
import { worldPosition } from "../app/player_location.js";
import { invalid, unsupported } from "./contract.mjs";

const notes = { info: [660], success: [523,784], warn: [523,392], error: [330,220], alert: [880,660,880] };
export function playCue(bus, cue) {
  if (!bus || bus.ctx.state !== "running") throw unsupported("Active game audio");
  const { ctx, node, sliderGain } = bus;
  notes[cue].forEach((frequency, i) => {
    const osc = ctx.createOscillator(), envelope = ctx.createGain();
    const t = ctx.currentTime + i * .12;
    osc.frequency.value = frequency;
    envelope.gain.setValueAtTime(0, t);
    envelope.gain.linearRampToValueAtTime(.06 * sliderGain(), t + .008);
    envelope.gain.linearRampToValueAtTime(0, t + .15);
    osc.connect(envelope);
    envelope.connect(node);
    osc.onended = () => { osc.disconnect(); envelope.disconnect(); };
    osc.start(t);
    osc.stop(t + .16);
  });
}

function remove(group) {
  group.removeFromParent();
  group.traverse(obj => {
    obj.geometry?.dispose();
    obj.material?.map?.dispose();
    obj.material?.dispose();
  });
}

function draw(T, spec) {
  const g = spec.geometry, group = new T.Group();
  const [r,gc,b,a] = spec.color ?? [1,.73,.15,1];
  const style = { color: new T.Color(r,gc,b), transparent: true, opacity: a, depthWrite: false, depthTest: !g.throughWall };
  const line = points => group.add(new T.Line(new T.BufferGeometry().setFromPoints(points), new T.LineBasicMaterial(style)));
  if (g.shape === "polyline") {
    line(g.points.map(p => {
      const v = globalPoint(p);
      return new T.Vector3(v.x, v.y, v.z + .09);
    }));
  } else {
    const radius = g.radius ?? .75;
    const ring = new T.RingGeometry(radius * .94, radius, 64, 1, 0, g.spin ? Math.PI * 1.7 : Math.PI * 2);
    group.add(new T.Mesh(ring, new T.MeshBasicMaterial({ ...style, side: T.DoubleSide })));
    if (g.position) {
      const pos = globalPoint(g.position);
      group.position.set(pos.x,pos.y,pos.z + .09);
    }
    if (g.beacon) line([new T.Vector3(), new T.Vector3(0,0,6)]);
    if (g.label) {
      const bitmap = document.createElement("canvas");
      bitmap.width = 512;
      bitmap.height = 64;
      const ctx = bitmap.getContext("2d");
      ctx.fillStyle = "#130d09c9";
      ctx.fillRect(0,0,512,64);
      ctx.fillStyle = "#fff";
      ctx.font = "bold 36px system-ui";
      ctx.textAlign = "center";
      ctx.fillText(g.label,256,44,500);
      const map = new T.CanvasTexture(bitmap);
      map.colorSpace = T.SRGBColorSpace;
      const sprite = new T.Sprite(new T.SpriteMaterial({ ...style, map }));
      sprite.position.z = 2.5;
      sprite.scale.set(3,.375,1);
      group.add(sprite);
    }
  }
  return group;
}

export class Markers {
  entries = new Map();
  constructor(signal, scene = () => window.liveScene3d?.entitiesGroup, load = () => import("three")) {
    this.signal = signal;
    this.scene = scene;
    this.load = load;
    signal.addEventListener("abort", () => this.clear(), { once: true });
  }
  clear(namespace) {
    for (const [key, item] of this.entries) if (namespace == null || namespace === (item.spec.namespace ?? "")) {
      remove(item.group);
      this.entries.delete(key);
    }
  }
  async upsert(specs, s) {
    const keys = new Set(this.entries.keys());
    const pending = new Map();
    for (const spec of specs) {
      const g = spec.geometry;
      if (!spec.id.trim() || spec.color && (spec.color.length !== 4 || spec.color.some(v => v < 0 || v > 1)) ||
          g.shape === "polyline" && (g.points.length < 2 || g.points.length > 4096) ||
          g.shape === "ring" && !(g.radius == null || g.radius > 0 && g.radius <= 250)) throw invalid("Invalid HUD marker");
      const key = JSON.stringify([spec.namespace ?? "", spec.id]);
      keys.add(key);
      pending.set(key, spec);
    }
    if (keys.size > 512) throw invalid("At most 512 active markers");
    const parent = this.scene();
    if (!parent) throw unsupported("3D markers");
    const T = await this.load();
    s.assertWorld();
    if (this.signal.aborted || parent !== this.scene() || s.paused) throw invalid("Session changed");
    for (const [key, spec] of pending) {
      const group = draw(T, spec);
      if (this.entries.has(key)) remove(this.entries.get(key).group);
      parent.add(group);
      const until = performance.now() + Math.min(300000, Math.max(1000, spec.ttlMs ?? 10000));
      this.entries.set(key, { spec, group, until });
    }
    this.tick(performance.now(), s);
  }
  tick(now, s) {
    for (const [key, { spec, group, until }] of this.entries) {
      if (now >= until || group.parent !== this.scene()) {
        remove(group);
        this.entries.delete(key);
        continue;
      }
      const g = spec.geometry;
      if (g.spin) group.rotation.z = now * .002;
      if (g.shape === "entity") {
        const pose = g.guid === s.guid ? s.position() : worldPosition(s.host.TryGetObjectPosition(g.guid));
        group.visible = !!pose;
        if (pose) {
          const v = globalPoint(pose);
          group.position.set(v.x, v.y, v.z + .09);
        }
      }
    }
  }
}
