#!/usr/bin/env python3
"""Host-side Eco operations. Run as the project owner, never inside an app."""
import argparse
import json
import os
import time
from operations.project import Project
from operations.archives import backup, export_site, restore_check
from operations.jobs import tick


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", default="/home/ilya/fkussEco")
    parser.add_argument("command", choices=["sync", "tick", "run", "backup", "export", "restore-check", "status", "clone", "migrate", "provision", "render-caddy"])
    parser.add_argument("slug", nargs="?")
    parser.add_argument("--owner-email")
    args = parser.parse_args()
    os.umask(0o077)
    if args.command == "clone":
        from operations.clone import clone
        clone(args.root, args.slug)
        return
    project = Project(args.root)
    if args.command != "status":
        project.acquire()
    if args.command == "run":
        while True:
            try:
                # Reload the registry after operators add restaurants.
                fresh = Project(args.root)
                tick(fresh)
            except Exception as error:
                print("Eco tick failed:", type(error).__name__, flush=True)
            time.sleep(30)
    elif args.command == "tick":
        tick(project)
    elif args.command == "sync":
        print(json.dumps({"changed": project.sync_states()}))
    elif args.command in ("migrate", "provision", "render-caddy"):
        from operations.release import migrate, provision, render_caddy
        if args.command == "migrate":
            migrate(project)
        elif args.command == "provision":
            provision(project, args.slug, args.owner_email)
        else:
            print(render_caddy(project))
    elif args.command == "backup":
        print(backup(project))
    elif args.command == "export":
        print(export_site(project, args.slug))
    elif args.command == "restore-check":
        print(json.dumps(restore_check(project, args.slug)))
    else:
        print(json.dumps({"project": "fkuss-eco", "tenants": [{"slug": t["slug"], "state": t.get("state", "active"), "domains": t["domains"]} for t in project.tenants]}, indent=2))


if __name__ == "__main__":
    main()
