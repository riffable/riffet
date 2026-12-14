#!/usr/bin/env python3
"""
P0 Hard Gate Benchmark for riffet-mux:
1. Release binary size
2. Single idle terminal host private resident memory (macOS `footprint` & `ps rss`) + FD count
3. `yes` flood Ctrl+C latency (on a concurrent terminal AND on the flooded terminal itself)
4. 50 concurrent idle hosts total memory (`footprint` & `ps rss`) + total/per-process FD count
"""

import json
import os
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
BIN = os.path.join(CRATE_DIR, "target", "release", "riffet-mux")

KIND_REQ_JSON = 1
KIND_RES_JSON = 2
KIND_RES_BYTES = 3
KIND_INPUT_BYTES = 4
KIND_EVT_OUTPUT = 5
KIND_EVT_JSON = 6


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

    def rpc(self, obj: dict):
        rid = self.next_id
        self.next_id += 1
        self.send_frame(KIND_REQ_JSON, rid, json.dumps(obj).encode())
        while True:
            kind, r, payload = self.read_frame()
            if r == rid:
                if kind == KIND_RES_JSON:
                    return json.loads(payload.decode())
                elif kind == KIND_RES_BYTES:
                    mlen = struct.unpack("<I", payload[:4])[0]
                    return json.loads(payload[4 : 4 + mlen].decode()), payload[4 + mlen :]
                raise RuntimeError(f"unexpected kind {kind}")


