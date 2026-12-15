# Live API for holtburger-web

A **local program** can use [Holtburger Live API v1.0](https://merklejerk.github.io/holtburger/live-api/) after you sign in to the browser and explicitly enable access. The relay runs on the same computer as the browser and handles local HTTP and WebSocket clients. The tab owns the WASM session, rendering and controls. Both use the browser's existing game bridge. There is no ACE extension or desktop GUI dependency.

## Start and pair

1. Follow the [web build instructions](../README.md) to refresh `pkg/`. Deploy the matching JavaScript and WASM together. Old builds lack bindings for actions such as jumping, salvage, recall and character queries.
2. Start the game normally. In a separate terminal with Node 22 or later run these commands from the WorldBuilder root. Substitute the exact origin of the game page, including scheme and port. The relay distinguishes `localhost` from `127.0.0.1`.

~~~sh
cd external/holtburger/apps/holtburger-web
npm ci
npm run live-api -- --origin http://127.0.0.1:8765 --port 8769
~~~

3. After login, use **Live API → Enable** on the character screen to allow character selection, or enter the world yourself and type `/api on` in chat. The badge shows the port and state. For another port use `/api on 8770` with the corresponding relay argument. With `--port 0` the relay prints the assigned port.
4. Check `/v1/info` and `/v1/characters`. If `lifecycle` is `character-selection`, enter with the normal controls or send a `select-character` command using a GUID from that list. Wait for `in-world` to use game actions. The last example prints a local message.

~~~sh
base=http://127.0.0.1:8769
curl -fsS "$base/"
curl -fsS "$base/v1/info"
curl -fsS "$base/v1/characters"
curl -fsS "$base/v1/self"
curl -fsS "$base/v1/entities?worldOnly=true&limit=10"
curl -fsS "$base/v1/preview" -H 'Content-Type: application/json' \
  -d '{"kind":"outdoor-coords","coords":"12.5S, 8.2W"}'
curl -fsS "$base/v1/command" -H 'Content-Type: application/json' \
  -d '{"command":{"kind":"ui-print","message":"Connected"}}'
~~~

**Trust boundary.** The relay binds to IPv4 loopback. It checks the Host header, checks the private game socket's origin and rejects Origin-bearing requests from browser pages on the public endpoints. There is **no authentication token**. While paired, other local processes can read the account name, character, chat, world state and rendered scene, and issue game actions including trade and logout. Use a trusted computer and trusted game page. Keep the port private. The relay never needs login credentials.

One relay accepts one game tab. A disconnected relay returns HTTP 503. Pairing publishes a PID record for upstream instance discovery, with account and character details left out of the file. Linux uses `$XDG_STATE_HOME/holtburger/instances` or `~/.local/state/holtburger/instances`. Use `--no-discovery` to disable files. `/api off`, leaving the game, or closing the tab ends the pairing, closes subscribers, releases requests and clears the event history. Stop the relay with Ctrl+C. A new session requires explicit pairing.

## In-game controls

| Chat entry | Effect |
| --- | --- |
| `/api` or `/api status` | Report the local connection. |
| `/api pause` and `/api resume` | Stop API navigation and API attacks, then block further actions until resumed. Reads, local messages, status and toast output remain available. Rynth has its own controls. |
| `/api prompt` | Print a starting instruction for the local caller. |
| `/bot MESSAGE` or `/api say MESSAGE` | Send a user message to the `automation` event topic. These messages stay out of game chat. |
| `/api off` | End the pairing. |

## Calling the adapter

* Use `GET /` for a quick guide, `GET /v1/openapi.json` for this adapter's paths and `GET /v1/schema/ApiCommand` for its commands. `GET /v1/schemas` lists schema names. Some shared types describe more cases than the browser produces. The [supported lists](contract.mjs) and runtime checks determine availability.
* Read `latestEventSeq` from `/v1/info`, then request `/v1/events?since=SEQ&topics=chat,automation&waitMs=10000`. Pass `nextSeq` to the next call. The last 2,048 events are kept per pairing. If `droppedBefore` is populated, refresh your snapshots. `waitMs` is capped at 30 seconds.
* A non-browser client can connect to `ws://127.0.0.1:8769/v1/ws` and send `{"id":1,"kind":"subscribe","topics":["automation"],"since":0,"includeMotionHz":5}`. Optional motion snapshots at 1–15 Hz are live only. Queries, previews and commands share this socket. Use request IDs to match replies.
* A command response with `accepted: true` means the web client accepted the action. Add `"wait":{"until":"settled","timeoutMs":25000}` beside `command` to wait for character entry, logout, inventory transfers, equipment sets, merges, vendor orders, casts, item or entity use, recalls, targeted jumps, steering, facing, combat mode, appraisal or closing a container. Inspect `outcome` and `timedOut`. An action can settle with a server error. The maximum wait is 30 seconds. A successful teleport indicates that the transition began. Wait for `info.lifecycle` to return to `in-world` before the next game action. A timeout leaves an accepted operation running. Other asynchronous commands report acceptance and emit events. Unsupported waits fail before dispatch.
* `GET /v1/screenshot?maxWidth=960&quality=0.8` captures a rendered frame as JPEG. It excludes HTML panels and requires an active 3D renderer. The headless `nullRender` mode can still use the other routes.
* Unsigned IDs are decimal. Positions use the AC cell ID and local metres. Heading uses AC radians with west at 0 and north at π/2. Manual movement keys interrupt API steering. Avoid running two independent movement controllers at once.

## Differences from desktop

| Surface | Browser behavior |
| --- | --- |
| World and combat | The entity scan covers 250 m plus carried items and the open container. Facts depend on cached web properties and appraisals. The engagement view and profile changes apply to attacks started through this API. Chat events use the browser's formatted lines. |
| Inventory and commerce | Use specific equipment locations or `equip-preferred`. A merge or equipment set waits for inventory changes between steps. Mixed vendor orders require the open vendor, sell first, and recheck stock and funds before buying. Server actions can partially succeed. Trade revisions belong to the pairing. The initiator can be unknown. |
| Magic and crafting | **Buying → Restock** edits component targets in the same world, account and character store as the API. Zero clears a target. **Save and fill** builds a shopping list for review. Salvage previews estimate output. Submission checks current inventory again and reports the outcome on `crafting`. |
| Spatial previews | Paths, rays, sweeps, jumps and walkable surfaces use resident browser geometry. Indoor paths use connected portals. Outdoor paths and landing checks sample terrain and obstacles. Missing geometry, dynamic doors and moving objects can change the result. Inspect coverage and the eventual movement outcome before issuing dependent actions. |
| Travel and rest | `/v1/self/recalls` reports attempts based on heritage and PK state. ACE checks houses, access and cooldowns. A recall can be refused inside the Training Academy. Rest requires the movement interpreter, ground contact and peace mode. |
| HUD and chat | The HUD uses the browser's own bars, map, status and toast overlay. Markers require a live scene. Cues require an active game audio context and respect the game's effects gain. Chat includes NPC tells and soul emotes. HUD screenshots omit HTML overlays. |
| Automation | Rynth and Live API share the same player. Only the local player can enable pairing. `/api pause` stops API navigation and attacks and blocks new game actions. It leaves Rynth running and cannot undo orders already sent to ACE. |

The [port checklist](../../../docs/upstream-sync.md) records the tested versions and browser limits. Unsupported operations return `unsupported_capability` or fail request validation. The [pinned OpenAPI file](upstream.openapi.json) comes from [Holtburger 0.27.2](https://github.com/merklejerk/holtburger/blob/c31a08cc9f1eba010eda6e8f2a5150bfabbd9bf6/crates/holtburger-live-api/openapi.json) under the [upstream license](../../../LICENSE.md).

## Check changes

Run `node --test tests/live_api.test.mjs` from the web directory after `npm ci`. The suite uses the real HTTP and WebSocket relay with a simulated session. For a read-only live check, pair an in-world character and run `node live-api/check-session.mjs 8769`. It validates every query route and the event page against the pinned response schemas, without submitting commands or printing player data.
