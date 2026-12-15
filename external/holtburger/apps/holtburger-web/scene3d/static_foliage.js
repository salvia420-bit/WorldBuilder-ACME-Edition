import { Vector3 } from "three";
import { readSearchParam } from "./search_param.js";

// Synthesized static parents aren't Object3Ds. Particle motion needs their
// group-local AC frame. RP6's frustum, distance and degradation tests need
// the same point in the camera's Y-up world frame.
export function staticParticleParent(position, quaternion, group) {
  return {
    position, quaternion,
    getWorldPosition(out) {
      out.copy(position);
      if (group?.matrixWorld) out.applyMatrix4(group.matrixWorld);
      return out;
    },
  };
}

export function foliageResidencyEnabled(search = globalThis.location?.search || "") {
  const flag = readSearchParam(search, "foliageResidency");
  return !/^(off|0|false|no)$/i.test(flag?.trim() ?? "");
}

// Only anonymous, persistent, distance-limited foliage is reversible. Keep
// scripted effects, finite bursts and ?foliageParticleRadius=0 on the direct
// path. The exact synthesized request keeps the placement seed and weather.
export function canStreamFoliage(component, req) {
  if (component !== "particle.foliagePollen" && component !== "particle.foliageFireflies" &&
      component !== "particle.foliageLeaves") return false;
  const info = req.emitterInfo;
  return !req.emitterId && !req.blocking && info.totalSeconds === 0 && info.totalParticles === 0 &&
    Number.isFinite(info.degradeDistanceMeters) && info.degradeDistanceMeters > 0;
}

// A Hellcat covers the lead band in about 0.7 s at cruise speed. Build
// nearest first, leave the actual draw radius to RP6 and use a wider exit
// band so moving back and forth along a tree line doesn't restart effects.
const LEAD = 48;
const RELEASE = 96;
const RESCAN = 6;
const STARTS_PER_TICK = 16;

export class StaticFoliage {
  constructor(manager, registry) {
    this.manager = manager;
    this.registry = registry;
    this.owners = new Map();
    this.eye = new Vector3();
    this.point = new Vector3();
    this.queue = [];
    this.dirty = false;
    this.pending = 0;
  }

  add(key, req) {
    let rows = this.owners.get(key);
    if (!rows) this.owners.set(key, rows = []);
    rows.push({ key, req, id: 0, ticket: null, distance: Infinity, failed: false });
    this.dirty = true;
  }

  // The owner registry destroys the live effects on both park and eviction.
  // Transfer only the source requests to the parked tile. A later eviction
  // drops them with the tile, and an unpark can rebuild even without a
  // default_script anchor.
  detach(key, park) {
    const rows = this.owners.get(key);
    if (!rows) return null;
    this.owners.delete(key);
    this.dirty = true;
    for (const row of rows) row.ticket = null;
    if (!park) return null;
    const requests = rows.map(row => row.req);
    return () => {
      if (this.owners.has(key)) return;
      for (const req of requests) this.add(key, req);
    };
  }

  async _start(row) {
    const ticket = row.ticket = {};
    this.pending++;
    try {
      const id = await this.registry.addEmitter(row.key, this.manager, row.req);
      // A fast camera move can withdraw the request while a texture loads.
      // Other effects may share this owner, including an intervening re-entry.
      if (row.ticket === ticket) {
        row.id = id;
        row.failed = !id;
      } else if (id) {
        this.registry.destroySome(row.key, [id]);
      }
    } catch (_) {
      if (row.ticket === ticket) row.failed = true;
    } finally {
      if (row.ticket === ticket) row.ticket = null;
      this.pending--;
    }
  }

  tick(camera) {
    const pos = camera?.position;
    if (!pos) return;
    if (this.dirty || this.eye.distanceToSquared(pos) >= RESCAN * RESCAN) {
      this.dirty = false;
      this.eye.copy(pos);
      this.queue.length = 0;
      for (const rows of this.owners.values()) {
        for (const row of rows) {
          const radius = row.req.emitterInfo.degradeDistanceMeters;
          const anchor = row.req.parent.getWorldPosition(this.point);
          const d2 = row.distance = anchor.distanceToSquared(pos);
          if (d2 > (radius + RELEASE) ** 2) {
            if (row.id) this.registry.destroySome(row.key, [row.id]);
            row.id = 0;
            row.ticket = null;
            row.failed = false;
          } else if (!row.id && !row.ticket && !row.failed && d2 <= (radius + LEAD) ** 2) {
            this.queue.push(row);
          }
        }
      }
      this.queue.sort((a, b) => b.distance - a.distance);
    }
    const budget = Math.min(STARTS_PER_TICK, 2 * STARTS_PER_TICK - this.pending);
    for (let i = 0; i < budget && this.queue.length; i++) this._start(this.queue.pop());
  }
}
