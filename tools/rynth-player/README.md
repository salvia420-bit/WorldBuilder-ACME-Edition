# Run RynthSuite in Holtburger

The [RynthSuite port](../../external/holtburger/apps/holtburger-web/rynth/README.md) lives inside the Holtburger web client. The [independent player](../../external/holtburger/apps/holtburger-web/rynth/cybernetic/PLAYER.md) uses an ordinary character, its own client observations and the results of its actions. It needs no LLM, model account, game database, administrator access or other character's history. Leave [optional developer reviews](REVIEWERS.md) disabled for unaided play.

| Component | What it does |
| --- | --- |
| [Holtburger](../../external/holtburger/) | The web client, compiled WebAssembly and a loopback WebSocket bridge talk to an authorized game endpoint. |
| [Player](../../external/holtburger/apps/holtburger-web/rynth/cybernetic/player.js) | Chooses actions from live observations. The [campaign](../../external/holtburger/apps/holtburger-web/rynth/cybernetic/campaign.mjs) journals evidence and saves the same character's progress. |
| [Dell runtime](runtime/) | Manages the browser, restricted bridge, asset server, isolation, memory checks, restarts and private backups. |
| [Pi and Jev](REVIEWERS.md) | Separate, optional, paid developer experiments. Neither launcher can promote a change to the player. |
| [Earlier guided experiments](../../docs/rynth-vast/README.md) | Historical runbooks and investigations. Keep their journals and inputs separate. |

## Start with an offline preview

Run these commands from the repository root with Python 3.12 or newer. The preview needs no game installation, credentials, network or extra Python packages.

~~~bash
python3 -B tools/rynth-player/stage.py
preview=$(mktemp -d)
python3 -B tools/rynth-player/stage.py --stage "$preview/home"
~~~

The first command lists the exact allowlist. The second creates a fresh home-shaped tree with private permissions and a `paused` marker. It refuses existing destinations. It does not change the running account, register services, create schedules, install system helpers or contact a provider. Add `--with-reviewers` to a **fresh** preview to inspect the optional tools. No keys or authentication files are included.

## Supply the client

Use a world where automation is permitted, an existing nonprivileged character, the world's IPv4 endpoint and its two adjacent UDP ports, and the matching Holtburger client release. The asset directory contains `manifest.json` and its shards. Provide your own compatible assets and client build. Keep game data and accounts outside Git.

The tested environment used Linux, Node 22.24 with SQLite, Python 3.13, the versions in [package-lock.json](../../external/holtburger/apps/holtburger-web/package-lock.json), Chromium from Playwright and the Rust workspace's release bridge. The client needs Chromium even in protocol mode. Pin Node 22.19 or later in the 22 series for the optional Pi CLI. A fresh source build also needs Rust, its `wasm32-unknown-unknown` target and `wasm-pack`.

