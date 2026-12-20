"""Per-device disk busy-time sampling without summing partitions/stacked layers."""
from __future__ import annotations
import os, re
from pathlib import Path

VIRTUAL = ("loop", "ram", "zram", "fd", "sr", "dm-")

def read_io_ticks(proc_path="/proc/diskstats", sys_path="/sys/block"):
    """Return {top-level backing device: io_ticks_ms}. Missing sysfs fails closed."""
    devices = {}
    sysdir = Path(sys_path)
    try:
        top = {entry.name for entry in sysdir.iterdir()}
    except OSError:
        top = set()
    try:
        with open(proc_path, encoding="utf-8") as handle:
            for line in handle:
                parts = line.split()
                if len(parts) < 13:
                    continue
                name = parts[2]
                if name.startswith(VIRTUAL):
                    continue
                if top and name not in top:
                    continue
                # Fallback without sysfs: only conventional whole disks.
                if not top and not re.fullmatch(r"(?:sd[a-z]+|vd[a-z]+|xvd[a-z]+|nvme\d+n\d+|mmcblk\d+|md\d+)", name):
                    continue
                try:
                    devices[name] = int(parts[12])
                except ValueError:
                    continue
    except OSError:
        return None
    return devices

def busy_percent(previous, current, dt_seconds):
    if not isinstance(previous, dict) or not isinstance(current, dict) or dt_seconds <= 0:
        return None
    samples = []
    for name, ticks in current.items():
        prior = previous.get(name)
        if prior is None or ticks < prior:
            continue
        samples.append(min(100.0, (ticks - prior) / (dt_seconds * 1000.0) * 100.0))
    return round(max(samples), 1) if samples else None
