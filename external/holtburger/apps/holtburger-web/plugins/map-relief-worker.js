// One visible region at a time. A transferable raster works in browsers
// without OffscreenCanvas and avoids a second WebGL context.
import { paintRelief } from "./map-relief.js";

self.onmessage = ({ data }) => {
  const rgba = paintRelief(data.tile, data.density);
  self.postMessage(rgba, [rgba.buffer]);
};
