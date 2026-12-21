#!/usr/bin/env python3
"""Prepare a private, paused Linux player installation from an explicit allowlist.

No options lists the plan. --stage creates a new home-shaped directory.
--install is for a fresh user installation at the documented Dell paths.
Neither mode reads keys, downloads software, starts play or schedules anything.
"""
import argparse
from contextlib import closing
import os
from pathlib import Path
import shutil
import sqlite3
import sys

SOURCE = Path(__file__).resolve().parent
REPO = SOURCE.parents[1]
STATE = Path(".local/state/wb-headless")
BIN = Path(".local/bin")
RUNTIME = (
    "backup_volumes.py", "memory_guard.py", "player_backup.py", "player_runtime.py", "relay.py",
    "select_player.py", "supervise.py", "wb-bot", "web.py", "workload_priority.py",
)
REVIEW = {
    "runtime/reviewer.py": "reviewer.py",
    "pi/brief.md": "pi-agent/AGENTS.md",
    "pi/rynth-budget.js": "pi-agent/rynth-budget.js",
    "pi/SKILL.md": "pi-agent/skills/rynth-overseer/SKILL.md",
    "pi/snapshot.py": "pi-agent/skills/rynth-overseer/scripts/snapshot.py",
}


def files(reviewers):
    for name in RUNTIME:
        yield SOURCE / "runtime" / name, STATE / name, (0o700 if name == "wb-bot" else 0o600)
    for name in ("capped-build", "wb-memory"):
        yield SOURCE / "launchers" / name, BIN / name, 0o700
    if reviewers:
        for src, rel in REVIEW.items():
            yield SOURCE / src, STATE / rel, 0o600
        for name in ("wb-bot-jev", "wb-pi-tick"):
            yield SOURCE / "launchers" / name, BIN / name, 0o700


def validate_sources(entries):
    for src, _, _ in entries:
        if (not src.is_file() or src.resolve() != src or
                not src.is_relative_to(SOURCE) or src.stat().st_size > 512*1024):
            raise ValueError("Missing or unexpected source")
        if src.suffix == ".py" or src.name in ("wb-bot-jev", "wb-pi-tick"):
            compile(src.read_bytes(), src.name, "exec")


def private_ledger(state):
    # A fresh empty ledger only. An existing or damaged ledger must never
    # be silently replaced, even if the operator changes campaigns.
    path = state / "players/jev-usage.sqlite"
    path.touch(mode=0o600, exist_ok=False)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("CREATE TABLE spend(digest TEXT PRIMARY KEY, time INTEGER, usd TEXT, result TEXT)")
        db.execute("CREATE TABLE pace(id INTEGER PRIMARY KEY, ready REAL, pending TEXT)")
        db.execute("INSERT INTO pace VALUES(1,0,NULL)")


def prepare(home, reviewers=False, *, install=False):
    entries = list(files(reviewers))
    validate_sources(entries)
    home = home.absolute()
    if home.resolve().is_relative_to(REPO):
        raise ValueError("Choose a destination outside this checkout")
    if not install:
        # An existing directory is never a staging target.
        home.mkdir(mode=0o700)
    elif home != Path.home() or not home.is_dir() or home.is_symlink():
        raise ValueError("Expected an existing home directory")
    state, binary = home / STATE, home / BIN
    for directory in (home / ".local", state.parent, binary):
        if directory.is_symlink():
            raise ValueError("Linked install directory")
    targets = [state, binary / "wb-bot", *(home / path for _, path, _ in entries if path.parent == BIN)]
    if any(path.exists() or path.is_symlink() for path in targets):
        raise FileExistsError("Existing installation")
    state.mkdir(parents=True, mode=0o700)
    (state / "paused").touch(mode=0o600, exist_ok=False)
    for name in ("logs", "players", "node/bin"):
        (state / name).mkdir(mode=0o700, parents=True)
    if reviewers:
        for name in ("pi-sessions", "player-reviews"):
            (state / name).mkdir(mode=0o700)
        private_ledger(state)
    for src, rel, mode in entries:
        dest = home / rel
        dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with src.open("rb") as inp, dest.open("xb") as out:
            shutil.copyfileobj(inp, out)
            os.fchmod(out.fileno(), mode)
    (binary / "wb-bot").symlink_to("../state/wb-headless/wb-bot")


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    dest = parser.add_mutually_exclusive_group()
    dest.add_argument("--stage", type=Path, metavar="NEW_DIR", help="Create an offline, home-shaped preview")
    dest.add_argument("--install", action="store_true", help="Install into an unused local state and bin layout")
    parser.add_argument("--with-reviewers", action="store_true", help="Include optional advisory tools, disabled")
    args = parser.parse_args()
    os.umask(0o077)
    try:
        if not (args.install or args.stage):
            entries = list(files(args.with_reviewers))
            validate_sources(entries)
            for _, path, _ in entries:
                print(path)
            print("Plan only. No writes. The launcher symlink and paused marker are created on setup.")
            return 0
        prepare(Path.home() if args.install else args.stage, args.with_reviewers, install=args.install)
        print("Prepared a paused installation. Supply the local dependencies and select a profile before use.")
        return 0
    except FileExistsError:
        print("Destination or launcher already exists. Use --stage with a new directory.", file=sys.stderr)
    except (OSError, ValueError, SyntaxError, sqlite3.Error):
        print("Setup stopped. Check sources, paths and permissions. No services started.", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
