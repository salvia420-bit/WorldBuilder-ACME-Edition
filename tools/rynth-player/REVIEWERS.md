# Optional Pi, Jev and OpenRouter setup

**Skip this page for unaided play.** [Rynth in Holtburger](README.md) plays without a model or API key. None of these programs start by selecting or resuming a character. No timers, tokens, provider sessions, player profiles or handoffs are distributed. The examples describe the shared sources. Check any existing local wrappers before relying on their defaults.

| Program | Local input | What a paid run sends | Output |
| --- | --- | --- | --- |
| [Jev](../../external/holtburger/apps/holtburger-web/rynth/cybernetic/jev_field.py) | A read-only campaign journal | Selected numeric features, categories and fixed questions via OpenRouter | Forecasts, fixed answer labels, scoring and reservations in the private study database |
| [Pi](launchers/wb-pi-tick) | A numeric snapshot, handoff and private copies of five source files | Instructions and selected review content via OpenRouter to the configured Muse Ember model | A private handoff and at most one validated numeric proposal in a scratch copy |

Both are for separate developer experiments. Neither gets a game command channel. Pi has read, write and edit tools over named review files. The [tool guard](pi/rynth-budget.js) blocks shell commands, other paths and linked files. The [validator](runtime/reviewer.py) checks the baseline, bounds and one-change rule. It never applies a proposal, runs the full suite or alters campaign memory. Tool filtering alone cannot sandbox an untrusted CLI. Inspect the package, extension and prompts before using them.

## Reviewing completed play

[interval_packet.py](../../external/holtburger/apps/holtburger-web/rynth/cybernetic/interval_packet.py) runs offline. It reads consecutive `economy-review` boundaries from a read-only SQLite connection. It verifies elapsed activity, rewards and deaths against the intervening observations. Missing boundaries and disagreements stop the comparison. Pass one to three consecutive windows in chronological order. Only a fixed vocabulary and nonnegative integer counters appear in the resulting packet.

~~~python
from interval_packet import packet, window

evidence = packet([window(db, earlier, middle), window(db, middle, latest)])
~~~

