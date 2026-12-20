"""Correct inherited OOM protection for this account's development tools only."""
import os
from pathlib import Path

PROC = Path('/proc')
TOOLS = {'node', 'nodejs', 'python', 'python3', 'dotnet', 'mariadbd', 'chrome',
         'chromium', 'chrome-headless', 'headless_shell', 'rustc', 'cargo',
         'rust-analyzer', 'wasm-pack', 'wasm-opt', 'bun', 'deno', 'ffmpeg',
         'npm', 'make', 'g++', 'cc1plus', 'java', 'tesseract', 'pdftoppm'}


def processes():
    tasks = {}
    for path in PROC.iterdir():
        if not path.name.isdigit():
            continue
        try:
            if path.stat().st_uid != os.getuid():
                continue
            fields = (path / 'stat').read_text().rsplit(') ', 1)[1].split()
            tasks[path.name] = ((path / 'comm').read_text().strip(), fields[1], fields[19])
        except (OSError, ValueError, IndexError):
            continue
    return tasks


def target(pid, tasks, group):
    name, parent, _ = tasks[pid]
    if name == 'codex':
        # Remote shells can pass on -1000 immunity. Match the other agents.
        return -900
    if name not in TOOLS:
        return None
    if group == '0::/dev/wireagent':
        return 500
    if group == '0::/dev/builds':
        return 300
    for _ in range(64):
        if parent not in tasks:
            break
        ancestor, parent, _ = tasks[parent]
        if ancestor == 'codex':
            return 300
    return None


def scan(apply=False):
    changed = errors = 0
    tasks = processes()
    for pid, (name, _, start) in tasks.items():
        if pid == str(os.getpid()) or (name not in TOOLS and name != 'codex'):
            continue
        path = PROC / pid
        try:
            score = target(pid, tasks, (path / 'cgroup').read_text().strip())
            if score is None:
                continue
            with (path / 'oom_score_adj').open('r+' if apply else 'r') as f:
                if int(f.read()) >= score:
                    continue
                # Hold the open proc file and verify the sampled process still owns the PID.
                if (path / 'stat').read_text().rsplit(') ', 1)[1].split()[19] != start:
                    continue
                if apply:
                    f.seek(0)
                    f.write(str(score))
                changed += 1
        except (FileNotFoundError, ProcessLookupError):
            continue
        except (OSError, ValueError, IndexError):
            errors += 1
    return dict(adjusted=changed, errors=errors) if apply else dict(needsAdjustment=changed, errors=errors)


if __name__ == '__main__':
    import sys
    print(scan(apply=sys.argv[1:] == ['--apply']))
