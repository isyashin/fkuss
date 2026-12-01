"""One host worker; serial HTTP jobs, bounded timeouts, no automatic billing."""
import http.client
import time
from datetime import datetime, timezone
from .archives import backup, process_exports
from .project import write_json


def job(tenant, endpoint):
    connection = http.client.HTTPConnection("127.0.0.1", 8200, timeout=20)
    try:
        connection.request("POST", endpoint, headers={"Host": tenant["domains"][0], "X-Cron-Secret": tenant["env"]["CRON_SECRET"]})
        response = connection.getresponse()
        response.read(1024 * 1024)
        return response.status
    finally:
        connection.close()


def tick(project):
    project.sync_states()
    process_exports(project)
    state_path = project.path("ops/job-state.json")
    import json
    state = json.loads(state_path.read_text()) if state_path.exists() else {}
    now = time.time()
    due = state.setdefault("metrics", {})
    # At most one tenant per tick: adding tenants does not create cron bursts.
    candidates = [t for t in project.tenants if t.get("state", "active") != "suspended" and now - due.get(t["slug"], 0) > 900]
    if candidates:
        tenant = min(candidates, key=lambda t: due.get(t["slug"], 0))
        try:
            status = job(tenant, "/api/jobs/report-metrics")
            print("metrics", tenant["slug"], status, flush=True)
        finally:
            due[tenant["slug"]] = now
            write_json(state_path, state)
    # Test deployment intentionally has no billing, push or source-menu cron.
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    if state.get("backup_date") != today:
        backup(project)
        state["backup_date"] = today
    write_json(state_path, state)
