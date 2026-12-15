// HTTP belongs on the player's machine. Only the game tab may open the
// private browser socket. Only non-browser callers may use the public API.
import http from "node:http";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { WebSocketServer, WebSocket } from "ws";
import { DEFAULT_PORT, queries, topics, invalid, fault, unsupported } from "./contract.mjs";
import { api, schemas, checkFrame, guide } from "./schema.mjs";
import { registerInstance, instancesDirectory } from "./discovery.mjs";
import { EventLog } from "./events.mjs";

const status = {
  invalid_request: 400, forbidden_origin: 403, forbidden_host: 403, not_found: 404,
  automation_paused: 409, busy: 409, not_in_world: 409, invalid_lifecycle_state: 409,
  unsupported_capability: 501, runtime_unavailable: 503, timeout: 504, internal: 500,
};
const failure = e => Object.hasOwn(status, e?.code)
  ? { code: e.code, message: e.message } : { code: "internal", message: "Live API request failed" };
const unavailable = () => fault("runtime_unavailable", "No game tab connected. Use /api on in game.");
const maxBody = 128 * 1024;
function send(socket, frame) {
  if (socket.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount > 8 * 1024 * 1024) return socket.terminate();
  socket.send(JSON.stringify(frame));
}

function guard(req, origin) {
  const host = req.headers.host ?? "";
  if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/i.test(host)) throw fault("forbidden_host", "Loopback Host required");
  if (req.headers.origin !== origin) throw fault("forbidden_origin", "Origin forbidden");
}

function integer(value) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw invalid("Expected an unsigned integer");
  return Number(value);
}
function parseQuery(path, params) {
  const match = /^(entities|content\/spells)\/(\d+)$/.exec(path);
  if (match) path = match[1] === "entities" ? "entities/{guid}" : "content/spells/{id}";
  if (!Object.hasOwn(queries, path)) throw unsupported(path);
  const query = { kind: queries[path] };
  const args = path === "entities" ? (query.filter = {}) : query;
  const allowed = api.paths["/v1/" + path].get.parameters ?? [];
  for (const [key, raw] of params) {
    if (!allowed.some(p => p.in === "query" && p.name === key)) throw invalid("Unexpected parameter " + key);
    let value = raw;
    if (["properties", "includeFacts", "worldOnly", "known", "hasComponents"].includes(key)) {
      if (raw !== "true" && raw !== "false") throw invalid(key + " must be true or false");
      value = raw === "true";
    } else if (["limit", "wcid", "container", "landblock"].includes(key)) value = integer(raw);
    else if (key === "maxDistance") {
      value = Number(raw);
      if (!raw || !Number.isFinite(value) || value < 0) throw invalid("Invalid maxDistance");
    } else if (key === "ids") value = raw.split(",").map(integer);
    args[key === "properties" ? "includeProperties" : key] = value;
  }
  if (match) query[match[1] === "entities" ? "guid" : "id"] = integer(match[2]);
  return query;
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBody) throw invalid("Request too large");
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString()); }
  catch { throw invalid("Expected JSON"); }
}

class Session {
  events = new EventLog();
  pending = new Map();
  sockets = new Set();
  serial = 0;

  constructor(browser) {
    this.browser = browser;
    browser.on("message", data => {
      let frame;
      try { frame = JSON.parse(data); } catch { return browser.close(1007); }
      if (frame?.kind === "event" && topics.includes(frame.topic)) this.events.publish(frame.topic, frame.event);
      else if (frame?.kind === "motion") this.events.motion(frame.motion);
      else if (frame?.kind === "result") this.pending.get(frame.id)?.(frame);
    });
  }

  close() {
    this.events.close(unavailable());
    for (const finish of this.pending.values()) finish({ error: unavailable() });
    for (const socket of this.sockets) socket.close(1001, "Game session ended");
  }

  request(frame) {
    if (frame?.kind !== "screenshot") checkFrame(frame);
    if (this.browser.readyState !== WebSocket.OPEN) throw unavailable();
    if (this.pending.size >= 64) throw fault("busy", "Too many concurrent requests");
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const finish = ({ result, error }) => {
        this.pending.delete(id);
        clearTimeout(timer);
        if (error) return reject(fault(error.code, error.message));
        if (frame.kind === "command" || frame.query?.kind === "info") result.latestEventSeq = this.events.seq;
        resolve(result);
      };
      const timer = setTimeout(() => finish({ error: fault("timeout", "Game tab did not respond") }), 33000);
      this.pending.set(id, finish);
      send(this.browser, { ...frame, id });
    });
  }

  attach(socket) {
    this.sockets.add(socket);
    const reply = frame => send(socket, frame);
    const rate = () => send(this.browser, { kind: "motion-rate", hz: this.events.motionRate() });
    socket.on("close", () => {
      this.sockets.delete(socket);
      if (this.events.clients.delete(reply)) rate();
    });
    socket.on("message", async data => {
      let frame;
      try {
        try { frame = JSON.parse(data); } catch { throw invalid("Expected JSON"); }
        let result;
        if (frame?.kind === "subscribe") {
          checkFrame(frame);
          if (frame.topics?.some(t => !topics.includes(t))) throw unsupported("event topic");
          result = this.events.subscribe(reply, frame);
          rate();
        } else {
          if (frame?.kind === "screenshot") throw invalid("Use GET /v1/screenshot");
          result = await this.request(frame);
        }
        reply({ id: frame.id, kind: "response", result });
      } catch (e) {
        reply({ id: Number.isSafeInteger(frame?.id) ? frame.id : 0, kind: "error", error: failure(e) });
      }
    });
  }
}

