#!/usr/bin/env python3
"""
SOTA Benchmark & Hard Gate Suite (M4-B) for riffet-mux.

Covers 8 quantifiable performance & isolation dimensions (Linux + macOS, stdlib-only):
  1. Binary size & dynamic library dependencies (`ldd` / `otool -L`)
  2. Single idle host OS RSS, macOS `footprint`, open FDs & VT `metrics.memoryUsageBytes`
  3. Idle zero-wakeup discipline across N concurrent idle hosts (`--hosts N`, default 30)
  4. Non-blocking `kill(SIGTERM, graceMs=1000)` responsiveness under concurrent `status` RPCs
  5. `yes` flood throughput + concurrent/self Ctrl+C latency + slow viewer `output_lagged` keep-alive
  6. `surface_frame` Full vs 1-line Delta vs `sinceRevision` Unchanged micro-benchmark (200x each)
  7. 10,000-row scrollback paging (`read_scrollback_range`) & native `search` benchmark
  8. Native binary snapshot roundtrip (`export_snapshot` + `restore_snapshot`)

Flags:
  --hosts N   Concurrent idle hosts for benchmark #3 (default: 30)
  --json      Emit machine-readable JSON report to stdout
  --strict    Enforce hard gate thresholds; exit non-zero if any gate fails
  --bin PATH  Override riffet-mux binary path (default: target/release/riffet-mux)
"""

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import math
import os
import platform
import re
import shutil
import signal
import socket
import statistics
import struct
import subprocess
import sys
import tempfile
import threading
import time

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
CRATE_DIR = os.path.dirname(SCRIPT_DIR)
DEFAULT_BIN = os.path.join(CRATE_DIR, "target", "release", "riffet-mux")

IS_LINUX = sys.platform.startswith("linux")
IS_MACOS = sys.platform == "darwin"

KIND_REQ_JSON = 1
KIND_RES_JSON = 2
KIND_RES_BYTES = 3
KIND_INPUT_BYTES = 4
KIND_EVT_OUTPUT = 5
KIND_EVT_JSON = 6

LINUX_SYSTEM_LIB_PREFIXES = (
    "libc.so",
    "libm.so",
    "libdl.so",
    "librt.so",
    "libpthread.so",
    "libgcc_s.so",
    "libutil.so",
    "libresolv.so",
    "ld-linux",
    "ld-musl",
    "linux-vdso",
    "linux-gate",
)
LINUX_SYSTEM_DIR_PREFIXES = ("/lib/", "/lib64/", "/usr/lib/", "/usr/lib64/")
MACOS_SYSTEM_DIR_PREFIXES = ("/usr/lib/", "/System/Library/")


def percentile(values, pct: float) -> float:
    """Compute linear-interpolated percentile (0..100) on a non-empty list."""
    if not values:
        return 0.0
    s = sorted(values)
    if len(s) == 1:
        return float(s[0])
    k = (len(s) - 1) * (pct / 100.0)
    f = math.floor(k)
    c = math.ceil(k)
    if f == c:
        return float(s[int(k)])
    return float(s[f] + (s[c] - s[f]) * (k - f))


class MuxConn:
    def __init__(self, sock_path: str, timeout: float = 10.0):
        self.s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.s.settimeout(timeout)
        self.s.connect(sock_path)
        self.next_id = 1

    def close(self):
        try:
            self.s.close()
        except OSError:
            pass

    def _recv_exact(self, n: int) -> bytes:
        chunks = []
        rem = n
        while rem > 0:
            c = self.s.recv(rem)
            if not c:
                raise EOFError("socket closed")
            chunks.append(c)
            rem -= len(c)
        return b"".join(chunks)

    def read_frame(self):
        hdr = self._recv_exact(9)
        plen, kind, rid = struct.unpack("<IBI", hdr)
        payload = self._recv_exact(plen) if plen > 0 else b""
        return kind, rid, payload

    def send_frame(self, kind: int, rid: int, payload: bytes):
        self.s.sendall(struct.pack("<IBI", len(payload), kind, rid) + payload)

    def alloc_id(self) -> int:
        rid = self.next_id
        self.next_id += 1
        return rid

    def send_rpc_async(self, obj: dict) -> int:
        rid = self.alloc_id()
        self.send_frame(KIND_REQ_JSON, rid, json.dumps(obj).encode())
        return rid

    def wait_rpc_raw(self, rid: int):
        """Wait for response matching `rid`, returning `(parsed, raw_payload_len)`."""
        while True:
            kind, r, payload = self.read_frame()
            if r == rid:
                if kind == KIND_RES_JSON:
                    return json.loads(payload.decode()), len(payload)
                elif kind == KIND_RES_BYTES:
                    mlen = struct.unpack("<I", payload[:4])[0]
                    meta = json.loads(payload[4 : 4 + mlen].decode())
                    return (meta, payload[4 + mlen :]), len(payload)
                raise RuntimeError(f"unexpected frame kind {kind}")

    def rpc_raw(self, obj: dict):
        rid = self.send_rpc_async(obj)
        return self.wait_rpc_raw(rid)

    def rpc(self, obj: dict):
        res, _plen = self.rpc_raw(obj)
        return res


