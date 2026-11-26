#!/usr/bin/env python3
"""
Auto-heals the exact outage found 2026-11-26: when a Qubic epoch rolls over, the live network's
bpp9000 task data (topology/dataHash) changes, but the pool's own pinned data/bpp9000.task file does
not -- node-manager.ts's syncAntEpochContext() then sets antTaskMismatch=true and halts ALL ant
mining pool-wide (AntJobManager.refresh()/sendJobTo() both gate on canMineAnt(), which requires
!antTaskMismatch). Nobody gets a job; every connected miner reports 0 attempts/hour forever, with no
error visible on the client side. The client already self-heals this on ITS OWN data every 45 min
(Dispatch.cpp's liveFetchThreadProc); the pool had no equivalent. This script is that equivalent.

Run every 10 min via cron. Checks GET /status for antTaskMismatch; if set, fetches a fresh task file
from a live node with cpp/fetch_bpp9000_task (verifies the K12 hash matches antContext.dataHash
before writing anything), replaces data/bpp9000.task, and restarts the pool service to load it.
"""
import json
import os
import shutil
import subprocess
import sys
import urllib.request
from datetime import datetime, timezone

ROOT = "/root/claude/qatum-protocol-src"
TASK_FILE = f"{ROOT}/data/bpp9000.task"
FETCH_TOOL = f"{ROOT}/bin/fetch_bpp9000_task"
LOG_FILE = f"{ROOT}/scripts/fix-task-mismatch.log"
STATUS_URL = "http://127.0.0.1:3000/status"
SERVICE = "qubic-pool"

# Same bootstrap list poolpayminer's own liveFetchThreadProc uses (Dispatch.cpp) -- a trusted,
# already-vetted source rather than inventing a new one.
NODE_IPS = ["82.197.173.130", "195.154.148.68", "90.11.201.149"]


def log(msg):
    line = "{} {}".format(datetime.now(timezone.utc).isoformat(), msg)
    print(line)
    with open(LOG_FILE, "a") as f:
        f.write(line + "\n")


def main():
    try:
        with urllib.request.urlopen(STATUS_URL, timeout=10) as r:
            status = json.loads(r.read())
    except Exception as e:
        log("could not reach {}: {}".format(STATUS_URL, e))
        return

    if not status.get("antTaskMismatch"):
        return  # healthy, nothing to do -- most runs end here

    expected_hash = (status.get("antContext") or {}).get("dataHash")
    if not expected_hash:
        log("antTaskMismatch is true but antContext.dataHash is missing; cannot self-heal, needs a human")
        return

    log("antTaskMismatch=true (expected dataHash {}), attempting to fetch a fresh task file".format(expected_hash))

    new_path = TASK_FILE + ".new"
    for ip in NODE_IPS:
        try:
            result = subprocess.run(
                [FETCH_TOOL, ip, TASK_FILE, new_path, expected_hash],
                capture_output=True, timeout=20, text=True,
            )
        except Exception as e:
            log("  {}: fetch tool error: {}".format(ip, e))
            continue

        if result.returncode == 0 and "MATCH!" in result.stdout:
            log("  {}: fetched and verified OK".format(ip))
            break
        else:
            log("  {}: failed ({})".format(ip, result.stdout.strip().splitlines()[-1] if result.stdout.strip() else result.stderr.strip()[:200]))
    else:
        log("could not get a matching task file from any known node; mining stays halted until the next try")
        return

    backup = TASK_FILE + ".bak-" + datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S")
    shutil.copy2(TASK_FILE, backup)
    os.replace(new_path, TASK_FILE)
    log("wrote new task file (backup at {})".format(backup))

    restart = subprocess.run(["systemctl", "restart", SERVICE], capture_output=True, text=True)
    if restart.returncode != 0:
        log("systemctl restart {} FAILED: {}".format(SERVICE, restart.stderr.strip()))
        return
    log("restarted {} to load the new task file".format(SERVICE))


if __name__ == "__main__":
    main()
