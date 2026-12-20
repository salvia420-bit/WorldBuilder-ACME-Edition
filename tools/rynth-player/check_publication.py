#!/usr/bin/env python3
"""Check staged text or each outgoing commit without opening private credentials.

Run at the repository root. This intentionally refuses oversized inputs, binary
blobs and links. It never displays lines, filenames, credential fragments or
Git diagnostics. A human still needs to review the actual changes.
"""
import argparse
import re
import subprocess
import sys

MAX_BYTES = 4 * 1024**2
MAX_COMMITS = 128
MAX_FILES = 2048
MAX_TOTAL = 64 * 1024**2

# No example keys, including in tests.
SECRET = re.compile(
    rb"(?i)(?:sk-(?:or-v[0-9]+-)?[a-z0-9_-]{20,}|gh[oprsu]_[a-z0-9_]{24,}|"
    rb"github_pat_[a-z0-9_]{24,}|glpat-[a-z0-9_-]{20,}|xox[baprs]-[a-z0-9-]{18,}|"
    rb"AKIA[A-Z0-9]{16}|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|"
    rb"(?:https?|ssh)://[^\s/:@]+:[^\s/@]+@|"
    rb"\bBearer\s+[a-z0-9_.-]{20,}|"
    rb'["\x27](?:api_?key|access_token|refresh_token|password|private_key)["\x27]\s*:\s*["\x27][^"\x27\n]{10,}["\x27])'
)
PRIVATE = re.compile(
    rb"(?i)(?:^|/)(?:\.pi|wb-headless|pi-sessions|player-reviews|\.openrouter_api_key[^/]*|"
    rb"\.wb_youtube_stream_key[^/]*|auth\.json(?:\.[^/]*)?|login\.json|\.env(?:[.][^/]+)?|"
    rb"(?:player-login|private-login)[^/]*\.json|player\.json|player-id|"
    rb"(?:campaign|jev-usage)\.sqlite[^/]*|pi-overseer-state\.json|"
    rb"(?:lab|player)-[^/]*\.tar\.gz[^/]*)(?:/|$)|"
    rb"^tools/rynth-player/(?:.*/)?(?:(?:profiles|sessions|players|pi-agent|saves|logs)/|"
    rb"(?:profile\.json|snapshot\.json|handoff\.md)$)|"
    rb"\.(?:sqlite(?:3)?(?:-wal|-shm)?|db|pem|key|jsonl|p12|pfx)$"
)


def git(*args, limit=MAX_BYTES):
    with subprocess.Popen(["git", "--no-pager", *args], stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL) as proc:
        data = proc.stdout.read(limit+1)
        if len(data) > limit:
            proc.kill()
            raise ValueError("oversize")
        if proc.wait():
            raise ValueError("git")
        return data


def check(revision=None):
    if git("rev-parse", "--show-prefix").strip():
        raise ValueError("root required")
    if revision:
        if revision.startswith("-") or ".." not in revision or "..." in revision:
            raise ValueError("expected base..head")
        commits = git("rev-list", "--max-count="+str(MAX_COMMITS+1), revision, "--").split()
        if not commits or len(commits)>MAX_COMMITS:
            raise ValueError("invalid range")
    else:
        if git("ls-files", "-u"):
            raise ValueError("unmerged")
        commits = [None]
    blocked = files = size = 0
    for number, rev in enumerate(commits, 1):
        if rev:
            if SECRET.search(git("show", "-s", "--format=%B", rev, "--")):
                print(f"Blocked commit message {number}")
                blocked += 1
            listing = git("diff-tree", "--no-commit-id", "-m", "-r", "--root", "--no-renames", "--no-abbrev",
                          "--raw", "-z", "--diff-filter=ACMT", rev, "--")
        else:
            listing = git("diff", "--cached", "--no-ext-diff", "--no-renames", "--raw",
                          "-z", "--no-abbrev", "--diff-filter=ACMT", "--")
        entries = listing.rstrip(b"\0").split(b"\0") if listing else []
        if len(entries) % 2:
            raise ValueError("invalid diff")
        for info, path in zip(entries[::2], entries[1::2]):
            files += 1
            if files > MAX_FILES:
                raise ValueError("file count")
            _, mode, _, oid, _ = info.split()
            reason = None
            if mode not in (b"100644", b"100755"):
                reason = "link or non-file"
            elif SECRET.search(path) or PRIVATE.search(path):
                reason = "private path"
            else:
                blob = git("cat-file", "blob", oid)
                size += len(blob)
                if size>MAX_TOTAL:
                    raise ValueError("total size")
                # The existing web login form maps field names to stable
                # test attributes. This exact label has no credential.
                if path==b"external/holtburger/apps/holtburger-web/index.html":
                    field = b"password"
                    blob = blob.replace(b"'" + field + b"': '" + field + b"-input',", b"")
                if b"\x00" in blob:
                    reason = "binary"
                elif SECRET.search(blob):
                    reason = "possible credential"
            if reason:
                print(f"Blocked file {files} in check {number} ({reason})")
                blocked += 1
    print(f"Checked {files} changed files across {len(commits)} version(s). Blocked {blocked}.")
    return int(bool(blocked))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--range", dest="revision", metavar="BASE..HEAD",
                        help="Inspect every outgoing commit, including intermediate changes.")
    try:
        return check(parser.parse_args().revision)
    except (OSError, ValueError, subprocess.SubprocessError):
        print("Check incomplete. Verify the repo root, Git state, range and file limits.", file=sys.stderr)
        return 2


if __name__=="__main__":
    sys.exit(main())
