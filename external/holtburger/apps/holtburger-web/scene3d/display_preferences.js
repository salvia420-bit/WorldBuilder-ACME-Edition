// The old settings panel wrote renderScale=1 even when the only edit
// was a HUD checkbox. Keep non-default legacy scale choices. A user can
// now pin 100% explicitly without making it the default for every login.
export function displayPreferences(extras, search = "") {
  const params = new URLSearchParams(search);
  const saved = validScale(extras?.renderScale);
  const launch = validScale(params.get("renderScale"));
  const auto =
    typeof extras?.autoResolution === "boolean" ? extras.autoResolution : !saved || saved === 1;
  const textures = extras?.textureWarmup;
  return {
    autoResolution: !launch && auto,
    renderScale: launch || saved || 1,
    textureWarmup:
      params.get("textureWarmup") ?? (textures === "on" || textures === "off" ? textures : "auto"),
  };
}

function validScale(value) {
  if (typeof value !== "number" && typeof value !== "string") return 0;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n <= 2 ? n : 0;
}

export function readDisplayPreferences(search) {
  let saved;
  try {
    saved = JSON.parse(localStorage.getItem("holtburger_graphics_v1"))?.extras;
  } catch (_) {
    // Storage may be blocked or unavailable in a preview.
  }
  return displayPreferences(saved, search);
}

// Switching to a fixed percentage stops the feedback loop and frees
// its last GPU fence. Switching back restores the scale that was in use
// before the preview. An unrelated Cancel must leave the loop untouched.
export function resolutionSession({
  enabled,
  initialScale,
  readScale,
  applyScale,
  create,
  onController,
}) {
  let current = null;
  let resumeScale = null;
  function stop() {
    if (!current) return;
    current.controller.stop();
    current.probe?.dispose();
    current = null;
    onController(null);
  }
  function set({ autoResolution, renderScale }) {
    if (!autoResolution || !enabled) {
      if (current) resumeScale = readScale();
      stop();
      const n = autoResolution ? initialScale() : renderScale;
      if (n !== readScale()) applyScale(n);
      return;
    }
    if (current) return;
    const n = resumeScale ?? initialScale();
    if (n !== readScale()) applyScale(n);
    try {
      current = create();
      current.controller.start();
      onController(current.controller);
    } catch (_) {
      // An unavailable GPU probe must not prevent the first frame.
      stop();
    }
  }
  return {
    set,
    get active() {
      return !!current;
    },
    frameEnd() {
      current?.probe?.frameEnd();
    },
    dispose: stop,
  };
}

// A scale change and a viewport change both resize the depth attachment.
// Rebind it before clouds draw again, even if the CSS size did not change.
export function resizeSceneTargets(scene, pipeline, width, height) {
  pipeline?.setSize(width, height);
  const clouds = scene?.cloudOverlay;
  if (clouds?.setSceneDepthTexture && pipeline?.getSceneDepthTexture) {
    clouds.setSceneDepthTexture(pipeline.getSceneDepthTexture());
  }
  clouds?.setSize(width, height);
  if (!pipeline) scene?.underwaterSubmersion?.setSize(width, height);
}
