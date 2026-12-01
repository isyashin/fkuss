"""Release operations and new restaurants without new application containers."""
import json
import os
import secrets
from urllib.parse import quote
from .project import identifier, literal, slug, write_json
from .clone import test_settings


def release_images(project):
    values = dict(line.split("=", 1) for line in project.path("ops/release.env").read_text().splitlines() if "=" in line and not line.startswith("#"))
    import re
    for key in ("ECO_STOREFRONT_IMAGE", "ECO_PLATFORM_IMAGE"):
        if not re.fullmatch(r"fkuss-eco-(template|platform):[a-f0-9]{40}", values.get(key, "")):
            raise ValueError("An immutable, merged-main release image is required")
    return values


def cli(project, database, image, args, extra=None, content=None):
    info = project.config["databases"][database]
    env = {"DATABASE_URL": f"postgresql://{info['owner']}:{quote(info['owner_password'])}@db:5432/{info['name']}", **(extra or {})}
    env_file = project.path("secrets/migration.env")
    with env_file.open("w") as stream:
        for key, value in env.items():
            if "\n" in value or "\r" in value:
                raise ValueError("Multiline environment variable")
            stream.write(key + "=" + value + "\n")
    os.chmod(env_file, 0o600)
    try:
        command = ["docker", "run", "--rm", "--network", "fkuss-eco", "--memory", "384m", "--cpus", "1", "--env-file", str(env_file)]
        if content:
            command += ["--user", str(os.getuid()) + ":" + str(os.getgid()), "-v", str(content) + ":/content"]
        project.command(command + [image] + args, timeout=300)
    finally:
        env_file.unlink(missing_ok=True)


def migrate(project):
    images = release_images(project)
    for name in project.config["databases"]:
        image = images["ECO_PLATFORM_IMAGE" if name == "platform" else "ECO_STOREFRONT_IMAGE"]
        cli(project, name, image, ["node_modules/.bin/prisma", "migrate", "deploy"])
        print("Migrated", name, flush=True)


