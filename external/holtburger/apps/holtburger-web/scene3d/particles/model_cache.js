// One geometry per hardware GfxObj per manager. Both factories, including
// background reads, share the same promise. Emitters only borrow this shape.
export function particleModels(wasm, meshToGeometryGroups) {
  const models = new Map();
  let disposed = false;

  async function read(id) {
    let bundle, meshes;
    try {
      bundle = await wasm.fetchBuildingPlacement(id);
      if (disposed || !bundle?.partCount) return null;
      meshes = bundle.takePartMeshes();
      if (!meshes?.[0]) return null;
      // A billboard uses the first group of the first part, as in both
      // original factories. The adapter copies all the typed arrays.
      const { groups, surfaceDids } = meshToGeometryGroups(meshes[0]);
      if (!groups.length) return null;
      const { geometry, surfaceDid } = groups[0];
      geometry.userData.__cacheOwned = true;
      return { geometry, surfaceDid: surfaceDid || surfaceDids[0] || 0 };
    } catch (error) {
      console.warn("[particles] Cannot load model 0x" + id.toString(16), error);
      return null;
    } finally {
      // Moving the parts transfers ownership of every wrapper, including
      // unused parts. A failed getter must not strand its siblings.
      release(bundle);
      if (Array.isArray(meshes)) for (const mesh of meshes) release(mesh);
    }
  }

  return {
    get(id) {
      id >>>= 0;
      if (!id || disposed || typeof wasm?.fetchBuildingPlacement !== "function") return null;
      let job = models.get(id);
      if (!job) {
        job = read(id).then(model => {
          if (!model) models.delete(id); // a real cast can retry
          if (disposed) {
            model?.geometry.dispose();
            return null;
          }
          return model;
        });
        models.set(id, job);
      }
      return job;
    },
    dispose() {
      disposed = true;
      for (const job of models.values()) {
        void job.then(model => model?.geometry.dispose());
      }
      models.clear();
    },
  };
}

function release(handle) {
  try { handle?.free?.(); } catch (_) { /* already invalid */ }
}
