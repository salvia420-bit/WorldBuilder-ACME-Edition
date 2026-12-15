// Load the combined-scattering, higher-order Bruneton LUT set. The two
// volumes are stored as vertical stacks of slices. Keep the same texture
// properties as Takram's PrecomputedTexturesLoader (format: 'exr').
import { DataTexture, Data3DTexture, FileLoader, LinearFilter, HalfFloatType, RGBAFormat } from 'three';
import { EXRLoader } from 'three/addons/loaders/EXRLoader.js';
import {
  TRANSMITTANCE_TEXTURE_WIDTH, TRANSMITTANCE_TEXTURE_HEIGHT,
  IRRADIANCE_TEXTURE_WIDTH, IRRADIANCE_TEXTURE_HEIGHT,
  SCATTERING_TEXTURE_WIDTH, SCATTERING_TEXTURE_HEIGHT, SCATTERING_TEXTURE_DEPTH,
} from '@takram/three-atmosphere';
import { workerDecodeExr } from './xu7_textures.js';

const volume = [SCATTERING_TEXTURE_WIDTH, SCATTERING_TEXTURE_HEIGHT, SCATTERING_TEXTURE_DEPTH];
const tables = [
  ['transmittanceTexture', 'transmittance', TRANSMITTANCE_TEXTURE_WIDTH, TRANSMITTANCE_TEXTURE_HEIGHT],
  ['irradianceTexture', 'irradiance', IRRADIANCE_TEXTURE_WIDTH, IRRADIANCE_TEXTURE_HEIGHT],
  ['scatteringTexture', 'scattering', ...volume],
  ['higherOrderScatteringTexture', 'higher_order_scattering', ...volume],
];

export async function loadAtmosphereLuts(baseUrl) {
  const loader = new FileLoader().setPath(baseUrl).setResponseType('arraybuffer');
  const entries = await Promise.all(tables.map(async ([key, name, width, height, depth]) => {
    const bytes = await loader.loadAsync(name + '.exr');
    const decoded = depth ? await workerDecodeExr(bytes) : null;
    const image = decoded ?? new EXRLoader().parse(bytes);
    if (image.width !== width || image.height !== height * (depth ?? 1) ||
        image.type !== HalfFloatType || image.format !== RGBAFormat ||
        image.data.length !== width * image.height * 4) {
      throw new Error('Unexpected atmosphere table dimensions or format: ' + name);
    }
    const texture = depth
      ? new Data3DTexture(image.data, width, height, depth)
      : new DataTexture(image.data, width, height);
    texture.type = image.type;
    texture.format = image.format;
    texture.colorSpace = image.colorSpace;
    texture.magFilter = texture.minFilter = LinearFilter;
    texture.needsUpdate = true;
    return [key, texture];
  }));
  return Object.fromEntries(entries);
}
