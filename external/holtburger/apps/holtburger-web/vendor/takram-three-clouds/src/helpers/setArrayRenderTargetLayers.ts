import type { WebGLArrayRenderTarget, WebGLRenderer } from 'three'
import invariant from 'tiny-invariant'

export function setArrayRenderTargetLayers(
  renderer: WebGLRenderer,
  outputBuffer: WebGLArrayRenderTarget
): void {
  const gl = renderer.getContext()
  invariant(gl instanceof WebGL2RenderingContext)

  // Three allocates __webglTexture lazily on first bind (also after resize).
  // Looking it up before this call silently disables all MRT outputs.
  renderer.setRenderTarget(outputBuffer)
  const property: any = renderer.properties.get(outputBuffer.texture)
  const glTexture: WebGLTexture | undefined = property.__webglTexture
  invariant(glTexture != null)
  const drawBuffers: number[] = []
  for (let layer = 0; layer < outputBuffer.depth; ++layer) {
    gl.framebufferTextureLayer(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0 + layer,
      glTexture,
      0,
      layer
    )
    drawBuffers.push(gl.COLOR_ATTACHMENT0 + layer)
  }
  gl.drawBuffers(drawBuffers)
}
