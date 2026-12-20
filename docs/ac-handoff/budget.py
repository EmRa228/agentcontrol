"""Scenario estimator, NOT billing data. Python 3.10+. No network."""
import argparse
from math import ceil

p = argparse.ArgumentParser()
p.add_argument("--panels", type=int, default=7, help="paired online watchers")
p.add_argument("--stored-presence", type=int, default=None, help="watchers with a stored nonempty presence")
p.add_argument("--visible", type=float, default=2, help="total fully visible tab-days/day, e.g. 6 tabs * 8h = 2")
p.add_argument("--leaders", type=float, default=2, help="independent visible leader-days after coalescing")
p.add_argument("--other", type=int, default=3500, help="assumed Worker requests/day: events, interactions, auth, jobs, bursts, other apps etc.")
p.add_argument("--kv-extra", type=int, default=100, help="assumed KV writes/day outside hourly per-server history")
a=p.parse_args()
n=a.panels
s=n if a.stored_presence is None else a.stored_presence
if not 0<=s<=n or min(a.visible,a.leaders,a.other,a.kv_extra)<0:
    p.error("invalid counts")
# Current upper scenario for regular successful timers; excludes hidden/reloads, retries,
# SW checks, extra WS invalidations etc. Account for these separately under --other.
current={"watcher_presence":4320*s,"heartbeat":288*n,"fleet_presence":4320*a.visible,
         "tasks_changes":2880*a.visible,"version":2880*a.visible,"update_check":288*a.visible,
         "rotation_registry":1584*a.visible}
# Proposed: presence only on meaningful interaction (inside --other), piggyback
# version/registry, 5-min dashboard tick, 10-min WebSocket reconciliation.
target={"heartbeat":288*n,"rotation":288*a.leaders,"changes":144*a.leaders}
for label,parts in [("current scenario",current),("proposed healthy WS",target)]:
    total=ceil(sum(parts.values()))+a.other
    print(label,parts, "plus other",a.other,"=",total,"Worker HTTP/day",f"{total/1000:.1f}%")
print("Current KV hourly history + state + extras:",48*n+a.kv_extra,"/ 1000 puts; target <=200. Move history/state.")
print("Health outbound fetches:",288*n,"/day, separate from incoming HTTP; check per invocation.")
print("Not modeled: actual D1/DO row amplification, DO requests/duration, CPU, other operation limits. Measure separately.")
