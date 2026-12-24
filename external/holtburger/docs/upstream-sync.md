# Holtburger and RynthSuite web port checklist

## Selective sync through [0.29.1](https://github.com/merklejerk/holtburger/commit/6165c8178b6c4b1e33ee64dfd7f37b44898c273d)

### Native character sheet

The [upstream advancement change](https://github.com/merklejerk/holtburger/commit/ea25bb644b6d6de0b5d29dcae151dbb4c12e654d) supplies the world price calculation and character entry guards. This port adapts them to the fork's client event stream, cumulative XP tables and existing enchantment view. The original export pin in `VENDORED.md` remains the provenance of the fork.

On the native TUI character tab, select an attribute, vital or trained skill and press `l` to buy one rank. Press `t` on a trainable skill to spend the displayed credits. Green means affordable. Yellow shows the full cost when short. A character, balance, price or selected row change requires a refreshed display. The client validates the exact quote before sending the existing wire action. `Awaiting server` blocks repeats on that target until its training, ranks or invested XP changes, or the character session ends. Regeneration, equipment bonuses and spending on other rows do not release it. A dispatch message only confirms the local send.

Before building this fork from a fresh checkout, supply [the pinned Chorizite protocol definition](https://github.com/Chorizite/Chorizite.ACProtocol/blob/ff7dffd6afa53c4e2b2ba14bd89962258ebd4371/Chorizite.ACProtocol/protocol.xml). The Rust protocol generator reads `external/chorizite/Chorizite.ACProtocol/Chorizite.ACProtocol/protocol.xml` relative to WorldBuilder. The sibling checkout is ignored by the parent repository. Reuse a matching local copy when available. See [the Chorizite manifest](../../chorizite/VENDORED.md) for its layout.

The shared calculation also supports exact rank counts and the maximum affordable raise. Use `cargo test --locked -p holtburger-world -p holtburger-core -p holtburger-cli --lib progression` to exercise synthetic world, mock transport and terminal cases without a game login.

## Baselines checked on 2026-12-15

* [Holtburger](https://github.com/merklejerk/holtburger) was copied here on May 3 in WorldBuilder `4987c591` from [629695a](https://github.com/merklejerk/holtburger/commit/629695a2e526cd8be3d022f02791b5085f9ed86a), dated April 23. The clean export has no merge base with today's main. The April 23 development commit `b233c33c4` matches the export under apps and all eight shared crates. Use it for history and the export for tree diffs. Through [0.27.2](https://github.com/merklejerk/holtburger/commit/c31a08cc9f1eba010eda6e8f2a5150bfabbd9bf6) there are 127 commits touching apps/holtburger-cli (122 excluding merges).
* [RynthSuite](https://github.com/tombohar/RynthSuite) was a source reference for the JS rewrite. WorldBuilder `3e45180d` began the in-page host on July 16. The reference checkout and the original NavBake and DetourRouter headers pin [bf1fb52](https://github.com/tombohar/RynthSuite/commit/bf1fb52addb8aa856b927f153420f6f0091798e8), dated July 1. The October HUD and VT work is local. The published history resumes with the 2026.10.29.3 snapshot (`07dd416`). There are 38 commits through [2026.12.12.2](https://github.com/tombohar/RynthSuite/commit/960cd8eab974cbb4c50c0b555ed938a9cecdabbe). The comparison spans 1,426 changed files, including C# plugins, editors and test projects. TerrainData and PortalRoute already use that release. Keep the water-aware local baker and portal corrections.

## Target branch

This port targets WorldBuilder `master` (`f644274f`) and the standard ACE protocol. The local test used [ACE fork `master` at `a8ff29f6`](https://github.com/salvia420-bit/ace-server-holtburger/tree/a8ff29f600ad154f6c5c918486e3710aa1ed6c43) with base DATs and an isolated database copy. When reproducing the test, select the branch by name. The fork's symbolic HEAD and the existing Vast bootstrap selected `Dericost` at review time.

The bundled ACE checkout was on an earlier Dericost revision (`d6007f2c`). Its later [economy change](https://github.com/salvia420-bit/ace-server-holtburger/commit/f17e91a5e907ca4e8b2276b7a4ddd5f6f39b3348) introduced town control, sieges and a registry of 60 Dereth and 41 Dericost towns. Those features are outside this port. The client requires no server patch. Leave existing world generation, world data and branch selection unchanged.

## Work list

- [x] Check both histories and split browser, shared, and native concerns.
- [x] Preserve existing browser implementations of multi-word tells, history deduplication, chat emotes, componentless casting checks, character creation, book, social, contracts, vendor, salvage, spellbook, inventory and trade panels. These have local implementations with separate test suites. This does not certify parity of every field.
- [x] Update native chat history, leading-space escapes, slash forwarding and `@` aliases. Preserve the existing multi-word tell parser and fix its help. Add local `/loc` and `@loc` to both clients. Keep the browser's retail slash verbs and use `@` for unknown server commands. The browser reconstructs the yaw quaternion from the published pose.
- [x] Add the TUI exit confirmation, wrap and size the modal, preserve the selected character across list refreshes, hydrate creation options, give the application sole ownership of account data, and preserve startup error chains. Keep the last game page visible after disconnect unless `--quit-on-disconnect` is set. Prevent browser-only API verbs from leaking into terminal chat.
- [x] Add Rynth `NavResumeNearest` on route load and after 10–400 m of displacement during preemption. Keep linear direction, avoid skipping Once actions on resume, and leave Follow and portal handling independent.
- [x] Exclude player summons during acquisition and target retention. Refresh open corpses for late items and guard stack-merge inference. With `BoostLootPriority` enabled, allow up to four seconds after a kill for the corpse to appear. Preserve the local under-attack rule.
- [x] Apply the December 12 recovery switches. `StaminaToHealthOn` controls conversion independently of `EmergencyHealOn`, which enables listed emergency kits and potions outside magic mode. Both default on and preserve percentages when disabled. The browser keeps its existing spell-first order. `StaminaToHealthAt` and `StaminaToHealthMinStamina` map to `EmergencyHP` and `EmergencyStamFloor`.
- [x] Retry transient equipment failures after 1.5 seconds, at most six times per item before backing off. Clear pending retries on portal transitions.
- [x] Add an opt-in loopback relay, instance discovery, REST, WebSocket replay, event polling, motion, JPEG capture and `/api` and `/bot` controls to the web client. [Start and test the adapter](../apps/holtburger-web/live-api/README.md).
- [x] Wire the adapter to the existing game session, HUD, inventory, trade, vendor, social, spells, components, movement and collision probes. Expose the movement core's timed drive, stop and instant facing through WASM. Check unsupported requests before acting.
- [x] Exercise browser and terminal regressions and check the live contract against an isolated ACE game.

## Review map

The changes are selective ports. Keep the original pins for historical comparisons. The review ranges use the following upstream changes as reference points.

| Work area | Upstream evidence |
| --- | --- |
| Holtburger chat | `d0e5228d` history, `8ea9764f` location, `19ef467c3` escapes, `1350f78cb` server prefix, `6eeb454be` tells |
| Terminal lifecycle | `5df5696ad` exit and modal handling, `652af995f` startup errors, `adf2b6772` selection and account state, `3ea27b56f` disconnect behavior |
| Existing web equivalents | `901ea7659` inventory, `43597652d` containers, `97e09c8f0` casting, `24a4ebca2` party, `92e10bb3d` contracts, `f52412950` map, `29ebea482` books, `1e4fd4e07` trade, `97ccdb391` vendor, `d06f32663` salvage, `0fee428ec` creation |
| Browser adapter | `f3200df05` Live API, `37477902c` user messages, `58f78d46d` discovery, `eb2ec18da` component targets, `c4a17ce3a` summons |
| RynthSuite navigation and loot | [Closest waypoint](https://github.com/tombohar/RynthSuite/blob/960cd8eab974cbb4c50c0b555ed938a9cecdabbe/Changelog/2026-10-11-nav-closest-waypoint.md), [late items](https://github.com/tombohar/RynthSuite/blob/960cd8eab974cbb4c50c0b555ed938a9cecdabbe/Changelog/2026-10-11-loot-unseen-corpse-items.md), [merge pacing](https://github.com/tombohar/RynthSuite/blob/960cd8eab974cbb4c50c0b555ed938a9cecdabbe/Changelog/2026-10-11-fix-loot-merge-pacing.md) |
| RynthSuite recovery | [December 12 switches and defaults](https://github.com/tombohar/RynthSuite/commit/960cd8eab974cbb4c50c0b555ed938a9cecdabbe) |
| RynthSuite combat | [Kill to loot](https://github.com/tombohar/RynthSuite/blob/960cd8eab974cbb4c50c0b555ed938a9cecdabbe/Changelog/2026-10-14-boost-loot-one-kill-one-loot-0.5.66.md), [busy equipment changes](https://github.com/tombohar/RynthSuite/blob/960cd8eab974cbb4c50c0b555ed938a9cecdabbe/Changelog/2026-10-15-combat-pointblank-settle-busy-wield-0.5.69.md) |

### Completed follow-up review

- [x] Share character calculations (`b4ace1cab`), layered enchantments, title names and inspection facts (`fff11ea64`) between the web bindings and terminal. The terminal uses the new appraisal details and effect status. The web client also uses the title table in the character panel.
- [x] Implement rest posture (`1cf45cd4e`), NPC messages, soul emotes, corpse permissions and the seven recall destinations. Keep server refusal codes distinct from unrelated notifications. Retain existing PK checks and local command aliases.
- [x] Port equipment sets, sequential merges, reviewed salvage (`090026d46`) and observed transaction outcomes. Run the salvage checks again at dispatch. Add restocking (`d2810a1f5`) to the browser vendor and the terminal.
- [x] Compare movement and collision changes (`da3924eea`, `7d93901b7`). Keep local physics and movement prediction. Expose resident cells and portals, use them for path and surface previews, and submit targeted jumps through the existing movement session.
- [x] Add pre-entry pairing and selection, logout settlement, effect and activity events, scene markers and audio cues to the browser. Use the game audio controls.
- [x] Integrate Rynth death recovery, pack sorting and protected salvage-bag sales. Compare walking distances between nearby indoor route candidates. Upstream `NavigationEngine.PickNearestByWalk` applies this to route resumption. Combat retains its distance and angle ordering.
- [x] Review host boundaries. The browser session owns the Live API via a loopback relay. The terminal receives shared gameplay changes and keeps its own UI. It does not start a second listener. Desktop-only launchers, V8, Windows hooks, ImGui, HNAV and the desktop rendering pipeline stay out of the web client.

The [adapter](../apps/holtburger-web/live-api/contract.mjs) implements all top-level variants of the [pinned contract](../apps/holtburger-web/live-api/upstream.openapi.json). Counts describe routing and implementation. The [browser notes](../apps/holtburger-web/live-api/README.md#differences-from-desktop) cover session prerequisites, geometry limits and asynchronous operations.

| Surface | Implemented | Verification |
| --- | ---: | --- |
| Queries | 27 / 27 | Response schema checks against a paired, in-world browser |
| Commands | 45 / 45 | Dispatch coverage and selected live actions |
| Previews | 11 / 11 | Fixtures for routes, jumps, items, spells, commerce, terrain and geometry |
| Event topics | 25 / 25 | Topic discovery, replay, command correlation and selected live event payloads |

### Using the new controls

* Open **Buying → Restock** at a vendor. **Save and fill** stages missing components in the order. Review the list before purchase. The web API shares these targets with the panel.
* In the TUI, use `/fillcomps list scarab`, `/fillcomps set Iron Scarab 50`, then `/fillcomps scarabs 1000` for a quote limited to 1,000 pyreals. The terminal has an independent per-character file and checks the quote again on approval. A target of zero removes an entry. `/fillcomps clear` clears targets after confirmation.
* Use `/sit`, `/crouch`, `/lie` and `/stand` in the TUI. Both clients recognize `/mp`, `/house recall`, `/house mansion_recall` and `/allegiance hometown`.
* In Rynth **Advanced → On Death**, choose a spell or item with `DeathRecallMode`, `DeathRecallSpellId` and `DeathRecallItem`. `TravelBackToMyCorpse` asks the existing route service to return. `StopMacroOnDeath` holds after recovery. `LeaveGameOnDeath` requests logout, leaving the browser open. Recovery, travel and logout default off.
* Under **Advanced → Inventory**, `PackSortRules` accepts an ordered JSON list, for example `[{"Names":["scarab"],"Pack":2}]`. The first matching name fragment or object class wins. Packs are numbered from one. `PackId` prefers an explicit pack. `SellSalvageBags` defaults off. Enabling it can sell appraised salvage bags at an open pyreal vendor when the active loot profile has no keep action and the protection checks pass.

### Repeat the comparison

Run the first pair in a Holtburger upstream clone and the second in a RynthSuite clone. The old Holtburger export may require an explicit fetch by SHA.

~~~sh
git log --no-merges --oneline b233c33c4..c31a08cc9 -- apps/holtburger-cli
git diff --stat b233c33c4 c31a08cc9 -- apps/holtburger-cli crates

git log --oneline bf1fb52..960cd8e
git diff --stat bf1fb52 960cd8e
~~~

For a later release, first review commits after `c31a08cc9` and `960cd8e`. Keep the earlier ranges to check historical differences. Update the OpenAPI fixture from `crates/holtburger-live-api/openapi.json` in the reviewed release. Its current SHA-256 is `db5a728c6fa49bd1d66a17e104289763488a060f5fe71a6a1bd33209376ac13f`.

### Verification

From `external/holtburger`, use the WASM target and Node 22 or later. The full harness also needs local fixture paths. Set `HB_PORTAL_DAT` to the portal DAT, `HB_CLIP_DIST` to the distribution directory containing `manifest/holtburger-tex-xu7.bin`, `ESBUILD_BIN` to esbuild and `HB_CHROME` to a Chromium executable. The focused Live API suite uses a simulated session and requires none of those fixtures.

~~~sh
cargo test --locked -p holtburger-cli
cargo test --locked -p holtburger-core -p holtburger-protocol -p holtburger-world -p holtburger-content --lib
cargo build --locked -p holtburger-web --release --target wasm32-unknown-unknown
cd apps/holtburger-web
npm ci
node scripts/gen-modulepreload.mjs --check
node --test --test-concurrency=4 tests/live_api.test.mjs tests/server_confirm.test.mjs tests/rynth*.test.mjs tests/slash_commands.test.mjs test_chat_panel_layout.mjs
npm test
~~~

| Check on December 15 | Result |
| --- | --- |
| TUI and shared crates | 394 CLI library and 16 binary tests, 700 core, 447 protocol, 1,212 world and nine content tests passed. The core suite skips its golden fixture regeneration test. |
| Browser build | Release WASM built, wasm-bindgen output refreshed and the module preload graph checked. |
| Focused tests | 136 passed across Live API, Rynth, chat, slash commands and confirmation handling. |
| Full JS harness | 1,121 of 1,125 suites passed on the first run. Three vendor fixtures and a character selection fixture needed the new UI dependencies. All 68 suites in the final rerun passed, including the four affected ones and portal transitions. |
| Live browser on master | All 27 query routes and the event page matched the pinned schemas. Tests used the retail character picker, the alternate list, item and player appraisals, sheet and effect details, 568 resident cells, jump previews and execution, scene markers, posture, recall, logout and a 17,360-byte JPEG. The headless session returned to the world after teleport and logged out. The Training Academy refusal and successful marketplace recall used a disposable character in an isolated database. |

Run `node live-api/check-session.mjs 8769` in the web directory after [pairing](../apps/holtburger-web/live-api/README.md) to repeat the read-only route checks. The live tests used one player. Multi-party trades, every destructive action and the separate GPU benchmark suite were outside the live test. The browser tests use simulated sessions for multi-step commerce and failure paths.
