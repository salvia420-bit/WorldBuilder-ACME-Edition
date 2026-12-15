precision highp float;
precision highp sampler2DArray;

#include "core/turbo"
#include "catmullRomSampling"
#include "varianceClipping"

uniform sampler2D colorBuffer;
uniform sampler2D depthVelocityBuffer;
uniform sampler2D colorHistoryBuffer;

#ifdef SHADOW_LENGTH
uniform sampler2D shadowLengthBuffer;
uniform sampler2D shadowLengthHistoryBuffer;
#endif // SHADOW_LENGTH

uniform vec2 texelSize;
uniform int frame;
uniform float varianceGamma;
uniform float temporalAlpha;
uniform float cameraFar;
uniform vec2 targetUvScale;
uniform vec2 jitterOffset;

in vec2 vUv;

layout(location = 0) out vec4 outputColor;
#ifdef SHADOW_LENGTH
layout(location = 1) out float outputShadowLength;
#endif // SHADOW_LENGTH

const ivec2 neighborOffsets[9] = ivec2[9](
  ivec2(-1, -1),
  ivec2(-1, 0),
  ivec2(-1, 1),
  ivec2(0, -1),
  ivec2(0, 0),
  ivec2(0, 1),
  ivec2(1, -1),
  ivec2(1, 0),
  ivec2(1, 1)
);

const ivec4[4] bayerIndices = ivec4[4](
  ivec4(0, 12, 3, 15),
  ivec4(8, 4, 11, 7),
  ivec4(2, 14, 1, 13),
  ivec4(10, 6, 9, 5)
);

vec4 getClosestFragment(const ivec2 coord) {
  vec4 result = vec4(1e7, 0.0, 0.0, 0.0);
  vec4 neighbor;
  #pragma unroll_loop_start
  for (int i = 0; i < 9; ++i) {
    neighbor = texelFetchOffset(depthVelocityBuffer, coord, 0, neighborOffsets[i]);
    if (neighbor.r < result.r) {
      result = neighbor;
    }
  }
  #pragma unroll_loop_end
  return result;
}