def spawn_host(bin_path: str, base_dir: str, term_id: str, dead_retention_ms: int = 30000):
    sock_dir = os.path.join(base_dir, "s")
    state_dir = os.path.join(base_dir, "st")
    sock = os.path.join(sock_dir, f"{term_id}.sock")
    p = subprocess.Popen(
        [
            bin_path,
            "serve",
            "--socket",
            sock,
            "--state-dir",
            state_dir,
            "--terminal-id",
            term_id,
            "--dead-retention-ms",
            str(dead_retention_ms),
        ],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    ready = p.stdout.readline().decode(errors="replace").strip()
    if not ready.startswith("READY "):
        err = p.stderr.read().decode(errors="replace")
        try:
            p.kill()
            p.wait(timeout=2.0)
        except Exception:
            pass
        raise RuntimeError(f"host {term_id} failed to start: stdout={ready!r} stderr={err!r}")
    p.stdout.close()
    p.stderr.close()
    pid = int(ready.split()[1])
    return p, pid, sock


def cleanup_host(proc, pid: int, sock: str):
    try:
        c = MuxConn(sock, timeout=2.0)
        c.rpc({"op": "kill", "graceMs": 300})
        c.rpc({"op": "ack_destroy"})
        c.close()
    except Exception:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
    try:
        proc.wait(timeout=3.0)
    except subprocess.TimeoutExpired:
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
        try:
            proc.wait(timeout=2.0)
        except Exception:
            pass


def measure_rss_kb(pids):
    """Measure resident set size in KiB. Uses `/proc/<pid>/status` on Linux, `ps` on macOS."""
    res = {}
    missing = []
    if IS_LINUX:
        for pid in pids:
            try:
                with open(f"/proc/{pid}/status", "r", encoding="utf-8") as f:
                    text = f.read()
                m = re.search(r"^VmRSS:\s+(\d+)\s+kB", text, re.MULTILINE)
                if m:
                    res[pid] = int(m.group(1))
                    continue
            except OSError:
                pass
            missing.append(pid)
    else:
        missing = list(pids)

    if missing:
        try:
            out = subprocess.check_output(
                ["ps", "-o", "pid=,rss=", "-p", ",".join(str(x) for x in missing)],
                text=True,
                stderr=subprocess.DEVNULL,
            )
            for line in out.strip().splitlines():
                parts = line.split()
                if len(parts) == 2:
                    res[int(parts[0])] = int(parts[1])
        except Exception:
            pass
    return res


def macos_footprint_kb(pids):
    """Query macOS `footprint` physical footprint in KiB for one or more PIDs (None on Linux)."""
    if not IS_MACOS or not shutil.which("footprint"):
        return None
    cmd = ["footprint", "-f", "bytes"] + [str(pid) for pid in pids]
    try:
        out = subprocess.check_output(cmd, text=True, stderr=subprocess.DEVNULL)
    except Exception:
        return None
    found = {}
    for m in re.finditer(
        r"\[(\d+)\]:[^\n]*?Footprint:\s*([0-9.]+)\s*(B|KB|MB|GB)", out
    ):
        pid = int(m.group(1))
        val = float(m.group(2))
        unit = m.group(3)
        if unit == "B":
            kb = val / 1024.0
        elif unit == "KB":
            kb = val
        elif unit == "MB":
            kb = val * 1024.0
        else:
            kb = val * 1024.0 * 1024.0
        found[pid] = kb
    return found


def count_open_fds(pids):
    """Count open FDs per PID. Uses `/proc/<pid>/fd` on Linux, `lsof` on macOS."""
    res = {}
    fallback = []
    if IS_LINUX:
        for pid in pids:
            try:
                res[pid] = len(os.listdir(f"/proc/{pid}/fd"))
            except OSError:
                fallback.append(pid)
    else:
        fallback = list(pids)

    if fallback:
        for pid in fallback:
            res[pid] = 0
        try:
            out = subprocess.check_output(
                [
                    "lsof",
                    "-n",
                    "-P",
                    "-a",
                    "-d",
                    "0-1024",
                    "-p",
                    ",".join(str(x) for x in fallback),
                ],
                text=True,
                stderr=subprocess.DEVNULL,
            )
            for line in out.splitlines()[1:]:
                parts = line.split()
                if len(parts) >= 4:
                    pid = int(parts[1])
                    fd_field = parts[3]
                    if pid in res and fd_field and fd_field[0].isdigit():
                        res[pid] += 1
        except Exception:
            pass
    return res


def wait_for_text(conn: MuxConn, needle: str, timeout_s: float = 10.0) -> str:
    deadline = time.monotonic() + timeout_s
    last = ""
    while time.monotonic() < deadline:
        resp = conn.rpc({"op": "read_text", "mode": "plain_trimmed"})
        if resp.get("ok"):
            last = resp.get("text", "")
            if needle in last:
                return last
        time.sleep(0.02)
    raise TimeoutError(f"timed out waiting for {needle!r}; last text tail={last[-200:]!r}")


def base_env() -> dict:
    return {
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "TERM": "xterm-256color",
    }


def which_bin(name: str, fallback: str) -> str:
    return shutil.which(name) or fallback


# ---------------------------------------------------------------------------
# [1] Binary Size & Dynamic Dependencies
# ---------------------------------------------------------------------------
def bench_1_binary_and_deps(bin_path: str) -> dict:
    size_bytes = os.path.getsize(bin_path)
    size_mib = size_bytes / (1024.0 * 1024.0)

    deps = []
    non_system_deps = []
    tool = None
    only_system = False

    if IS_LINUX and shutil.which("ldd"):
        tool = "ldd"
        proc = subprocess.run(
            ["ldd", bin_path],
            capture_output=True,
            text=True,
            check=False,
        )
        combined = (proc.stdout + "\n" + proc.stderr).strip()
        if "not a dynamic executable" in combined or "statically linked" in combined:
            only_system = True
        else:
            only_system = proc.returncode == 0
            for raw in proc.stdout.splitlines():
                line = raw.strip()
                if not line:
                    continue
                if "not found" in line:
                    deps.append(line)
                    non_system_deps.append(line)
                    continue
                if "=>" in line:
                    left, right = [x.strip() for x in line.split("=>", 1)]
                    resolved = right.split()[0] if right.split() else ""
                    soname = os.path.basename(resolved or left)
                    deps.append(resolved or left)
                    is_sys = (
                        any(resolved.startswith(p) for p in LINUX_SYSTEM_DIR_PREFIXES)
                        and any(soname.startswith(p) for p in LINUX_SYSTEM_LIB_PREFIXES)
                    )
                    if not is_sys:
                        non_system_deps.append(resolved or left)
                else:
                    token = line.split()[0]
                    soname = os.path.basename(token)
                    deps.append(token)
                    is_virtual = soname.startswith(("linux-vdso", "linux-gate"))
                    is_loader = (
                        any(token.startswith(p) for p in LINUX_SYSTEM_DIR_PREFIXES)
                        and soname.startswith(("ld-linux", "ld-musl"))
                    )
                    if not (is_virtual or is_loader):
                        non_system_deps.append(token)
            if non_system_deps:
                only_system = False
    elif IS_MACOS and shutil.which("otool"):
        tool = "otool -L"
        proc = subprocess.run(
            ["otool", "-L", bin_path],
            capture_output=True,
            text=True,
            check=False,
        )
        only_system = proc.returncode == 0
        for raw in proc.stdout.splitlines()[1:]:
            line = raw.strip()
            if not line:
                continue
            path = line.split()[0]
            deps.append(path)
            if not any(path.startswith(p) for p in MACOS_SYSTEM_DIR_PREFIXES):
                non_system_deps.append(path)
        if non_system_deps:
            only_system = False

    return {
        "binaryPath": bin_path,
        "sizeBytes": size_bytes,
        "sizeMiB": round(size_mib, 3),
        "depTool": tool,
        "dynamicDeps": deps,
        "nonSystemDeps": non_system_deps,
        "onlySystemLibs": only_system,
    }


# ---------------------------------------------------------------------------
# [2] Single Idle Host Memory, FDs & VT Memory
# ---------------------------------------------------------------------------
def bench_2_single_idle_host(bin_path: str, base_dir: str) -> dict:
    sleep_bin = which_bin("sleep", "/bin/sleep")
    proc, pid, sock = spawn_host(bin_path, base_dir, "idle1")
    try:
        c = MuxConn(sock)
        cr = c.rpc(
            {
                "op": "create",
                "cols": 80,
                "rows": 24,
                "cwd": "/tmp",
                "command": sleep_bin,
                "args": ["120"],
                "env": base_env(),
            }
        )
        assert cr.get("ok"), f"create failed: {cr}"
        c.close()

        time.sleep(0.25)
        rss_kb = measure_rss_kb([pid]).get(pid, 0)
        fp_map = macos_footprint_kb([pid])
        fp_kb = fp_map.get(pid) if fp_map else None
        open_fds = count_open_fds([pid]).get(pid, -1)

        c2 = MuxConn(sock)
        metrics = c2.rpc({"op": "metrics"})
        c2.close()
        assert metrics.get("ok"), f"metrics failed: {metrics}"

        return {
            "pid": pid,
            "cols": 80,
            "rows": 24,
            "rssKiB": rss_kb,
            "rssMiB": round(rss_kb / 1024.0, 3),
            "footprintKiB": round(fp_kb, 1) if fp_kb is not None else None,
            "footprintMiB": round(fp_kb / 1024.0, 3) if fp_kb is not None else None,
            "openFds": open_fds,
            "vtMemoryUsageBytes": int(metrics.get("memoryUsageBytes", 0)),
            "vtMemoryUsageKiB": round(metrics.get("memoryUsageBytes", 0) / 1024.0, 2),
            "vtProcessingError": bool(metrics.get("vtProcessingError", False)),
        }
    finally:
        cleanup_host(proc, pid, sock)


# ---------------------------------------------------------------------------
# [3] Idle Zero-Wakeup Discipline (N concurrent idle hosts)
# ---------------------------------------------------------------------------
def bench_3_idle_zero_wakeup(bin_path: str, base_dir: str, num_hosts: int) -> dict:
    sleep_bin = which_bin("sleep", "/bin/sleep")
    hosts_lock = threading.Lock()
    spawned = []

    def _start_one(idx: int):
        p, pid, sock = spawn_host(bin_path, base_dir, f"z{idx:03d}")
        entry = [p, pid, sock, 0, None]
        with hosts_lock:
            spawned.append(entry)
        c = MuxConn(sock)
        try:
            cr = c.rpc(
                {
                    "op": "create",
                    "cols": 80,
                    "rows": 24,
                    "cwd": "/tmp",
                    "command": sleep_bin,
                    "args": ["120"],
                    "env": base_env(),
                }
            )
            assert cr.get("ok"), f"create host {idx} failed: {cr}"
            m0 = c.rpc({"op": "metrics"})
            entry[3] = int(m0.get("pollWakeups", 0))
            if num_hosts >= 2:
                c.close()
            else:
                # Edge case (--hosts 1): keep 1 passive socket so reading W1 doesn't trigger accept()->note_activity()
                entry[4] = c
        except Exception:
            c.close()
            raise
        return tuple(entry)

    hosts = []
    try:
        workers = min(8, max(1, num_hosts))
        with ThreadPoolExecutor(max_workers=workers) as ex:
            hosts = list(ex.map(_start_one, range(num_hosts)))

        # Wait 6.0s silently to cross the 5s idle backoff threshold
        settle_sec = 6.0
        time.sleep(settle_sec)

        pids = [h[1] for h in hosts]
        rss_map = measure_rss_kb(pids)
        fp_map = macos_footprint_kb(pids)
        fd_map = count_open_fds(pids)

        total_rss_kb = sum(rss_map.values())
        avg_rss_kb = total_rss_kb / len(pids) if pids else 0.0
        total_fp_kb = (
            sum(fp_map.values()) if fp_map and len(fp_map) == len(pids) else None
        )
        fd_vals = list(fd_map.values())
        total_fds = sum(fd_vals)
        avg_fds = total_fds / len(fd_vals) if fd_vals else 0.0

        def _query_wakeups(sock: str) -> int:
            c = MuxConn(sock, timeout=5.0)
            try:
                m = c.rpc({"op": "metrics"})
                return int(m.get("pollWakeups", 0))
            finally:
                c.close()

        window_target_sec = 2.0
        if num_hosts >= 2:
            # Interleaved split-cohort differential probe:
            # Because `accept()` calls `note_activity()`, probing all hosts at t=6s
            # would re-arm the 300ms backoff timer during [6s, 8s]. Probing even
            # hosts at t=6s and untouched odd hosts at t=8s cancels connection-probe
            # overhead identically and measures true zero-connection idle wakeups.
            cohort_a = hosts[0::2]
            cohort_b = hosts[1::2]

            t1 = time.monotonic()
            with ThreadPoolExecutor(max_workers=workers) as ex:
                w1_vals = list(ex.map(lambda h: _query_wakeups(h[2]), cohort_a))
            deltas_a = [max(0, w1 - h[3]) for w1, h in zip(w1_vals, cohort_a)]
            mean_delta_a = statistics.mean(deltas_a)

            time.sleep(window_target_sec)

            t2 = time.monotonic()
            with ThreadPoolExecutor(max_workers=workers) as ex:
                w2_vals = list(ex.map(lambda h: _query_wakeups(h[2]), cohort_b))
            deltas_b = [max(0, w2 - h[3]) for w2, h in zip(w2_vals, cohort_b)]
            mean_delta_b = statistics.mean(deltas_b)

            dt = max(0.001, t2 - t1)
            wakeups_per_sec = max(0.0, (mean_delta_b - mean_delta_a) / dt)
            probe_method = "split_cohort_zero_conn"
        else:
            # Single-host fallback using passive control connection
            conn = hosts[0][4]
            t1 = time.monotonic()
            w1 = int(conn.rpc({"op": "metrics"}).get("pollWakeups", 0))
            time.sleep(window_target_sec)
            t2 = time.monotonic()
            w2 = int(conn.rpc({"op": "metrics"}).get("pollWakeups", 0))
            conn.close()
            dt = max(0.001, t2 - t1)
            # Subtract 1 wakeup for the second `metrics` RPC itself
            net_delta = max(0, (w2 - w1) - 1)
            mean_delta_a = float(w1 - hosts[0][3])
            mean_delta_b = float(w2 - hosts[0][3])
            wakeups_per_sec = net_delta / dt
            probe_method = "single_host_passive_conn"

        return {
            "hostCount": num_hosts,
            "settleSec": settle_sec,
            "windowSec": round(dt, 3),
            "probeMethod": probe_method,
            "cohortADeltaMean": round(mean_delta_a, 3),
            "cohortBDeltaMean": round(mean_delta_b, 3),
            "wakeupsPerSecPerHost": round(wakeups_per_sec, 4),
            "totalRssKiB": total_rss_kb,
            "totalRssMiB": round(total_rss_kb / 1024.0, 3),
            "avgRssKiB": round(avg_rss_kb, 1),
            "avgRssMiB": round(avg_rss_kb / 1024.0, 3),
            "totalFootprintMiB": round(total_fp_kb / 1024.0, 3) if total_fp_kb is not None else None,
            "avgFootprintMiB": round(total_fp_kb / len(pids) / 1024.0, 3) if total_fp_kb is not None else None,
            "totalOpenFds": total_fds,
            "avgOpenFds": round(avg_fds, 2),
            "minOpenFds": min(fd_vals) if fd_vals else -1,
            "maxOpenFds": max(fd_vals) if fd_vals else -1,
        }
    finally:
        for h in spawned:
            if h[4] is not None:
                h[4].close()
        with ThreadPoolExecutor(max_workers=min(8, max(1, len(spawned)))) as ex:
            list(ex.map(lambda h: cleanup_host(h[0], h[1], h[2]), spawned))


# ---------------------------------------------------------------------------
# [4] Non-blocking `kill` Responsiveness
# ---------------------------------------------------------------------------
def bench_4_nonblocking_kill(bin_path: str, base_dir: str) -> dict:
    proc, pid, sock = spawn_host(bin_path, base_dir, "nbkill")
    c_kill = None
    c_probe = None
    try:
        c_kill = MuxConn(sock, timeout=10.0)
        cr = c_kill.rpc(
            {
                "op": "create",
                "cols": 80,
                "rows": 24,
                "cwd": "/tmp",
                "command": "/bin/sh",
                "args": ["-c", "trap '' TERM; echo TRAP_READY; sleep 30"],
                "env": base_env(),
            }
        )
        assert cr.get("ok"), f"create failed: {cr}"
        wait_for_text(c_kill, "TRAP_READY", timeout_s=5.0)
        time.sleep(0.05)

        c_probe = MuxConn(sock, timeout=5.0)
        # Warm up connection B so accept() is not mixed into status latency
        warm = c_probe.rpc({"op": "status"})
        assert warm.get("ok"), f"warmup status failed: {warm}"

        # Connection A sends kill(SIGTERM, graceMs=1000) without blocking the event loop
        t_kill0 = time.perf_counter()
        kill_rid = c_kill.send_rpc_async(
            {"op": "kill", "signal": "SIGTERM", "graceMs": 1000}
        )
        # Give host a brief moment to enter KillStage::Grace
        time.sleep(0.03)

        # Immediately send 10 consecutive status RPCs on Connection B
        latencies_ms = []
        for _ in range(10):
            t0 = time.perf_counter()
            st = c_probe.rpc({"op": "status"})
            dt_ms = (time.perf_counter() - t0) * 1000.0
            assert st.get("ok"), f"status RPC failed during kill: {st}"
            latencies_ms.append(dt_ms)

        # Wait for Connection A's kill reply (should complete after ~1000ms grace -> SIGKILL)
        kill_resp, _ = c_kill.wait_rpc_raw(kill_rid)
        kill_elapsed_ms = (time.perf_counter() - t_kill0) * 1000.0

        return {
            "graceMs": 1000,
            "probeCount": len(latencies_ms),
            "statusP50Ms": round(percentile(latencies_ms, 50), 3),
            "statusP95Ms": round(percentile(latencies_ms, 95), 3),
            "statusMaxMs": round(max(latencies_ms), 3),
            "samplesMs": [round(x, 3) for x in latencies_ms],
            "killOk": bool(kill_resp.get("ok", False)),
            "paneDead": bool(kill_resp.get("paneDead", False)),
            "killElapsedMs": round(kill_elapsed_ms, 2),
        }
    finally:
        if c_probe:
            c_probe.close()
        if c_kill:
            c_kill.close()
        cleanup_host(proc, pid, sock)


# ---------------------------------------------------------------------------
# [5] `yes` Flood + Dual-Lane Backpressure Isolation
# ---------------------------------------------------------------------------
def bench_5_yes_flood_and_backpressure(bin_path: str, base_dir: str) -> dict:
    yes_bin = which_bin("yes", "/usr/bin/yes")
    sleep_bin = which_bin("sleep", "/bin/sleep")

    # Part 5a: `yes` flood throughput + concurrent terminal Ctrl+C + self Ctrl+C
    p_flood, pid_flood, sock_flood = spawn_host(bin_path, base_dir, "flood")
    c_flood = None
    c_ctrl = None
    stop_drain = threading.Event()
    flood_exited = threading.Event()
    flood_bytes = [0]
    drain_thread = None

    try:
        c_flood = MuxConn(sock_flood, timeout=5.0)
        cr = c_flood.rpc(
            {
                "op": "create",
                "cols": 80,
                "rows": 24,
                "cwd": "/tmp",
                "command": yes_bin,
                "args": ["riffet-flood-line-0123456789abcdef"],
                "env": base_env(),
            }
        )
        assert cr.get("ok"), f"flood create failed: {cr}"
        c_flood.rpc({"op": "subscribe", "wantSeed": False})

        def drain_flood():
            c_flood.s.settimeout(0.2)
            while not stop_drain.is_set():
                try:
                    kind, _rid, payload = c_flood.read_frame()
                    if kind == KIND_EVT_OUTPUT:
                        flood_bytes[0] += max(0, len(payload) - 24)
                    elif kind == KIND_EVT_JSON:
                        ev = json.loads(payload.decode())
                        if ev.get("event") == "exit":
                            flood_exited.set()
                            break
                except socket.timeout:
                    continue
                except Exception:
                    break

        drain_thread = threading.Thread(target=drain_flood, daemon=True)
        drain_thread.start()

        # Steady-state throughput measurement
        time.sleep(0.35)
        b0 = flood_bytes[0]
        t0_tp = time.perf_counter()
        time.sleep(0.30)
        dt_tp = max(0.001, time.perf_counter() - t0_tp)
        flood_mib_s = (flood_bytes[0] - b0) / (1024.0 * 1024.0) / dt_tp

        # Concurrent other-terminal Ctrl+C latency (5 trials)
        other_latencies_ms = []
        for trial in range(5):
            p_b, pid_b, sock_b = spawn_host(bin_path, base_dir, f"oth{trial}")
            c_b = None
            try:
                c_b = MuxConn(sock_b, timeout=5.0)
                c_b.rpc(
                    {
                        "op": "create",
                        "cols": 80,
                        "rows": 24,
                        "cwd": "/tmp",
                        "command": "/bin/sh",
                        "args": ["-c", f"echo READY_B; exec {sleep_bin} 60"],
                        "env": base_env(),
                    }
                )
                c_b.rpc({"op": "subscribe", "wantSeed": True})
                buf = b""
                while b"READY_B" not in buf:
                    kind, _rid, payload = c_b.read_frame()
                    if kind == KIND_EVT_OUTPUT:
                        buf += payload[24:]
                time.sleep(0.03)

                t0 = time.perf_counter()
                c_b.send_frame(KIND_INPUT_BYTES, 0, b"\x03")
                while True:
                    kind, _rid, payload = c_b.read_frame()
                    if kind == KIND_EVT_JSON:
                        ev = json.loads(payload.decode())
                        if ev.get("event") == "exit":
                            other_latencies_ms.append((time.perf_counter() - t0) * 1000.0)
                            break
            finally:
                if c_b:
                    c_b.close()
                cleanup_host(p_b, pid_b, sock_b)

        # Flooded-terminal self Ctrl+C latency via second control connection
        c_ctrl = MuxConn(sock_flood, timeout=5.0)
        t0 = time.perf_counter()
        c_ctrl.send_frame(KIND_INPUT_BYTES, 0, b"\x03")
        exited = flood_exited.wait(timeout=3.0)
        assert exited, "flooded `yes` did not exit on Ctrl+C within 3s"
        same_host_ctrl_c_ms = (time.perf_counter() - t0) * 1000.0
    finally:
        stop_drain.set()
        if drain_thread:
            drain_thread.join(timeout=1.0)
        if c_ctrl:
            c_ctrl.close()
        if c_flood:
            c_flood.close()
        cleanup_host(p_flood, pid_flood, sock_flood)

    # Part 5b: Slow viewer backpressure isolation (`output_lagged` + same-socket `status`)
    p_slow, pid_slow, sock_slow = spawn_host(bin_path, base_dir, "slowv")
    c_slow = None
    c_mon = None
    try:
        c_mon = MuxConn(sock_slow, timeout=5.0)
        cr = c_mon.rpc(
            {
                "op": "create",
                "cols": 80,
                "rows": 24,
                "cwd": "/tmp",
                "command": yes_bin,
                "args": ["slow-viewer-backpressure-0123456789abcdef0123456789abcdef"],
                "env": base_env(),
            }
        )
        assert cr.get("ok"), f"slow-viewer host create failed: {cr}"

        # Subscribe on c_slow and intentionally DO NOT READ until output_lagged fires
        c_slow = MuxConn(sock_slow, timeout=5.0)
        sub_meta, _seed = c_slow.rpc({"op": "subscribe", "wantSeed": False})
        assert sub_meta.get("ok"), f"slow subscribe failed: {sub_meta}"

        # Poll metrics on separate control connection until outputDrops > 0
        lag_triggered = False
        deadline = time.monotonic() + 8.0
        while time.monotonic() < deadline:
            m = c_mon.rpc({"op": "metrics"})
            if int(m.get("outputDrops", 0)) > 0:
                lag_triggered = True
                break
            time.sleep(0.03)
        assert lag_triggered, "slow viewer did not trigger outputDrops within 8s"

        # Now send `status` RPC on the EXACT SAME socket `c_slow` and drain until reply
        status_rid = c_slow.send_rpc_async({"op": "status"})
        saw_output_lagged = False
        dropped_bytes = 0
        status_resp = None
        read_deadline = time.monotonic() + 5.0
        while time.monotonic() < read_deadline:
            kind, rid, payload = c_slow.read_frame()
            if kind == KIND_EVT_JSON:
                ev = json.loads(payload.decode())
                if ev.get("event") == "output_lagged":
                    saw_output_lagged = True
                    dropped_bytes = int(ev.get("droppedBytes", 0))
            elif kind == KIND_RES_JSON and rid == status_rid:
                status_resp = json.loads(payload.decode())
                break

        status_ok_after_lag = bool(status_resp and status_resp.get("ok") is True)
    finally:
        if c_slow:
            c_slow.close()
        if c_mon:
            c_mon.close()
        cleanup_host(p_slow, pid_slow, sock_slow)

    return {
        "throughputMiBS": round(flood_mib_s, 2),
        "otherCtrlCMinMs": round(min(other_latencies_ms), 2),
        "otherCtrlCMedianMs": round(statistics.median(other_latencies_ms), 2),
        "otherCtrlCMaxMs": round(max(other_latencies_ms), 2),
        "otherCtrlCSamplesMs": [round(x, 2) for x in other_latencies_ms],
        "sameHostCtrlCMs": round(same_host_ctrl_c_ms, 2),
        "slowViewer": {
            "sawOutputLagged": saw_output_lagged,
            "droppedBytes": dropped_bytes,
            "statusOkAfterLag": status_ok_after_lag,
        },
    }


# ---------------------------------------------------------------------------
# [6] `surface_frame` Full vs Delta vs Unchanged Micro-benchmark (200x each)
# ---------------------------------------------------------------------------
SURFACE_CHILD_SCRIPT = r"""
import os, sys, termios
fd = sys.stdin.fileno()
try:
    attrs = termios.tcgetattr(fd)
    attrs[3] &= ~(termios.ECHO | termios.ICANON)
    attrs[6][termios.VMIN] = 1
    attrs[6][termios.VTIME] = 0
    termios.tcsetattr(fd, termios.TCSANOW, attrs)
except Exception:
    pass

out = ["\x1b[?7l\x1b[2J\x1b[H"]
for r in range(40):
    fg = 16 + ((r * 5) % 216)
    bg = 16 + (((r * 7) + 90) % 216)
    if r == 39:
        body = ("R39 FULL_SCREEN_READY " + ("#" * 80))[:100]
    else:
        body = (f"R{r:02d} " + (f"seg{r:02d}_" * 18))[:100]
    r_c = (r * 6) % 256
    g_c = (255 - r * 5) % 256
    b_c = (r * 11) % 256
    out.append(
        f"\x1b[{r+1};1H\x1b[1;38;5;{fg};48;5;{bg}m{body[:50]}"
        f"\x1b[0;4;38;2;{r_c};{g_c};{b_c}m{body[50:100]}\x1b[0m"
    )
out.append("\x1b[?7h\x1b[1;1H")
sys.stdout.write("".join(out))
sys.stdout.flush()

tick = 0
while True:
    ch = os.read(fd, 1)
    if not ch or ch == b"q":
        break
    tag = f"END_{tick:04d}"
    body = (f"DELTA_TICK_{tick:04d} " + ("=" * 70) + f" {tag}   ")[:100]
    fg_r = (tick * 13) % 256
    fg_g = (220 - (tick % 200)) % 256
    sys.stdout.write(
        f"\x1b[?7l\x1b[1;1H\x1b[1;38;2;{fg_r};{fg_g};80;48;5;235m{body[:50]}"
        f"\x1b[0;38;5;{16 + (tick % 216)}m{body[50:100]}\x1b[0m\x1b[?7h\x1b[1;1H"
    )
    sys.stdout.flush()
    tick += 1
"""


def bench_6_surface_frame(bin_path: str, base_dir: str, iters: int = 200) -> dict:
    proc, pid, sock = spawn_host(bin_path, base_dir, "surf")
    c_ctrl = None
    c_ev = None
    try:
        c_ctrl = MuxConn(sock, timeout=10.0)
        cr = c_ctrl.rpc(
            {
                "op": "create",
                "cols": 100,
                "rows": 40,
                "cwd": "/tmp",
                "command": sys.executable,
                "args": ["-u", "-c", SURFACE_CHILD_SCRIPT],
                "env": base_env(),
            }
        )
        assert cr.get("ok"), f"surface create failed: {cr}"
        wait_for_text(c_ctrl, "FULL_SCREEN_READY", timeout_s=5.0)
        time.sleep(0.05)

        # 6a. Full surface_frame x200
        full_us = []
        full_bytes = []
        full_delta_false_all = True
        full_rows_40_all = True
        last_rev = 0
        for _ in range(iters):
            t0 = time.perf_counter()
            resp, raw_len = c_ctrl.rpc_raw({"op": "surface_frame"})
            dt_us = (time.perf_counter() - t0) * 1_000_000.0
            assert resp.get("ok"), f"full surface_frame failed: {resp}"
            frame = resp["frame"]
            if frame.get("delta") is not False:
                full_delta_false_all = False
            if len(frame.get("rowsData", [])) != 40:
                full_rows_40_all = False
            last_rev = int(frame["outputRevision"])
            full_us.append(dt_us)
            full_bytes.append(raw_len)

        # 6c. Unchanged sinceRevision short-circuit x200 (while screen is stationary)
        unch_us = []
        unch_bytes = []
        unchanged_true_count = 0
        for _ in range(iters):
            t0 = time.perf_counter()
            resp, raw_len = c_ctrl.rpc_raw(
                {"op": "surface_frame", "sinceRevision": last_rev}
            )
            dt_us = (time.perf_counter() - t0) * 1_000_000.0
            assert resp.get("ok"), f"unchanged surface_frame failed: {resp}"
            if resp.get("unchanged") is True:
                unchanged_true_count += 1
            unch_us.append(dt_us)
            unch_bytes.append(raw_len)

        # 6b. 1-line edit + deltaOnly: true x200
        c_ev = MuxConn(sock, timeout=5.0)
        sub_meta, _ = c_ev.rpc({"op": "subscribe", "wantSeed": False})
        assert sub_meta.get("ok"), f"surface subscribe failed: {sub_meta}"

        # Clean baseline capture so server.last_delta_clean_rev == cur_rev
        base_resp, _ = c_ctrl.rpc_raw({"op": "surface_frame"})
        assert base_resp.get("ok")
        cur_rev = int(base_resp["frame"]["outputRevision"])

        delta_us = []
        delta_bytes = []
        delta_true_count = 0
        delta_row_counts = []

        for tick in range(iters):
            marker = f"END_{tick:04d}".encode()
            c_ctrl.send_frame(KIND_INPUT_BYTES, 0, b"u")
            # Wait until host has ingested the full 1-line update into VT
            buf = b""
            while marker not in buf:
                kind, _rid, payload = c_ev.read_frame()
                if kind == KIND_EVT_OUTPUT:
                    buf += payload[24:]

            t0 = time.perf_counter()
            resp, raw_len = c_ctrl.rpc_raw(
                {
                    "op": "surface_frame",
                    "sinceRevision": cur_rev,
                    "deltaOnly": True,
                }
            )
            dt_us = (time.perf_counter() - t0) * 1_000_000.0
            assert resp.get("ok"), f"delta surface_frame failed at tick {tick}: {resp}"
            assert not resp.get("unchanged"), f"unexpected unchanged at tick {tick}"
            frame = resp["frame"]
            if frame.get("delta") is True:
                delta_true_count += 1
            delta_row_counts.append(len(frame.get("rowsData", [])))
            cur_rev = int(frame["outputRevision"])
            delta_us.append(dt_us)
            delta_bytes.append(raw_len)

        # Ask child to exit cleanly
        c_ctrl.send_frame(KIND_INPUT_BYTES, 0, b"q")

        avg_full_bytes = statistics.mean(full_bytes)
        avg_delta_bytes = statistics.mean(delta_bytes)
        avg_unch_bytes = statistics.mean(unch_bytes)
        reduction_pct = (
            (1.0 - (avg_delta_bytes / avg_full_bytes)) * 100.0
            if avg_full_bytes > 0
            else 0.0
        )

        return {
            "cols": 100,
            "rows": 40,
            "iterations": iters,
            "full": {
                "p50Us": round(percentile(full_us, 50), 1),
                "p95Us": round(percentile(full_us, 95), 1),
                "avgJsonBytes": round(avg_full_bytes, 1),
                "allDeltaFalse": full_delta_false_all,
                "all40Rows": full_rows_40_all,
            },
            "delta": {
                "p50Us": round(percentile(delta_us, 50), 1),
                "p95Us": round(percentile(delta_us, 95), 1),
                "avgJsonBytes": round(avg_delta_bytes, 1),
                "sizeReductionPct": round(reduction_pct, 2),
                "deltaTrueCount": delta_true_count,
                "avgDirtyRows": round(statistics.mean(delta_row_counts), 2),
            },
            "unchanged": {
                "p50Us": round(percentile(unch_us, 50), 1),
                "p95Us": round(percentile(unch_us, 95), 1),
                "avgJsonBytes": round(avg_unch_bytes, 1),
                "unchangedTrueCount": unchanged_true_count,
            },
        }
    finally:
        if c_ev:
            c_ev.close()
        if c_ctrl:
            c_ctrl.close()
        cleanup_host(proc, pid, sock)


# ---------------------------------------------------------------------------
# [7] 10,000-row Scrollback Paging & Native `search` Benchmark
# ---------------------------------------------------------------------------
SCROLLBACK_CHILD_SCRIPT = r"""
import sys, time
lines = []
for i in range(10050):
    if i < 10000 and i % 100 == 0:
        lines.append(f"LOG_{i:05d} level=WARN tag=NEEDLE_SOTA_HIT payload=0123456789abcdef\n")
    else:
        lines.append(f"LOG_{i:05d} level=INFO tag=routine_event   payload=0123456789abcdef\n")
lines.append("SB_DONE_MARKER\n")
sys.stdout.write("".join(lines))
sys.stdout.flush()
time.sleep(60)
"""


def bench_7_scrollback_and_search(bin_path: str, base_dir: str) -> dict:
    proc, pid, sock = spawn_host(bin_path, base_dir, "sb10k")
    c = None
    try:
        c = MuxConn(sock, timeout=15.0)
        cr = c.rpc(
            {
                "op": "create",
                "cols": 80,
                "rows": 24,
                "scrollbackMaxLines": 12000,
                "cwd": "/tmp",
                "command": sys.executable,
                "args": ["-u", "-c", SCROLLBACK_CHILD_SCRIPT],
                "env": base_env(),
            }
        )
        assert cr.get("ok"), f"scrollback create failed: {cr}"

        wait_for_text(c, "SB_DONE_MARKER", timeout_s=10.0)
        # Ensure scrollback rows reached >= 10,000
        deadline = time.monotonic() + 5.0
        sb_rows = 0
        while time.monotonic() < deadline:
            diag = c.rpc({"op": "grid_diagnostics"})
            sb_rows = int(diag.get("diagnostics", {}).get("scrollbackRows", 0))
            if sb_rows >= 10000:
                break
            time.sleep(0.02)

        # First-page read_scrollback_range(startRow=9800, rowCount=200)
        page_times_ms = []
        meta_first = None
        page_bytes = 0
        for i in range(5):
            t0 = time.perf_counter()
            meta, raw = c.rpc(
                {
                    "op": "read_scrollback_range",
                    "screen": "primary",
                    "startRow": 9800,
                    "rowCount": 200,
                    "mode": "vt",
                }
            )
            dt_ms = (time.perf_counter() - t0) * 1000.0
            assert meta.get("ok"), f"read_scrollback_range failed: {meta}"
            if i == 0:
                meta_first = meta
                page_bytes = len(raw)
            page_times_ms.append(dt_ms)

        # Full-history native search
        search_times_ms = []
        search_first = None
        for i in range(5):
            t0 = time.perf_counter()
            sresp = c.rpc(
                {
                    "op": "search",
                    "needle": "NEEDLE_SOTA_HIT",
                    "maxMatches": 500,
                }
            )
            dt_ms = (time.perf_counter() - t0) * 1000.0
            assert sresp.get("ok"), f"search failed: {sresp}"
            if i == 0:
                search_first = sresp
            search_times_ms.append(dt_ms)

        return {
            "totalScrollbackRows": int(meta_first.get("totalScrollbackRows", sb_rows)),
            "paging": {
                "startRow": 9800,
                "rowCount": 200,
                "returnedRows": int(meta_first.get("returnedRows", 0)),
                "payloadBytes": page_bytes,
                "firstCallMs": round(page_times_ms[0], 3),
                "medianMs": round(statistics.median(page_times_ms), 3),
            },
            "search": {
                "needle": "NEEDLE_SOTA_HIT",
                "expectedMatches": 100,
                "totalMatches": int(search_first.get("totalMatches", 0)),
                "returnedMatches": len(search_first.get("matches", [])),
                "firstCallMs": round(search_times_ms[0], 3),
                "medianMs": round(statistics.median(search_times_ms), 3),
            },
        }
    finally:
        if c:
            c.close()
        cleanup_host(proc, pid, sock)


# ---------------------------------------------------------------------------
# [8] Native Binary Snapshot Roundtrip
# ---------------------------------------------------------------------------
SNAPSHOT_CHILD_SCRIPT = r"""
import sys, time
out = []
for i in range(1060):
    c = 16 + (i % 216)
    out.append(
        f"\x1b[38;5;{c}mSNAP_HIST_{i:04d} colored scrollback history line payload=abcdef0123456789\x1b[0m\n"
    )
out.append("\x1b[?7l")
for r in range(40):
    fg = 16 + ((r * 5) % 216)
    bg = 16 + (((r * 7) + 40) % 216)
    if r == 39:
        body = ("SNAP_R39 SNAP_SCREEN_READY " + ("*" * 80))[:100]
    else:
        body = (f"SNAP_R{r:02d} " + (f"cell{r:02d}_" * 16))[:100]
    out.append(
        f"\x1b[{r+1};1H\x1b[1;38;5;{fg};48;5;{bg}m{body[:50]}"
        f"\x1b[0;38;2;{(r*6)%256};180;220m{body[50:100]}\x1b[0m"
    )
out.append("\x1b[?7h\x1b[1;1H")
sys.stdout.write("".join(out))
sys.stdout.flush()
time.sleep(60)
"""


def bench_8_snapshot_roundtrip(bin_path: str, base_dir: str) -> dict:
    snap_path = os.path.join(base_dir, "term.rmxsnap")
    p_src, pid_src, sock_src = spawn_host(bin_path, base_dir, "snpsrc")
    p_dst = None
    pid_dst = None
    sock_dst = None
    c_src = None
    c_dst = None
    try:
        c_src = MuxConn(sock_src, timeout=10.0)
        cr = c_src.rpc(
            {
                "op": "create",
                "cols": 100,
                "rows": 40,
                "scrollbackMaxLines": 2000,
                "cwd": "/tmp",
                "command": sys.executable,
                "args": ["-u", "-c", SNAPSHOT_CHILD_SCRIPT],
                "env": base_env(),
            }
        )
        assert cr.get("ok"), f"snapshot src create failed: {cr}"
        wait_for_text(c_src, "SNAP_SCREEN_READY", timeout_s=8.0)

        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            diag = c_src.rpc({"op": "grid_diagnostics"})
            if int(diag.get("diagnostics", {}).get("scrollbackRows", 0)) >= 1000:
                break
            time.sleep(0.02)

        t0 = time.perf_counter()
        exp = c_src.rpc({"op": "export_snapshot", "path": snap_path})
        export_ms = (time.perf_counter() - t0) * 1000.0
        assert exp.get("ok"), f"export_snapshot failed: {exp}"
        snap_bytes = int(exp.get("bytes", os.path.getsize(snap_path)))

        # Spawn fresh destination host (uncreated) and restore snapshot onto it
        p_dst, pid_dst, sock_dst = spawn_host(bin_path, base_dir, "snpdst")
        c_dst = MuxConn(sock_dst, timeout=10.0)

        t0 = time.perf_counter()
        rst = c_dst.rpc({"op": "restore_snapshot", "path": snap_path})
        restore_ms = (time.perf_counter() - t0) * 1000.0
        assert rst.get("ok"), f"restore_snapshot failed: {rst}"

        txt_resp = c_dst.rpc({"op": "read_text", "mode": "plain_trimmed"})
        marker_verified = (
            bool(txt_resp.get("ok")) and "SNAP_SCREEN_READY" in txt_resp.get("text", "")
        )

        return {
            "exportOk": bool(exp.get("ok")),
            "restoreOk": bool(rst.get("ok")),
            "restored": bool(rst.get("restored")),
            "cols": int(rst.get("cols", 0)),
            "rows": int(rst.get("rows", 0)),
            "scrollbackRows": int(rst.get("scrollbackRows", 0)),
            "colsMatch": exp.get("cols") == rst.get("cols"),
            "rowsMatch": exp.get("rows") == rst.get("rows"),
            "scrollbackMatch": exp.get("scrollbackRows") == rst.get("scrollbackRows"),
            "markerVerified": marker_verified,
            "snapshotBytes": snap_bytes,
            "snapshotKiB": round(snap_bytes / 1024.0, 2),
            "exportMs": round(export_ms, 3),
            "restoreMs": round(restore_ms, 3),
            "roundtripMs": round(export_ms + restore_ms, 3),
        }
    finally:
        if c_dst:
            c_dst.close()
        if c_src:
            c_src.close()
        if p_dst is not None:
            cleanup_host(p_dst, pid_dst, sock_dst)
        cleanup_host(p_src, pid_src, sock_src)


# ---------------------------------------------------------------------------
# Gate Evaluation & Reporting
# ---------------------------------------------------------------------------
def evaluate_gates(r: dict) -> dict:
    b1 = r["binary"]
    b2 = r["singleIdleHost"]
    b3 = r["idleZeroWakeup"]
    b4 = r["nonblockingKill"]
    b5 = r["yesFloodAndBackpressure"]
    b6 = r["surfaceFrame"]
    b7 = r["scrollbackAndSearch"]
    b8 = r["snapshotRoundtrip"]

    gates = {
        "1_binary_system_libs_only": {
            "passed": bool(b1["onlySystemLibs"]),
            "actual": b1["nonSystemDeps"],
            "target": "only OS system libraries",
        },
        "2_single_idle_host_healthy": {
            "passed": (
                b2["rssKiB"] > 0
                and 0 < b2["openFds"] <= 16
                and b2["vtMemoryUsageBytes"] > 0
                and not b2["vtProcessingError"]
            ),
            "actual": f"rss={b2['rssMiB']}MiB, fds={b2['openFds']}, vtMem={b2['vtMemoryUsageKiB']}KiB",
            "target": "rss>0, 0<fds<=16, vtMem>0, no vtError",
        },
        "3_idle_zero_wakeup": {
            "passed": b3["wakeupsPerSecPerHost"] < 0.5,
            "actual": b3["wakeupsPerSecPerHost"],
            "target": "< 0.5 wakeups/s/host",
        },
        "4_nonblocking_kill": {
            "passed": (
                b4["killOk"]
                and b4["paneDead"]
                and b4["statusP95Ms"] < 10.0
                and b4["statusMaxMs"] < 500.0
                and b4["killElapsedMs"] >= 800.0
            ),
            "actual": f"p95={b4['statusP95Ms']}ms, max={b4['statusMaxMs']}ms, kill={b4['killElapsedMs']}ms",
            "target": "p95 < 10ms, max < 500ms, grace >= 800ms",
        },
        "5a_yes_flood_other_ctrl_c": {
            "passed": b5["otherCtrlCMedianMs"] < 50.0 and b5["otherCtrlCMaxMs"] < 50.0,
            "actual": f"median={b5['otherCtrlCMedianMs']}ms, max={b5['otherCtrlCMaxMs']}ms",
            "target": "median & max < 50ms",
        },
        "5b_yes_flood_self_ctrl_c": {
            "passed": b5["sameHostCtrlCMs"] < 100.0,
            "actual": f"{b5['sameHostCtrlCMs']}ms",
            "target": "< 100ms",
        },
        "5c_slow_viewer_backpressure": {
            "passed": (
                b5["slowViewer"]["sawOutputLagged"]
                and b5["slowViewer"]["statusOkAfterLag"]
                and b5["slowViewer"]["droppedBytes"] > 0
            ),
            "actual": b5["slowViewer"],
            "target": "output_lagged received & same-socket status ok=true",
        },
        "6_surface_frame_delta_and_unchanged": {
            "passed": (
                b6["full"]["allDeltaFalse"]
                and b6["full"]["all40Rows"]
                and b6["delta"]["deltaTrueCount"] == b6["iterations"]
                and b6["delta"]["sizeReductionPct"] > 50.0
                and b6["unchanged"]["unchangedTrueCount"] == b6["iterations"]
            ),
            "actual": f"delta={b6['delta']['deltaTrueCount']}/{b6['iterations']} (-{b6['delta']['sizeReductionPct']}%), unchanged={b6['unchanged']['unchangedTrueCount']}/{b6['iterations']}",
            "target": "200/200 delta (>50% size reduction), 200/200 unchanged",
        },
        "7_scrollback_paging_and_search": {
            "passed": (
                b7["totalScrollbackRows"] >= 10000
                and b7["paging"]["returnedRows"] == 200
                and b7["search"]["totalMatches"] == b7["search"]["expectedMatches"]
            ),
            "actual": f"sb={b7['totalScrollbackRows']}, pageRows={b7['paging']['returnedRows']}, hits={b7['search']['totalMatches']}",
            "target": "sb>=10000, returnedRows=200, hits=100",
        },
        "8_snapshot_roundtrip": {
            "passed": (
                b8["exportOk"]
                and b8["restoreOk"]
                and b8["restored"]
                and b8["colsMatch"]
                and b8["rowsMatch"]
                and b8["scrollbackMatch"]
                and b8["scrollbackRows"] >= 1000
                and b8["markerVerified"]
                and b8["snapshotBytes"] > 0
            ),
            "actual": f"{b8['snapshotKiB']}KiB, sb={b8['scrollbackRows']}, rt={b8['roundtripMs']}ms",
            "target": "lossless export+restore >=1000 scrollback rows & screen marker",
        },
    }
    return gates


def print_human_report(report: dict):
    b1 = report["binary"]
    b2 = report["singleIdleHost"]
    b3 = report["idleZeroWakeup"]
    b4 = report["nonblockingKill"]
    b5 = report["yesFloodAndBackpressure"]
    b6 = report["surfaceFrame"]
    b7 = report["scrollbackAndSearch"]
    b8 = report["snapshotRoundtrip"]
    gates = report["gates"]

    print(
        f"=== riffet-mux SOTA Benchmark ({report['platform']['system']} {report['platform']['machine']}) ==="
    )
    dep_status = "OK (system libs only)" if b1["onlySystemLibs"] else f"NON-SYSTEM: {b1['nonSystemDeps']}"
    print(
        f"[1] Binary: {b1['sizeBytes']:,} bytes ({b1['sizeMiB']:.2f} MiB) | "
        f"deps ({b1['depTool']}): {len(b1['dynamicDeps'])} -> {dep_status}"
    )

    fp2 = f"{b2['footprintKiB']:.1f} KiB ({b2['footprintMiB']:.2f} MiB)" if b2["footprintKiB"] is not None else "n/a"
    print(
        f"[2] Single idle host (80x24, pid={b2['pid']}): "
        f"rss={b2['rssKiB']} KiB ({b2['rssMiB']:.2f} MiB), footprint={fp2}, "
        f"open_fds={b2['openFds']}, vt_mem={b2['vtMemoryUsageBytes']:,} B ({b2['vtMemoryUsageKiB']:.1f} KiB)"
    )

    fp3 = (
        f"total_fp={b3['totalFootprintMiB']:.2f} MiB (avg {b3['avgFootprintMiB']:.2f} MiB), "
        if b3["totalFootprintMiB"] is not None
        else ""
    )
    print(
        f"[3] Idle zero-wakeup ({b3['hostCount']} hosts, settle={b3['settleSec']}s, window={b3['windowSec']}s, {b3['probeMethod']}): "
        f"wakeups={b3['wakeupsPerSecPerHost']:.4f}/s/host (A={b3['cohortADeltaMean']}, B={b3['cohortBDeltaMean']}) | "
        f"{fp3}total_rss={b3['totalRssMiB']:.2f} MiB (avg {b3['avgRssMiB']:.2f} MiB/host), "
        f"avg_fds={b3['avgOpenFds']:.2f} (min={b3['minOpenFds']}, max={b3['maxOpenFds']})"
    )

    print(
        f"[4] Non-blocking kill (SIGTERM grace={b4['graceMs']}ms, 10x status RPC): "
        f"p50={b4['statusP50Ms']:.2f}ms, p95={b4['statusP95Ms']:.2f}ms, max={b4['statusMaxMs']:.2f}ms | "
        f"kill_elapsed={b4['killElapsedMs']:.1f}ms (ok={b4['killOk']}, dead={b4['paneDead']})"
    )

    sv = b5["slowViewer"]
    print(
        f"[5] `yes` flood ({b5['throughputMiBS']:.1f} MiB/s) | "
        f"Other Ctrl+C: min={b5['otherCtrlCMinMs']:.2f}ms, median={b5['otherCtrlCMedianMs']:.2f}ms, max={b5['otherCtrlCMaxMs']:.2f}ms | "
        f"Self Ctrl+C={b5['sameHostCtrlCMs']:.2f}ms | "
        f"Slow viewer: output_lagged={sv['sawOutputLagged']} (dropped={sv['droppedBytes']:,} B), status_ok={sv['statusOkAfterLag']}"
    )

    print(
        f"[6] surface_frame (100x40 colored, {b6['iterations']}x each):\n"
        f"    Full:      p50={b6['full']['p50Us']:.1f}us, p95={b6['full']['p95Us']:.1f}us, avg={b6['full']['avgJsonBytes']:.0f} B\n"
        f"    Delta 1L:  p50={b6['delta']['p50Us']:.1f}us, p95={b6['delta']['p95Us']:.1f}us, avg={b6['delta']['avgJsonBytes']:.0f} B "
        f"(-{b6['delta']['sizeReductionPct']:.1f}%, delta={b6['delta']['deltaTrueCount']}/{b6['iterations']}, avgDirtyRows={b6['delta']['avgDirtyRows']})\n"
        f"    Unchanged: p50={b6['unchanged']['p50Us']:.1f}us, p95={b6['unchanged']['p95Us']:.1f}us, avg={b6['unchanged']['avgJsonBytes']:.0f} B "
        f"(hits={b6['unchanged']['unchangedTrueCount']}/{b6['iterations']})"
    )

    print(
        f"[7] 10k scrollback ({b7['totalScrollbackRows']:,} rows): "
        f"page(9800,+200)={b7['paging']['firstCallMs']:.2f}ms (med={b7['paging']['medianMs']:.2f}ms, {b7['paging']['returnedRows']} rows, {b7['paging']['payloadBytes']:,} B) | "
        f"search('{b7['search']['needle']}')={b7['search']['firstCallMs']:.2f}ms (med={b7['search']['medianMs']:.2f}ms, hits={b7['search']['totalMatches']})"
    )

    print(
        f"[8] Binary snapshot roundtrip ({b8['cols']}x{b8['rows']}, {b8['scrollbackRows']} sb rows): "
        f"size={b8['snapshotKiB']:.1f} KiB ({b8['snapshotBytes']:,} B), "
        f"export={b8['exportMs']:.2f}ms, restore={b8['restoreMs']:.2f}ms, total={b8['roundtripMs']:.2f}ms, "
        f"verified={b8['markerVerified']}"
    )

    print("\n--- Gate Summary ---")
    for name, g in gates.items():
        status = "PASS" if g["passed"] else "FAIL"
        print(f"  [{status}] {name}: actual={g['actual']} (target: {g['target']})")
    overall = "ALL GATES PASSED" if report["allGatesPassed"] else "ONE OR MORE GATES FAILED"
    print(f"Result: {overall}")


def main():
    parser = argparse.ArgumentParser(description="SOTA Benchmark & Hard Gate Suite for riffet-mux")
    parser.add_argument(
        "--hosts",
        type=int,
        default=30,
        help="Number of concurrent idle hosts for benchmark #3 (default: 30)",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Output machine-readable JSON report",
    )
    parser.add_argument(
        "--strict",
        action="store_true",
        help="Return non-zero exit code if any hard gate fails",
    )
    parser.add_argument(
        "--bin",
        default=DEFAULT_BIN,
        help=f"Path to riffet-mux release binary (default: {DEFAULT_BIN})",
    )
    args = parser.parse_args()

    if args.hosts < 1:
        print("--hosts must be >= 1", file=sys.stderr)
        sys.exit(2)
    if not os.path.exists(args.bin):
        print(f"binary not found: {args.bin}", file=sys.stderr)
        sys.exit(2)

    base_dir = tempfile.mkdtemp(prefix="rmx-sota-", dir="/tmp")
    try:
        report = {
            "platform": {
                "system": platform.system(),
                "release": platform.release(),
                "machine": platform.machine(),
                "python": platform.python_version(),
            },
            "binary": bench_1_binary_and_deps(args.bin),
            "singleIdleHost": bench_2_single_idle_host(args.bin, base_dir),
            "idleZeroWakeup": bench_3_idle_zero_wakeup(args.bin, base_dir, args.hosts),
            "nonblockingKill": bench_4_nonblocking_kill(args.bin, base_dir),
            "yesFloodAndBackpressure": bench_5_yes_flood_and_backpressure(args.bin, base_dir),
            "surfaceFrame": bench_6_surface_frame(args.bin, base_dir, iters=200),
            "scrollbackAndSearch": bench_7_scrollback_and_search(args.bin, base_dir),
            "snapshotRoundtrip": bench_8_snapshot_roundtrip(args.bin, base_dir),
        }
        gates = evaluate_gates(report)
        report["gates"] = gates
        report["allGatesPassed"] = all(g["passed"] for g in gates.values())

        if args.json:
            print(json.dumps(report, indent=2))
        else:
            print_human_report(report)

        if args.strict and not report["allGatesPassed"]:
            sys.exit(1)
    finally:
        shutil.rmtree(base_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
