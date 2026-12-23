"""#490 / ANet #6459, run as the unprivileged test745 user in its disposable Linux container."""
import json
import os
from pathlib import Path
import select
import signal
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

# Double-fork via a transient intermediate subshell/helper (matching real
# Claude Bash tool `bash -c "setsid ... &"`): the intermediate process exits
# immediately so `detached` is ALREADY reparented to ppid=1 while fake Claude
# is still running.
leaf_code = "import signal;signal.pause()"
detached_code = (
    "import signal,subprocess,sys;"
    "p=subprocess.Popen([sys.executable,'-c',sys.argv[1],sys.argv[2]]);"
    "print(p.pid,flush=True);"
    "signal.pause()"
)
launcher_code = (
    "import os,subprocess,sys;"
    "d=subprocess.Popen([sys.executable,'-c',sys.argv[1],sys.argv[2],sys.argv[3]],"
    "start_new_session=True,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL);"
    "leaf=int(d.stdout.readline());"
    "assert os.getsid(leaf)==os.getsid(d.pid)==os.getpgid(d.pid)==d.pid;"
    "print(d.pid,leaf,flush=True)"
)
helper = subprocess.Popen(
    [sys.executable, "-c", launcher_code, detached_code, leaf_code, marker],
    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
)
detached_pid, leaf_pid = map(int, helper.stdout.readline().split())
helper.wait(timeout=5)
pids = dict(parent=os.getpid(), detached=detached_pid, leaf=leaf_pid)
if not probe:
    child = subprocess.Popen([sys.executable, "-c", leaf_code, marker])
    assert os.getpgid(child.pid) == os.getpgrp()
    pids["child"] = child.pid
for pid in pids.values():
    os.kill(pid, 0)
name = "probe" if probe else "launch"
Path(name + ".tmp").write_text(json.dumps(pids))
Path(name + ".tmp").rename(name)
if probe:
    sys.exit(0)
if os.environ["CASE"].startswith("tmux"):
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
                live[int(stat.parent.name)] = (int(fields[1]), int(fields[2]), cmdline)
        except (ValueError, OSError):
            continue
    return live


def wait_for_ppid_one(pid, timeout=5.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        info = processes().get(pid)
        if info and info[0] == 1:
            return info
        select.select([], [], [], 0.05)
    return processes().get(pid)


def check(root, name, rc):
    alias = "localp490" + name.replace("-", "")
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
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=25)

    # Same uid, same executable, same detached sleep command, different launch.
    other = subprocess.Popen(
        [sys.executable, "-c", "import signal;signal.pause()", marker + "-other"],
        cwd=root, env=dict(env, ANET_CLAUDE_LAUNCH_ID=str(uuid.uuid4())), start_new_session=True,
    )
    try:
        if name.startswith("tmux"):
            start = run("anet", "node", "start", alias, "--tmux")
            assert start.returncode == 0, ("start", start.returncode, start.stdout)
            deadline = time.monotonic() + 8
            while not (root / "launch").exists() and time.monotonic() < deadline:
                select.select([], [], [], 0.05)
            assert (root / "launch").exists(), "tmux never entered fake Claude"
            assert run("tmux", "has-session").returncode == 0, "no live tmux session"
            pre_main = json.loads((root / "launch").read_text())
            pre_detached = wait_for_ppid_one(pre_main["detached"])
            assert pre_detached is not None and pre_detached[0] == 1, (
                name, "expected ppid=1 double-fork before stop", pre_main["detached"], pre_detached,
            )
            owner_path = node / ".lifecycle-owner.json"
            owner = json.loads(owner_path.read_text())
            assert isinstance(owner.get("claudeLaunch"), dict) and owner["claudeLaunch"].get("launchId"), (
                name, "missing persisted claudeLaunch in .lifecycle-owner.json", owner,
            )
            if name == "tmux-sigkill-wrapper":
                # Adversarial Layer 2 check: kill inner wrapper with SIGKILL so
                # its SIGHUP/SIGTERM handler cannot run; outer `anet node stop`
                # must still reap the ppid=1 double-fork subtree via persisted
                # .lifecycle-owner.json claudeLaunch ownership.
                wrapper_pid = owner["wrapperPid"]
                os.kill(wrapper_pid, signal.SIGKILL)
                kill_deadline = time.monotonic() + 5
                while wrapper_pid in processes() and time.monotonic() < kill_deadline:
                    select.select([], [], [], 0.05)
                assert wrapper_pid not in processes(), "wrapper did not die after SIGKILL"
                mid = processes()
                assert pre_main["detached"] in mid and mid[pre_main["detached"]][0] == 1, (
                    "detached should still be alive (ppid=1) before outer stop",
                )
                assert pre_main["leaf"] in mid, "leaf should still be alive before outer stop"
            result = run("anet", "node", "stop", alias)
        else:
            result = run("script", "-qec", "anet node start " + alias, "/dev/null")
        assert result.returncode == rc, (name, result.returncode, result.stdout)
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
            "pgid": [p for p, (_, pgid, _) in live.items() if pgid in groups],
            "argv": [p for p, (_, _, argv) in live.items() if marker.encode() in argv],
            "tmux": run("tmux", "has-session").returncode == 0,
        }
        print("Claude", name, "rc", rc, "observed", len(refs), survivors, flush=True)
        assert not any(survivors.values()), (name, survivors)
        if name.startswith("tmux"):
            stopped_owner = json.loads((node / ".lifecycle-owner.json").read_text())
            assert stopped_owner.get("state") == "stopped" and "claudeLaunch" not in stopped_owner, stopped_owner
        assert other.poll() is None, "unrelated process was signalled"
    finally:
        if other.poll() is None:
            other.kill()
        other.wait(timeout=2)


if __name__ == "__main__":
    if not __debug__ or os.getuid() == 0 or os.getenv("TEST745_CLAUDE_FIXTURE") != "1":
        raise SystemExit("requires the unprivileged test745 container")
    for path_name, exit_code in [
        ("clean", 0),
        ("error", 7),
        ("tmux", 0),
        ("tmux-sigkill-wrapper", 0),
    ]:
        with tempfile.TemporaryDirectory() as tmp:
            check(Path(tmp), path_name, exit_code)
