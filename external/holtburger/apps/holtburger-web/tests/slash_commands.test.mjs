// tests/slash_commands.test.mjs — R-chat (round 2, 2026-10-08) retail chat
// command routing in app/slash_commands.js, driven through the REAL
// initSlashCommands() router with a recording fake SessionHandle:
//   chat-1  Turbine room ids = retail ChatTypeEnum (acclient.h:4464) and the
//           StartupTurbineChatSystem aliases (acclient.c:424334); /a /guild
//           /gu → Allegiance room 1; /ab → legacy AllegianceBroadcast.
//   chat-3  no local echo for lines the server echoes (tell / reply / say /
//           channel / Turbine / me); the soul-emote `You …` stays (EMOTE).
//   chat-4  OnChatCommand prefixes (acclient.c:426126): `@` reroutes only
//           retail client verbs, `:`/`;` = emote, case-insensitive verbs
//           with a trailing `,` trimmed, InitializeCommands channel aliases,
//           and PublicChat inline *pose* / <pose> extraction (mirrors OpenAC
//           RetailPublicChatParserTests).
//   chat-5  /reply retail DoReply strings (acclient.c:417665).
//
// Run from apps/holtburger-web/:  node tests/slash_commands.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.window ??= {};

const {
  initSlashCommands, extractPoses, normalizeChatLine, parseCommandLine,
  formatEmoteLine, TURBINE_CMDS, CHANNEL_MAP, RETAIL_CLIENT_VERBS,
} = await import("../app/slash_commands.js");
const { TALK_FOCUSES, CHAT_CATEGORY } = await import("../app/chat_log.js");

function fakeHandle(soul = {}) {
  const calls = [];
  const rec = (name) => (...args) => { calls.push([name, ...args]); };
  return {
    calls,
    sendTurbineChannel: rec("sendTurbineChannel"),
    sendChannel: rec("sendChannel"),
    sendChat: rec("sendChat"),
    sendTell: rec("sendTell"),
    sendEmote: rec("sendEmote"),
    teleToLifestone: rec("teleToLifestone"),
    recallAllegianceHometown: rec("recallAllegianceHometown"),
    recallDestination: rec("recallDestination"),
    sendSoulEmote: rec("sendSoulEmote"),
    broadcastEmoteMotion: rec("broadcastEmoteMotion"),
    resolveSoulEmote: (token) => soul[String(token).toLowerCase()] ?? null,
  };
}

// One router for the whole file (initSlashCommands resets the sticky tell
// targets, so tests set window.__chatLast* AFTER this).
const { routeSlashCommand, routePublicChat } = initSlashCommands();

function route(message, soul) {
  const h = fakeHandle(soul);
  const r = routeSlashCommand(h, message);
  return { r, calls: h.calls, h };
}

const WAVE = { pose: "Wave", motionFull: 0x13000087, myEmote: "wave.", otherEmote: "waves.", held: false };

test("retail recall verbs and house subcommands preserve other server verbs", () => {
  for (const [line, expected] of [
    ["/lif", ["teleToLifestone"]], ["@LS", ["teleToLifestone"]],
    ["@MP", ["recallDestination", "marketplace"]], ["/marketplace", ["recallDestination", "marketplace"]],
    ["@house   recall", ["recallDestination", "house"]], ["/hor", ["recallDestination", "house"]],
    ["/house mansion_recall", ["recallDestination", "allegiance-housing"]],
    ["@hou ma", ["recallDestination", "allegiance-housing"]],
    ["@all ho", ["recallAllegianceHometown"]],
  ]) assert.deepEqual(route(line).calls, [expected], line);
  assert.equal(route("@house guest add Someone").r.dispatched, false);
  assert.match(route("/house recall extra").r.error, /extra arguments/);
});

test("chat-1: Turbine commands use retail ChatTypeEnum room ids", () => {
  const cases = [
    ["/cg hi", 2], ["/general hi", 2],
    ["/ct hi", 3], ["/trade hi", 3],
    ["/clfg hi", 4], ["/lfg hi", 4],
    ["/crp hi", 5], ["/roleplay hi", 5],
    ["/society hi", 6], ["/soc hi", 6],
    ["/olthoi hi", 10], ["/o hi", 10],
    ["/a hi", 1], ["/guild hi", 1], ["/gu hi", 1],
  ];
  for (const [line, type] of cases) {
    const { r, calls } = route(line);
    assert.equal(r.dispatched, true, line);
    assert.deepEqual(calls, [["sendTurbineChannel", type, "hi"]], line);
  }
});

test("chat-1: /ab is the legacy Allegiance Broadcast; /a is not legacy", () => {
  assert.deepEqual(route("/ab hi").calls, [["sendChannel", 0x02000000, "hi"]]);
  assert.equal(Object.prototype.hasOwnProperty.call(CHANNEL_MAP, "a"), false);
  assert.equal(TURBINE_CMDS.a.type, 1);
});

