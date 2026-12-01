// Run after next build, against two disposable migrated databases only.
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";

const urls = [process.env.DATABASE_URL, process.env.TEST_DATABASE_URL_2];
assert(urls.every(Boolean) && urls[0] !== urls[1], "Two independent disposable DBs required");
const work = await mkdtemp(path.join(tmpdir(), "fkuss-eco-http-"));
const port = Number(process.env.ECO_CHECK_PORT || 3187);
const base = `http://127.0.0.1:${port}`;
const marker = `eco-http-${randomUUID()}`;
const token = randomBytes(32).toString("base64url");
const clients = urls.map(connectionString => new pg.Client({ connectionString }));
const previous = [];
let server;
const request = (slug, pathname, headers = {}) => new Promise((resolve, reject) => {
  const req = http.request(base + pathname, { headers: { Host: `${slug}.eco.test`, ...headers }, signal: AbortSignal.timeout(20000) }, res => {
    const chunks = []; res.on("data", chunk => chunks.push(chunk)); res.on("error", reject);
    res.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers: res.headers })));
  });
  req.on("error", reject); req.end();
});
try {
  const tenants = [];
  for (const [i, slug] of ["alpha", "beta"].entries()) {
    await clients[i].connect();
    previous[i] = (await clients[i].query('SELECT value FROM "Settings" WHERE key=\'restaurant\'')).rows[0];
    const restaurant = JSON.parse(await readFile("content/restaurant.json", "utf8"));
    restaurant.name = `${marker}-${slug}`;
    await clients[i].query('INSERT INTO "Settings" (key,value) VALUES (\'restaurant\',$1::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value', [JSON.stringify(restaurant)]);
    const dir = path.join(work, slug);
    await mkdir(dir);
    for (const name of ["restaurant", "theme", "settings", "menu", "promos", "pages"]) {
      await writeFile(path.join(dir, name + ".json"), await readFile(`content/${name}.json`));
    }
    await writeFile(path.join(dir, "isolation.png"), slug);
    tenants.push({ slug, domains: [`${slug}.eco.test`], env: { DATABASE_URL: urls[i], CONTENT_DIR: dir, INSECURE_HTTP: "1", ECO_TEST_MODE: "1" } });
  }
  await clients[0].query('INSERT INTO "AdminUser" (id,login,name,role,"passwordHash","updatedAt") VALUES ($1,$1,$1,\'owner\',\'unused\',NOW())', [marker]);
  await clients[0].query('INSERT INTO "AdminSession" ("tokenHash","userId","expiresAt") VALUES ($1,$2,NOW()+INTERVAL \'1 hour\')', [createHash("sha256").update(token).digest("hex"), marker]);
  const config = path.join(work, "tenants.json");
  await writeFile(config, JSON.stringify({ tenants }), { mode: 0o600 });
  const env = { ...process.env, ECO_TENANTS_FILE: config, ECO_TEST_MODE: "1", PORT: String(port), NODE_ENV: "production" };
  delete env.DATABASE_URL; delete env.CONTENT_DIR;
  server = spawn(process.execPath, ["runtime/eco-server.cjs"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [server.stdout, server.stderr]) stream.on("data", chunk => { output = (output + chunk.toString()).slice(-12000); });
  let ready = false;
  for (let i = 0; i < 80; i++) {
    if (server.exitCode !== null) throw new Error("Custom server exited before ready");
    try { if ((await fetch(base + "/_eco/health")).ok) { ready = true; break; } } catch {}
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  assert(ready, "Custom server did not start");
  for (let batch = 0; batch < 4; batch++) await Promise.all(["alpha", "beta", "alpha", "beta"].map(async slug => {
    const response = await request(slug, "/manifest.webmanifest", { "x-forwarded-host": "wrong.eco.test", "x-fkuss-tenant": "wrong" });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).name, `${marker}-${slug}`, "Built Next runtime lost or crossed tenant context");
    assert.equal(await (await request(slug, "/content-asset/isolation.png")).text(), slug);
  }));
  const cookie = `resto_admin_v2=${token}`;
  assert.equal((await request("alpha", "/api/admin/events", { Cookie: cookie })).status, 200);
  assert.equal((await request("beta", "/api/admin/events", { Cookie: cookie })).status, 403);
  assert.equal((await request("unknown", "/")).status, 421);
  assert.equal((await request("alpha", "/_next/image?url=/content-asset/isolation.png&w=64&q=75")).status, 404);
  for (const slug of ["alpha", "beta"]) {
    const page = await request(slug, "/admin/login");
    assert.equal(page.status, 200);
    assert((await page.text()).includes(`${marker}-${slug}`), "HTML must use its own restaurant");
  }
  const date = new Date().toISOString().slice(0, 10);
  for (const [i, slug] of ["alpha", "beta"].entries()) {
    const before = (await clients[i].query('SELECT views FROM "MetricsCounter" WHERE date=$1', [date])).rows[0]?.views ?? 0;
    const page = await request(slug, "/", { Accept: "text/html", "User-Agent": "Mozilla/5.0" });
    assert.equal(page.status, 200);
    assert((await page.text()).includes(`${marker}-${slug}`));
    let views = before;
    for (let attempt = 0; attempt < 20 && views === before; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 100));
      views = (await clients[i].query('SELECT views FROM "MetricsCounter" WHERE date=$1', [date])).rows[0]?.views ?? 0;
    }
    assert.equal(views, before + 1, "Proxy page-view must reach the right tenant through the shared server");
  }
  assert(!output.includes("Missing tenant context"), "Next emitted a context error");
  console.log("ECO_BUILT_RUNTIME_PASS: concurrent DBs, HTML, media, cookies, forged/unknown hosts");
} finally {
  if (server && server.exitCode === null) {
    server.kill();
    await new Promise(resolve => { server.once("exit", resolve); setTimeout(resolve, 5000).unref(); });
  }
  for (const [i, client] of clients.entries()) {
    if (i === 0) await client.query('DELETE FROM "AdminUser" WHERE id=$1', [marker]).catch(() => {});
    if (previous[i]) await client.query('UPDATE "Settings" SET value=$1::jsonb WHERE key=\'restaurant\'', [JSON.stringify(previous[i].value)]);
    else await client.query('DELETE FROM "Settings" WHERE key=\'restaurant\'').catch(() => {});
    await client.end();
  }
  // Only the mkdtemp directory owned by this invocation.
  assert(path.dirname(work) === tmpdir() && path.basename(work).startsWith("fkuss-eco-http-"));
  await rm(work, { recursive: true, force: true });
}
