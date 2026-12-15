import { createWarehouseRouter } from "./warehouse_routes.js";

// One snapshot, one stationary AGF departure. All POIs and obstacles
// are plain geometry. Only the manager can commit a plan or move a truck.
export function planDeparture({ obstacles, layout, racks, stands, liftTables, from, to, options }) {
  const router = createWarehouseRouter({
    getLayout: () => layout,
    racks, stands: new Set(stands), liftTables,
    getStaticObstacles({ includeStands, includeLiftTables, includeContainers, ignoreContainerGuid }) {
      if (includeStands && includeLiftTables && includeContainers && ignoreContainerGuid == null) return obstacles;
      return obstacles.filter(b => {
        if (b.kind === "stand") return includeStands;
        if (b.kind === "liftTable") return includeLiftTables;
        if (b.kind === "container") return includeContainers &&
          (ignoreContainerGuid == null || b.id !== (ignoreContainerGuid >>> 0));
        return true;
      });
    },
  });
  return router.findStrictAgfPath(from, to, options);
}

if (typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope) {
  self.onmessage = ({ data: { id, request } }) => {
    try {
      self.postMessage({ id, path: planDeparture(request) });
    } catch (error) {
      self.postMessage({ id, error: error.message });
    }
  };
}
