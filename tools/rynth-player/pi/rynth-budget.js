// Loaded explicitly by the Pi launcher. No credentials or provider calls.
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { lstatSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

export default function rynthBudget(pi) {
  const dir = process.env.RYNTH_REVIEW_DIR;
  const allowed = ["player.js","player_controller.js","player_interactions.js","player_policy.js","player_ranking.js","snapshot.json","HANDOFF.md"];
  pi.on("tool_call", e => {
    const deny = {block:true,reason:"Only review files are available."};
    if (!dir || process.cwd() !== dir) return deny;
    if (!["read","write","edit"].includes(e.toolName) || typeof e.input?.path!=="string") return deny;
    const names=e.toolName==="read"?allowed:["player_ranking.js","HANDOFF.md"];
    if (!names.includes(e.input.path)) return deny;
    try {
      const file = resolve(e.input.path);
      const info = lstatSync(file);
      if (info.nlink !== 1 || !info.isFile() || realpathSync(file)!==join(dir,e.input.path)) return deny;
    } catch { return deny; }
  });
  pi.on("before_provider_request", ({ payload }, ctx) => {
    let remaining;
    const stop = () => {
      process.stderr.write("Rynth stopped. Unverified provider, price or request.\n");
      ctx.abort();
    };
    try {
      const status = JSON.parse(execFileSync(join(homedir(), ".local/bin/wb-pi-tick"),
        ["--budget"], { encoding: "utf8", timeout: 10000, maxBuffer: 4096,
                        stdio: ["ignore", "pipe", "pipe"] }));
      if (status.reviewReady !== true || status.reviewCapped !== true) {
        process.stderr.write("Rynth stopped. Memory reserve or reviewer cap unavailable.\n");
        ctx.abort();
        return;
      }
      if (ctx.model?.provider !== "openrouter" || ctx.model?.id !== status.model) return stop();
      remaining = Math.floor(Number(status.remainingUsd) * 1e6);
    } catch {
      // Pi catches thrown extension errors and would continue the request.
      process.stderr.write("Rynth stopped. Unable to verify local spending.\n");
      ctx.abort();
      return;
    }
    if (!Number.isSafeInteger(remaining) || remaining <= 0) {
      process.stderr.write("Rynth stopped. No verified Pi and Jev budget remaining.\n");
      ctx.abort();
      return;
    }

    // Rates are USD per million tokens, or microdollars per token. Limit large
    // completions near the budget boundary without raising Pi's existing limits.
    const model = ctx.model;
    if (model?.api !== "openai-completions" || !model.cost?.output ||
        !Number.isSafeInteger(model.contextWindow) || model.contextWindow < 1 ||
        !Number.isSafeInteger(model.maxTokens) || model.maxTokens < 1 ||
        !Array.isArray(model.cost.tiers ?? []) || !payload || typeof payload !== "object") return stop();
    const rates = [model.cost, ...(model.cost.tiers ?? [])];
    if (rates.some(r => !r || ![r.input,r.output,r.cacheRead,r.cacheWrite]
        .every(n=>Number.isFinite(n) && n>=0) || r.output<=0 || r.input<=0)) return stop();
    const input = Math.max(...rates.flatMap(r => [r.input, r.cacheRead, r.cacheWrite]));
    const output = Math.max(...rates.map(r => r.output));
    const field = "max_completion_tokens" in payload ? "max_completion_tokens" : "max_tokens";
    const original = Math.min(model.maxTokens, payload[field] ?? model.maxTokens);
    if (!Number.isSafeInteger(original) || original < 1) return stop();
    if (model.contextWindow * input + original * output <= remaining) return;

    // Estimate text conservatively by UTF-8 bytes, with room for template tokens.
    let size;
    try { size = Buffer.byteLength(JSON.stringify(payload)) + 4096; }
    catch { return stop(); }
    const allowance = Math.floor((remaining - Math.min(size, model.contextWindow) * input) / output);
    if (!Number.isSafeInteger(allowance) || allowance < 1) {
      process.stderr.write("Rynth stopped. Insufficient budget for the next request.\n");
      ctx.abort();
      return;
    }
    if (allowance < original) return { ...payload, [field]: allowance };
  });
}