def provision(project, name, owner_email):
    name = slug(name)
    if name == "platform" or name in project.config["databases"]:
        raise ValueError("Restaurant already exists or reserved slug")
    if not owner_email or "@" not in owner_email or any(c in owner_email for c in "\r\n"):
        raise ValueError("Owner email is required")
    content = project.path(f"sites/{name}/content")
    if not content.is_dir() or any(p.is_symlink() for p in content.rglob("*")):
        raise ValueError("Prepare independent content under sites/<slug>/content first")
    images = release_images(project)
    image = images["ECO_STOREFRONT_IMAGE"]
    project.command(["docker", "run", "--rm", "--network", "none", "--memory", "384m", "-v", str(content) + ":/content:ro", image, "node_modules/.bin/tsx", "scripts/validate-content.ts", "/content"])
    db = "eco_" + name.replace("-", "_")
    owner, runtime = db + "_owner", db + "_app"
    info = {"name": db, "owner": owner, "runtime": runtime, "owner_password": secrets.token_urlsafe(36), "runtime_password": secrets.token_urlsafe(36)}
    # Durable intent first. Failures are retained for operator inspection, never
    # automatically delete a database that might contain user input.
    write_json(project.path(f"secrets/provision-{name}.json"), info)
    project.sql("postgres", f"CREATE ROLE {identifier(owner)} LOGIN PASSWORD {literal(info['owner_password'])} NOSUPERUSER NOCREATEDB NOCREATEROLE; CREATE ROLE {identifier(runtime)} LOGIN PASSWORD {literal(info['runtime_password'])} NOSUPERUSER NOCREATEDB NOCREATEROLE;")
    project.sql("postgres", f"CREATE DATABASE {identifier(db)} OWNER {identifier(owner)};")
    project.sql("postgres", f"REVOKE ALL ON DATABASE {identifier(db)} FROM PUBLIC; GRANT CONNECT ON DATABASE {identifier(db)} TO {identifier(runtime)};")
    project.config["databases"][name] = info
    cli(project, name, image, ["node_modules/.bin/prisma", "migrate", "deploy"])
    project.sql(db, f"REVOKE CREATE ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA public TO {identifier(runtime)}; GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO {identifier(runtime)}; GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO {identifier(runtime)}; ALTER DEFAULT PRIVILEGES FOR ROLE {identifier(owner)} IN SCHEMA public GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO {identifier(runtime)}; ALTER DEFAULT PRIVILEGES FOR ROLE {identifier(owner)} IN SCHEMA public GRANT USAGE,SELECT ON SEQUENCES TO {identifier(runtime)};")
    host = name + ".eco.fkuss.online"
    settings_file = content / "settings.json"
    write_json(settings_file, test_settings(json.loads(settings_file.read_text()), host))
    cli(project, name, image, ["node_modules/.bin/tsx", "scripts/seed.ts"], {"CONTENT_DIR": "/content"}, content)
    restaurant = json.loads((content / "restaurant.json").read_text())
    password = secrets.token_urlsafe(24)
    cli(project, name, image, ["node_modules/.bin/tsx", "scripts/bootstrap-admin.ts"], {"ADMIN_BOOTSTRAP_LOGIN": "owner", "ADMIN_BOOTSTRAP_NAME": restaurant["name"], "ADMIN_BOOTSTRAP_PASSWORD": password})
    write_json(project.path(f"secrets/owner-{name}.json"), {"login": "owner", "password": password})
    key = secrets.token_urlsafe(36)
    env = {"DATABASE_URL": f"postgresql://{runtime}:{quote(info['runtime_password'])}@db:5432/{db}", "CONTENT_DIR": f"/sites/{name}/content", "SITE_KEY": key, "CRON_SECRET": secrets.token_urlsafe(36), "SESSION_SECRET": secrets.token_urlsafe(36), "PLATFORM_URL": "http://platform:3000", "PLATFORM_PUBLIC_URL": "https://eco.fkuss.online", "ECO_TEST_MODE": "1", "SITE_ENV": "dev", "ALLOW_MOCK_PAYMENT": "1", "ECO_SMTP_URL": "smtp://mail:1025", "SMTP_FROM": "test@" + host}
    platform = project.db("platform")
    # port remains legacy metadata; internal calls use the shared service + Host.
    project.sql(platform, f"""BEGIN;
      INSERT INTO "Site" (slug,name,port,domains,"siteKey","tariffId") VALUES ({literal(name)},{literal(restaurant['name'])},(SELECT GREATEST(COALESCE(MAX(port),0),20000)+1 FROM "Site"),ARRAY[{literal(host)}],{literal(key)},(SELECT id FROM "Tariff" ORDER BY id LIMIT 1));
      INSERT INTO "OwnerAccount" (id,email,"siteId") VALUES ({literal(secrets.token_hex(16))},{literal(owner_email)},{literal(name)});
      COMMIT;""")
    project.tenants.append({"slug": name, "domains": [host], "state": "active", "env": env})
    write_json(project.path("secrets/operations.json"), project.config)
    write_json(project.path("secrets/runtime/tenants.json"), {"tenants": project.tenants})
    render_caddy(project)
    print("Provisioned", name, "; validate/reload the Eco Caddy import to enable HTTPS", flush=True)


def render_caddy(project):
    domains = [host for tenant in project.tenants for host in tenant["domains"]]
    if any(not __import__("re").fullmatch(r"[a-z0-9.-]+", host) for host in domains):
        raise ValueError("Invalid domain")
    text = "# Managed only by fkussEco; import from the main Caddyfile.\n"
    text += "eco.fkuss.online {\n  header X-Robots-Tag \"noindex, nofollow\"\n  reverse_proxy 127.0.0.1:8201\n}\n\n"
    text += ", ".join(sorted(set(domains))) + " {\n  encode zstd gzip\n  request_body {\n    max_size 12MB\n  }\n  reverse_proxy 127.0.0.1:8200\n}\n"
    path = project.path("ops/Caddyfile.eco")
    path.write_text(text)
    os.chmod(path, 0o644)
    return path