void temporalUpscale(
  const ivec2 coord,
  const ivec2 lowResCoord,
  const bool currentFrame,
  out vec4 outputColor,
  out float outputShadowLength
) {
  vec4 currentColor = texelFetch(colorBuffer, lowResCoord, 0);
  #ifdef SHADOW_LENGTH
  vec4 currentShadowLength = vec4(texelFetch(shadowLengthBuffer, lowResCoord, 0).rgb, 1.0);
  #endif // SHADOW_LENGTH

  vec4 depthVelocity = getClosestFragment(lowResCoord);
  vec2 velocity = depthVelocity.gb;

  if (currentFrame) {
    // Use the texel just rendered without any accumulation.
    outputColor = currentColor;
    #ifdef SHADOW_LENGTH
    outputShadowLength = currentShadowLength.r;
    #endif // SHADOW_LENGTH
    return;
  }

  vec2 prevUv = vUv - velocity;

  // Bilateral 3x3 low-res neighborhood bounds (RGB + alpha) and horizon depth
  // discontinuity detector. Note depthVelocityBuffer.r (frontDepth) is ALWAYS > 0
  // (marched cloud frontDepth on cloud hits, cameraFar on clear sky, -sceneViewZ on
  // bare foreground terrain). Classify bare foreground terrain (alpha ~ 0 and
  // frontDepth < cameraFar) separately from sky/cloud so behind-hill clouds NEVER
  // smear downward onto terrain silhouettes or expand maxNeighbor.a > 0 on hills.
  ivec2 lowSize = textureSize(colorBuffer, 0);
  vec2 uvScale = max(targetUvScale, vec2(1.0));
  vec2 lowUv = clamp(vUv / uvScale, vec2(0.0), vec2(1.0));
  float farSkyThreshold = max(cameraFar * 0.995, 1.0);
  float centerFrontDepth = texelFetch(depthVelocityBuffer, lowResCoord, 0).r;
  bool centerSkyOrCloud = (centerFrontDepth >= farSkyThreshold) || (currentColor.a > 1e-4);
  bool centerBareTerrain = !centerSkyOrCloud;
  vec4 minNeighbor = currentColor;
  vec4 maxNeighbor = currentColor;
  vec4 bilateralSum = vec4(0.0);
  float bilateralW = 0.0;
  bool anySky = centerSkyOrCloud;
  bool anyScene = centerBareTerrain;
  float minSceneDepth = centerBareTerrain ? centerFrontDepth : 1e20;
  float maxSceneDepth = centerBareTerrain ? centerFrontDepth : 0.0;
  for (int dy = -1; dy <= 1; ++dy) {
    for (int dx = -1; dx <= 1; ++dx) {
      ivec2 nc = clamp(lowResCoord + ivec2(dx, dy), ivec2(0), lowSize - ivec2(1));
      vec4 ncCol = texelFetch(colorBuffer, nc, 0);
      float ncDepth = texelFetch(depthVelocityBuffer, nc, 0).r;
      bool nSky = (ncDepth >= farSkyThreshold) || (ncCol.a > 1e-4);
      anySky = anySky || nSky;
      anyScene = anyScene || !nSky;
      if (!nSky) {
        minSceneDepth = min(minSceneDepth, ncDepth);
        maxSceneDepth = max(maxSceneDepth, ncDepth);
      }
      bool occludedBehindCenter = centerBareTerrain && (ncDepth > centerFrontDepth * 1.08 + 16.0);
      if (!occludedBehindCenter) {
        minNeighbor = min(minNeighbor, ncCol);
        maxNeighbor = max(maxNeighbor, ncCol);
      }
      float depthDiff = abs(ncDepth - centerFrontDepth);
      float depthScale = max(48.0, 0.12 * max(ncDepth, centerFrontDepth));
      float wSpatial = (dx == 0 && dy == 0) ? 1.0 : ((dx == 0 || dy == 0) ? 0.65 : 0.4);
      float wDepth = (!occludedBehindCenter && (nSky == centerSkyOrCloud))
        ? exp(-depthDiff / depthScale)
        : 0.0;
      float w = wSpatial * wDepth;
      bilateralSum += ncCol * w;
      bilateralW += w;
    }
  }
  vec4 bilateralColor = bilateralW > 1e-5 ? (bilateralSum / bilateralW) : currentColor;
  float silhouetteEdge = (anySky && anyScene) ? 1.0 : 0.0;
  float ridgeJump = (anyScene && maxSceneDepth > minSceneDepth)
    ? clamp((maxSceneDepth - minSceneDepth) / max(120.0, 0.30 * maxSceneDepth), 0.0, 1.0)
    : 0.0;
  float horizonEdge = max(silhouetteEdge, ridgeJump);

  if (prevUv.x < 0.0 || prevUv.x > 1.0 || prevUv.y < 0.0 || prevUv.y > 1.0) {
    outputColor = centerBareTerrain
      ? clamp(currentColor, minNeighbor, maxNeighbor)
      : mix(currentColor, bilateralColor, 0.65 * horizonEdge);
    #ifdef SHADOW_LENGTH
    outputShadowLength = currentShadowLength.r;
    #endif // SHADOW_LENGTH
    return; // Rejection
  }

  // Variance clipping with bilateral horizon tightening + 4-channel alpha AABB
  // clamp so sky cloud history never bleeds 4x4 checkerboard blocks over ridges.
  vec4 historyColor = texture(colorHistoryBuffer, prevUv);
  float localGamma = mix(varianceGamma, 0.85, horizonEdge);
  vec4 refColor = mix(currentColor, bilateralColor, 0.75 * horizonEdge);
  vec4 clippedColor = varianceClipping(colorBuffer, lowUv, refColor, historyColor, localGamma);
  clippedColor.a = clamp(historyColor.a, minNeighbor.a, maxNeighbor.a);
  if (centerBareTerrain) {
    clippedColor = clamp(clippedColor, minNeighbor, maxNeighbor);
  } else if (horizonEdge > 0.0) {
    clippedColor = mix(clippedColor, clamp(clippedColor, minNeighbor, maxNeighbor), 0.85 * horizonEdge);
  }
  outputColor = clippedColor;

  #ifdef SHADOW_LENGTH
  // Sampling the shadow length history using scene depth doesn't make much
  // sense, but it's too hard to derive it properly. At least this approach
  // resolves the edges of scene objects.
  // vec4 historyShadowLength = vec4(textureCatmullRom(shadowLengthHistoryBuffer, prevUv).rgb, 1.0);
  vec4 historyShadowLength = vec4(texture(shadowLengthHistoryBuffer, prevUv).rgb, 1.0);
  vec4 clippedShadowLength = varianceClipping(
    shadowLengthBuffer,
    vUv,
    currentShadowLength,
    historyShadowLength,
    varianceGamma
  );
  outputShadowLength = clippedShadowLength.r;
  #endif // SHADOW_LENGTH
}