The operator keeps journal sequence numbers, raw observations and identity on the local machine. The module contains no network client and makes no purchases. It provides fixed-choice diagnostic questions for Jev and an independent reasoning prompt for [Muse Ember](https://openrouter.ai/meta/muse-ember). Each receives only the anonymous counters needed for its own task. Each reviewer works independently, with no tools. Keep this separate from the Pi workflow below.

Ask Muse Ember to distinguish changes in payments per active hour from changes in reward per payment. Check the larger relative change and one competing explanation against the original observations. With zero payments or missing exposure, leave the comparison unresolved. Test a synthetic case and control independently. Keep interval requests tool-free, require zero data retention, deny collection and fallbacks, and check model identity, prices and budget before accepting a receipt. Preserve earlier receipts under the original model.

Only `losses` counts new deaths. `deathSec` can include recovery from an earlier interval, and `combatSec` can include time under attack or in flight. For travel delays, compare `blockedSec` and `timeoutSec` separately. Both overlap time already counted in the activity totals. A planned close approach, a rejected jump and a jump request are observations at different stages. None confirms the player moved.

When monitoring at a 21½-minute cadence, read the completed interval and both fresh reviews before drawing conclusions. Verify each claim against local evidence. For example, a spent charge can have an unknown healing effect. A blocked approach can end before any interaction was issued. An arrival alone can follow a recall. Record both receipts, cost, the test result and a decision privately. Mark any deferral as missing, check the same evidence when allowed and avoid billing a second time for an answered request.

Reviewers have no role in play. Keep the opt-out, restricted endpoints, reserve checks, pacing, shared ledgers and memory guard in force. Never forward a review, route, external facts or game instructions to the player.

## Prepare locally

Use the [fresh installation procedure](README.md#dell-supervisor) with `--with-reviewers`. To inspect the layout without touching an installation, use the following from the repository root.

~~~bash
preview=$(mktemp -d)
python3 -B tools/rynth-player/stage.py --stage "$preview/home" --with-reviewers
~~~

The Dell wrappers require an initialized character, the dedicated reviewer cgroup and a healthy reserve. Define these Bash variables for the **installed** layout.

~~~bash
umask 077
state="$HOME/.local/state/wb-headless"
app="$HOME/projects/WorldBuilder-ACME-Edition/external/holtburger/apps/holtburger-web"
~~~

| Location | Purpose |
| --- | --- |
| `$state/players/jev-usage.sqlite` | One private ledger across characters. A fresh installation initializes it once. Keep reservations and history. |
| `$state/pi-agent/` | Dedicated Pi agent directory. Contains the brief, skill and extension. Any private Pi authentication stays here. |
| `$state/pi-sessions/` | Pi's private session history for rolling cost estimates. Do not share or clear it to bypass limits. |
| `$state/player-reviews/` | One review directory per player. Treat prompts, copied files and handoffs as private. |
| `~/.openrouter_api_key` | Optional Jev launcher credential. Never created, read or copied by the installer. |

Older installations may have used `~/.pi/agent`, a credential command, an existing CLI wrapper and a shared key. The published Pi launcher uses a separate agent directory and checks its own local API-key login. It refuses command-based entries and custom `models.json` overrides during its allowance check. It never falls back to the Jev file. Do not substitute a new empty ledger or session directory for active spending records.

## Offline checks

These do not need an API key. The budget command sums recorded use. The preview needs a current, active sample. A paused campaign may have no eligible review.

~~~bash
wb-pi-tick --budget
wb-pi-tick --dry-run
python3 -B "$state/reviewer.py" snapshot
wb-bot-jev
~~~

The shared Pi launcher prints usage when called without options. The shared Jev launcher defaults to one local preview. The optional background entry point is excluded from installation. The older interactive `wb-pi` passthrough is also excluded because it accepted arbitrary CLI arguments outside this review flow. No provider is contacted by these checks. For an offline test with no existing campaign, use [the setup tests](README.md#test-and-publish-safely).

## Credentials and costs

Only proceed for an authorized paid experiment. Use your own limited [OpenRouter keys](https://openrouter.ai/docs/api_reference/authentication) and explicit provider-side limits. Separate keys let you revoke one experiment independently. The [OpenRouter key endpoint](https://openrouter.ai/docs/api_reference/limits) reports that key's allowance. Other spending and account credit may differ. Local estimates cannot guarantee the final invoice.

Never place a value in this checkout, chat, a screenshot, a URL, an environment export, process arguments, shell history or a log. Keep login files, private ledgers, sessions, output and backups outside Git with owner-only access. Revoke and replace any credential that was ever published, even if a later commit removed it. Do not post the suspected value when reporting an incident.

### Jev

The simplest paid session uses a private interactive terminal. It reads hidden input directly. No key file is necessary. The current campaign ID is a local argument and the reviewer selects its own numeric projection.

~~~bash
cd "$app"
python3 -B rynth/cybernetic/jev_field.py "$(cat "$state/player-id")" \
  --home "$state/players" --live --minutes 25 --no-replay
~~~

For the optional guarded launcher, create `~/.openrouter_api_key` outside the checkout using a private editor with history and backup copies disabled. Store just one key on a single line. Use `chmod 600 "$HOME/.openrouter_api_key"`. The reviewer refuses links, nonregular files, unsafe ownership, unsafe permissions, oversized files and malformed input. No key is typed into a subprocess or passed through a terminal relay. The following command **makes paid requests** when the checks succeed.

~~~bash
wb-bot-jev --live --minutes 25
~~~

The [request code](../../external/holtburger/apps/holtburger-web/rynth/cybernetic/jev_review.py) contacts `openrouter.ai` over HTTPS and rejects redirects. The configured model is `typesafe/jev-1.16`. A mismatched endpoint, price or receipt can stop the study. The shared ledger enforces a $0.20 rolling day, targets $0.18 for forecasts and reserves $0.006 for an uncertain request. The local lifetime threshold is $11.30. A timeout can leave an unresolved reservation. Reconcile it privately before another paid run.

### Pi

Pi here is the coding-agent CLI. The tested package was `@earendil-works/pi-coding-agent@1.10.0`. It requires Node 22.19 or later. The launcher looks for the package's `.bin/pi` under the local prefix below. This separate installation downloads software. On the Dell use the single heavy slot and the local build guard.

~~~bash
npm install --prefix "$HOME/.local/share/pi" --save-exact @earendil-works/pi-coding-agent@1.10.0
~~~

For a dedicated account with no inherited provider credentials, start [Pi's native login](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/providers.md) from an empty private directory. Set `PI_CODING_AGENT_DIR` to `$state/pi-agent` for this invocation. Use `/login openrouter` privately, then exit. Keep `auth.json` mode 0600. Login may contact the provider. Do not use a shared terminal or run the CLI in the game checkout.

~~~bash
cd "$(mktemp -d)"
PI_CODING_AGENT_DIR="$state/pi-agent" "$HOME/.local/share/pi/node_modules/.bin/pi" \
  --no-context-files --no-skills --no-mcp --no-extensions
~~~

The following command requests **one paid review** using `meta/muse-ember`. Leave it off for independent play.

~~~bash
wb-pi-tick --live
~~~

The launcher checks for at least $0.50 of reported key allowance and uses a $3.30 rolling 24-hour local Pi-plus-Jev threshold, including outstanding Jev reservations. It defers if records are unreadable, the guard is unavailable or the interval has not elapsed. Jev uses its own smaller ledger limits. The extension checks available funds and model prices before a request. Neither the model nor quoted rates are guaranteed to remain available. The Pi log records fixed statuses and totals. Review content stays in the private session and handoff as well as any authorized provider request.

If comparing setups or preparing a push, share only these templates, the setup guide, code and synthetic tests. Follow the [publication checks](README.md#test-and-publish-safely) before pushing.
