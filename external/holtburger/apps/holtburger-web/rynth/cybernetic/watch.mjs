// Read-only canvas feed for a local browser / OBS. This server has no game
// handle, HTTP control endpoints, YouTube credentials or access to login data.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { watchPanel } from "./watch_panel.mjs";

// The private lab may start a blank browser while the same campaign's
// server loads. Check the reserve again immediately before a new launch.
export function browserReserve(info) {
  const kb = Number(/^MemAvailable:[ \t]+(\d+) kB$/m.exec(info)?.[1]);
  return Number.isSafeInteger(kb) && kb >= 2560 * 1024;
}

// The optional host has a three-minute startup bound. No navigation,
// credential use or game traffic is allowed before its ready signal.
export async function awaitHost(ready, stopped, sleep, now = Date.now) {
  const limit = now() + 190000;
  while (!stopped() && now() < limit) {
    if (ready()) return true;
    await sleep(250);
  }
  return false;
}

export function browserOptions(render, headed = false, focus = false, wire = false) {
  const args = ["--mute-audio"];
  if (!render) args.push("--disable-gpu");
  else {
    args.push("--disable-renderer-backgrounding", "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows", wire ? "--window-size=736,414" :
      focus ? "--window-size=1920,1080" : "--window-size=1280,720");
    if (!headed && process.platform === "linux")
      args.push("--headless=new", "--use-gl=angle", "--use-angle=gl-egl", "--ignore-gpu-blocklist");
  }
  return { executablePath: process.env.CHROME_PATH, headless: !headed, args };
}

export function overlayData({ memory, hp, action, state }) {
  const { elapsed, level, metrics: m } = memory;
  return { level, hp, action, state, seconds: Math.floor(elapsed / 1000),
    xp: m.xp - (m.exitXp || 0), kills: m.kills, deaths: m.deaths };
}

