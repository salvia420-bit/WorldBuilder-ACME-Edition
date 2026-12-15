import { loadTargets, saveTargets } from "../plugins/component_restock.js";
import { Markers, playCue } from "./hud.js";
import { LiveSession } from "./engine.js";
import { DEFAULT_PORT, fault, unsupported } from "./contract.mjs";

let pairing = null;

function screenshot({ quality, maxWidth }, signal) {
  const live = window.liveScene3d;
  if (!live?.renderer?.domElement) throw unsupported("3D rendering");
  if (live.liveApiCapture) throw fault("busy", "Capture in progress");
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(abort, 3000);
    function cleanup() {
      delete live.liveApiCapture;
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
    }
    function abort() { cleanup(); reject(unsupported("Rendered frame")); }
    live.liveApiCapture = source => {
      cleanup();
      try {
        const copy = document.createElement("canvas");
        copy.width = Math.min(source.width, maxWidth);
        copy.height = Math.max(1, Math.round(copy.width * source.height / source.width));
        copy.getContext("2d").drawImage(source, 0, 0, copy.width, copy.height);
        resolve(copy.toDataURL("image/jpeg", quality).split(",")[1]);
      } catch { reject(unsupported("Canvas capture")); }
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}


function hud(append, signal) {
  const root = document.createElement("aside");
  root.id = "hb-live-api";
  root.style.cssText = "position:fixed;right:10px;top:10px;z-index:10000;pointer-events:none;" +
    "max-width:min(28rem,65vw);max-height:40vh;overflow:hidden;white-space:pre-wrap;overflow-wrap:anywhere;" +
    "font:13px/1.4 system-ui;color:#f3e6c3;background:#161616dd;padding:6px 10px;border:1px solid #907440";
  const badge = document.createElement("strong"), panel = document.createElement("div"), toast = document.createElement("div");
  root.append(badge, panel, toast);
  document.body.append(root);
  let timer;
  signal.addEventListener("abort", () => { root.remove(); clearTimeout(timer); }, { once: true });
  return {
    markers: new Markers(signal),
    playCue: cue => playCue(window.liveScene3d?.audioManager?.getEffectBus(), cue),
    logout: () => window.__logOutToCharacterSelect(),
    get selection() { return !!window.liveScene3d?.entityManager?.setSelectedTarget; },
    get hotbar() { return window.__hotbar; },
    titleName: async () => (await import("../plugins/character-info.js")).titleName,
    spellBars: () => import("../plugins/spellbook.js"),
    get confirmations() { return window.__serverConfirm; },
    get map() { return window.__worldMap; },
    currentVendor: () => window.__vendorUi?.currentVendor() ?? 0,
    loadTargets, saveTargets,
    commandInterpreter: !new URLSearchParams(location.search).getAll("cmdInterp").includes("off"),
    collision: !new URLSearchParams(location.search).getAll("faithfulEntityCollision").includes("off"),
    print: (message, style) => append(message, ({ error: 10, warn: 9, trade: 12, combat: 5, magic: 7 })[style] ?? 0),
    screenshot: frame => screenshot(frame, signal),
    get entryReady() {
      const state = window.__bootState;
      const headless = new URLSearchParams(location.search).get("nullRender") === "1";
      return (state === "ready" || headless && state === "in-world") &&
        !window.__isPortalSpaceActive?.();
    },
    badge(text) { badge.textContent = text; },
    status(s) { panel.textContent = s ? [s.title, s.content].filter(Boolean).join("\n") : ""; },
    toast(message, level) {
      clearTimeout(timer);
      toast.style.color = level === "error" ? "#ff9584" : "#fff";
      toast.textContent = message;
      timer = setTimeout(() => { toast.textContent = ""; }, 4500);
    },
  };
}

function connect(h, port, append, sessionSignal, selectCharacter) {
  const socket = new WebSocket("ws://127.0.0.1:" + port + "/game");
  const controller = new AbortController();
  const { signal } = controller;
  const ui = hud(append, signal);
  ui.selectCharacter = selectCharacter;
  const endpoint = "http://127.0.0.1:" + port + "/";
  let session, ticker, motion;
  const send = frame => {
    if (!signal.aborted && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
  };
  function close() {
    if (signal.aborted) return;
    pairing = null;
    clearInterval(ticker);
    clearInterval(motion);
    controller.abort();
    socket.close();
    try { session?.close(); } catch { /* session was already freed */ }
    if (!sessionSignal.aborted) append(session ? "[API] Disconnected." :
      "[API] Could not pair. Start npm run live-api with --origin " + location.origin + " and check the port.", 0);
  }
  sessionSignal.addEventListener("abort", close, { once: true, signal });
  socket.addEventListener("close", close, { once: true, signal });
  window.addEventListener("keydown", event => {
    if (event.target?.matches?.("input,textarea,[contenteditable=true]")) return;
    if (/^(Key[WASDQE]|Arrow(Up|Down|Left|Right)|Space)$/.test(event.code)) {
      session?.jump.finish("interrupted-by-user");
      session?.navigation.finish("interrupted-by-user");
    }
  }, { signal, capture: true });
  ui.badge("Live API · connecting");
  function show() {
    const state = session?.paused ? "paused" : session ? "enabled" : "connecting";
    ui.badge("Live API · " + port + " · " + state + " · /api off");
    append("[API] " + endpoint + " " + state, 0);
  }
  socket.addEventListener("open", () => {
    try {
      session = new LiveSession(h, ui, send, close);
      ticker = setInterval(() => {
        try { session.tick(); } catch (e) { console.warn("[API] Session ended", e); close(); }
      }, 75);
      show();
      append("[API] Local programs can read and control this character. /api pause pauses Live API actions.", 0);
    } catch { close(); }
  }, { signal });
  socket.addEventListener("message", async ({ data }) => {
    let frame;
    try {
      frame = JSON.parse(data);
      if (frame.kind === "motion-rate") {
        clearInterval(motion);
        if (frame.hz > 0) motion = setInterval(() => {
          if (session.lifecycle.kind !== "in-world") return;
          const position = session.position();
          if (position) send({ kind: "motion", motion: { guid: session.guid, position, timestampMs: Date.now() } });
        }, 1000 / Math.min(15, frame.hz));
        return;
      }
      const result = await session.handle(frame);
      send({ id: frame.id, kind: "result", result });
    } catch (error) {
      send({ id: frame?.id, kind: "result", error: { code: error.code ?? "internal", message: error.message } });
    }
  }, { signal });
  pairing = { close, show, get session() { return session; }, endpoint };
}

// Called only by the local chat form and character selection control. No URL, saved setting or
// incoming game event can opt the player in or change the destination.
export function runLocal(h, message, append, signal, selectCharacter) {
  if (signal.aborted) return;
  const words = message.trim().split(/\s+/);
  const op = words.shift().toLowerCase() === "/bot" ? "say" : (words.shift() ?? "status").toLowerCase();
  const usage = () => append("[API] /api on [PORT] | off | status | pause | resume | prompt | say MESSAGE or /bot MESSAGE", 0);
  if (op === "on") {
    if (pairing) return pairing.show();
    const port = Number(words[0] ?? DEFAULT_PORT);
    if (words.length > 1 || !Number.isInteger(port) || port < 1 || port > 65535) return usage();
    return connect(h, port, append, signal, selectCharacter);
  }
  if (!pairing) {
    append("[API] Off. Start the local relay with npm run live-api -- --origin " + location.origin +
      " then use /api on to allow local programs to control this character.", 0);
    return usage();
  }
  if (op === "off") return pairing.close();
  if (op === "status" || !pairing.session) return pairing.show();
  if (op === "pause" || op === "resume") {
    pairing.session.pause(op === "pause");
    return pairing.show();
  }
  if (op === "prompt") return append("Read GET " + pairing.endpoint +
    " for this character's Live API. Check /v1/info and subscribe to automation before acting.", 0);
  if (op === "say" && words.length) {
    pairing.session.emit("automation", { kind: "user-message", text: words.join(" ") });
    return append("[API] Sent to local subscribers.", 0);
  }
  usage();
}