void temporalAntialiasing(const ivec2 coord, out vec4 outputColor, out float outputShadowLength) {
  vec4 currentColor = texelFetch(colorBuffer, coord, 0);
  #ifdef SHADOW_LENGTH
  vec4 currentShadowLength = vec4(texelFetch(shadowLengthBuffer, coord, 0).rgb, 1.0);
  #endif // SHADOW_LENGTH

  vec4 depthVelocity = getClosestFragment(coord);
  vec2 velocity = depthVelocity.gb;

  vec2 prevUv = vUv - velocity;
  if (prevUv.x < 0.0 || prevUv.x > 1.0 || prevUv.y < 0.0 || prevUv.y > 1.0) {
    outputColor = currentColor;
    #ifdef SHADOW_LENGTH
    outputShadowLength = currentShadowLength.r;
    #endif // SHADOW_LENGTH
    return; // Rejection
  }

  vec4 historyColor = texture(colorHistoryBuffer, prevUv);
  vec4 clippedColor = varianceClipping(colorBuffer, coord, currentColor, historyColor);
  outputColor = mix(clippedColor, currentColor, temporalAlpha);

  #ifdef SHADOW_LENGTH
  vec4 historyShadowLength = vec4(texture(shadowLengthHistoryBuffer, prevUv).rgb, 1.0);
  vec4 clippedShadowLength = varianceClipping(
    shadowLengthBuffer,
    coord,
    currentShadowLength,
    historyShadowLength
  );
  outputShadowLength = mix(clippedShadowLength.r, currentShadowLength.r, temporalAlpha);
  #endif // SHADOW_LENGTH
}

void main() {
  ivec2 coord = ivec2(gl_FragCoord.xy);

  #if !defined(SHADOW_LENGTH)
  float outputShadowLength;
  #endif // !defined(SHADOW_LENGTH)

  #ifdef TEMPORAL_UPSCALE
  ivec2 lowResCoord = coord / 4;
  int bayerValue = bayerIndices[coord.x % 4][coord.y % 4];
  bool currentFrame = bayerValue == frame % 16;
  temporalUpscale(coord, lowResCoord, currentFrame, outputColor, outputShadowLength);
  #else // TEMPORAL_UPSCALE
  temporalAntialiasing(coord, outputColor, outputShadowLength);
  #endif // TEMPORAL_UPSCALE

  #if defined(SHADOW_LENGTH) && defined(DEBUG_SHOW_SHADOW_LENGTH)
  outputColor = vec4(turbo(outputShadowLength * 0.05), 1.0);
  #endif // defined(SHADOW_LENGTH) && defined(DEBUG_SHOW_SHADOW_LENGTH)

  #ifdef DEBUG_SHOW_VELOCITY
  outputColor.rgb = outputColor.rgb + vec3(abs(texture(depthVelocityBuffer, vUv).gb) * 10.0, 0.0);
  #endif // DEBUG_SHOW_VELOCITY
}