On a general development host the following are **separate** build steps. Dependency installation and Chromium setup download software. Use an already provisioned release instead if available. On the Dell, follow the [single-job guard](#dell-safety-and-recovery) for every heavy command.

~~~bash
cd external/holtburger
cargo build --locked --release -p holtburger-wsbridge --bin holtburger-wsbridge
cd apps/holtburger-web
npm ci --include=dev
./node_modules/.bin/playwright-core install chromium
wasm-pack build --release --target web --out-dir pkg
~~~

Expect `external/holtburger/target/release/holtburger-wsbridge` and the app's `pkg/holtburger_web.js`, `pkg/holtburger_web_bg.wasm` and `pkg/snippets/`. No game server, external AI service or other bot framework needs to run in this checkout.

## Keep the profile and login private

Use `umask 077` and a private directory outside the repository. Follow the [profile and login schema](../../external/holtburger/apps/holtburger-web/rynth/cybernetic/PLAYER.md#selecting-a-world). Set `assets` to the absolute path to the client release and `manifest` to the first field of `sha256sum /absolute/path/to/manifest.json`. For the examples below the bridge URL is `ws://127.0.0.1:18080/`. Use a private editor for the login. Set mode 0600 and supply only its filename to the launcher. Do not use an administrator or paste passwords into commands.

The world, content revision, endpoint, manifest and character identity select the journal. A new character or world starts with its own observations. A password change alone preserves the journal.

## Direct use on another Linux host

This path lacks the Dell supervisor's isolation, watchdog, backup and restart logic. On the Dell use the supervisor below. From the checkout root, start each local service in its own foreground terminal. The example uses a private profile under `~/.config/rynth/`. The server reads the matching assets without modifying the asset release or repointing the checkout's `dist` link.

~~~bash
python3 -B tools/rynth-player/runtime/web.py --profile "$HOME/.config/rynth/profile.json"
~~~

Set `HOST` and `PORT` to the same IPv4 address and base port as the profile. The bridge allowlist covers just that endpoint and its next port.

~~~bash
external/holtburger/target/release/holtburger-wsbridge \
  --listen 127.0.0.1:18080 --allow-target "$HOST:$PORT:$((PORT+1))" --max-conns 2
~~~

In a third Bash terminal run the campaign. Check that dependencies, the target and the client build match before starting. Only `resume` signs in.

~~~bash
set -eu
umask 077
cd external/holtburger/apps/holtburger-web
export DERETH_HOME="$HOME/.local/share/rynth/players"
export RYNTH_URL=http://127.0.0.1:18765/apps/holtburger-web/index.html
mkdir -p "$DERETH_HOME"
campaign=rynth/cybernetic/campaign.mjs
identity=(--profile "$HOME/.config/rynth/profile.json" --login "$HOME/.config/rynth/private-login.json")
id=$(node --no-warnings "$campaign" identify "${identity[@]}")
if [ ! -f "$DERETH_HOME/$id/campaign.sqlite" ]; then
  node --no-warnings "$campaign" init "$id" "${identity[@]}"
fi
node --no-warnings "$campaign" inspect "$id"
node --no-warnings "$campaign" resume "$id" --protocol --minutes 10 "${identity[@]}"
node --no-warnings "$campaign" report "$id"
~~~

Allow the player to save and log out before stopping the local servers. A ten-minute run can check basic operation. The full [trial checks](../../external/holtburger/apps/holtburger-web/rynth/cybernetic/player_check.py) also need hours of played time, restarts and observable progress.

## Dell supervisor

The Dell launcher expects the checkout at `~/projects/WorldBuilder-ACME-Edition`, a working `bwrap` user namespace, `flock`, a real Node installation under `~/.local/state/wb-headless/node/bin` and the matching Playwright browser cache at `~/.cache/ms-playwright`. Provide a Node tree whose executables resolve inside the read-only namespace. Provision the [memory limits and wrappers](runtime/memory_guard.py) separately. The launcher checks for mounted backup storage at `/mnt/wbterminal1` or `/mnt/wbterminal2`. Supply both for redundant backups. Only volumes with over 20 GiB free receive a copy.

On a fresh, prepared account run `python3 -B tools/rynth-player/stage.py --install` from the checkout root **before** adding Node under the state directory. Include `--with-reviewers` only if needed. The installer refuses to replace an existing state directory, launcher or build guard. For an existing machine compare a fresh `--stage` tree against the installed files and review changes manually. Keep the current credentials, ledgers, cooldowns, history and manual pause state.

With `~/.local/bin` on PATH, select the private files by absolute path. The first selection starts paused. Inspect the memory report and prerequisites before requesting play.

~~~bash
wb-memory
free -m
wb-bot select "$HOME/.config/rynth/profile.json" "$HOME/.config/rynth/private-login.json"
wb-bot status
wb-bot resume
wb-bot encounters
wb-bot economy
wb-bot portals
wb-bot skills
wb-bot report
wb-bot verify
wb-bot pause
~~~

`resume` requests one supervised session. The existing laptop uses `wb-bot tick` to check for a restart. The script never installs a timer. `pause` waits for the lock while the player saves. A blocked launch can mean a manual hold, cooldown, missing backup mount, occupied port, absent asset release or an unavailable guard. Check `wb-memory` and local logs before retrying.

The read-only `wb-bot economy` report shows the current and last 21½-minute earnings windows, time by activity, the current plan and measured outdoor returns. It checks whether the six time categories sum to the played clock. These counters start when the player first runs the earnings policy. A partial window can cover less than 21½ minutes.

The read-only `wb-bot portals` report lists personal observations by WCID, including blocked entrances. It distinguishes a displayed restriction (`requiresQuest`), a server rejection (`refusal`) and a verified crossing (`crossed`). Two portals of one type at different locations keep separate records. The report omits coordinates, names and text. A new campaign may have no records yet.

The read-only `wb-bot skills` report shows the latest recorded sheet, its age in played seconds, the last reported credit balance, skill names, training classes and ranks. It includes the latest training quote and wait reason for this session or an outstanding purchase. A quote can expire. Only a confirmed purchase counts. The operator command works offline.

### Dell safety and recovery

- Check `wb-memory`, `free -m` and `df -h /`. Starting a heavy job requires at least 2,560 MiB available. Keep at least 15 GiB free on the SSD. The campaign occupies the sole heavy slot, including protocol mode and the optional local lab.
- The campaign uses Linux `MemAvailable`, which includes reclaimable cache. A running campaign requests a checkpoint below 2,048 MiB. It can run down to 1,792 MiB when the builds group uses at most 1,536 MiB, the reviewer group uses at most 128 MiB, neither group has swapped, and at least 2,048 MiB of swap and 15 GiB on disk remain free. `wb-memory` reports the current threshold under `reservesMiB.playing`. Starting any heavy job still requires 2,560 MiB. System file indexing shares the heavy slot. A running campaign still uses the measured reserve for deciding when to save.
- On a smaller protocol session the local lab can prepare a blank browser while the server loads. Both launches require at least 2,560 MiB available. The client waits for a ready signal before opening a page or logging in. A timeout or stop cancels the attempt. The publisher still waits for server startup.
- On a RAM reserve stop the supervisor asks the player to stop immediately and can give a small session time for a normal logout. It checks every second and requests emergency logout if available RAM falls below 1,664 MiB or other pressure appears. Below 1,536 MiB the severe shutdown deadline and archive deferral still apply. A normal logout leaves the cooldown and any manual hold in place.
- The optional group normally needs 3,072 MiB. Small aggregate reviews can opt in with `WB_COMPACT_REVIEW=1` and require 2,432 MiB while the builds group uses at most 1,536 MiB and the reviewer group at most 128 MiB. Both groups must have zero swap use for that allowance. The normal checks for cooldown, caps, free swap and disk space still apply.
- Before a build, browser or full gate, pause only a campaign you intend to resume. Wait for the save, confirm `heavyBusy` is false, verify the cap, then prefix each heavy command with `~/.local/bin/capped-build`. Before Rust builds stop `rust-analyzer` with `pgrep -x rust-analyzer | xargs -r kill`. Never build or test the entire Rust workspace here.
- The user guard calls `/usr/local/bin/capped-build` and verifies membership in `/sys/fs/cgroup/dev/builds`, a 3.5 GiB limit and group OOM handling. A missing guard is a stop condition. The lightweight reviewer group needs `/usr/local/bin/capped-wireagent`. Keep Tailscale, the watchdog and earlyoom healthy. Never move heavy work to the reviewer group.
- After the gate, resume only if you paused an active campaign and the reserve is healthy. Honor existing holds and cooldowns. The launcher runs the client inside a private namespace with a writable journal and forwards only the loopback services it needs.
- The protocol player favours smaller temporary allocations in Node while shuttling journal snapshots. The local relay gives its child two allocator arenas and asks Node to favour size with a two MiB semi-space. This can increase collection time. The optional video feed uses its ordinary launch settings.
- The optional single-player lab asks the .NET 10 game server to use [workstation garbage collection](https://learn.microsoft.com/en-us/dotnet/standard/garbage-collection/workstation-server-gc), release unused segments and favour a smaller heap. These [garbage collection settings](https://learn.microsoft.com/en-us/dotnet/core/runtime-config/garbage-collector#conserve-memory) can increase collection frequency or pause times. The server uses conservation level 9 and two [native allocator arenas](https://sourceware.org/glibc/manual/latest/html_node/Memory-Allocation-Tunables.html). These settings apply only to the server process.
- On the optional lab, the supervisor waits for logout and closes the client and bridge. It then signals the lab over a private socket. The lab shuts down the game server before the player journal is copied, checked and compressed. This frees the server's memory while the journal grows. The one-byte signal contains no player data. A lost channel falls back to the ordinary guarded backup. The lab still needs its database running for the separate world snapshot.
- **Private backups contain the game login.** Protect the journal, profile history, login, logs and backup volumes as credentials. The [optional lab](lab/) needs a separately provisioned host and private database helper. Its snapshots also contain sensitive configuration. The [publisher](stream/) needs separate software and a separate private stream key. Neither is installed by `stage.py`.

If a USB drive disconnects, Linux can keep the old mount listed even after the device reappears. The optional lab checks for a matching client release before opening the host database. Both backup writers check each volume separately, including creation of a temporary file in its save directory. A volume that fails this check is skipped and the remaining valid volumes can still receive a verified copy. With no writable external volume the backup fails explicitly. The local journal remains in its existing location.

When play is idle, `wb-bot status` reports `Waiting for matching client assets` if none of the selected manifests is readable and matches the profile. An explicit `assets` directory takes precedence over the two default copies. During a session a failed file lookup on one verified copy can fall through to the other. The check covers the manifest and does not guarantee that every shard is present.

On recovery, check each mount against its configured UUID and confirm that the selected release is readable. Use `wb-bot verify` to check the campaign journal and confirm a new verified save on each healthy drive. The launcher leaves disk repair and mount administration to the operator.

## Test and publish safely

From the repository root, with the app's Node dependencies installed, run the following offline tests serially. Use the Dell guard above when applicable.

~~~bash
python3 -B -m unittest discover -s tools/rynth-player/tests -p 'test_*.py'
node --test tools/rynth-player/tests/pi_budget.test.mjs
(cd external/holtburger/apps/holtburger-web && node --test tests/rynth_player.test.mjs)
~~~

Review the exact staged paths. `python3 -B tools/rynth-player/check_publication.py` checks staged Git objects. After committing, `python3 -B tools/rynth-player/check_publication.py --range origin/master..HEAD` checks **every** outgoing version and commit message, including files deleted by a later change. Stop on any blocked or incomplete check. The scanner intentionally refuses binary files, links and oversized input in this workflow. It can miss unfamiliar credential formats. Keep secrets out of staging entirely and review the changes privately.
