"""Validated project boundaries. No implicit fallback to the legacy installation."""
import json
import os
import re
import subprocess
from pathlib import Path

SLUG = re.compile(r"[a-z0-9][a-z0-9-]{0,40}\Z")
IDENTIFIER = re.compile(r"[a-z][a-z0-9_]{0,62}\Z")


def slug(value):
    if not SLUG.fullmatch(value):
        raise ValueError("Invalid restaurant slug")
    return value


def identifier(value):
    if not IDENTIFIER.fullmatch(value):
        raise ValueError("Invalid database identifier")
    return '"' + value + '"'


def literal(value):
    return "'" + str(value).replace("'", "''") + "'"


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(path.suffix + ".new")
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.write("\n")
    os.replace(temp, path)


class Project:
    def __init__(self, root):
        self.root = Path(root).resolve()
        marker = json.loads((self.root / "ops/project.json").read_text())
        if marker.get("project") != "fkuss-eco" or self.root.name != "fkussEco":
            raise ValueError("Not an initialized fkussEco project")
        self.config = json.loads(self.path("secrets/operations.json").read_text())
        if self.config["db_container"] != "fkuss-eco-db-1":
            raise ValueError("Operations may access only the Eco database container")
        self.tenants = json.loads(self.path("secrets/runtime/tenants.json").read_text())["tenants"]
        for tenant in self.tenants:
            slug(tenant["slug"])
        self.lock = None

    def path(self, name):
        path = (self.root / name).resolve()
        if not path.is_relative_to(self.root) or path == self.root:
            raise ValueError("Path leaves Eco project")
        return path

    def acquire(self):
        import fcntl
        self.lock = self.path("ops/operations.lock").open("a")
        fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def command(self, args, data=None, output=None, timeout=180):
        result = subprocess.run(args, input=data, stdout=output or subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
        if result.returncode:
            # psql errors can contain SQL values; never echo secret-bearing stderr.
            raise RuntimeError("Eco command failed: " + args[0])
        return result.stdout

    def sql(self, db, sql):
        identifier(db)
        data = self.command(["docker", "exec", "-i", self.config["db_container"], "psql", "-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-U", "eco_owner", "-d", db], sql.encode())
        return data.decode().strip()

    def rows(self, db, query):
        return json.loads(self.sql(db, "SELECT COALESCE(json_agg(t), '[]'::json) FROM (" + query + ") t;") or "[]")

    def tenant(self, name):
        slug(name)
        return next(t for t in self.tenants if t["slug"] == name)

    def db(self, name):
        slug(name)
        database = self.config["databases"][name]["name"]
        identifier(database)
        if not database.startswith("eco_"):
            raise ValueError("Only Eco databases are permitted")
        return database

    def dump(self, name, target):
        target = self.path(str(target.relative_to(self.root)))
        with target.open("wb") as stream:
            self.command(["docker", "exec", self.config["db_container"], "pg_dump", "-U", "eco_owner", "-d", self.db(name), "-Fc", "--no-owner", "--no-acl"], output=stream)
        os.chmod(target, 0o600)

    def states(self):
        return self.rows(self.db("platform"), 'SELECT slug, state FROM "Site"')

    def sync_states(self):
        states = {row["slug"]: row["state"] for row in self.states()}
        changed = False
        for tenant in self.tenants:
            state = states.get(tenant["slug"], "suspended")
            if state not in ("active", "grace", "suspended"):
                raise ValueError("Invalid platform site state")
            if tenant.get("state", "active") != state:
                tenant["state"] = state
                changed = True
        if changed:
            write_json(self.path("secrets/runtime/tenants.json"), {"tenants": self.tenants})
        return changed
