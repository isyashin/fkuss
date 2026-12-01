"""One-time dev clone. Source operations are read-only; destinations must be new."""
import copy
import hashlib
import json
import os
import secrets
import shutil
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote
from .project import identifier, literal, slug, write_json
from .archives import content_digest

BUSINESS = ("Customer", "Order", "OrderItem", "BonusTransaction", "Reservation", "Dish", "Category", "AdminUser", "Site", "OwnerAccount", "Payment", "Invoice", "BalanceTransaction", "MetricSnapshot")


def test_settings(value, host):
    value = copy.deepcopy(value)
    value["domains"] = {"canonical": host, "aliases": []}
    value.setdefault("payment", {})["provider"] = "mock"
    for key in ("telegram", "max", "whatsapp"):
        value.setdefault("channels", {}).setdefault(key, {})["enabled"] = False
    value["guestCabinet"] = {"enabled": False, "authMode": "email", **value.get("guestCabinet", {}), "smtpUrl": "", "smtpFrom": ""}
    value.setdefault("sync", {})["enabled"] = False
    return value


def command(args, data=None, output=None, timeout=300):
    result = subprocess.run(args, input=data, stdout=output or subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    if result.returncode:
        raise RuntimeError("Clone command failed: " + args[0])
    return result.stdout


def sql(container, user, database, query):
    return command(["docker", "exec", "-i", container, "psql", "-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-U", user, "-d", database], query.encode()).decode().strip()


def rows(container, user, db, query):
    return json.loads(sql(container, user, db, "SELECT COALESCE(json_agg(t),'[]'::json) FROM (" + query + ") t;") or "[]")


def counts(container, user, db):
    tables = rows(container, user, db, "SELECT tablename FROM pg_tables WHERE schemaname='public'")
    return {r["tablename"]: int(sql(container, user, db, 'SELECT count(*) FROM "' + r["tablename"].replace('"', '""') + '"')) for r in tables if r["tablename"] in BUSINESS}


def inspect(name):
    return json.loads(command(["docker", "inspect", name]))[0]


def clone(root, source_file):
    root = Path(root).resolve()
    if root.name != "fkussEco" or root == Path.home():
        raise ValueError("Destination must be the separate fkussEco directory")
    os.umask(0o077)
    if (root / "secrets/operations.json").exists():
        raise ValueError("Eco is already initialized; clone will not overwrite it")
    source = json.loads(Path(source_file).read_text())
    if source.get("mode") != "full-dev-clone-test-only":
        raise ValueError("Explicit source manifest required")
    targets = source["restaurants"] + [source["platform"]]
    if len({s["slug"] for s in targets}) != len(targets):
        raise ValueError("Duplicate clone target")
    ecodb = "fkuss-eco-db-1"
    existing = rows(ecodb, "eco_owner", "postgres", "SELECT datname FROM pg_database")
    for item in targets:
        name = slug(item["slug"])
        dbname = "eco_" + name.replace("-", "_")
        if any(r["datname"] == dbname for r in existing):
            raise ValueError("Clone destination database already exists")
        app = inspect(item["app"])
        if not app["Id"].startswith(item["expected_app_id"]):
            raise ValueError("Source application changed; refresh the inventory")
        directory = Path(item["content"]).resolve()
        if name != "platform" and (not directory.is_dir() or any(p.is_symlink() for p in directory.rglob("*"))):
            raise ValueError("Source content invalid or has symlinks")
    if shutil.disk_usage(root).free < 2 * 1024**3:
        raise RuntimeError("Insufficient space for full independent clone")
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    snapshot = root / "backups" / ("source-" + stamp)
    snapshot.mkdir(mode=0o700)
    for name in ("secrets/runtime", "exports", "reports", "ops", "sites"):
        (root / name).mkdir(parents=True, exist_ok=True)
    tenants, databases, record = [], {}, {"created_at": stamp, "sources": {}, "restored": {}}
    for item in targets:
        name = item["slug"]
        source_db = inspect(item["database_container"])
        source_env = dict(s.split("=", 1) for s in source_db["Config"]["Env"] if "=" in s)
        user = source_env.get("POSTGRES_USER", "postgres")
        db = source_env.get("POSTGRES_DB", name)
        app = inspect(item["app"])
        app_env = dict(s.split("=", 1) for s in app["Config"]["Env"] if "=" in s)
        dest = snapshot / name
        dest.mkdir(mode=0o700)
        record["sources"][name] = {"app_id": app["Id"], "image": app["Config"]["Image"], "database_id": source_db["Id"], "business_counts_before_dump": counts(item["database_container"], user, db)}
        dump = dest / "database.dump"
        with dump.open("wb") as stream:
            command(["docker", "exec", item["database_container"], "pg_dump", "-U", user, "-d", db, "-Fc", "--no-owner", "--no-acl"], output=stream)
        record["sources"][name]["dump_sha256"] = hashlib.sha256(dump.read_bytes()).hexdigest()
        if name != "platform":
            original = Path(item["content"])
            before = content_digest(original)
            shutil.copytree(original, dest / "content")
            if content_digest(dest / "content") != before or content_digest(original) != before:
                raise RuntimeError("Source content changed during snapshot; retry before restore")
            record["sources"][name]["content"] = before
            shutil.copytree(dest / "content", root / "sites" / name / "content")
        dbname = "eco_" + name.replace("-", "_")
        owner, runtime = dbname + "_owner", dbname + "_app"
        owner_password, runtime_password = secrets.token_urlsafe(36), secrets.token_urlsafe(36)
        write_json(root / "secrets" / ("clone-role-" + name + ".json"), {"database": dbname, "owner": owner, "owner_password": owner_password, "runtime": runtime, "runtime_password": runtime_password})
        sql(ecodb, "eco_owner", "postgres", f"CREATE ROLE {identifier(owner)} LOGIN PASSWORD {literal(owner_password)} NOSUPERUSER NOCREATEDB NOCREATEROLE; CREATE ROLE {identifier(runtime)} LOGIN PASSWORD {literal(runtime_password)} NOSUPERUSER NOCREATEDB NOCREATEROLE;")
        sql(ecodb, "eco_owner", "postgres", f"CREATE DATABASE {identifier(dbname)} OWNER {identifier(owner)};")
        sql(ecodb, "eco_owner", "postgres", f"REVOKE ALL ON DATABASE {identifier(dbname)} FROM PUBLIC; GRANT CONNECT ON DATABASE {identifier(dbname)} TO {identifier(runtime)};")
        with dump.open("rb") as stream:
            result = subprocess.run(["docker", "exec", "-i", ecodb, "pg_restore", "-U", "eco_owner", "-d", dbname, "--role=" + owner, "--no-owner", "--no-acl", "--exit-on-error"], stdin=stream, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            if result.returncode:
                raise RuntimeError("Restore failed for " + name)
        before_counts = counts(ecodb, "eco_owner", dbname)
        databases[name] = {"name": dbname, "owner": owner, "owner_password": owner_password, "runtime": runtime, "runtime_password": runtime_password}
        url = f"postgresql://{runtime}:{quote(runtime_password)}@db:5432/{dbname}"
        sql(ecodb, "eco_owner", dbname, f"REVOKE CREATE ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA public TO {identifier(runtime)}; GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO {identifier(runtime)}; GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO {identifier(runtime)}; ALTER DEFAULT PRIVILEGES FOR ROLE {identifier(owner)} IN SCHEMA public GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO {identifier(runtime)}; ALTER DEFAULT PRIVILEGES FOR ROLE {identifier(owner)} IN SCHEMA public GRANT USAGE,SELECT ON SEQUENCES TO {identifier(runtime)};")
        if name != "platform":
            host = f"{name}.eco.fkuss.online"
            settings_row = rows(ecodb, "eco_owner", dbname, "SELECT value FROM \"Settings\" WHERE key='settings'")
            if settings_row:
                value = json.dumps(test_settings(settings_row[0]["value"], host), ensure_ascii=False)
                sql(ecodb, "eco_owner", dbname, f"UPDATE \"Settings\" SET value={literal(value)}::jsonb WHERE key='settings';")
            file = root / "sites" / name / "content/settings.json"
            if file.exists():
                write_json(file, test_settings(json.loads(file.read_text()), host))
            # Business history remains; copied technical credentials are revoked.
            tables = {r["tablename"] for r in rows(ecodb, "eco_owner", dbname, "SELECT tablename FROM pg_tables WHERE schemaname='public'")}
            revocations = {
                "AdminSession": 'DELETE FROM "AdminSession"', "Session": 'DELETE FROM "Session"', "AuthCode": 'DELETE FROM "AuthCode"',
                "GuestOrderSession": 'UPDATE "GuestOrderSession" SET "expiresAt"=NOW()',
                "AdminPushSubscription": 'UPDATE "AdminPushSubscription" SET "revokedAt"=NOW()',
                "AdminPushDelivery": "UPDATE \"AdminPushDelivery\" SET status='expired' WHERE status IN ('pending','sending')",
            }
            for table, query in revocations.items():
                if table in tables:
                    sql(ecodb, "eco_owner", dbname, query + ";")
            env = {"DATABASE_URL": url, "CONTENT_DIR": f"/sites/{name}/content", "SITE_KEY": secrets.token_urlsafe(36), "CRON_SECRET": secrets.token_urlsafe(36), "SESSION_SECRET": secrets.token_urlsafe(36), "PLATFORM_URL": "http://platform:3000", "PLATFORM_PUBLIC_URL": "https://eco.fkuss.online", "ECO_TEST_MODE": "1", "SITE_ENV": "dev", "AUTH_DEV_CODE": "0", "DEV_GUEST_LOGIN": "0", "ALLOW_MOCK_PAYMENT": "1", "ECO_SMTP_URL": "smtp://mail:1025", "SMTP_FROM": f"test@{host}"}
            for key in ("YANDEX_MAPS_API_KEY", "YANDEX_GEOCODER_API_KEY"):
                if app_env.get(key):
                    env[key] = app_env[key]
            tenants.append({"slug": name, "domains": [host], "state": "active", "env": env})
        else:
            platform_env = {"DATABASE_URL": url, "PLATFORM_BASE_URL": "https://eco.fkuss.online", "PLATFORM_ADMIN_PASSWORD": secrets.token_urlsafe(24), "SESSION_SECRET": secrets.token_urlsafe(36), "CRON_SECRET": secrets.token_urlsafe(36), "PLATFORM_PAYMENT_PROVIDER": "mock", "ALLOW_MOCK_PAYMENT": "1", "ECO_TEST_MODE": "1", "AUTH_DEV_CODE": "0", "ECO_SMTP_URL": "smtp://mail:1025", "SMTP_FROM": "test@eco.fkuss.online", "EXPORT_DIR": "/exports"}
            (root / "secrets/platform.env").write_text("".join(f"{key}={value}\n" for key,value in platform_env.items()))
            sql(ecodb, "eco_owner", dbname, 'DELETE FROM "OwnerAuthCode"; UPDATE "Site" SET "exportRequestedAt"=NULL,"exportReadyPath"=NULL,"exportReadyAt"=NULL,"exportExpiresAt"=NULL;')
            keys = {t["slug"]: t["env"]["SITE_KEY"] for t in tenants}
            for site in rows(ecodb, "eco_owner", dbname, 'SELECT slug FROM "Site"'):
                site_slug = slug(site["slug"])
                state = "active" if site_slug in keys else "suspended"
                key = keys.get(site_slug, secrets.token_urlsafe(36))
                sql(ecodb, "eco_owner", dbname, f"""UPDATE "Site" SET domains=ARRAY[{literal(site_slug + '.eco.fkuss.online')}],"siteKey"={literal(key)},state={literal(state)},"manualSuspended"={'false' if state == 'active' else 'true'},"imageVersion"='eco-pending' WHERE slug={literal(site_slug)};""")
        after_counts = counts(ecodb, "eco_owner", dbname)
        if before_counts != after_counts:
            raise RuntimeError("Business record count changed during clone")
        record["restored"][name] = {"business_counts": after_counts}
        print("Cloned", name, "business counts preserved", flush=True)
    write_json(root / "secrets/runtime/tenants.json", {"tenants": tenants})
    write_json(root / "secrets/operations.json", {"db_container": ecodb, "databases": databases})
    write_json(root / "ops/project.json", {"project": "fkuss-eco"})
    write_json(snapshot / "manifest.json", record)
    write_json(root / "reports/clone.json", record)
    print("Independent test clone ready; source services unchanged", flush=True)
