"""Consistent PostgreSQL dumps and independently restorable tenant archives."""
import hashlib
import json
import os
import shutil
import tarfile
import tempfile
from datetime import datetime, timezone, timedelta
from pathlib import Path
from .project import identifier, literal, slug, write_json


def file_digest(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def content_digest(directory):
    digest = hashlib.sha256()
    count = 0
    for path in sorted(directory.rglob("*")):
        if path.is_symlink():
            raise ValueError("Content symlinks are not exportable")
        if path.is_file():
            digest.update(path.relative_to(directory).as_posix().encode())
            digest.update(b"\0")
            with path.open("rb") as stream:
                for block in iter(lambda: stream.read(1024 * 1024), b""):
                    digest.update(block)
            count += 1
    return {"sha256": digest.hexdigest(), "files": count}


def export_site(project, name):
    slug(name)
    project.tenant(name)
    directory = project.path("exports")
    directory.mkdir(exist_ok=True, mode=0o700)
    if shutil.disk_usage(directory).free < 1024**3:
        raise RuntimeError("Less than 1 GiB free; export postponed")
    instant = datetime.now(timezone.utc)
    stamp = instant.strftime("%Y%m%d-%H%M%S")
    target = directory / f"{name}-{stamp}.tar.gz"
    while target.exists():
        instant += timedelta(seconds=1)
        stamp = instant.strftime("%Y%m%d-%H%M%S")
        target = directory / f"{name}-{stamp}.tar.gz"
    # Only content and a DB dump. No env files, service keys or platform DB.
    with tempfile.TemporaryDirectory(prefix="eco-export-", dir=directory) as work:
        dump = Path(work) / "database.dump"
        project.dump(name, dump)
        manifest = {"format": 1, "slug": name, "created_at": stamp, "database_sha256": file_digest(dump), "content": content_digest(project.path(f"sites/{name}/content"))}
        write_json(Path(work) / "manifest.json", manifest)
        partial = target.with_suffix(".partial")
        with tarfile.open(partial, "w:gz") as archive:
            archive.add(dump, arcname="database.dump")
            archive.add(Path(work) / "manifest.json", arcname="manifest.json")
            archive.add(project.path(f"sites/{name}/content"), arcname="content")
        if content_digest(project.path(f"sites/{name}/content")) != manifest["content"]:
            partial.unlink(missing_ok=True)
            raise RuntimeError("Content changed during export; retry")
        os.chmod(partial, 0o600)
        os.replace(partial, target)
    return target.name


def process_exports(project):
    db = project.db("platform")
    project.sql(db, '''UPDATE "Site" SET "exportRequestedAt"=NULL,"exportReadyPath"=NULL,"exportReadyAt"=NULL,"exportExpiresAt"=NULL
      WHERE "exportReadyPath" IS NOT NULL AND ("exportExpiresAt" IS NULL OR "exportExpiresAt"<=NOW());''')
    rows = project.rows(db, '''SELECT slug,"exportRequestedAt" FROM "Site" WHERE "exportRequestedAt" IS NOT NULL AND "exportReadyPath" IS NULL ORDER BY "exportRequestedAt" LIMIT 1''')
    for row in rows:
        if row["slug"] not in {t["slug"] for t in project.tenants}:
            continue
        name = export_site(project, row["slug"])
        project.sql(db, f'''UPDATE "Site" SET "exportReadyPath"={literal(name)},"exportReadyAt"=NOW(),"exportExpiresAt"=NOW()+INTERVAL '24 hours'
          WHERE slug={literal(row['slug'])} AND "exportRequestedAt"={literal(row['exportRequestedAt'])}::timestamp AND "exportReadyPath" IS NULL;''')
    # Delete only expired tenant archives inside this project export directory.
    active = {r["path"] for r in project.rows(db, 'SELECT "exportReadyPath" AS path FROM "Site" WHERE "exportReadyPath" IS NOT NULL')}
    now = datetime.now(timezone.utc).timestamp()
    import re
    owned = re.compile(r"([a-z0-9][a-z0-9-]*)-\d{8}-\d{6}\.tar\.gz\Z")
    for path in project.path("exports").glob("*.tar.gz"):
        match = owned.fullmatch(path.name)
        if not match or match[1] not in {t["slug"] for t in project.tenants}:
            continue
        safe = project.path(str(path.relative_to(project.root)))
        if safe.name not in active and now - safe.stat().st_mtime > 86400:
            safe.unlink()


def backup(project):
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    base = project.path("backups/daily")
    base.mkdir(exist_ok=True, mode=0o700)
    if shutil.disk_usage(base).free < 1024**3:
        raise RuntimeError("Less than 1 GiB free; backup postponed")
    destination = base / stamp
    destination.mkdir(mode=0o700)
    media = project.path("backups/media")
    media.mkdir(exist_ok=True, mode=0o700)
    record = {"format": 1, "created_at": stamp, "databases": {}, "content": {}}
    for name in project.config["databases"]:
        dump = destination / (slug(name) + ".dump")
        project.dump(name, dump)
        record["databases"][name] = file_digest(dump)
        if name != "platform":
            content = project.path(f"sites/{name}/content")
            info = content_digest(content)
            target = media / (info["sha256"] + ".tar.gz")
            if not target.exists():
                partial = target.with_suffix(".partial")
                with tarfile.open(partial, "w:gz") as archive:
                    archive.add(content, arcname="content")
                os.chmod(partial, 0o600)
                os.replace(partial, target)
            record["content"][name] = info
    write_json(destination / "manifest.json", record)
    # Keep fourteen complete daily backups. Media is content-addressed and shared.
    complete = sorted(p for p in base.iterdir() if p.is_dir() and (p / "manifest.json").is_file())
    for old in complete[:-14]:
        safe = project.path(str(old.relative_to(project.root)))
        if safe.parent != base or not safe.name.endswith("Z"):
            raise ValueError("Unexpected backup path")
        shutil.rmtree(safe)
    return str(destination.relative_to(project.root))


def restore_check(project, name):
    # A private scratch DB, never the active restaurant database.
    import secrets
    name = slug(name)
    database = "eco_restore_" + secrets.token_hex(6)
    project.sql("postgres", f"CREATE DATABASE {identifier(database)};")
    project.sql("postgres", f"REVOKE CONNECT ON DATABASE {identifier(database)} FROM PUBLIC;")
    try:
        with tempfile.TemporaryDirectory(prefix="restore-check-", dir=project.path("backups")) as work:
            dump = Path(work) / "database.dump"
            project.dump(name, dump)
            with dump.open("rb") as stream:
                import subprocess
                result = subprocess.run(["docker", "exec", "-i", project.config["db_container"], "pg_restore", "-U", "eco_owner", "-d", database, "--no-owner", "--no-acl", "--exit-on-error"], stdin=stream, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=180)
                if result.returncode:
                    raise RuntimeError("Scratch restore failed")
            tables = project.rows(database, "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")
            return {"restored": name, "tables": len(tables)}
    finally:
        project.sql("postgres", f"DROP DATABASE {identifier(database)};")