export async function openViewer(port, gameOrigin, inset = false, focus = false, dashboard, wire = false) {
  if (wire && (!dashboard || !focus || inset)) throw new Error("Wire requires the single dashboard");
  const codec = focus && !wire ? "avc1.64002a" : "vp8";
  const html = readFileSync(new URL("viewer.html", import.meta.url), "utf8").replace("{{codec}}", codec);
  const viewers = new Set();
  const ws = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  const publishPath = "/canvas/" + randomBytes(24).toString("hex");
  let producer, latest;
  const local = req => ["127.0.0.1", "localhost"].some(host => req.headers.host === host + ":" + port);
  const server = createServer((req, res) => {
    if (!local(req) || req.url !== "/" || req.method !== "GET") return res.writeHead(404).end();
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
        "connect-src ws://127.0.0.1:" + port + " ws://localhost:" + port + "; frame-ancestors 'none'",
    }).end(html);
  });
  server.on("upgrade", (req, socket, head) => {
    const publishing = req.url === publishPath && req.headers.origin === gameOrigin;
    const viewing = req.url === "/watch" && req.headers.origin === "http://" + req.headers.host;
    if (!local(req) || !(publishing || viewing)) return socket.destroy();
    ws.handleUpgrade(req, socket, head, client => {
      client.on("error", () => client.terminate());
      if (viewing) {
        viewers.add(client);
        client.on("message", () => client.terminate());
        client.once("close", () => {
          viewers.delete(client);
          if (!viewers.size && producer?.readyState === WebSocket.OPEN) producer.send("idle");
        });
        if (latest) client.send(latest);
        if (producer?.readyState === WebSocket.OPEN) producer.send("start");
        return;
      }
      producer?.terminate();
      producer = client;
      client.once("close", () => {
        if (producer !== client) return;
        producer = null;
        latest = null;
        for (const out of viewers) out.send("offline");
      });
      client.on("message", (frame, binary) => {
        if (!binary || frame.length < 2 || frame[0] > 1) return client.terminate();
        for (const out of viewers) {
          // Slow viewers must not back up the game. Wait for the next key
          // frame after a drop because a delta depends on earlier frames.
          if (out.bufferedAmount > 1024 * 1024) out.synced = false;
          else if (frame[0] || out.synced) {
            out.synced = true;
            out.send(frame, { binary: true });
          }
        }
      });
      if (viewers.size) client.send("start");
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  port = server.address().port;
  return {
    url: "http://127.0.0.1:" + port + "/",
    get connected() { return producer?.readyState === WebSocket.OPEN; },
    async attach(page) {
      const panel=dashboard && await page.evaluateHandle(watchPanel, wire);
      try {
        return await page.evaluate(publishCanvas, {url:"ws://127.0.0.1:"+port+publishPath, inset, focus, codec, panel, wire});
      } finally { await panel?.dispose(); }
    },
    update(sample) {
      if (dashboard) {
        // Retain observations during camera reconnects. A failed overlay
        // update must never disconnect the player.
        try {
          const stats = dashboard(sample);
          if (producer?.readyState === WebSocket.OPEN && producer.bufferedAmount < 65536)
            producer.send(JSON.stringify(stats));
        } catch {
          console.warn("Skipped gameplay dashboard update");
        }
      }
      latest = JSON.stringify({...overlayData(sample),dashboard:dashboard ? true:undefined,wire:wire || undefined});
      for (const client of viewers) if (client.bufferedAmount < 1024 * 1024) client.send(latest);
    },
    close() {
      for (const client of ws.clients) client.terminate();
      ws.close();
      server.close();
      server.closeAllConnections();
    },
  };
}

// Runs inside the game tab after entering the world. Capture just the 3D
// canvas, never the page, other windows, system audio or microphone.
async function publishCanvas({ url, inset, focus, codec, panel, wire }) {
  const canvas = document.getElementById("canvas");
  if (!canvas?.captureStream || !window.VideoEncoder || !window.MediaStreamTrackProcessor)
    throw new Error("Canvas capture requires Chromium with WebCodecs");
  const gl = canvas.getContext("webgl2");
  const info = gl?.getExtension("WEBGL_debug_renderer_info");
  if (!gl) throw new Error("3D game canvas has no WebGL2 context");
  const live = panel && window.liveScene3d;
  if (panel && (live?.renderer?.domElement !== canvas || live.liveApiCapture))
    throw new Error("Game capture slot unavailable");
  const config = wire ? {codec, width:960, height:540, framerate:12, bitrate:2100000, latencyMode:"realtime"} :
    focus ? { codec, width: 1920, height: 1080, framerate: 60, bitrate: 12000000,
    bitrateMode: "constant", latencyMode: "realtime", avc: { format: "annexb" } } :
    { codec, width: inset ? 640 : 1280, height: inset ? 360 : 720,
    bitrate: inset ? 1100000 : 4000000, framerate: inset ? 12 : 30,
    latencyMode: "realtime" };
  if (!(await VideoEncoder.isConfigSupported(config)).supported) throw new Error("Video encoder unavailable");
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error("Could not connect to local viewer"));
  });
  // Copy the final draw in the renderer's task, before WebGL discards
  // its drawing buffer. Only one canvas enters the video pipeline.
  // Requesting a frame explicitly keeps stats updates from creating
  // apparent motion if the renderer has stopped drawing.
  const stream = panel ? panel.canvas.captureStream(0) : canvas.captureStream(config.framerate);
  const track = stream.getVideoTracks()[0];
  const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
  let active = false, key = true, lastKey = -Infinity, primed = !panel;
  const draw = source => {
    if (source === canvas && active && encoder.encodeQueueSize <= 2 && socket.bufferedAmount <= 1048576) {
      panel.frame(source);
      track.requestFrame();
    }
  };
  function release() {
    if (live?.liveApiCapture === draw) delete live.liveApiCapture;
  }
  socket.onmessage = e => {
    if (panel && e.data.startsWith("{")) return panel.update(JSON.parse(e.data));
    active = e.data === "start"; key = true;
    if (panel) {
      if (!active) { primed = false; release(); }
      else if (!live.liveApiCapture) live.liveApiCapture = draw;
      else if (live.liveApiCapture !== draw) socket.close();
    }
  };
  const encoder = new VideoEncoder({
    output(chunk) {
      if (!active || socket.readyState !== WebSocket.OPEN) return;
      const frame = new Uint8Array(1 + chunk.byteLength);
      frame[0] = Number(chunk.type === "key");
      chunk.copyTo(frame.subarray(1));
      socket.send(frame);
    },
    error: () => socket.close(),
  });
  encoder.configure(config);
  socket.onclose = () => {
    release();
    track.stop();
    reader.cancel().catch(() => {});
  };
  async function pump() {
    try {
      while (socket.readyState === WebSocket.OPEN) {
        const { value, done } = await reader.read();
        if (done) break;
        try {
          if (!active || encoder.encodeQueueSize > 2 || socket.bufferedAmount > 1048576) continue;
          // captureStream requests an initial frame even at zero fps.
          // It can contain just the empty panel before the first draw.
          if (!primed) { primed = true; continue; }
          const keyFrame = key || value.timestamp - lastKey >= 1000000;
          encoder.encode(value, { keyFrame });
          if (keyFrame) lastKey = value.timestamp;
          key = false;
        } finally { value.close(); }
      }
    } finally {
      track.stop();
      if (encoder.state !== "closed") encoder.close();
      socket.close();
    }
  }
  pump().catch(() => {});
  return { renderer: info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
    width: config.width, height: config.height, codec, framerate: config.framerate,
    canvas: [canvas.width, canvas.height], dashboard:!!panel, focused: document.hasFocus(), visible: !document.hidden };
}