test("chat-1: every talk-focus prefix routes client-side (never a server @command)", () => {
  window.__chatLastIncomingTellSender = null;
  for (const focus of TALK_FOCUSES) {
    if (!focus.prefix) continue; // "Chat" focus = plain speech
    const { r, calls } = route(`${focus.prefix}x`);
    assert.equal(r.dispatched, true, focus.id);
    assert.equal(calls.some(([n, a]) => n === "sendChat" && String(a).startsWith("@")), false, focus.id);
  }
});

test("chat-3: no local echo for server-echoed lines", () => {
  for (const line of ["/t Bob, hi", "/f inc", "/cg hi", "/me waves", "/s hello", "/a hi", "/p hi"]) {
    const { r } = route(line);
    assert.equal(r.dispatched, true, line);
    assert.equal(r.echo, null, line);
    assert.equal(r.error, undefined, line);
  }
  window.__chatLastIncomingTellSender = "Bob";
  const reply = route("/r ok");
  assert.equal(reply.r.echo, null);
  assert.deepEqual(reply.calls, [["sendTell", "Bob", "ok"]]);
});

test("chat-3: soul emote keeps its local `You …` line as an EMOTE line", () => {
  const { r, calls } = route("/wave", { wave: WAVE });
  assert.equal(r.dispatched, true);
  assert.equal(r.echo, "You wave.");
  assert.equal(r.category, CHAT_CATEGORY.EMOTE);
  assert.deepEqual(calls, [["sendSoulEmote", "waves."], ["broadcastEmoteMotion", 0x13000087]]);
});

test("chat-4: '@' reroutes retail client verbs only", () => {
  assert.deepEqual(route("@tell Bob, hi").calls, [["sendTell", "Bob", "hi"]]);
  assert.deepEqual(route("@T Bob, hi").calls, [["sendTell", "Bob", "hi"]]);
  assert.deepEqual(route("@cg wts").calls, [["sendTurbineChannel", 2, "wts"]]);
  const loc = route("@loc");
  assert.equal(loc.r.dispatched, true);
  assert.equal(loc.r.echo, "Player location is unavailable.");
  assert.deepEqual(loc.calls, []);
  // A soul-emote token is NOT a retail client verb: `@wave` goes to the server.
  const wave = route("@wave", { wave: WAVE });
  assert.equal(wave.r.dispatched, false);
  assert.deepEqual(wave.calls, []);
  // Non-retail holtburger aliases are slash-only.
  assert.equal(RETAIL_CLIENT_VERBS.has("h"), false);
  assert.equal(route("@h hi").r.dispatched, false);
});

test("chat-4: ':' / ';' and the e/em/emote/me aliases send a free-text emote", () => {
  for (const line of ["/e waves", "/em waves", "/emote waves", "/me waves", ":waves", ";waves", "/E waves"]) {
    const { r, calls } = route(line);
    assert.equal(r.dispatched, true, line);
    assert.deepEqual(calls, [["sendEmote", "waves"]], line);
  }
  for (const line of [":", ";", "/me", "/me   "]) {
    const { r, calls } = route(line);
    assert.equal(r.dispatched, true, line);
    assert.equal(r.error, undefined, line);
    assert.deepEqual(calls, [], line);
  }
});

test("chat-4: retail legacy channel aliases", () => {
  const cases = [
    ["/c hi", 0x01000000], ["/covassals hi", 0x01000000], ["/co-vassals hi", 0x01000000],
    ["/f hi", 0x800], ["/fellowship hi", 0x800], ["/g hi", 0x800], ["/group hi", 0x800], ["/party hi", 0x800],
    ["/m hi", 0x4000], ["/monarch hi", 0x4000],
    ["/p hi", 0x2000], ["/patron hi", 0x2000],
    ["/v hi", 0x1000], ["/vassals hi", 0x1000],
  ];
  for (const [line, chan] of cases) {
    assert.deepEqual(route(line).calls, [["sendChannel", chan, "hi"]], line);
  }
  const empty = route("/f");
  assert.equal(empty.r.error, "You must specify the text you wish to broadcast!");
  assert.deepEqual(empty.calls, []);
});

test("chat-4: verbs are case-insensitive with a trailing comma trimmed", () => {
  assert.deepEqual(parseCommandLine("/Tell, Bob, hi"), { rawCmd: "tell,", cmd: "tell", rest: "Bob, hi" });
  assert.deepEqual(route("/TELL, Bob, hi").calls, [["sendTell", "Bob", "hi"]]);
  assert.deepEqual(route("/CG hi").calls, [["sendTurbineChannel", 2, "hi"]]);
});