async function route(session, req, res) {
  guard(req, undefined);
  const { pathname, searchParams: params } = new URL(req.url, "http://localhost");
  if (!session) throw unavailable();
  const get = req.method === "GET";
  const path = pathname.slice(4);
  if (get && pathname === "/") {
    const info = await session.request({ id: 0, kind: "query", query: { kind: "info" } });
    res.setHeader("Content-Type", "text/markdown; charset=utf-8");
    return res.end(guide(info));
  }
  if (!pathname.startsWith("/v1/")) throw fault("not_found", "Unknown route");
  if (get && path === "openapi.json") return api;
  if (get && path === "schemas") return Object.keys(schemas).sort();
  if (get && path.startsWith("schema/")) {
    const name = Object.keys(schemas).find(k => k.toLowerCase() === path.slice(7).toLowerCase());
    if (!name) throw fault("not_found", "Unknown schema");
    return schemas[name];
  }
  if (get && path === "events") {
    if (session.events.polls.size >= 64) throw fault("busy", "Too many polls");
    const filter = {
      since: integer(params.get("since") ?? "0"),
      waitMs: integer(params.get("waitMs") ?? "0"),
      limit: Math.min(500, Math.max(1, integer(params.get("limit") ?? "100"))),
      topics: (params.get("topics") || "").split(",").map(t => t.trim()).filter(Boolean),
    };
    if (filter.topics.some(t => !topics.includes(t))) throw invalid("Unknown event topic");
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    return session.events.poll(filter, controller.signal);
  }
  if (get && path === "screenshot") {
    const maxWidth = Math.min(2560, Math.max(64, integer(params.get("maxWidth") ?? "960")));
    const quality = Math.min(1, Math.max(.1, Number(params.get("quality") ?? "0.8")));
    if (!Number.isFinite(quality)) throw invalid("Invalid JPEG quality");
    const image = await session.request({ kind: "screenshot", maxWidth, quality });
    res.setHeader("Content-Type", "image/jpeg");
    return res.end(Buffer.from(image, "base64"));
  }
  if (get && Object.hasOwn(api.paths, pathname) && !api.paths[pathname].get) throw invalid("Expected POST");
  if (get) return session.request({ id: 0, kind: "query", query: parseQuery(path, params) });
  if (req.method === "POST" && (path === "preview" || path === "command")) {
    const body = await readJson(req);
    return session.request(path === "preview" ? { id: 0, kind: path, preview: body }
      : { id: 0, kind: path, command: body?.command, wait: body?.wait });
  }
  throw fault("not_found", "Unknown route");
}

export function createRelay({ origin = "http://127.0.0.1:8765", discoveryDir } = {}) {
  if (new URL(origin).origin !== origin || !/^https?:\/\//.test(origin)) throw invalid("Supply the exact game origin");
  let session;
  const server = http.createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    try {
      const value = await route(session, req, res);
      if (!res.writableEnded) res.end(JSON.stringify(value));
    } catch (e) {
      const error = failure(e);
      res.writeHead(status[error.code]).end(JSON.stringify(error));
    }
  });
  const game = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
  const agents = new WebSocketServer({ noServer: true, maxPayload: maxBody });
  server.on("upgrade", (req, socket, head) => {
    const pairing = req.url === "/game";
    try {
      guard(req, pairing ? origin : undefined);
      if (pairing && session) throw fault("busy", "A game is already connected");
      if (!pairing && req.url !== "/v1/ws") throw fault("not_found", "Unknown route");
      if (!pairing && !session) throw unavailable();
    } catch (e) {
      const code = status[failure(e).code];
      socket.end("HTTP/1.1 " + code + " " + http.STATUS_CODES[code] + "\r\nConnection: close\r\n\r\n");
      return;
    }
    (pairing ? game : agents).handleUpgrade(req, socket, head, ws => {
      ws.on("error", () => ws.terminate());
      if (!pairing) return session.attach(ws);
      session = new Session(ws);
      let cleanup;
      try { cleanup = registerInstance(discoveryDir, server.address().port); }
      catch (e) { console.warn("Discovery unavailable", e.message); }
      ws.once("close", () => {
        cleanup?.();
        session.close();
        session = null;
      });
    });
  });
  return {
    listen(port = DEFAULT_PORT) {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => resolve(server.address().port));
      });
    },
    close() {
      for (const wss of [agents, game]) {
        for (const ws of wss.clients) ws.terminate();
        wss.close();
      }
      server.closeAllConnections();
      server.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    port: { type: "string" }, origin: { type: "string" }, "no-discovery": { type: "boolean" },
  } });
  const relay = createRelay({ ...values, discoveryDir: values["no-discovery"] ? null : instancesDirectory() });
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => relay.close());
  const port = await relay.listen(integer(values.port ?? String(DEFAULT_PORT)));
  console.log("Holtburger Live API on http://127.0.0.1:" + port + "/\nIn the game at " +
    (values.origin ?? "http://127.0.0.1:8765") + " type /api on " + port);
}
