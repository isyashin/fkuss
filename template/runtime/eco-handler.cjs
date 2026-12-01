/* eslint-disable @typescript-eslint/no-require-imports -- Native Node server boundary. */
"use strict";
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { runWithTenant } = require("./tenant-context.cjs");
const MIME = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".avif": "image/avif" };

async function media(req, res, tenant, pathname) {
  let relative;
  try { relative = decodeURIComponent(pathname.slice("/content-asset/".length)); } catch { res.writeHead(400).end(); return; }
  if (!relative || relative.includes("\\") || relative.split("/").some(part => part === ".." || part === ".")) { res.writeHead(404).end(); return; }
  const root = await fsp.realpath(tenant.env.CONTENT_DIR);
  async function find(name) {
    const candidate = path.resolve(root, name);
    if (!candidate.startsWith(root + path.sep)) return null;
    try {
      const stat = await fsp.lstat(candidate);
      if (!stat.isFile() || stat.isSymbolicLink()) return null;
      const actual = await fsp.realpath(candidate);
      return actual.startsWith(root + path.sep) ? { actual, size: stat.size } : null;
    } catch { return null; }
  }
  const found = await find(relative) || (relative.endsWith("-sm.webp") ? await find(relative.replace(/-sm\.webp$/, ".webp")) : null);
  const mime = found && MIME[path.extname(found.actual).toLowerCase()];
  if (!found || !mime) { res.writeHead(404).end(); return; }
  res.writeHead(200, { "Content-Type": mime, "Content-Length": found.size, "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" });
  if (req.method === "HEAD") { res.end(); return; }
  const stream = fs.createReadStream(found.actual);
  stream.on("error", () => res.destroy());
  res.on("close", () => stream.destroy());
  stream.pipe(res);
}

function createEcoHandler(getRegistry, nextHandler) {
  return async (req, res) => {
    let pathname;
    try { pathname = new URL(req.url, "http://eco.internal").pathname; } catch { res.writeHead(400).end(); return; }
    if (pathname === "/_eco/health") { res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end('{"status":"ok"}'); return; }
    const hostHeaders = req.rawHeaders.filter((_, i) => i % 2 === 0 && req.rawHeaders[i].toLowerCase() === "host");
    if (hostHeaders.length !== 1) { res.writeHead(400).end(); return; }
    let tenant;
    try { tenant = getRegistry().resolve(req.headers.host); } catch { res.writeHead(503).end("Configuration unavailable"); return; }
    if (!tenant) { res.writeHead(421).end("Unknown restaurant"); return; }
    // Shared next/image disk keys do not contain the restaurant host. Eco uses
    // pre-generated images and unoptimized next/image; never share this cache.
    if (pathname === "/_next/image") { res.writeHead(404).end(); return; }
    if (tenant.state === "suspended") { res.writeHead(503).end("Сайт временно недоступен"); return; }
    delete req.headers["x-fkuss-tenant"];
    req.headers["x-forwarded-host"] = req.headers.host;
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    tenant.lastUsedAt = Date.now();
    tenant.activeRequests++;
    let released = false;
    const release = () => { if (!released) { released = true; tenant.activeRequests--; } };
    res.once("finish", release); res.once("close", release);
    return runWithTenant(tenant, async () => {
      try {
        if (["GET", "HEAD"].includes(req.method) && pathname.startsWith("/content-asset/")) return await media(req, res, tenant, pathname);
        await nextHandler(req, res);
      } catch {
        if (!res.headersSent) res.writeHead(500).end("Request failed");
        else res.destroy();
      }
    });
  };
}
module.exports = { createEcoHandler };