test("chat-4: unknown slash still goes to the server as @cmd (with its echo)", () => {
  const { r, calls } = route("/telepoi holtburg");
  assert.deepEqual(calls, [["sendChat", "@telepoi holtburg"]]);
  assert.equal(r.echo, "> @telepoi holtburg");
});

test("chat-4: normalizeChatLine classification", () => {
  assert.deepEqual(normalizeChatLine("hello"), { kind: "say", line: "hello" });
  assert.deepEqual(normalizeChatLine(":bows"), { kind: "command", line: "/emote bows" });
  assert.deepEqual(normalizeChatLine("@r hi"), { kind: "command", line: "/r hi" });
  assert.deepEqual(normalizeChatLine("@loc"), { kind: "server", line: "@loc" });
});

test("chat-4: extractPoses — retail PublicChat token handling", () => {
  const stub = { one: { motionFull: 1 }, two: { motionFull: 2 }, nomotion: { motionFull: 0 } };
  const resolve = (t) => stub[t] ?? null;
  const a = extractPoses("a *one* b <two> c", resolve);
  assert.equal(a.spoken, "a  b  c");
  assert.deepEqual(a.poses.map((p) => p.resolved.motionFull), [1, 2]);
  const b = extractPoses("x *nomotion* y", resolve);
  assert.equal(b.spoken, "x *nomotion* y");
  assert.deepEqual(b.poses.map((p) => p.token), ["nomotion"]);
  const c = extractPoses("*unknown* and *unfinished", resolve);
  assert.equal(c.spoken, "*unknown* and *unfinished");
  assert.deepEqual(c.poses, []);
  const d = extractPoses("*one*", resolve);
  assert.equal(d.spoken, "");
  const e = extractPoses("i <3 you", resolve);
  assert.equal(e.spoken, "i <3 you");
});

test("chat-4: routePublicChat runs inline poses and returns the remainder", () => {
  const h = fakeHandle({ wave: WAVE });
  const pub = routePublicChat(h, "hi *wave*");
  assert.equal(pub.spoken, "hi");
  assert.deepEqual(pub.echoes, ["You wave."]);
  assert.equal(pub.category, CHAT_CATEGORY.EMOTE);
  assert.deepEqual(h.calls, [["sendSoulEmote", "waves."], ["broadcastEmoteMotion", 0x13000087]]);
  const h2 = fakeHandle({ wave: WAVE });
  const only = routePublicChat(h2, "*wave*");
  assert.equal(only.spoken, "");
  const plain = routePublicChat(fakeHandle(), "just talking");
  assert.equal(plain.spoken, "just talking");
  assert.deepEqual(plain.echoes, []);
});

test("chat-4: emote line join skips the space before an apostrophe", () => {
  assert.equal(formatEmoteLine("You", "wave."), "You wave.");
  assert.equal(formatEmoteLine("Bob", "'s eyes narrow."), "Bob's eyes narrow.");
});

test("chat-5: /reply retail strings", () => {
  window.__chatLastIncomingTellSender = null;
  const none = route("/r hi");
  assert.equal(none.r.error, "Someone must @tell you first!");
  assert.deepEqual(none.calls, []);
  window.__chatLastIncomingTellSender = "Bob";
  const empty = route("/r   ");
  assert.equal(empty.r.error, "You must specify the text you wish to say!");
  assert.deepEqual(empty.calls, []);
  window.__chatLastIncomingTellSender = "Bob";
  assert.deepEqual(route("/r hi").calls, [["sendTell", "Bob", "hi"]]);
});

