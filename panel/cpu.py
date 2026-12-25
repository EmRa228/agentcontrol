"""Rolling CPU pressure instead of a noisy instantaneous /proc/stat sample.

The panel and Fleet show the average CPU busy percentage over roughly the last
minute (at least 30 seconds of observations). Startup falls back to load_1 per
core, which is itself a one-minute pressure average.
"""

from __future__ import annotations

import os
import threading
import time
from collections import deque

CPU_WINDOW_SECONDS = 60.0
CPU_MIN_WINDOW_SECONDS = 30.0
CPU_MAX_SAMPLE_AGE = CPU_WINDOW_SECONDS + 15.0


def read_cpu_counters() -> tuple[int, int]:
    with open("/proc/stat", encoding="utf-8") as handle:
        line = handle.readline()
    if not line.startswith("cpu"):
        raise OSError("missing cpu counters")
    values = [int(part) for part in line.split()[1:9]]
    while len(values) < 8:
        values.append(0)
    # user nice system idle iowait irq softirq steal. guest/guest_nice are
    # already included in user/nice and must not be counted a second time.
    idle = values[3] + values[4]
    return sum(values), idle


def read_load_1() -> float:
    try:
        with open("/proc/loadavg", encoding="utf-8") as handle:
            return float(handle.read().split()[0])
    except (OSError, ValueError, IndexError):
        return 0.0


class CpuPressure:
    def __init__(
        self,
        reader=read_cpu_counters,
        clock=time.monotonic,
        window_seconds: float = CPU_WINDOW_SECONDS,
        min_window_seconds: float = CPU_MIN_WINDOW_SECONDS,
    ):
        self._reader = reader
        self._clock = clock
        self.window_seconds = float(window_seconds)
        self.min_window_seconds = float(min_window_seconds)
        self._samples: deque[tuple[float, int, int]] = deque()
        self._lock = threading.RLock()

    def reset(self) -> None:
        with self._lock:
            self._samples.clear()

    def sample(self) -> float | None:
        """Return CPU busy % over the rolling window, or None while warming up."""
        now = self._clock()
        try:
            total, idle = self._reader()
        except (OSError, ValueError):
            return None
        with self._lock:
            samples = self._samples
            if samples and (total < samples[-1][1] or idle < samples[-1][2]):
                samples.clear()
            samples.append((now, total, idle))
            oldest_keep = now - max(self.window_seconds + 15.0, self.window_seconds * 1.5)
            while len(samples) > 2 and samples[0][0] < oldest_keep:
                samples.popleft()
            chosen = None
            for entry in samples:
                age = now - entry[0]
                if age < self.min_window_seconds or age > self.window_seconds + 15.0:
                    continue
                if chosen is None or age > now - chosen[0]:
                    chosen = entry
            if chosen is None:
                return None
            delta_total = total - chosen[1]
            delta_idle = idle - chosen[2]
            if delta_total <= 0:
                return None
            percent = (1.0 - (delta_idle / delta_total)) * 100.0
            return round(max(0.0, min(100.0, percent)), 1)


_PRESSURE = CpuPressure()


def cpu_pressure_status() -> tuple[float, str]:
    measured = _PRESSURE.sample()
    if measured is not None:
        return measured, "rolling_60s"
    cores = os.cpu_count() or 1
    fallback = min(100.0, max(0.0, (read_load_1() / cores) * 100.0))
    return round(fallback, 1), "load_1m"


def cpu_pressure_percent() -> float:
    return cpu_pressure_status()[0]
