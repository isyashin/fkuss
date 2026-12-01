/* eslint-disable @typescript-eslint/no-require-imports -- Native Node custom server. */
"use strict";
const fs = require("node:fs");
const http = require("node:http");
const next = require("next");
const { createTenantRegistry } = require("./tenant-context.cjs");
const { createEcoHandler } = require("./eco-handler.cjs");
process.env.FKUSS_ECO = "1";
const config = process.env.ECO_TENANTS_FILE;
if (!config) throw new Error("ECO_TENANTS_FILE is required");
let registry = createTenantRegistry(JSON.parse(fs.readFileSync(config, "utf8")).tenants);
let lastMtime = fs.statSync(config).mtimeMs;
const reload = setInterval(() => {
  try {
    for (const tenant of registry.tenants) {
      if (tenant.activeRequests === 0 && Date.now() - tenant.lastUsedAt > 300_000) tenant.cache.clear();
    }
    const mtime = fs.statSync(config).mtimeMs;
    if (mtime !== lastMtime) {
      const candidate = createTenantRegistry(JSON.parse(fs.readFileSync(config, "utf8")).tenants);
      registry = candidate; lastMtime = mtime;
    }
  } catch { console.error("Eco tenant configuration reload rejected"); }
}, 5_000);
reload.unref();
const port = Number(process.env.PORT || 3000);
const app = next({ dev: false, hostname: "0.0.0.0", port });
app.prepare().then(() => {
  const server = http.createServer(createEcoHandler(() => registry, app.getRequestHandler()));
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.listen(port, "0.0.0.0", () => console.info("Eco storefront ready"));
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => {
    clearInterval(reload);
    server.close(() => void app.close().then(() => process.exit(0)));
    setTimeout(() => process.exit(1), 30_000).unref();
  });
}).catch(() => { console.error("Eco storefront startup failed"); process.exit(1); });