// pk-4 (2026-10-08 round 5) — retail's client PK commands (InitializeCommands
// pklite/pkl, pkarena/pka, pklarena/pla → DoPKLite :420147, DoPKArena
// :418546, DoPKLArena :418615). ACE has no text command of these names
// ("Unknown command"); retail checks the player's PK bits and sends the
// GameAction (EnterPKLite 0x028F, TeleToPKArena 0x0027, TeleToPKLArena 0x0026).
test("pk-4: pkCommandDecision follows DoPKLite / DoPKArena / DoPKLArena", async () => {
  const { pkCommandDecision, retailPkCmdsEnabled, PK_CLIENT_VERBS } = await import("../app/slash_commands.js");
  const NPK = 0x8, PK = 0x28, LITE = 0x02000008;
  assert.deepEqual([...PK_CLIENT_VERBS].sort(), ["pka", "pkarena", "pkl", "pklarena", "pklite", "pla"]);
  assert.deepEqual(pkCommandDecision("pklite", "", NPK), { send: "enterPkLite" });
  assert.deepEqual(pkCommandDecision("pkl", "", NPK), { send: "enterPkLite" });
  const only = "Only Non-Player Killers may enter PK Lite. Please see @help pklite for more details about this command.";
  assert.deepEqual(pkCommandDecision("pklite", "", PK), { text: only });
  assert.deepEqual(pkCommandDecision("pklite", "", LITE), { text: only });
  assert.deepEqual(pkCommandDecision("pkarena", "", PK), { send: "teleToPkArena" });
  assert.deepEqual(pkCommandDecision("pka", "", NPK), { text: "Only Player Killer characters may use this command!" });
  assert.deepEqual(pkCommandDecision("pla", "", LITE), { send: "teleToPklArena" });
  assert.deepEqual(pkCommandDecision("pklarena", "", PK), { text: "Only Player Killer Lite characters may use this command!" });
  assert.deepEqual(pkCommandDecision("pklite", "foo", NPK),
    { text: "Please see @help pklite for more information on how to use this command." });
  assert.deepEqual(pkCommandDecision("pka", "x", PK),
    { text: "Please see @help pkarena for more information on how to use this command." });
  assert.equal(pkCommandDecision("tell", "", NPK), null);
  assert.equal(retailPkCmdsEnabled(""), true);
  for (const v of ["off", "0", "false"]) assert.equal(retailPkCmdsEnabled(`?retailPkCmds=${v}`), false);
});

test("pk-4: @pkl is a client command; the router sends the action, never the chat line", () => {
  assert.equal(normalizeChatLine("@pkl").kind, "command");
  assert.equal(normalizeChatLine("@PKLite").kind, "command", "verbs are case-insensitive");
  const h = fakeHandle();
  h.playerGuid = () => 0x50000001;
  h.objectDescFlags = () => 0x8; // Non-Player Killer
  h.enterPkLite = (...a) => h.calls.push(["enterPkLite", ...a]);
  const r = routeSlashCommand(h, "@pklite");
  assert.equal(r.dispatched, true);
  assert.deepEqual(h.calls, [["enterPkLite"]]);
  // A PK is refused locally (HandleFailureEvent 0x507), nothing sent.
  const pk = fakeHandle();
  pk.playerGuid = () => 0x50000001;
  pk.objectDescFlags = () => 0x28;
  pk.enterPkLite = (...a) => pk.calls.push(["enterPkLite", ...a]);
  const refused = routeSlashCommand(pk, "/pkl");
  assert.deepEqual(pk.calls, []);
  assert.match(refused.lines[0], /^Only Non-Player Killers may enter PK Lite\./);
});

test("pk-4: a pkg without the bindings, or ?retailPkCmds=off, keeps the server forward", () => {
  const stale = fakeHandle();
  stale.playerGuid = () => 0x50000001;
  stale.objectDescFlags = () => 0x8;
  routeSlashCommand(stale, "@pklite");
  assert.deepEqual(stale.calls, [["sendChat", "@pklite"]]);
  const prev = globalThis.location;
  globalThis.location = { search: "?retailPkCmds=off" };
  try {
    assert.equal(normalizeChatLine("@pklite").kind, "server");
  } finally {
    if (prev === undefined) delete globalThis.location; else globalThis.location = prev;
  }
});

test("exact /loc and @loc print the local pose and release its wasm box", () => {
  const h = fakeHandle();
  let freed = 0;
  h.getLocalPlayerPose = () => ({
    landblockId: 0xda550123, x: 1.234567, y: -0.000001, z: 3, heading: 0,
    free() { ++freed; },
  });
  for (const command of ["/loc", "@LOC"]) {
    assert.equal(routeSlashCommand(h, command).echo,
      "Player(AC) cell=0xda550123 pos=(1.235, 0, 3) quat(wxyz)=(1, 0, 0, 0)");
  }
  assert.equal(freed, 2);
  assert.deepEqual(h.calls, []);
  assert.equal(routeSlashCommand(h, "@location").dispatched, false);
  routeSlashCommand(h, "/LoC Extra");
  assert.deepEqual(h.calls, [["sendChat", "@LoC Extra"]]);
});

test("leading whitespace escapes local command and inline emote parsing, local API controls never leak", async () => {
  const { buildOutgoingLine } = await import("../app/chat_log.js");
  const h = fakeHandle();
  const lines = [" /loc", "  @loc", " :waves", " *wave* ", " /Help  "];
  for (const line of lines) {
    const outgoing = buildOutgoingLine({ prefix: "/cg " }, line);
    assert.equal(routeSlashCommand(h, outgoing).dispatched, true);
  }
  for (const cmd of ["/api on", "/bot hello", " /api say test", "@api on", " @bot agent"]) assert.ok(routeSlashCommand(h, cmd).error);
  assert.deepEqual(h.calls, ["@loc", " @loc", ":waves", "*wave* ", "@Help  "].map(line => ["sendChat", line]));
});