def spawn_host(base_dir: str, term_id: str):
    sock_dir = os.path.join(base_dir, "s")
    state_dir = os.path.join(base_dir, "st")
    sock = os.path.join(sock_dir, f"{term_id}.sock")
    p = subprocess.Popen(
        [
            BIN,
            "serve",
            "--socket",
            sock,
            "--state-dir",
            state_dir,
            "--terminal-id",
            term_id,
            "--dead-retention-ms",
            "30000",
        ],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    ready = p.stdout.readline().decode().strip()
    if not ready.startswith("READY "):
        err = p.stderr.read().decode(errors="replace")
        raise RuntimeError(f"host {term_id} failed to start: stdout={ready!r} stderr={err!r}")
    p.stdout.close()
    p.stderr.close()
    pid = int(ready.split()[1])
    return p, pid, sock


def ps_rss_kb(pids):
    out = subprocess.check_output(
        ["ps", "-o", "pid=,rss=", "-p", ",".join(str(x) for x in pids)],
        text=True,
    )
    res = {}
    for line in out.strip().splitlines():
        parts = line.split()
        if len(parts) == 2:
            res[int(parts[0])] = int(parts[1])
    return res


def macos_footprint_kb(pids):
    """Query macOS `footprint` physical footprint in KiB for one or more PIDs."""
    if not shutil.which("footprint"):
        return None
    cmd = ["footprint", "-f", "bytes"] + [str(pid) for pid in pids]
    try:
        out = subprocess.check_output(cmd, text=True, stderr=subprocess.DEVNULL)
    except Exception:
        return None
    # Match lines like: "riffet-mux [12345]: 64-bit    Footprint: 2294080 B"
    # or "Footprint: 1648 KB" / "Footprint: 3.36 MB"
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
    """Count open file descriptors strictly for `pids` via `lsof -a -p ... -d 0-1024`."""
    res = {pid: 0 for pid in pids}
    try:
        out = subprocess.check_output(
            ["lsof", "-n", "-P", "-a", "-d", "0-1024", "-p", ",".join(str(x) for x in pids)],
            text=True,
            stderr=subprocess.DEVNULL,
        )
        for line in out.splitlines()[1:]:
            parts = line.split()
            if len(parts) >= 4:
                pid = int(parts[1])
                fd_field = parts[3]
                if pid in res and fd_field[0].isdigit():
                    res[pid] += 1
    except Exception:
        pass
    return res


def cleanup_host(proc, pid, sock):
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
        proc.wait(timeout=2.0)


def measure_yes_flood_ctrl_c(base_dir: str):
    # Host A: `yes` flood terminal with active subscribed viewer draining at max speed
    p_flood, pid_flood, sock_flood = spawn_host(base_dir, "flood")
    c_flood = MuxConn(sock_flood, timeout=5.0)
    c_flood.rpc(
        {
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": "/usr/bin/yes",
            "args": ["riffet-flood-line-0123456789abcdef"],
            "env": {"PATH": "/usr/bin:/bin", "TERM": "xterm-256color"},
        }
    )
    c_flood.rpc({"op": "subscribe", "wantSeed": False})

    flood_bytes = [0]
    stop_drain = threading.Event()
    flood_exited = threading.Event()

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

    t = threading.Thread(target=drain_flood, daemon=True)
    t.start()

    # Let the flood reach steady state (~300ms)
    time.sleep(0.35)
    bytes_before = flood_bytes[0]
    time.sleep(0.25)
    flood_mb_s = (flood_bytes[0] - bytes_before) / (1024 * 1024) / 0.25

    # Measure Ctrl+C latency on ANOTHER concurrent terminal (5 trials)
    other_latencies_ms = []
    for trial in range(5):
        p_b, pid_b, sock_b = spawn_host(base_dir, f"other-{trial}")
        c_b = MuxConn(sock_b, timeout=5.0)
        c_b.rpc(
            {
                "op": "create",
                "cols": 80,
                "rows": 24,
                "cwd": "/tmp",
                "command": "/bin/sh",
                "args": ["-c", "echo READY_B; exec /bin/sleep 60"],
                "env": {"PATH": "/usr/bin:/bin", "TERM": "xterm-256color"},
            }
        )
        c_b.rpc({"op": "subscribe", "wantSeed": True})
        # Wait until READY_B arrives so sleep 60 is running with ISIG enabled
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
        c_b.close()
        cleanup_host(p_b, pid_b, sock_b)

    # Also measure Ctrl+C latency on the FLOODED `yes` terminal itself (via second control conn)
    c_ctrl = MuxConn(sock_flood, timeout=5.0)
    t0 = time.perf_counter()
    c_ctrl.send_frame(KIND_INPUT_BYTES, 0, b"\x03")
    assert flood_exited.wait(timeout=3.0), "flooded `yes` did not exit on Ctrl+C within 3s"
    same_host_ctrl_c_ms = (time.perf_counter() - t0) * 1000.0
    c_ctrl.close()

    stop_drain.set()
    t.join(timeout=1.0)
    c_flood.close()
    cleanup_host(p_flood, pid_flood, sock_flood)

    return flood_mb_s, other_latencies_ms, same_host_ctrl_c_ms


def main():
    assert os.path.exists(BIN), f"binary not found: {BIN}"
    base = tempfile.mkdtemp(prefix="rmx-p0-", dir="/tmp")
    try:
        bin_bytes = os.path.getsize(BIN)
        print(f"[1] Binary size: {bin_bytes:,} bytes ({bin_bytes / (1024 * 1024):.2f} MiB)")

        # [2] Single idle host memory & FD count (with live 80x24 PTY + VtEngine)
        p1, pid1, sock1 = spawn_host(base, "idle-1")
        c1 = MuxConn(sock1)
        c1.rpc(
            {
                "op": "create",
                "cols": 80,
                "rows": 24,
                "cwd": "/tmp",
                "command": "/bin/sleep",
                "args": ["120"],
                "env": {"PATH": "/usr/bin:/bin", "TERM": "xterm-256color"},
            }
        )
        c1.close()
        time.sleep(0.2)
        rss1 = ps_rss_kb([pid1])[pid1]
        fp1 = macos_footprint_kb([pid1])
        fd1 = count_open_fds([pid1]).get(pid1, -1)
        fp1_str = f"{fp1[pid1]:.1f} KiB ({fp1[pid1]/1024:.2f} MiB)" if fp1 and pid1 in fp1 else "n/a"
        print(
            f"[2] Single idle host (pid={pid1}, 80x24 PTY): "
            f"footprint={fp1_str}, ps_rss={rss1} KiB ({rss1/1024:.2f} MiB), open_fds={fd1}"
        )
        cleanup_host(p1, pid1, sock1)

        # [3] `yes` flood Ctrl+C latency
        flood_mb_s, other_ms, same_ms = measure_yes_flood_ctrl_c(base)
        print(
            f"[3] `yes` flood throughput={flood_mb_s:.1f} MiB/s | "
            f"Other-terminal Ctrl+C latency (5 trials): "
            f"min={min(other_ms):.2f}ms, median={statistics.median(other_ms):.2f}ms, max={max(other_ms):.2f}ms "
            f"(samples={[round(x, 2) for x in other_ms]}) | "
            f"Flooded-terminal self Ctrl+C latency={same_ms:.2f}ms"
        )

        # [4] 50 concurrent idle hosts total memory & FD count
        hosts = []
        for i in range(50):
            p, pid, sock = spawn_host(base, f"m{i:02d}")
            c = MuxConn(sock)
            c.rpc(
                {
                    "op": "create",
                    "cols": 80,
                    "rows": 24,
                    "cwd": "/tmp",
                    "command": "/bin/sleep",
                    "args": ["120"],
                    "env": {"PATH": "/usr/bin:/bin", "TERM": "xterm-256color"},
                }
            )
            c.close()
            hosts.append((p, pid, sock))

        time.sleep(0.3)
        pids = [h[1] for h in hosts]
        rss_map = ps_rss_kb(pids)
        fp_map = macos_footprint_kb(pids) or {}
        fd_map = count_open_fds(pids)

        total_rss_kb = sum(rss_map.values())
        avg_rss_kb = total_rss_kb / len(pids)
        total_fp_kb = sum(fp_map.values()) if len(fp_map) == len(pids) else None
        total_fds = sum(fd_map.values())
        fd_vals = list(fd_map.values())

        fp_summary = (
            f"total_footprint={total_fp_kb/1024:.2f} MiB (avg {total_fp_kb/len(pids)/1024:.2f} MiB/host)"
            if total_fp_kb is not None
            else f"footprint_sampled={len(fp_map)}/{len(pids)}"
        )
        print(
            f"[4] 50 concurrent idle hosts: "
            f"{fp_summary}, "
            f"total_ps_rss={total_rss_kb/1024:.2f} MiB (avg {avg_rss_kb/1024:.2f} MiB/host), "
            f"total_open_fds={total_fds} (min={min(fd_vals) if fd_vals else -1}, max={max(fd_vals) if fd_vals else -1} per host)"
        )

        for p, pid, sock in hosts:
            cleanup_host(p, pid, sock)
    finally:
        shutil.rmtree(base, ignore_errors=True)


if __name__ == "__main__":
    main()
