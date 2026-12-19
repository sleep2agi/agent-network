"""#490, run as the unprivileged test745 user in its disposable Linux container."""
import json
import os
from pathlib import Path
import select
import subprocess
import sys
import tempfile
import time
import uuid

CLI = Path(__file__).resolve().parents[2] / "agent-network/bin/cli.ts"
FAKE_CLAUDE = r'''#!/usr/bin/python3
import json
import os
from pathlib import Path
import signal
import subprocess
import sys

probe = "--help" in sys.argv
if not probe and "-n" not in sys.argv:
    print("2.1.4 (Claude Code)")
    sys.exit(0)
marker = os.environ["MATCH"]
parent = "import signal,subprocess,sys; p=subprocess.Popen([sys.executable, '-c', 'import signal;signal.pause()',sys.argv[1]]);print(p.pid,flush=True);signal.pause()"
detached = subprocess.Popen(
    [sys.executable, "-c", parent, marker], start_new_session=True,
    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
)
leaf = int(detached.stdout.readline())
assert os.getsid(leaf) == os.getsid(detached.pid) == os.getpgid(detached.pid) == detached.pid
pids = dict(parent=os.getpid(), detached=detached.pid, leaf=leaf)
if not probe:
    child = subprocess.Popen([sys.executable, "-c", "import signal;signal.pause()", marker])
    assert os.getpgid(child.pid) == os.getpgrp()
    pids["child"] = child.pid
for pid in pids.values():
    os.kill(pid, 0)
name = "probe" if probe else "launch"
Path(name + ".tmp").write_text(json.dumps(pids))
Path(name + ".tmp").rename(name)
if probe:
    sys.exit(0)
if os.environ["CASE"] == "tmux":
    signal.pause()
sys.exit(int(os.environ["RESULT"]))
'''


def processes():
    live = {}
    for stat in Path("/proc").glob("[0-9]*/stat"):
        try:
            fields = stat.read_text().rsplit(") ", 1)[1].split()
            if fields[0] != "Z":
                cmdline = (stat.parent / "cmdline").read_bytes().split(b"\0")
                live[int(stat.parent.name)] = (int(fields[2]), cmdline)
        except (ValueError, OSError):
            continue
    return live


def check(root, name, rc):
    alias = "localp490" + name
    marker = uuid.uuid4().hex
    node = root / ".anet/nodes" / alias
    node.mkdir(parents=True)
    (node / "config.json").write_text(json.dumps(dict(
        alias=alias, node_id=alias, hub="http://127.0.0.1:9",
        token="ntok_" + "x" * 24, runtime="claude-code-cli", channels=[], flags={},
    )))
    bin_dir = root / "bin"
    bin_dir.mkdir()
    for cmd, body in {"claude": FAKE_CLAUDE, "anet": '#!/bin/sh\nexec bun "$FIXTURE_CLI" "$@"\n'}.items():
        path = bin_dir / cmd
        path.write_text(body)
        path.chmod(0o755)
    env = dict(HOME=str(root), PATH=str(bin_dir) + ":" + os.environ["PATH"],
               TERM="xterm-256color", LANG="C.UTF-8", MATCH=marker, CASE=name,
               RESULT=str(rc), TMUX_TMPDIR=str(root), FIXTURE_CLI=str(CLI))

    def run(*args):
        return subprocess.run(args, cwd=root, env=env, stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=23)

    # Same uid, same executable, same detached sleep command, different launch.
    other = subprocess.Popen(
        [sys.executable, "-c", "import signal;signal.pause()", marker + "-other"],
        cwd=root, env=dict(env, ANET_CLAUDE_LAUNCH_ID=str(uuid.uuid4())), start_new_session=True,
    )
    try:
        if name == "tmux":
            start = run("anet", "node", "start", alias, "--tmux")
            assert start.returncode == 0, ("start", start.returncode)
            deadline = time.monotonic() + 6
            while not (root / "launch").exists() and time.monotonic() < deadline:
                select.select([], [], [], .05)
            assert (root / "launch").exists(), "tmux never entered fake Claude"
            assert run("tmux", "has-session").returncode == 0, "no live tmux session"
            result = run("anet", "node", "stop", alias)
        else:
            result = run("script", "-qec", "anet node start " + alias, "/dev/null")
        assert result.returncode == rc, (name, result.returncode)
        # Fail closed if a broken CLI, an early version check or a missing
        # import prevented the creation of either detached process tree.
        main = json.loads((root / "launch").read_text())
        probe = json.loads((root / "probe").read_text())
        assert set(main) == {"parent", "child", "detached", "leaf"}
        assert set(probe) == {"parent", "detached", "leaf"}
        refs = set(main.values()) | set(probe.values())
        assert len(refs) == 7 and min(refs) > 1
        live = processes()
        groups = {main["detached"], probe["detached"]}
        survivors = {
            "pid": sorted(refs.intersection(live)),
            "pgid": [p for p, (pgid, _) in live.items() if pgid in groups],
            "argv": [p for p, (_, argv) in live.items() if marker.encode() in argv],
            "tmux": run("tmux", "has-session").returncode == 0,
        }
        print("Claude", name, "rc", rc, "observed", len(refs), survivors, flush=True)
        assert not any(survivors.values()), name
        assert other.poll() is None, "unrelated process was signalled"
    finally:
        if other.poll() is None:
            other.kill()
        other.wait(timeout=2)


if __name__ == "__main__":
    if not __debug__ or os.getuid() == 0 or os.getenv("TEST745_CLAUDE_FIXTURE") != "1":
        raise SystemExit("requires the unprivileged test745 container")
    for path_name, exit_code in [("clean", 0), ("error", 7), ("tmux", 0)]:
        with tempfile.TemporaryDirectory() as tmp:
            check(Path(tmp), path_name, exit_code)
